import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createAcpClient } from '../backend/acp-client.mjs';
import { createAcpWorkflow } from '../backend/acp-workflow.mjs';
import { createClaudeLauncher } from '../backend/claude-launcher.mjs';
import { createClaudeChat } from '../backend/claude-chat.mjs';
import {
  E2E,
  GROOM,
  IMPLEMENT,
  INVESTIGATE,
  REVIEW,
  SPEC_REVIEW,
  deriveEntry,
  readLaunch,
  resolveSession,
} from '../backend/claude-ticket-state.mjs';
import { createHttpHandler } from '../backend/http-app.mjs';
import { defaultHarness } from '../backend/harness/index.mjs';

const MOCK_AGENT = fileURLToPath(new URL('./acp-mock-agent.mjs', import.meta.url));

function makeEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-workflow-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const pathwise = path.join(home, 'pathwise');
  const stateDir = path.join(root, 'claude');
  const promptsDir = path.join(root, 'prompts');
  fs.mkdirSync(pathwise, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, home, pathwise, stateDir, promptsDir };
}

function makeStubSessions({ entriesAnswer = [] } = {}) {
  return {
    entries: async () => entriesAnswer,
    isHeld: () => false,
    lastActive: async () => new Map(),
    recoverSessionIds: async () => new Map(),
    transcriptFile: async () => null,
    launch: async () => {
      throw new Error('legacy launch should not run');
    },
    resume: async () => {
      throw new Error('legacy resume should not run');
    },
    stop: async () => {
      throw new Error('legacy stop should not run');
    },
  };
}

test('split per-phase ACP workflow: investigate -> answer -> approve -> implement -> side actions & inherited agent', async (t) => {
  const { home, pathwise, stateDir, promptsDir } = makeEnv(t);
  const acpClient = createAcpClient();
  const acpWorkflow = createAcpWorkflow({ acpClient, stateDir, home });
  t.after(() => acpWorkflow.close());

  const launcher = createClaudeLauncher({
    claudeSessions: makeStubSessions({ entriesAnswer: null }),
    acpWorkflow,
    stateDir,
    home,
    promptsDir,
    browsers: {
      list: async () => [{ id: 'b-0a1b2c3d', status: 'running', port: 9301 }],
      stop: async () => {},
    },
    log: () => {},
  });

  const agent1Cmd = `${process.execPath} ${MOCK_AGENT} --stdio --agent-name=agent-one --session-id=ses_inv_1`;
  const launched = await launcher.launch({
    key: 'TAP-700',
    phase: INVESTIGATE,
    agent: 'custom',
    command: agent1Cmd,
  });
  assert.equal(launched.ok, true);
  assert.equal(launched.ticket.acpSessions.investigate.sessionId, 'ses_inv_1');
  assert.equal(launched.ticket.acp.investigate.command, agent1Cmd);
  assert.equal(launched.ticket.goTo.investigate, null);

  // Wait for background investigate turn to finish and persist acpState = 'done'
  const waitUntil = async (fn) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('timed out waiting for workflow state');
  };

  const launchFile = path.join(stateDir, 'TAP-700', 'launch.json');
  await waitUntil(
    () => JSON.parse(fs.readFileSync(launchFile, 'utf8'))[INVESTIGATE].acpState === 'done',
  );

  // Seed status.json as planned with an unanswered question and plan file
  const statusFile = path.join(stateDir, 'TAP-700', 'status.json');
  const statusObj = {
    [INVESTIGATE]: true,
    [IMPLEMENT]: false,
    done: true,
    approved: false,
    questions: [{ id: 'q1', question: 'Which DB?', answer: null }],
  };
  fs.writeFileSync(statusFile, `${JSON.stringify(statusObj, null, 2)}\n`);
  const planFile = path.join(pathwise, '.orchestrator', 'tap-700', '02-plan.md');
  fs.mkdirSync(path.dirname(planFile), { recursive: true });
  fs.writeFileSync(planFile, '# Plan\n');

  // Answer inherits stored acpAgent/acpCommand from launch.json when omitted
  const answered = await launcher.answer({ key: 'TAP-700', answers: { q1: 'Postgres' } });
  assert.equal(answered.ok, true);
  assert.equal(answered.send.status, 'sent');

  await waitUntil(
    () => JSON.parse(fs.readFileSync(launchFile, 'utf8'))[INVESTIGATE].acpState === 'done',
  );

  // Mark plan done again for approval
  fs.writeFileSync(
    statusFile,
    `${JSON.stringify({ ...statusObj, done: true, questions: [{ id: 'q1', question: 'Which DB?', answer: 'Postgres' }] }, null, 2)}\n`,
  );

  const approved = await launcher.approve({ key: 'TAP-700' });
  assert.equal(approved.ok, true);
  assert.equal(approved.send.status, 'sent');
  await waitUntil(
    () => JSON.parse(fs.readFileSync(launchFile, 'utf8'))[INVESTIGATE].acpState === 'done',
  );

  // Mark done + approved, then launch implement phase in a SEPARATE ACP session with another agent
  fs.writeFileSync(
    statusFile,
    `${JSON.stringify({ ...statusObj, done: true, approved: true, questions: [{ id: 'q1', question: 'Which DB?', answer: 'Postgres' }] }, null, 2)}\n`,
  );
  const agent2Cmd = `${process.execPath} ${MOCK_AGENT} --stdio --agent-name=agent-two --session-id=ses_imp_2`;
  const impl = await launcher.launch({
    key: 'TAP-700',
    phase: IMPLEMENT,
    agent: 'custom',
    command: agent2Cmd,
  });
  assert.equal(impl.ok, true);
  assert.equal(impl.ticket.acpSessions.investigate.sessionId, 'ses_inv_1');
  assert.equal(impl.ticket.acpSessions.implement.sessionId, 'ses_imp_2');
  assert.notEqual(
    impl.ticket.acpSessions.investigate.sessionId,
    impl.ticket.acpSessions.implement.sessionId,
  );

  // Side actions (groom, e2e, review) split cleanly into their own sessions
  await launcher.launch({
    key: 'TAP-700',
    phase: GROOM,
    agent: 'custom',
    command: `${process.execPath} ${MOCK_AGENT} --stdio --session-id=ses_groom_3`,
  });
  await launcher.launch({
    key: 'TAP-700',
    phase: E2E,
    browserId: 'b-0a1b2c3d',
    agent: 'custom',
    command: `${process.execPath} ${MOCK_AGENT} --stdio --session-id=ses_e2e_4`,
  });
  await launcher.launch({
    key: 'TAP-700',
    phase: REVIEW,
    agent: 'custom',
    command: `${process.execPath} ${MOCK_AGENT} --stdio --session-id=ses_rev_5`,
  });

  const listed = await launcher.list();
  assert.equal(listed.listing, 'ok');
  assert.equal(listed.tickets['TAP-700'].acpSessions.groom.sessionId, 'ses_groom_3');
  assert.equal(listed.tickets['TAP-700'].acpSessions.e2e.sessionId, 'ses_e2e_4');
  assert.equal(listed.tickets['TAP-700'].acpSessions.review.sessionId, 'ses_rev_5');
});

