import { test, expect } from './fixtures.js';
import { CHAT_SESSION_ID, claudeEntry, claudeQuestion, ticketBoardData } from './data.js';

const KEY = 'TAP-9001';
const PLANNED = {
  'investigate-and-plan': true,
  'implement-plan': false,
  done: false,
  approved: false,
};

const bodiesTo = ({ data }, path) =>
  data.claude.calls.filter((call) => call.path === path).map((call) => call.body);

async function openDialog(page, dashboard, entries = {}) {
  ticketBoardData(dashboard.data);
  Object.assign(dashboard.data.claude.tickets, entries);
  await page.goto('/#/my-tickets');
  await expect(page.getByTestId(`my-tickets-item-${KEY}`)).toBeVisible();
  await page.getByTestId(`claude-icon-${KEY}`).click();
  const dialog = page.getByTestId('claude-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

test('defaults to Claude Code preset, switches presets/custom command, and renders split step ACP badges', async ({
  page,
  dashboard,
}) => {
  const dialog = await openDialog(page, dashboard, {
    [KEY]: claudeEntry('done', 'plan_ready', {
      flags: { ...PLANNED, done: true, approved: true },
      acpSessions: {
        investigate: { sessionId: 'ses_inv_123456', agent: 'claude', label: 'Claude Code' },
        groom: { sessionId: 'ses_grm_654321', agent: 'codex', label: 'Codex' },
      },
    }),
  });

  await expect(dialog.getByTestId('claude-acp-bar')).toBeVisible();
  await expect(dialog.getByTestId('claude-step-acp-investigate')).toHaveText(
    'Claude Code · ses_inv_',
  );
  await expect(dialog.getByTestId('claude-step-acp-groom')).toHaveText('Codex · ses_grm_');

  const acp = dialog.getByTestId('claude-acp');
  await expect(acp).toBeVisible();
  await expect(acp.getByRole('heading', { name: 'Agent prompt (ACP)' })).toBeVisible();

  const select = dialog.getByTestId('claude-acp-agent');
  const command = dialog.getByTestId('claude-acp-command');
  const prompt = dialog.getByTestId('claude-acp-prompt');
  const send = dialog.getByTestId('claude-acp-send');

  await expect(select).toHaveValue('claude');
  await expect(command).toHaveValue('claude-agent-acp');
  await expect(send).toBeDisabled();
  await expect(dialog.getByTestId('claude-acp-error')).toHaveCount(0);

  for (const [id, expectedCmd] of [
    ['codex', 'codex-acp'],
    ['opencode', 'opencode acp'],
    ['antigravity', 'agy acp'],
  ]) {
    await select.selectOption(id);
    await expect(select).toHaveValue(id);
    await expect(command).toHaveValue(expectedCmd);
  }

  // Selecting Custom keeps the current command string so the user can edit from it.
  await select.selectOption('custom');
  await expect(select).toHaveValue('custom');
  await expect(command).toHaveValue('agy acp');

  // Editing command away from a preset switches agent to custom; matching a preset switches back.
  await select.selectOption('claude');
  await expect(command).toHaveValue('claude-agent-acp');
  await command.fill('my-custom-acp --stdio');
  await expect(select).toHaveValue('custom');
  await command.fill('codex-acp');
  await expect(select).toHaveValue('codex');

  // Empty command keeps Send disabled even with prompt text.
  await prompt.fill('Explain this ticket');
  await expect(send).toBeEnabled();
  await command.fill('   ');
  await expect(select).toHaveValue('custom');
  await expect(send).toBeDisabled();
});

test('shared top ACP selector governs ticket workflow launches only when non-default', async ({
  page,
  dashboard,
}) => {
  const dialog = await openDialog(page, dashboard);

  // Non-default selection forwards { agent, command } to split ticket workflow launch.
  await dialog.getByTestId('claude-acp-agent').selectOption('codex');
  await dialog.getByTestId('claude-action-investigate').click();
  await expect
    .poll(() => bodiesTo(dashboard, '/api/claude/launch'))
    .toEqual([
      {
        key: KEY,
        phase: 'investigate-and-plan',
        agent: 'codex',
        command: 'codex-acp',
      },
    ]);

  // Switching back to default Claude Code omits agent/command overrides on workflow actions.
  await dialog.getByTestId('claude-acp-agent').selectOption('claude');
  await dialog.getByTestId('claude-action-groom').click();
  await expect
    .poll(() => bodiesTo(dashboard, '/api/claude/launch'))
    .toEqual([
      {
        key: KEY,
        phase: 'investigate-and-plan',
        agent: 'codex',
        command: 'codex-acp',
      },
      { key: KEY, phase: 'groom' },
    ]);
});

test('opens a ticket-scoped Chat session via /api/claude/chat/send with Shift+Enter/Enter and persists agent choice', async ({
  page,
  dashboard,
}) => {
  const dialog = await openDialog(page, dashboard);
  const select = dialog.getByTestId('claude-acp-agent');
  const prompt = dialog.getByTestId('claude-acp-prompt');

  await select.selectOption('codex');

  // Shift+Enter inserts a newline; Enter submits and opens #/chat?session=<id>.
  await prompt.fill('Summarize the');
  await prompt.press('Shift+Enter');
  await prompt.pressSequentially('failing job');
  await prompt.press('Enter');

  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${CHAT_SESSION_ID}$`));
  await expect(dialog).toHaveCount(0);

  const sends = bodiesTo(dashboard, '/api/claude/chat/send');
  expect(sends).toHaveLength(1);
  expect(sends[0].ticket).toBe(KEY);
  expect(sends[0].agent).toBe('codex');
  expect(sends[0].command).toBe('codex-acp');
  expect(sends[0].message).toContain(`Ticket: ${KEY}`);
  expect(sends[0].message).toContain(`~/pathwise/.orchestrator/${KEY.toLowerCase()}/`);
  expect(sends[0].message).toContain('Summarize the\nfailing job');

  // Reopening the dialog restores the persisted agent & command from localStorage.
  const reopened = await openDialog(page, dashboard);
  await expect(reopened.getByTestId('claude-acp-agent')).toHaveValue('codex');
  await expect(reopened.getByTestId('claude-acp-command')).toHaveValue('codex-acp');
});

test('preserves draft prompt and agent selection across Prompts -> Back without hidden inputs', async ({
  page,
  dashboard,
}) => {
  const dialog = await openDialog(page, dashboard, {
    [KEY]: claudeEntry('waiting', 'questions', {
      flags: PLANNED,
      questions: [claudeQuestion('q1', 'Which repo owns the fix?')],
    }),
  });

  await dialog.getByTestId('claude-acp-agent').selectOption('opencode');
  await dialog.getByTestId('claude-acp-prompt').fill('Unsent follow-up draft');

  await dialog.getByTestId('claude-prompts-open').click();
  await expect(dialog.getByTestId('claude-prompts-view')).toBeVisible();
  await expect(dialog.getByTestId('claude-acp-bar')).toHaveCount(0);
  await expect(dialog.getByTestId('claude-acp')).toHaveCount(0);
  await expect(dialog.getByTestId('claude-acp-prompt')).toHaveCount(0);

  await dialog.getByTestId('claude-prompts-back').click();
  await expect(dialog.getByTestId('claude-prompts-view')).toHaveCount(0);
  await expect(dialog.getByTestId('claude-acp-agent')).toHaveValue('opencode');
  await expect(dialog.getByTestId('claude-acp-command')).toHaveValue('opencode acp');
  await expect(dialog.getByTestId('claude-acp-prompt')).toHaveValue('Unsent follow-up draft');
});

test('renders ACP error alerts, retains prompt on error, and fits 390px viewport without horizontal overflow', async ({
  page,
  dashboard,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const dialog = await openDialog(page, dashboard);
  const prompt = dialog.getByTestId('claude-acp-prompt');
  const send = dialog.getByTestId('claude-acp-send');

  const errorResponses = [
    {
      status: 502,
      body: { code: 'CLAUDE_FAILED', error: 'CLAUDE FAILED', errors: ['spawn_failed'] },
    },
    {
      status: 400,
      body: { code: 'INVALID_AGENT', error: 'INVALID AGENT', errors: ['invalid_agent_command'] },
    },
  ];
  await page.route(
    (url) => url.pathname === '/api/claude/chat/send',
    async (route) => {
      const next = errorResponses.shift();
      if (!next) {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: next.status,
        contentType: 'application/json',
        body: JSON.stringify(next.body),
      });
    },
  );

  await prompt.fill('Run with missing binary');
  await send.click();

  const error = dialog.getByTestId('claude-acp-error');
  await expect(error).toBeVisible();
  await expect(error).toHaveAttribute('role', 'alert');
  await expect(error).toContainText('Could not start the ACP agent command');
  await expect(prompt).toHaveValue('Run with missing binary');

  await prompt.fill('Run with invalid command');
  await send.click();
  await expect(error).toContainText('Enter a valid ACP command without shell operators.');
  await expect(prompt).toHaveValue('Run with invalid command');

  const body = dialog.locator('.claude-dialog-body');
  expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});
