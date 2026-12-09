import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { build } from 'vite';
import { createAcpClient } from '../backend/acp-client.mjs';
import { createAcpDialog } from '../backend/acp-dialog.mjs';
import { createAcpWorkflow } from '../backend/acp-workflow.mjs';
import { createClaudeChat } from '../backend/claude-chat.mjs';
import { createClaudeLauncher } from '../backend/claude-launcher.mjs';
import { createHttpHandler } from '../backend/http-app.mjs';
import { hasBuiltUi } from '../backend/static.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const MOCK_AGENT = path.join(REPO_ROOT, 'test', 'acp-mock-agent.mjs');

async function startLiveServer() {
  if (!hasBuiltUi()) {
    await build({ configFile: path.join(REPO_ROOT, 'vite.config.js'), logLevel: 'silent' });
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-live-ui-'));
  const stateDir = path.join(tempDir, 'state');
  const promptsDir = path.join(tempDir, 'prompts');
  const tempHome = path.join(tempDir, 'home');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(promptsDir, { recursive: true });
  fs.mkdirSync(path.join(tempHome, 'pathwise'), { recursive: true });

  const settings = {
    getSetupStatus: () => ({ ready: true, revision: 1, errors: [] }),
    getPublicSettings: () => ({
      schemaVersion: 1,
      revision: 1,
      jira: { baseUrl: '' },
      github: { org: '' },
      local: { root: '', services: [] },
      usageAppUrl: '',
    }),
    getSnapshot: () => ({}),
    subscribe: () => () => {},
    bindLifecycle: () => {},
  };
  const manager = { list: () => [], logs: () => '', onUpdate: null };
  const sprint = { id: 1, name: 'Sprint 1', state: 'active' };
  const ticket = {
    key: 'TAP-9001',
    summary: 'Live ACP verification ticket',
    status: 'In Progress',
    statusCategory: 'In Progress',
    priority: 'High',
    issueType: 'Task',
    storyPoints: 3,
    sprints: [sprint],
    sprint,
    updated: '2026-12-07T00:00:00.000Z',
  };

  const claudeSessions = {
    entries: async () => [],
    listSessions: async () => [],
    isHeld: () => false,
    lastActive: async () => new Map(),
    recoverSessionIds: async () => new Map(),
    transcriptFile: async () => null,
    transcriptFiles: async () => [],
    beginTurn: () => () => {},
  };

  const acpClient = createAcpClient();
  const acpWorkflow = createAcpWorkflow({
    acpClient,
    stateDir,
    fallbackCwd: REPO_ROOT,
    home: tempHome,
  });
  const acpDialog = createAcpDialog({
    acpClient,
    home: tempHome,
    fallbackCwd: REPO_ROOT,
  });
  const claudeLauncher = createClaudeLauncher({
    claudeSessions,
    acpWorkflow,
    stateDir,
    promptsDir,
    home: tempHome,
  });
  const claudeChat = createClaudeChat({
    claudeSessions,
    acpClient,
    acpWorkflow,
    acpDialog,
    stateDir,
    home: tempHome,
    launchedName: (id) => claudeLauncher.launchedName?.(id) ?? null,
  });

  const handler = createHttpHandler({
    settings,
    manager,
    integrations: {
      slack: {
        status: async () => ({ connected: false, connecting: false }),
        pending: async () => ({ available: false }),
        threads: async () => ({ available: false, threads: [] }),
        feed: async () => ({ available: false, messages: [] }),
        ticketThreads: async () => ({ available: false, threads: [] }),
      },
      slackWatchStore: { snapshot: () => ({ links: {} }) },
      slackWatcher: {
        isDisabled: () => true,
        stop() {},
        list: () => ({ state: 'disabled', links: {} }),
        refreshSchedule() {},
      },
      claudeSessions,
      acpClient,
      acpWorkflow,
      acpDialog,
      claudeLauncher,
      claudeChat,
      claudePrompts: { list: () => [] },
      claudeArtifacts: { list: () => [] },
      fetchMyTickets: async () => ({
        jiraBase: '',
        tickets: [ticket],
        groupsByCategory: { 'In Progress': [ticket] },
        total: 1,
        includeDone: false,
        activeSprints: [sprint],
        allSprints: [sprint],
      }),
      fetchTicketPrs: async () => ({
        available: true,
        login: 'dev',
        total: 0,
        truncated: false,
        byTicket: {},
      }),
      fetchTicketSpecs: async () => ({ available: true, byTicket: {} }),
      fetchActiveSprintKeys: async () => ({ available: true, keys: ['TAP-9001'] }),
    },
  });

  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      handler.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test('live built UI + real http-app + real ACP workflow, dialog, BotBar, SessionsDrawer, and Chat SSE', async ({
  page,
}) => {
  const live = await startLiveServer();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  const launchBodies = [];
  let reloading = false;
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('requestfailed', (req) => {
    if (
      reloading &&
      ['/api/events', '/api/claude/chat/stream'].includes(new URL(req.url()).pathname) &&
      req.failure()?.errorText === 'net::ERR_ABORTED'
    ) {
      return;
    }
    failedRequests.push(`${req.method()} ${req.url()}: ${req.failure()?.errorText || 'failed'}`);
  });
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/claude/launch') {
      launchBodies.push(req.postDataJSON());
    }
  });

  try {
    await page.goto(`${live.baseUrl}/#/my-tickets`);
    await expect(page.getByTestId('my-tickets-item-TAP-9001')).toBeVisible();

    await page.getByTestId('claude-icon-TAP-9001').click();
    const dialog = page.getByTestId('claude-dialog');
    await expect(dialog).toBeVisible();

    const agentSelect = dialog.getByTestId('claude-acp-agent');
    const commandInput = dialog.getByTestId('claude-acp-command');
    const promptInput = dialog.getByTestId('claude-acp-prompt');
    const sendButton = dialog.getByTestId('claude-acp-send');

    await expect(agentSelect).toHaveValue('claude');
    await expect(commandInput).toHaveValue('claude-agent-acp');

    const quotedMock = JSON.stringify(MOCK_AGENT);
    const customCmd = `node ${quotedMock} --stdio --agent-name=custom-acp --session-id=live-sess-1`;
    await agentSelect.selectOption('custom');
    await commandInput.fill(customCmd);
    await expect(agentSelect).toHaveValue('custom');

    await promptInput.fill('Hello live ACP');
    await sendButton.click();

    const transcript = dialog.getByTestId('claude-acp-transcript');
    const messages = transcript.getByTestId('claude-acp-message');
    const response = dialog.getByTestId('claude-acp-response');
    await expect(transcript).toBeVisible();
    await expect(messages).toHaveCount(2);
    await expect(messages.nth(0)).toHaveAttribute('data-role', 'user');
    await expect(messages.nth(0)).toContainText('Hello live ACP');
    await expect(messages.nth(1)).toHaveAttribute('data-role', 'assistant');
    await expect(messages.nth(1)).toContainText('[custom-acp] Hello live ACP');
    await expect(response).toHaveText('[custom-acp] Hello live ACP');
    await expect(dialog.getByTestId('claude-acp-session')).toContainText(
      'custom · live-ses · end_turn',
    );
    await expect(dialog.getByTestId('claude-acp-error')).toHaveCount(0);

    // Follow-up turn continues the live ACP session (session/resume) and keeps Turn 1 visible.
    await promptInput.fill('Follow up live ACP');
    await sendButton.click();
    await expect(messages).toHaveCount(4);
    await expect(messages.nth(0)).toContainText('Hello live ACP');
    await expect(messages.nth(1)).toContainText('[custom-acp] Hello live ACP');
    await expect(messages.nth(2)).toHaveAttribute('data-role', 'user');
    await expect(messages.nth(2)).toContainText('Follow up live ACP');
    await expect(messages.nth(3)).toHaveAttribute('data-role', 'assistant');
    await expect(response).toHaveText('[custom-acp] Follow up live ACP');
    await expect(dialog.getByTestId('claude-acp-error')).toHaveCount(0);

    // Launch split workflow ACP session via Investigate and plan.
    await dialog.getByTestId('claude-action-investigate').click();
    await expect(dialog.getByTestId('claude-step-acp-investigate')).toContainText('live-ses');
    await expect(dialog.getByTestId('claude-dialog-state')).not.toHaveText('not started');
    expect(launchBodies).toEqual([
      {
        key: 'TAP-9001',
        phase: 'investigate-and-plan',
        agent: 'custom',
        command: customCmd,
      },
    ]);

    // Close dialog, reload to force fresh BotBar poll, and verify BotBar + SessionsDrawer reflect the ACP workflow session.
    await dialog.getByTestId('claude-dialog-close').click();
    await expect(dialog).toHaveCount(0);
    reloading = true;
    await page.reload();
    reloading = false;

    const bot = page.getByTestId('bot-bar-bot-TAP-9001-investigate');
    await expect(bot).toBeVisible();
    await expect(bot).toHaveAttribute('data-agent', 'custom');

    await page.getByTestId('sessions-tab').click();
    const drawer = page.getByTestId('sessions-drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('sessions-agent-TAP-9001:investigate')).toHaveText('Custom');
    await drawer.getByTestId('sessions-close').click();

    // Navigate to #/chat, configure custom ACP agent, send message, and receive SSE response.
    await page.getByTestId('tab-chat').click();
    const chatAgent = page.getByTestId('chat-acp-agent');
    const chatCommand = page.getByTestId('chat-acp-command');
    const chatCmd = `node ${quotedMock} --stdio --agent-name=chat-acp --session-id=chat-sess-1`;
    await chatAgent.selectOption('custom');
    await chatCommand.fill(chatCmd);
    await expect(chatAgent).toHaveValue('custom');

    await page.locator('.chat-field textarea').fill('Hello chat ACP');
    await page.getByTestId('chat-send').click();

    await expect(page).toHaveURL(/#\/chat\?session=chat-sess-1$/);
    await expect(page.getByTestId('chat-acp-badge')).toHaveText('Custom');
    const assistantMsg = page.getByTestId('chat-log').locator('[data-kind="assistant"]');
    await expect(assistantMsg).toContainText('[chat-acp] Hello chat ACP');
    await expect(page.getByTestId('chat-state')).toHaveText('Idle');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(failedRequests).toEqual([]);
  } finally {
    await live.close();
  }
});

test('live built UI + real ACP backend: interactive permissions, slash commands, and inline subagent tree survive turn & reload', async ({
  page,
}) => {
  const live = await startLiveServer();
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  let reloading = false;
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('requestfailed', (req) => {
    if (
      reloading &&
      ['/api/events', '/api/claude/chat/stream'].includes(new URL(req.url()).pathname) &&
      req.failure()?.errorText === 'net::ERR_ABORTED'
    ) {
      return;
    }
    failedRequests.push(`${req.method()} ${req.url()}: ${req.failure()?.errorText || 'failed'}`);
  });

  try {
    await page.goto(`${live.baseUrl}/#/chat`);
    const quotedMock = JSON.stringify(MOCK_AGENT);
    const chatCmd = [
      `node ${quotedMock}`,
      '--stdio',
      '--agent-name=ux-acp',
      '--session-id=chat-ux-live-1',
      '--commands',
      '--permission',
      '--permission-tool=EditConfig',
      '--permission-kind=edit',
      '--permission-path=config.json',
      '--subagent',
    ].join(' ');

    await page.getByTestId('chat-acp-agent').selectOption('custom');
    await page.getByTestId('chat-acp-command').fill(chatCmd);

    const composer = page.getByLabel('Message');
    await composer.fill('Inspect and edit config');
    await page.getByTestId('chat-send').click();

    await expect(page).toHaveURL(/#\/chat\?session=chat-ux-live-1$/);

    // 1. Interactive permission prompt arrives live over SSE and pauses turn until approved.
    const permCard = page.locator('[data-testid^="chat-permission-"]').first();
    await expect(permCard).toBeVisible();
    await expect(permCard).toContainText('EditConfig');
    await expect(permCard).toContainText('config.json');
    await expect(page.getByTestId('chat-disabled-reason')).toHaveText(
      'Waiting for your permission decision…',
    );
    await permCard.getByRole('button', { name: 'Allow once' }).click();
    await expect(page.locator('[data-testid^="chat-permission-"]')).toHaveCount(0);

    // 2. Subagent tree renders nested child tool & subagent text inline, and turn completes with perm=allow-1.
    await expect(page.getByTestId('chat-state')).toHaveText('Idle');
    const assistantMsg = page.getByTestId('chat-log').locator('[data-kind="assistant"]').last();
    await expect(assistantMsg).toContainText('[ux-acp] Inspect and edit config (perm=allow-1)');

    const turnSteps = page.locator('[data-testid^="chat-steps-"]').first();
    await expect(turnSteps).toHaveJSProperty('open', false);
    await turnSteps.locator('> summary').click();
    const subTree = page.getByTestId('chat-subagent-tree-tool-parent-1');
    await expect(subTree).toBeVisible();
    await expect(subTree).toHaveJSProperty('open', false);
    await subTree.locator('> summary').click();
    await expect(subTree).toHaveJSProperty('open', true);
    const doneGroup = subTree.getByTestId('chat-subagent-done-tool-parent-1');
    await expect(doneGroup).toHaveJSProperty('open', false);
    await doneGroup.locator('> summary').click();
    await expect(subTree.getByTestId('chat-tool-tool-child-1')).toBeVisible();
    await expect(subTree).toContainText('Subagent working...');
    const childTree = page.getByTestId('chat-subagent-tree-child-ses-99');
    await childTree.locator('> summary').click();
    await expect(childTree).toContainText('Child session text');

    // Toggle collapse/expand state.
    await subTree.locator('> summary').click();
    await expect(subTree).toHaveJSProperty('open', false);
    await subTree.locator('> summary').click();
    await expect(subTree).toHaveJSProperty('open', true);

    // 3. Reloading restores persisted subagent hierarchy and slash commands.
    reloading = true;
    await page.reload();
    reloading = false;
    const reloadedSteps = page.locator('[data-testid^="chat-steps-"]').first();
    await expect(reloadedSteps).toHaveJSProperty('open', false);
    await reloadedSteps.locator('> summary').click();
    const reloadedSubTree = page.getByTestId('chat-subagent-tree-tool-parent-1');
    await expect(reloadedSubTree).toHaveJSProperty('open', false);
    await reloadedSubTree.locator('> summary').click();
    const reloadedDone = reloadedSubTree.getByTestId('chat-subagent-done-tool-parent-1');
    await expect(reloadedDone).toHaveJSProperty('open', false);
    await reloadedDone.locator('> summary').click();
    await expect(page.getByTestId('chat-tool-tool-child-1')).toBeVisible();

    // 4. Slash-command autocomplete works on the resumed session and submits cleanly.
    await composer.focus();
    await composer.fill('/rev');
    const menu = page.getByTestId('chat-slash-menu');
    await expect(menu).toBeVisible();
    await page.getByTestId('chat-slash-option-review').click();
    await expect(composer).toHaveValue('/review ');
    await composer.pressSequentially('TAP-42');
    await composer.press('Enter');

    // Approve the second turn's permission prompt too.
    const permCard2 = page.locator('[data-testid^="chat-permission-"]').first();
    await expect(permCard2).toBeVisible();
    await permCard2.getByRole('button', { name: 'Allow once' }).click();

    await expect(page.getByTestId('chat-state')).toHaveText('Idle');
    await expect(page.getByTestId('chat-log')).toContainText(
      '[ux-acp] /review TAP-42 (perm=allow-1)',
    );

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(failedRequests).toEqual([]);
  } finally {
    await live.close();
  }
});