test('fail-closed spec-review permissionFilter allows safe tools/paths and denies dangerous tools/paths', async (t) => {
  const { home, pathwise, stateDir } = makeEnv(t);
  const limits = defaultHarness().limits.specReview({ launchDirectory: pathwise });
  const logs = [];
  const acpClient = createAcpClient({ log: (l) => logs.push(l) });
  const acpWorkflow = createAcpWorkflow({ acpClient, stateDir, home });
  t.after(() => acpWorkflow.close());

  const checkPerm = async (tool, kind, filePath) => {
    const sigLog = path.join(stateDir, `perm-${Date.now()}-${Math.random()}.jsonl`);
    const cmd = [
      process.execPath,
      MOCK_AGENT,
      '--stdio',
      `--signal-log=${sigLog}`,
      `--permission-tool=${tool}`,
      ...(kind ? [`--permission-kind=${kind}`] : []),
      ...(filePath ? [`--permission-path=${filePath}`] : []),
    ].join(' ');
    const res = await acpWorkflow.launch({
      key: 'TAP-701',
      phase: SPEC_REVIEW,
      name: 'TAP-701-spec-review',
      prompt: 'review spec',
      cwd: pathwise,
      agent: 'custom',
      command: cmd,
      limits,
    });
    assert.equal(res.status, 'delivered');
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (fs.existsSync(sigLog) && fs.readFileSync(sigLog, 'utf8').includes('permission_reply')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const events = fs
      .readFileSync(sigLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    return events.find((e) => e.type === 'permission_reply').reply.result.outcome.optionId;
  };

  // Allowed: Read inside workspace, Skill, read-only MCP, explicit review/slack confirm MCP
  assert.equal(await checkPerm('Read', 'read', path.join(pathwise, 'src', 'index.js')), 'allow-1');
  assert.equal(await checkPerm('Skill', 'other', ''), 'allow-1');
  assert.equal(await checkPerm('mcp__toolkit-mcp__github_get_pr', 'other', ''), 'allow-1');
  assert.equal(
    await checkPerm('mcp__toolkit-mcp__github_submit_pr_review', 'other', ''),
    'allow-1',
  );
  assert.equal(await checkPerm('mcp__toolkit-mcp__slack_confirm_write', 'other', ''), 'allow-1');

  // Denied (fail-closed): Bash, Edit, Read without path, Read ~/.ssh (literal ~ and expanded), Read //ezat, Read .env, non-Read with kind:'read', disallowed MCP, unknown MCP
  assert.equal(await checkPerm('Bash', 'execute', ''), 'reject-1');
  assert.equal(await checkPerm('Bash', 'read', path.join(pathwise, 'src', 'index.js')), 'reject-1');
  assert.equal(await checkPerm('Edit', 'read', path.join(pathwise, 'src', 'index.js')), 'reject-1');
  assert.equal(
    await checkPerm('Write', 'read', path.join(pathwise, 'src', 'index.js')),
    'reject-1',
  );
  assert.equal(await checkPerm('Grep', 'read', path.join(pathwise, 'src', 'index.js')), 'reject-1');
  assert.equal(await checkPerm('Edit', 'edit', path.join(pathwise, 'src', 'index.js')), 'reject-1');
  assert.equal(await checkPerm('Read', 'read', ''), 'reject-1');
  assert.equal(await checkPerm('Read', 'read', '~/.ssh/id_rsa'), 'reject-1');
  assert.equal(await checkPerm('Read', 'read', path.join(home, '.ssh', 'id_rsa')), 'reject-1');
  assert.equal(await checkPerm('Read', 'read', '/ezat/dev-dashboard/secret.js'), 'reject-1');
  assert.equal(await checkPerm('Read', 'read', path.join(pathwise, '.env.local')), 'reject-1');
  assert.equal(await checkPerm('mcp__toolkit-mcp__github_merge_pr', 'other', ''), 'reject-1');
  assert.equal(await checkPerm('mcp__toolkit-mcp__unknown_mutate', 'other', ''), 'reject-1');
});

test('bundled claude-agent-acp receives --add-dir for {STATUS_FILE} and --strict-mcp-config for spec-review', async (t) => {
  const { home, pathwise, stateDir } = makeEnv(t);
  const seen = [];
  const fakeAcpClient = {
    async start(opts) {
      seen.push(opts);
      return {
        sessionId: `ses_${seen.length}`,
        pid: 123,
        cancel: () => {},
        done: Promise.resolve({
          sessionId: `ses_${seen.length}`,
          text: 'ok',
          truncated: false,
          stopReason: 'end_turn',
          denials: [],
          cancelled: false,
        }),
      };
    },
  };
  const acpWorkflow = createAcpWorkflow({ acpClient: fakeAcpClient, stateDir, home });
  const limits = defaultHarness().limits.specReview({ launchDirectory: pathwise });

  await acpWorkflow.launch({
    key: 'TAP-702',
    phase: INVESTIGATE,
    name: 'TAP-702-investigate-and-plan',
    prompt: 'plan',
    cwd: pathwise,
    allowedWritePaths: [path.join(stateDir, 'TAP-702', 'status.json')],
    addDir: stateDir,
  });
  assert.ok(seen[0].args.includes('--add-dir'));
  assert.ok(seen[0].args.includes(stateDir));
  assert.deepEqual(seen[0].additionalDirectories, [stateDir]);

  await acpWorkflow.launch({
    key: 'TAP-702',
    phase: SPEC_REVIEW,
    name: 'TAP-702-spec-review',
    prompt: 'spec review',
    cwd: pathwise,
    limits,
  });
  assert.ok(seen[1].args.includes('--strict-mcp-config'));
  assert.ok(seen[1].args.includes('--mcp-config'));
  assert.ok(seen[1].args.includes(limits.mcpConfig));
  assert.equal(seen[1].sessionMeta?.claudeCode?.options?.strictMcpConfig, true);
  assert.equal(
    seen[1].sessionMeta?.claudeCode?.options?.extraArgs?.['mcp-config'],
    limits.mcpConfig,
  );
});

test('restart reconciliation and stale onFinish guard prevent stuck working state or relaunch clobber', async (t) => {
  const { home, stateDir, promptsDir } = makeEnv(t);
  const ticketDir = path.join(stateDir, 'TAP-703');
  fs.mkdirSync(ticketDir, { recursive: true });

  // Pre-restart launch.json had acpState: 'working', but new acpWorkflow has empty in-memory runs
  const preRestartLaunch = {
    [INVESTIGATE]: {
      name: 'TAP-703-investigate-and-plan',
      launchedAt: 1_000,
      id: 'ses_old_',
      harness: 'claude-code',
      acpSessionId: 'ses_old_1234',
      acpAgent: 'claude',
      acpLabel: 'Claude Code',
      acpCommand: 'claude-agent-acp',
      acpState: 'working',
    },
  };
  fs.writeFileSync(path.join(ticketDir, 'launch.json'), JSON.stringify(preRestartLaunch));

  const freshWorkflow = createAcpWorkflow({
    acpClient: createAcpClient(),
    stateDir,
    home,
  });
  const launcher = createClaudeLauncher({
    claudeSessions: makeStubSessions({ entriesAnswer: null }),
    acpWorkflow: freshWorkflow,
    stateDir,
    home,
    promptsDir,
    log: () => {},
  });

  // Reconciled listing sees ses_old_1234 as finished (not stuck working!), enabling Continue
  const listed = await launcher.list();
  assert.equal(listed.tickets['TAP-703'].state, 'failed');
  assert.equal(listed.tickets['TAP-703'].blocks.continue, null);

  // Verify claude-ticket-state directly for failed/stopped precedence & non-ACP byte compatibility
  const nonAcpEntry = deriveEntry({
    status: {},
    launch: {
      [INVESTIGATE]: { name: 'TAP-1-investigate-and-plan', launchedAt: 100, id: 'ab12cd34' },
    },
    entries: [],
    now: 200_000,
    planPresent: false,
  });
  assert.equal('acpSessions' in nonAcpEntry, false);
  assert.equal('acp' in nonAcpEntry, false);

  const parsedLaunch = readLaunch(preRestartLaunch);
  assert.equal(parsedLaunch[0].acpSessionId, 'ses_old_1234');
  assert.ok(resolveSession(freshWorkflow.entries(), parsedLaunch[0]));

  // Stale onFinish race guard: delayed finish for an older relaunch does NOT overwrite newer launch
  let resolveFirstDone;
  let callCount = 0;
  const raceClient = {
    async start() {
      callCount += 1;
      const n = callCount;
      return {
        sessionId: `ses_race_${n}`,
        pid: 100 + n,
        cancel: () => {},
        done:
          n === 1
            ? new Promise((r) => {
                resolveFirstDone = r;
              })
            : new Promise(() => {}),
      };
    },
  };
  let tick = 5_000;
  const raceWorkflow = createAcpWorkflow({
    acpClient: raceClient,
    stateDir,
    home,
    now: () => (tick += 100),
  });
  const raceLauncher = createClaudeLauncher({
    claudeSessions: makeStubSessions({ entriesAnswer: null }),
    acpWorkflow: raceWorkflow,
    stateDir,
    home,
    promptsDir,
    now: () => (tick += 100),
    log: () => {},
  });

  await raceLauncher.launch({ key: 'TAP-704', phase: INVESTIGATE });
  // Simulate first run finishing right after a relaunch replaced launch.json with ses_race_2
  const t704Launch = path.join(stateDir, 'TAP-704', 'launch.json');
  const current = JSON.parse(fs.readFileSync(t704Launch, 'utf8'));
  fs.writeFileSync(
    t704Launch,
    JSON.stringify({
      ...current,
      [INVESTIGATE]: {
        ...current[INVESTIGATE],
        acpSessionId: 'ses_race_2',
        launchedAt: 99_999,
        acpState: 'working',
      },
    }),
  );
  resolveFirstDone({
    sessionId: 'ses_race_1',
    text: 'done',
    truncated: false,
    stopReason: 'end_turn',
    denials: [],
    cancelled: false,
  });
  await new Promise((r) => setTimeout(r, 30));
  const afterRace = JSON.parse(fs.readFileSync(t704Launch, 'utf8'));
  assert.equal(afterRace[INVESTIGATE].acpSessionId, 'ses_race_2');
  assert.equal(afterRace[INVESTIGATE].acpState, 'working');
});

test('HTTP routes wire acpWorkflow across launch/stop and ticket session opening in #/chat', async (t) => {
  const { home, stateDir } = makeEnv(t);
  const acpClient = createAcpClient();
  const acpWorkflow = createAcpWorkflow({ acpClient, stateDir, home });
  const stubSessions = makeStubSessions({ entriesAnswer: [] });
  let chatRef = null;
  const launcher = createClaudeLauncher({
    claudeSessions: stubSessions,
    acpWorkflow,
    isExternalHeld: (id) => chatRef?.isHeld(id) ?? false,
    stateDir,
    home,
    log: () => {},
  });
  const chat = createClaudeChat({
    claudeSessions: stubSessions,
    acpClient,
    acpWorkflow,
    stateDir,
    home,
    log: () => {},
  });
  chatRef = chat;
  const handler = createHttpHandler({
    settings: {
      getSetupStatus: () => ({ ready: true }),
      getPublicSettings: () => ({ jira: { baseUrl: '' } }),
      getSnapshot: () => ({}),
    },
    manager: { list: () => [], logs: () => '', onUpdate: null },
    integrations: {
      slack: {},
      slackWatcher: { isDisabled: () => true, stop() {}, list: () => ({}), refreshSchedule() {} },
      claudeSessions: stubSessions,
      claudeLauncher: launcher,
      claudeChat: chat,
      acpClient,
      acpWorkflow,
    },
  });
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    handler.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) =>
    fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  // Launch hanging ticket session via HTTP route with custom ACP command
  const hangCmd = `${process.execPath} ${MOCK_AGENT} --stdio --hang --session-id=ses_http_wf_1`;
  const l = await post('/api/claude/launch', {
    key: 'TAP-705',
    phase: INVESTIGATE,
    agent: 'custom',
    command: hangCmd,
  });
  assert.equal(l.status, 200);
  assert.equal(l.body.ticket.acpSessions.investigate.sessionId, 'ses_http_wf_1');

  // Opening a busy ticket workflow session in #/chat returns 409 session_running
  const busyChat = await post('/api/claude/chat/send', {
    message: 'hello',
    session: 'ses_http_wf_1',
  });
  assert.equal(busyChat.status, 409);
  assert.deepEqual(busyChat.body.errors, ['session_running']);

  // Stop the live ACP workflow session via /api/claude/stop
  const stopped = await post('/api/claude/stop', { session: 'ses_http_wf_1' });
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.body, { ok: true });

  // Wait for turn to settle then continue the ticket session in #/chat over ACP (--hang so chat holds lock)
  await new Promise((r) => setTimeout(r, 50));
  const okChat = await post('/api/claude/chat/send', {
    message: 'follow up in chat',
    session: 'ses_http_wf_1',
    agent: 'custom',
    command: `${process.execPath} ${MOCK_AGENT} --stdio --hang --agent-name=wf-chat --session-id=ses_http_wf_1`,
  });
  assert.equal(okChat.status, 200);
  assert.equal(okChat.body.session, 'ses_http_wf_1');
  assert.equal(chat.isHeld('ses_http_wf_1'), true);

  // While #/chat holds the ticket session, launcher approve must be refused (single-writer lock)
  const lockedOut = await post('/api/claude/approve', { key: 'TAP-705' });
  assert.equal(lockedOut.status, 409);
  assert.equal(lockedOut.body.code, 'CLAUDE_REFUSED');
  assert.deepEqual(lockedOut.body.errors, ['session_running']);

  await post('/api/claude/chat/stop', { session: 'ses_http_wf_1' });
});

