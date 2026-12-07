import { test, expect } from './fixtures.js';
import { claudeEntry, claudeQuestion, ticketBoardData } from './data.js';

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
  await expect(dialog.getByTestId('claude-acp-transcript')).toHaveCount(0);
  await expect(dialog.getByTestId('claude-acp-response')).toHaveCount(0);
  await expect(dialog.getByTestId('claude-acp-error')).toHaveCount(0);
  await expect(dialog.getByTestId('claude-acp-session')).toHaveCount(0);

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

test('supports multi-turn transcript, Enter/Shift+Enter, session continuation, agent switching, New session, and persistence', async ({
  page,
  dashboard,
}) => {
  const dialog = await openDialog(page, dashboard);
  const select = dialog.getByTestId('claude-acp-agent');
  const command = dialog.getByTestId('claude-acp-command');
  const prompt = dialog.getByTestId('claude-acp-prompt');
  const send = dialog.getByTestId('claude-acp-send');

  // Turn 1 via Shift+Enter newline then Enter submit
  await prompt.fill('Summarize the');
  await prompt.press('Shift+Enter');
  await prompt.pressSequentially('failing job');
  await prompt.press('Enter');
  await expect(prompt).toHaveValue('');

  const transcript = dialog.getByTestId('claude-acp-transcript');
  await expect(transcript).toBeVisible();
  await expect(transcript).toHaveAttribute('role', 'log');
  await expect(transcript).toHaveAttribute('aria-label', 'ACP chat transcript');
  await expect(transcript).toHaveAttribute('aria-live', 'polite');

  const messages = transcript.getByTestId('claude-acp-message');
  await expect(messages).toHaveCount(2);
  await expect(messages.nth(0)).toHaveAttribute('data-role', 'user');
  await expect(messages.nth(0)).toContainText('You');
  await expect(messages.nth(0)).toContainText('Summarize the\nfailing job');
  await expect(messages.nth(1)).toHaveAttribute('data-role', 'assistant');
  await expect(messages.nth(1)).toContainText('Claude Code');
  await expect(messages.nth(1)).toContainText('end_turn');
  await expect(dialog.getByTestId('claude-acp-response')).toHaveText(
    'ACP (claude): Summarize the\nfailing job',
  );

  const badge = dialog.getByTestId('claude-acp-session');
  await expect(badge).toContainText('claude · acp-sess · end_turn');
  await expect(dialog.getByTestId('claude-acp-new-session')).toBeVisible();

  // Turn 2: continues the active session and keeps Turn 1 visible in the transcript.
  await prompt.fill('Check edge cases');
  await send.click();
  await expect(prompt).toHaveValue('');
  await expect(messages).toHaveCount(4);
  await expect(messages.nth(0)).toContainText('Summarize the\nfailing job');
  await expect(messages.nth(1)).toContainText('ACP (claude): Summarize the\nfailing job');
  await expect(messages.nth(2)).toHaveAttribute('data-role', 'user');
  await expect(messages.nth(2)).toContainText('Check edge cases');
  await expect(messages.nth(3)).toHaveAttribute('data-role', 'assistant');
  await expect(dialog.getByTestId('claude-acp-response')).toHaveText(
    'ACP (claude): Check edge cases',
  );

  // Switching agent clears active sessionId while preserving prior turns with their agent label.
  await select.selectOption('codex');
  await expect(dialog.getByTestId('claude-acp-session')).toHaveCount(0);
  await expect(dialog.getByTestId('claude-acp-new-session')).toHaveCount(0);
  await expect(messages).toHaveCount(4);
  await expect(messages.nth(1)).toContainText('Claude Code');

  // Turn 3: starts fresh session for Codex without old sessionId.
  await prompt.fill('Inspect via Codex');
  await send.click();
  await expect(messages).toHaveCount(6);
  await expect(messages.nth(5)).toContainText('Codex');
  await expect(dialog.getByTestId('claude-acp-response')).toHaveText(
    'ACP (codex): Inspect via Codex',
  );
  await expect(badge).toContainText('codex · acp-sess · end_turn');

  // New session clears active sessionId and transcript while keeping agent & command.
  await dialog.getByTestId('claude-acp-new-session').click();
  await expect(dialog.getByTestId('claude-acp-session')).toHaveCount(0);
  await expect(transcript).toHaveCount(0);
  await expect(messages).toHaveCount(0);
  await expect(select).toHaveValue('codex');
  await expect(command).toHaveValue('codex-acp');

  expect(bodiesTo(dashboard, '/api/claude/acp/prompt')).toEqual([
    {
      key: KEY,
      prompt: 'Summarize the\nfailing job',
      agent: 'claude',
      command: 'claude-agent-acp',
    },
    {
      key: KEY,
      prompt: 'Check edge cases',
      agent: 'claude',
      command: 'claude-agent-acp',
      sessionId: 'acp-sess-1',
    },
    {
      key: KEY,
      prompt: 'Inspect via Codex',
      agent: 'codex',
      command: 'codex-acp',
    },
  ]);

  // Reopening the dialog restores the persisted agent & command from localStorage.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  const reopened = await openDialog(page, dashboard);
  await expect(reopened.getByTestId('claude-acp-agent')).toHaveValue('codex');
  await expect(reopened.getByTestId('claude-acp-command')).toHaveValue('codex-acp');
});