test('live ACP workflow runs stream delta/item/state events to #/chat and support chat stop + Claude resume goTo', async (t) => {
  const { home, stateDir, promptsDir } = makeEnv(t);
  const claudeUuid = '11111111-2222-4333-8444-555555555555';
  let callbacks = null;
  let resolveDone;
  let cancelCalled = false;
  const fakeAcpClient = {
    async start(opts) {
      callbacks = opts;
      opts.onSession?.(claudeUuid);
      const done = new Promise((r) => {
        resolveDone = r;
      });
      return {
        sessionId: claudeUuid,
        pid: 4242,
        cancel() {
          cancelCalled = true;
          resolveDone({
            sessionId: claudeUuid,
            text: '',
            truncated: false,
            stopReason: 'cancelled',
            denials: [],
            cancelled: true,
          });
        },
        done,
      };
    },
  };

  const acpWorkflow = createAcpWorkflow({ acpClient: fakeAcpClient, stateDir, home });
  const stubSessions = makeStubSessions({ entriesAnswer: [] });
  const launcher = createClaudeLauncher({
    claudeSessions: stubSessions,
    acpWorkflow,
    stateDir,
    home,
    promptsDir,
    log: () => {},
  });
  const chat = createClaudeChat({
    claudeSessions: stubSessions,
    acpClient: fakeAcpClient,
    acpWorkflow,
    stateDir,
    home,
    log: () => {},
  });

  const launched = await launcher.launch({ key: 'TAP-706', phase: INVESTIGATE });
  assert.equal(launched.ticket.acpSessions.investigate.sessionId, claudeUuid);
  assert.deepEqual(launched.ticket.goTo.investigate, {
    kind: 'resume',
    command: `cd ~/pathwise && claude --resume ${claudeUuid}`,
  });

  const received = [];
  const handle = await chat.open({
    session: claudeUuid,
    sink: {
      send(event, payload) {
        received.push({ event, payload });
        return true;
      },
    },
  });
  t.after(() => handle.close());

  const hello = received.find((e) => e.event === 'hello')?.payload;
  assert.ok(hello);
  assert.equal(hello.state, 'working');
  assert.equal(hello.live, true);
  assert.deepEqual(hello.goTo, {
    kind: 'resume',
    command: `cd ~/pathwise && claude --resume ${claudeUuid}`,
  });
  assert.equal(hello.items.length, 1);
  assert.equal(hello.items[0].kind, 'user');

  // Stream live delta and tool call events without refreshing
  callbacks.onText('Investigating TAP-706...');
  callbacks.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'tool_live_1',
    title: 'Read',
    rawInput: { path: 'README.md' },
  });
  callbacks.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tool_live_1',
    status: 'completed',
    rawOutput: 'ok',
  });

  assert.ok(
    received.some((e) => e.event === 'delta' && e.payload.text === 'Investigating TAP-706...'),
  );
  assert.ok(
    received.some(
      (e) =>
        e.event === 'item' &&
        e.payload.item.kind === 'tool' &&
        e.payload.item.id === 'tool_live_1' &&
        e.payload.item.result?.text === 'ok',
    ),
  );

  // Stop live workflow turn directly from #/chat
  const stopRes = await chat.stop({ session: claudeUuid });
  assert.deepEqual(stopRes, { ok: true });
  assert.equal(cancelCalled, true);

  await new Promise((r) => setTimeout(r, 20));
  const idleState = received.find((e) => e.event === 'state' && e.payload.state === 'idle');
  assert.ok(idleState);
  assert.equal(idleState.payload.turn.outcome, 'stopped');
});

test('acpWorkflow preserves unattended allow by default and streams commands + subagent hierarchy', async (t) => {
  const { home, stateDir, promptsDir } = makeEnv(t);
  let callbacks = null;
  let capturedOpts = null;
  let resolveDone;
  const fakeAcpClient = {
    async start(opts) {
      capturedOpts = opts;
      callbacks = opts;
      opts.onSession?.('ses_wf_sub_1');
      const done = new Promise((r) => {
        resolveDone = r;
      });
      return {
        sessionId: 'ses_wf_sub_1',
        pid: 4343,
        cancel: () => {},
        done,
      };
    },
  };

  const acpWorkflow = createAcpWorkflow({ acpClient: fakeAcpClient, stateDir, home });
  const stubSessions = makeStubSessions({ entriesAnswer: [] });
  const launcher = createClaudeLauncher({
    claudeSessions: stubSessions,
    acpWorkflow,
    stateDir,
    home,
    promptsDir,
    log: () => {},
  });
  const chat = createClaudeChat({
    claudeSessions: stubSessions,
    acpClient: fakeAcpClient,
    acpWorkflow,
    stateDir,
    home,
    log: () => {},
  });

  await launcher.launch({ key: 'TAP-707', phase: INVESTIGATE });
  assert.equal(capturedOpts.permissionMode, 'allow');

  callbacks.onCommands([{ name: 'review', description: 'Review PR', inputHint: '<pr>' }]);
  callbacks.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'tool_parent',
    title: 'Agent',
    rawInput: { task: 'check' },
  });
  callbacks.onUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'partial sub text' },
    _meta: { claudeCode: { parentToolUseId: 'tool_parent' } },
  });

  const liveRun = acpWorkflow.getLiveRun('ses_wf_sub_1');
  assert.deepEqual(liveRun.commands, [
    { name: 'review', description: 'Review PR', inputHint: '<pr>' },
  ]);
  assert.deepEqual(liveRun.pendingSubagentText, { tool_parent: 'partial sub text' });

  // Reconnect replay delivers commands in hello and pendingSubagentText as delta { text, parentId }
  const received = [];
  const handle = await chat.open({
    session: 'ses_wf_sub_1',
    sink: {
      send(event, payload) {
        received.push({ event, payload });
        return true;
      },
    },
  });
  t.after(() => handle.close());

  const hello = received.find((e) => e.event === 'hello').payload;
  assert.deepEqual(hello.commands, [
    { name: 'review', description: 'Review PR', inputHint: '<pr>' },
  ]);
  assert.ok(
    received.some(
      (e) =>
        e.event === 'delta' &&
        e.payload.text === 'partial sub text' &&
        e.payload.parentId === 'tool_parent',
    ),
  );

  // Explicit subagent_spawned / subagent_state_update and finishing flushes remaining subagent text
  callbacks.onUpdate({
    sessionUpdate: 'subagent_spawned',
    subagentSessionId: 'sub_ses_1',
    name: 'Reviewer',
    task: 'Audit',
    _meta: { claudeCode: { parentToolUseId: 'tool_parent' } },
  });
  callbacks.onUpdate({
    sessionUpdate: 'subagent_state_update',
    subagentSessionId: 'sub_ses_1',
    state: 'completed',
  });
  resolveDone({
    sessionId: 'ses_wf_sub_1',
    text: 'done',
    truncated: false,
    stopReason: 'end_turn',
    denials: [],
    cancelled: false,
  });
  await new Promise((r) => setTimeout(r, 20));

  const runHistory = acpWorkflow.getRunHistory('ses_wf_sub_1');
  assert.deepEqual(runHistory.commands, [
    { name: 'review', description: 'Review PR', inputHint: '<pr>' },
  ]);
  assert.ok(
    runHistory.items.some(
      (it) =>
        it.kind === 'assistant' && it.text === 'partial sub text' && it.parentId === 'tool_parent',
    ),
  );
  assert.ok(
    runHistory.items.some(
      (it) =>
        it.kind === 'subagent' &&
        it.id === 'sub_ses_1' &&
        it.status === 'completed' &&
        it.parentId === 'tool_parent',
    ),
  );
});