test('preserves multi-turn transcript, draft prompt, and session across Prompts -> Back without hidden inputs', async ({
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
  await dialog.getByTestId('claude-acp-prompt').fill('Turn 1 question');
  await dialog.getByTestId('claude-acp-send').click();
  await expect(dialog.getByTestId('claude-acp-response')).toHaveText(
    'ACP (opencode): Turn 1 question',
  );

  await dialog.getByTestId('claude-acp-prompt').fill('Turn 2 question');
  await dialog.getByTestId('claude-acp-send').click();
  await expect(dialog.getByTestId('claude-acp-response')).toHaveText(
    'ACP (opencode): Turn 2 question',
  );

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
  await expect(dialog.getByTestId('claude-acp-session')).toContainText('opencode · acp-sess');
  const messages = dialog.getByTestId('claude-acp-message');
  await expect(messages).toHaveCount(4);
  await expect(messages.nth(0)).toContainText('Turn 1 question');
  await expect(messages.nth(1)).toContainText('ACP (opencode): Turn 1 question');
  await expect(messages.nth(2)).toContainText('Turn 2 question');
  await expect(dialog.getByTestId('claude-acp-response')).toHaveText(
    'ACP (opencode): Turn 2 question',
  );
});

test('cancel retains draft prompt, focuses Send, calls /api/claude/acp/cancel, and ignores benign no_turn', async ({
  page,
  dashboard,
}) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => url.pathname === '/api/claude/acp/prompt',
    async (route) => {
      await gate;
      await route.fallback().catch(() => {});
    },
  );
  try {
    const dialog = await openDialog(page, dashboard);
    const prompt = dialog.getByTestId('claude-acp-prompt');
    const send = dialog.getByTestId('claude-acp-send');
    await prompt.fill('Long running prompt');
    await send.click();

    await expect(dialog.getByTestId('claude-acp-pending')).toContainText('Waiting for Claude Code');
    await expect(dialog.getByTestId('claude-acp-message')).toHaveCount(0);

    const cancel = dialog.getByTestId('claude-acp-cancel');
    await expect(cancel).toBeVisible();
    await expect(send).toBeDisabled();
    await expect(cancel).toBeFocused();

    // Even if backend reports benign no_turn, Cancel finishes cleanly with no error alert and retains prompt.
    dashboard.data.claude.acp.cancelResponse = {
      status: 409,
      json: { code: 'CLAUDE_REFUSED', error: 'CLAUDE REFUSED', errors: ['no_turn'] },
    };
    await cancel.click();

    await expect(cancel).toHaveCount(0);
    await expect(dialog.getByTestId('claude-acp-pending')).toHaveCount(0);
    await expect(prompt).toHaveValue('Long running prompt');
    await expect(send).toBeEnabled();
    await expect(send).toBeFocused();
    await expect(dialog.getByTestId('claude-acp-error')).toHaveCount(0);
    expect(bodiesTo(dashboard, '/api/claude/acp/cancel')).toEqual([{ key: KEY }]);
  } finally {
    release();
  }
});

test('renders ACP error alerts, retains prompt on error, and fits 390px viewport without horizontal overflow', async ({
  page,
  dashboard,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const dialog = await openDialog(page, dashboard);
  const prompt = dialog.getByTestId('claude-acp-prompt');
  const send = dialog.getByTestId('claude-acp-send');

  dashboard.data.claude.acp.responses.push({
    status: 502,
    json: { code: 'CLAUDE_FAILED', error: 'CLAUDE FAILED', errors: ['spawn_failed'] },
  });
  await prompt.fill('Run with missing binary');
  await send.click();

  const error = dialog.getByTestId('claude-acp-error');
  await expect(error).toBeVisible();
  await expect(error).toHaveAttribute('role', 'alert');
  await expect(error).toContainText('Could not start the ACP agent command');
  await expect(prompt).toHaveValue('Run with missing binary');
  await expect(dialog.getByTestId('claude-acp-message')).toHaveCount(0);

  dashboard.data.claude.acp.responses.push({
    status: 400,
    json: { code: 'INVALID_AGENT', error: 'INVALID AGENT', errors: ['invalid_agent_command'] },
  });
  await prompt.fill('Run with invalid command');
  await send.click();
  await expect(error).toContainText('Enter a valid ACP command without shell operators.');
  await expect(prompt).toHaveValue('Run with invalid command');

  const body = dialog.locator('.claude-dialog-body');
  expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});