test('claude-launcher self-heals stale stopped/failed ACP launch.json when transcript progressed after acpFinishedAt', async (t) => {
  const { home, stateDir, promptsDir } = makeEnv(t);
  const finishedAt = 1_700_000_000_000;

  // TAP-801: groom stopped at finishedAt, transcript updated 60s later -> should self-heal to done
  const dirHealed = path.join(stateDir, 'TAP-801');
  fs.mkdirSync(dirHealed, { recursive: true });
  fs.writeFileSync(
    path.join(dirHealed, 'launch.json'),
    JSON.stringify({
      groom: {
        name: 'TAP-801-groom',
        launchedAt: finishedAt - 30_000,
        id: 'ses_heal',
        acpSessionId: 'ses_heal_1111',
        acpAgent: 'claude',
        acpLabel: 'Claude Code',
        acpCommand: 'claude-agent-acp',
        acpState: 'stopped',
        acpStopReason: 'cancelled',
        acpFinishedAt: finishedAt,
      },
    }),
  );

  // TAP-802: groom stopped at finishedAt, transcript mtime only 1s later (within 5s grace) -> stays failed
  const dirGrace = path.join(stateDir, 'TAP-802');
  fs.mkdirSync(dirGrace, { recursive: true });
  fs.writeFileSync(
    path.join(dirGrace, 'launch.json'),
    JSON.stringify({
      groom: {
        name: 'TAP-802-groom',
        launchedAt: finishedAt - 30_000,
        id: 'ses_grac',
        acpSessionId: 'ses_grace_2222',
        acpAgent: 'claude',
        acpLabel: 'Claude Code',
        acpCommand: 'claude-agent-acp',
        acpState: 'stopped',
        acpStopReason: 'cancelled',
        acpFinishedAt: finishedAt,
      },
    }),
  );

  const acpWorkflow = createAcpWorkflow({ acpClient: createAcpClient(), stateDir, home });
  const stubSessions = {
    ...makeStubSessions({ entriesAnswer: [] }),
    lastActive: async () =>
      new Map([
        ['ses_heal_1111', finishedAt + 60_000],
        ['ses_grace_2222', finishedAt + 1_000],
      ]),
  };
  const launcher = createClaudeLauncher({
    claudeSessions: stubSessions,
    acpWorkflow,
    stateDir,
    home,
    promptsDir,
    log: () => {},
  });

  const listed = await launcher.list();
  assert.equal(listed.tickets['TAP-801'].groom.state, 'done');
  assert.equal(listed.tickets['TAP-802'].groom.state, 'failed');

  const healedDisk = JSON.parse(fs.readFileSync(path.join(dirHealed, 'launch.json'), 'utf8'));
  assert.equal(healedDisk.groom.acpState, 'done');
  assert.equal(healedDisk.groom.acpStopReason, 'resumed');
  assert.equal(healedDisk.groom.acpFinishedAt, finishedAt + 60_000);

  const graceDisk = JSON.parse(fs.readFileSync(path.join(dirGrace, 'launch.json'), 'utf8'));
  assert.equal(graceDisk.groom.acpState, 'stopped');
});

test('claude-chat onSessionTurnState syncs resumed workflow session state back to launch.json', async (t) => {
  const { home, stateDir, promptsDir } = makeEnv(t);
  const ticketDir = path.join(stateDir, 'TAP-803');
  fs.mkdirSync(ticketDir, { recursive: true });
  const launchFile = path.join(ticketDir, 'launch.json');
  fs.writeFileSync(
    launchFile,
    JSON.stringify({
      groom: {
        name: 'TAP-803-groom',
        launchedAt: 1_000,
        id: 'ses_sync',
        acpSessionId: 'ses_sync_3333',
        acpAgent: 'claude',
        acpLabel: 'Claude Code',
        acpCommand: 'claude-agent-acp',
        acpState: 'stopped',
        acpStopReason: 'cancelled',
        acpFinishedAt: 2_000,
      },
    }),
  );

  let resolveDone;
  const fakeAcpClient = {
    start: async ({ sessionId, onSession }) => {
      onSession?.(sessionId);
      return {
        sessionId,
        pid: 99999,
        cancel: async () => {},
        done: new Promise((resolve) => {
          resolveDone = resolve;
        }),
      };
    },
  };

  const acpWorkflow = createAcpWorkflow({ acpClient: fakeAcpClient, stateDir, home });
  const launcher = createClaudeLauncher({
    claudeSessions: makeStubSessions({ entriesAnswer: [] }),
    acpWorkflow,
    stateDir,
    home,
    promptsDir,
    log: () => {},
  });
  const chat = createClaudeChat({
    claudeSessions: makeStubSessions({ entriesAnswer: [] }),
    acpClient: fakeAcpClient,
    acpWorkflow,
    stateDir,
    home,
    log: () => {},
    onSessionTurnState: (sessionId, update) => launcher.syncAcpSessionState(sessionId, update),
  });

  await chat.send({ session: 'ses_sync_3333', message: 'finish up' });
  await new Promise((r) => setTimeout(r, 20));
  const whileWorking = JSON.parse(fs.readFileSync(launchFile, 'utf8'));
  assert.equal(whileWorking.groom.acpState, 'working');
  assert.equal(whileWorking.groom.acpStopReason, undefined);

  resolveDone({
    sessionId: 'ses_sync_3333',
    text: 'All set',
    truncated: false,
    stopReason: 'end_turn',
    denials: [],
    cancelled: false,
  });
  await new Promise((r) => setTimeout(r, 20));
  const afterDone = JSON.parse(fs.readFileSync(launchFile, 'utf8'));
  assert.equal(afterDone.groom.acpState, 'done');
  assert.equal(afterDone.groom.acpStopReason, 'end_turn');
  assert.ok(Number.isFinite(afterDone.groom.acpFinishedAt));
});

test('ACP metadata: acpWorkflow.subscribe forwards toolKind/locations, streams and flushes agent_thought_chunk, and broadcasts/replays plan', async (t) => {
  const { home, pathwise, stateDir } = makeEnv(t);
  let callbacks = null;
  let resolveDone;
  const fakeAcpClient = {
    async start(opts) {
      callbacks = opts;
      opts.onSession?.('ses_wf_meta_1');
      return {
        sessionId: 'ses_wf_meta_1',
        pid: 4444,
        cancel: () => {},
        done: new Promise((resolve) => {
          resolveDone = resolve;
        }),
      };
    },
  };

  const acpWorkflow = createAcpWorkflow({ acpClient: fakeAcpClient, stateDir, home });
  t.after(() => acpWorkflow.close());
  const stubSessions = makeStubSessions({ entriesAnswer: [] });
  const chat = createClaudeChat({
    claudeSessions: stubSessions,
    acpClient: fakeAcpClient,
    acpWorkflow,
    stateDir,
    home,
    log: () => {},
  });
  t.after(() => chat.close());

  const subEvents = [];
  const unsubscribe = acpWorkflow.subscribe((sessionId, event, payload) => {
    subEvents.push({ sessionId, event, payload });
  });
  t.after(() => unsubscribe());

  await acpWorkflow.launch({
    key: 'TAP-790',
    phase: INVESTIGATE,
    name: 'TAP-790-investigate',
    prompt: 'investigate metadata',
    cwd: pathwise,
  });

  callbacks.onUpdate({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Analyzing ' },
  });
  callbacks.onUpdate({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'workflow' },
  });

  assert.deepEqual(
    subEvents
      .filter((e) => e.sessionId === 'ses_wf_meta_1' && e.event === 'thought')
      .map((e) => e.payload),
    [{ text: 'Analyzing ' }, { text: 'workflow' }],
  );

  const rawLocations = [
    { path: '/work/app.js', line: 42 },
    { path: '/work/util.js' },
    { path: '/work/zero.js', line: 0 },
    ...Array.from({ length: 22 }, (_, i) => ({ path: `/work/wf-${i + 1}.js`, line: i + 1 })),
  ];
  callbacks.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'wf_tool_1',
    title: 'Read',
    kind: 'read',
    rawInput: { file_path: '/work/app.js' },
    locations: rawLocations,
  });

  const items = subEvents
    .filter((e) => e.sessionId === 'ses_wf_meta_1' && e.event === 'item')
    .map((e) => e.payload.item);
  assert.ok(
    items.some((item) => item.kind === 'thought' && item.text === 'Analyzing workflow'),
    'pending thought flushes to a kind: thought item on tool_call',
  );
  const toolItem = items.find((item) => item.id === 'wf_tool_1');
  assert.ok(toolItem, 'tool_call emits a tool item');
  assert.equal(toolItem.toolKind, 'read');
  assert.ok(Array.isArray(toolItem.locations));
  assert.equal(toolItem.locations.length, 20);
  assert.deepEqual(toolItem.locations[0], { path: '/work/app.js', line: 42 });
  assert.deepEqual(toolItem.locations[1], { path: '/work/util.js' });
  for (const loc of toolItem.locations) {
    assert.equal(typeof loc.path, 'string');
    assert.ok(loc.path.length > 0);
    if (Object.hasOwn(loc, 'line')) {
      assert.ok(Number.isInteger(loc.line) && loc.line >= 1);
    }
  }

  const rawPlanEntries = Array.from({ length: 52 }, (_, i) => ({
    content: `Workflow step ${i + 1}`,
    status: i === 0 ? 'in_progress' : 'pending',
    priority: i === 0 ? 'high' : 'low',
  }));
  callbacks.onUpdate({
    sessionUpdate: 'plan',
    entries: rawPlanEntries,
  });

  const planEvents = subEvents
    .filter((e) => e.sessionId === 'ses_wf_meta_1' && e.event === 'plan')
    .map((e) => e.payload);
  assert.equal(planEvents.length, 1);
  assert.equal(planEvents[0].entries.length, 50);
  assert.deepEqual(planEvents[0].entries[0], {
    content: 'Workflow step 1',
    status: 'in_progress',
    priority: 'high',
  });

  const received = [];
  const handle = await chat.open({
    session: 'ses_wf_meta_1',
    sink: {
      send(event, payload) {
        received.push({ event, payload });
        return true;
      },
      end() {},
    },
  });
  t.after(() => handle.close());

  const hello = received.find((e) => e.event === 'hello')?.payload;
  assert.ok(hello);
  assert.ok(
    hello.items.some((item) => item.kind === 'thought' && item.text === 'Analyzing workflow'),
  );
  const replayedTool = hello.items.find((item) => item.id === 'wf_tool_1');
  assert.equal(replayedTool?.toolKind, 'read');
  assert.equal(replayedTool?.locations?.length, 20);
  assert.equal(hello.plan?.length, 50);
  assert.deepEqual(hello.plan?.[0], {
    content: 'Workflow step 1',
    status: 'in_progress',
    priority: 'high',
  });

  callbacks.onUpdate({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Done thinking' },
  });
  resolveDone({
    sessionId: 'ses_wf_meta_1',
    text: '',
    truncated: false,
    stopReason: 'end_turn',
    denials: [],
    cancelled: false,
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(
    subEvents.some(
      (e) =>
        e.sessionId === 'ses_wf_meta_1' &&
        e.event === 'item' &&
        e.payload.item.kind === 'thought' &&
        e.payload.item.text === 'Done thinking',
    ),
    'trailing thought flushes to a kind: thought item when workflow turn ends',
  );
});
