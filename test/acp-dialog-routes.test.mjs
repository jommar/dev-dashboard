import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  ACP_PRESETS,
  DEFAULT_ACP_AGENT_ID,
  listAcpAgents,
  parseAcpCommand,
  resolveAcpAgent,
} from '../backend/acp-agents.mjs';
import { MAX_ACTIVE_TURNS, createAcpDialog } from '../backend/acp-dialog.mjs';
import { createAcpClient } from '../backend/acp-client.mjs';
import { createClaudeChat } from '../backend/claude-chat.mjs';
import { createHttpHandler } from '../backend/http-app.mjs';

const MOCK_AGENT = fileURLToPath(new URL('./acp-mock-agent.mjs', import.meta.url));
const WORK_DIR = fileURLToPath(new URL('..', import.meta.url));

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-dialog-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHttpFixture(
  t,
  { ready = false, acpDialog, acpClient, claudeChat, log = () => {} } = {},
) {
  const settings = {
    getSetupStatus: () => ({ ready }),
    getPublicSettings: () => ({ jira: { baseUrl: '' } }),
    getSnapshot: () => ({}),
  };
  const manager = { list: () => [], logs: () => '', onUpdate: null };
  const watcher = { isDisabled: () => true, stop() {}, list: () => ({}), refreshSchedule() {} };
  const handler = createHttpHandler({
    settings,
    manager,
    integrations: {
      slack: {},
      slackWatcher: watcher,
      claudeSessions: { entries: async () => [], listSessions: async () => [] },
      claudeLauncher: { list: async () => ({ listing: 'ok', tickets: {}, sessionIds: {} }) },
      claudeChat: claudeChat || { list: async () => [], close() {} },
      acpClient,
      acpDialog,
      log,
    },
  });
  const server = http.createServer(handler);
  return (async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      handler.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const request = (method, pathname, { body, headers = {} } = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request(base + pathname, { method, headers }, (res) => {
          let text = '';
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text,
              json: () => JSON.parse(text),
            }),
          );
        });
        req.on('error', reject);
        req.setTimeout(10_000, () => req.destroy(new Error('HTTP test timeout')));
        req.end(
          body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        );
      });

    return {
      port,
      base,
      handler,
      get: (pathname, headers) => request('GET', pathname, { headers }),
      post: (pathname, body, headers = { 'content-type': 'application/json' }) =>
        request('POST', pathname, { body, headers }),
      raw: (method, pathname, opts) => request(method, pathname, opts),
    };
  })();
}

// ---- acp-agents.mjs ----

test('parseAcpCommand tokenizes quotes/escapes deterministically and rejects unsafe commands', () => {
  assert.deepEqual(parseAcpCommand('claude-agent-acp'), {
    command: 'claude-agent-acp',
    args: [],
    displayCommand: 'claude-agent-acp',
  });
  assert.deepEqual(
    parseAcpCommand(`  '/path/with space/agent' --flag "a \\"b\\" \\\\ c" plain\\ arg  `),
    {
      command: '/path/with space/agent',
      args: ['--flag', 'a "b" \\ c', 'plain arg'],
      displayCommand: `'/path/with space/agent' --flag "a \\"b\\" \\\\ c" plain\\ arg`,
    },
  );

  const badInputs = [
    123,
    null,
    {},
    '',
    '   ',
    'x'.repeat(513),
    'cmd\nwhoami',
    'cmd\rwhoami',
    'cmd\twhoami',
    'cmd\0arg',
    'cmd\x7farg',
    'cmd; rm -rf /',
    'cmd | cat',
    'cmd && ls',
    'cmd `id`',
    'cmd $(id)',
    'cmd ${HOME}',
    'cmd > out',
    'cmd < in',
    '"unclosed',
    "'unclosed",
    'trailing\\',
    '"trailing\\',
    '""',
  ];
  for (const input of badInputs) {
    assert.throws(
      () => parseAcpCommand(input),
      (err) =>
        err.code === 'INVALID_AGENT' &&
        err.status === 400 &&
        err.errors[0] === 'invalid_agent_command',
      `rejected: ${String(input)}`,
    );
  }
});

test('resolveAcpAgent enforces strict types/enums and resolves local binaries even under custom', (t) => {
  assert.equal(DEFAULT_ACP_AGENT_ID, 'claude');
  assert.ok(Object.isFrozen(ACP_PRESETS));

  const tmp = makeTempDir(t);
  const binDir = path.join(tmp, 'node_modules', '.bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeClaudeBin = path.join(binDir, 'claude-agent-acp');
  const fakeCodexBin = path.join(binDir, 'codex-acp');
  fs.writeFileSync(fakeClaudeBin, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(fakeCodexBin, '#!/bin/sh\n', { mode: 0o755 });

  const def = resolveAcpAgent({}, { dashboardDir: tmp, env: {} });
  assert.equal(def.agent, 'claude');
  assert.equal(def.command, fakeClaudeBin);
  assert.deepEqual(def.args, []);
  assert.equal(def.displayCommand, 'claude-agent-acp');

  const customPreset = resolveAcpAgent(
    { agent: 'custom', command: 'claude-agent-acp' },
    { dashboardDir: tmp, env: {} },
  );
  assert.equal(customPreset.agent, 'claude');
  assert.equal(customPreset.command, fakeClaudeBin);

  const customWithFlags = resolveAcpAgent(
    { agent: 'custom', command: 'codex-acp --model gpt-5' },
    { dashboardDir: tmp, env: {} },
  );
  assert.equal(customWithFlags.agent, 'custom');
  assert.equal(customWithFlags.command, fakeCodexBin);
  assert.deepEqual(customWithFlags.args, ['--model', 'gpt-5']);

  const openCode = resolveAcpAgent({ agent: 'opencode' }, { dashboardDir: tmp, env: {} });
  assert.equal(openCode.agent, 'opencode');
  assert.equal(openCode.command, 'opencode');
  assert.deepEqual(openCode.args, ['acp']);

  assert.throws(
    () => resolveAcpAgent({ agent: 'unknown-agent' }),
    (err) => err.code === 'INVALID_AGENT' && err.errors[0] === 'invalid_agent',
  );
  assert.throws(
    () => resolveAcpAgent({ agent: 123 }),
    (err) => err.code === 'INVALID_AGENT' && err.errors[0] === 'invalid_agent',
  );
  for (const badCmd of [null, 42, {}, []]) {
    assert.throws(
      () => resolveAcpAgent({ agent: 'claude', command: badCmd }),
      (err) => err.code === 'INVALID_AGENT' && err.errors[0] === 'invalid_agent_command',
    );
  }
  assert.throws(
    () => resolveAcpAgent({ agent: 'custom' }),
    (err) => err.code === 'INVALID_AGENT' && err.errors[0] === 'invalid_agent_command',
  );
});

test('listAcpAgents checks file + X_OK safely without matching directories or non-executable files', (t) => {
  const tmp = makeTempDir(t);
  const pathDir = path.join(tmp, 'bin');
  fs.mkdirSync(pathDir, { recursive: true });
  // Directory named opencode on PATH must NOT count as executable
  fs.mkdirSync(path.join(pathDir, 'opencode'));
  // Non-executable file named agy on PATH must NOT count as executable
  fs.writeFileSync(path.join(pathDir, 'agy'), '#!/bin/sh\n', { mode: 0o644 });
  // Executable file named codex-acp on PATH MUST count as executable
  fs.writeFileSync(path.join(pathDir, 'codex-acp'), '#!/bin/sh\n', { mode: 0o755 });

  const listed = listAcpAgents({ dashboardDir: tmp, env: { PATH: pathDir } });
  assert.equal(listed.defaultAgent, 'claude');
  const byId = Object.fromEntries(listed.agents.map((a) => [a.id, a]));
  assert.equal(byId.claude.available, false);
  assert.equal(byId.codex.available, true);
  assert.equal(byId.opencode.available, false);
  assert.equal(byId.antigravity.available, false);

  // In the real worktree, @agentclientprotocol/claude-agent-acp is installed
  const realList = listAcpAgents();
  assert.equal(realList.agents.find((a) => a.id === 'claude').available, true);
});

// ---- HTTP routes & acp-dialog.mjs ----

test('GET /api/claude/acp/agents works without setup and lists default + agents', async (t) => {
  const f = await makeHttpFixture(t, { ready: false });
  const res = await f.get('/api/claude/acp/agents');
  assert.equal(res.status, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.defaultAgent, 'claude');
  assert.deepEqual(
    body.agents.map((a) => a.id),
    ['claude', 'codex', 'opencode', 'antigravity'],
  );
});

test('ACP routes enforce Host, Origin, Sec-Fetch-Site, and JSON Content-Type guards', async (t) => {
  const f = await makeHttpFixture(t);
  const guards = [
    ['foreign Host', { host: 'evil.example:80', 'content-type': 'application/json' }, 403],
    ['foreign Origin', { origin: 'https://evil.example', 'content-type': 'application/json' }, 403],
    ['cross-site', { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, 403],
    ['same-site', { 'sec-fetch-site': 'same-site', 'content-type': 'application/json' }, 403],
    ['non-JSON', { 'content-type': 'text/plain' }, 415],
  ];
  for (const route of ['/api/claude/acp/prompt', '/api/claude/acp/cancel']) {
    for (const [label, headers, status] of guards) {
      const res = await f.raw('POST', route, {
        body: JSON.stringify({ prompt: 'hi', key: 'TAP-1' }),
        headers,
      });
      assert.equal(res.status, status, `${route} ${label}`);
    }
  }
});

test('POST /api/claude/acp/prompt validates inputs and resolves cwd safely', async (t) => {
  const tmp = makeTempDir(t);
  const pathwiseDir = path.join(tmp, 'pathwise');
  fs.mkdirSync(pathwiseDir);
  const seenCalls = [];
  const acpDialog = createAcpDialog({
    home: tmp,
    fallbackCwd: WORK_DIR,
    acpClient: {
      async call(opts) {
        seenCalls.push(opts);
        return {
          sessionId: 's1',
          resumed: false,
          text: 'ok',
          truncated: false,
          stopReason: 'end_turn',
        };
      },
    },
  });
  const f = await makeHttpFixture(t, { acpDialog });

  const badCases = [
    [{ prompt: '' }, 400, 'INVALID_MESSAGE'],
    [{ prompt: '   ' }, 400, 'INVALID_MESSAGE'],
    [{ prompt: 123 }, 400, 'INVALID_MESSAGE'],
    [{ prompt: 'x'.repeat(32_001) }, 400, 'INVALID_MESSAGE'],
    [{ prompt: 'hi', key: 'not-a-ticket' }, 400, 'INVALID_TICKET'],
    [{ prompt: 'hi', sessionId: '' }, 400, 'INVALID_SESSION'],
    [{ prompt: 'hi', sessionId: 'bad space' }, 400, 'INVALID_SESSION'],
    [{ prompt: 'hi', agent: 'bogus' }, 400, 'INVALID_AGENT'],
    [{ prompt: 'hi', command: 'foo; bar' }, 400, 'INVALID_AGENT'],
    [{ prompt: 'hi', agent: 'custom' }, 400, 'INVALID_AGENT'],
  ];
  for (const [body, status, code] of badCases) {
    const res = await f.post('/api/claude/acp/prompt', body);
    assert.equal(res.status, status, `${JSON.stringify(body)} -> ${code}`);
    assert.equal(res.json().code, code);
  }

  const ok = await f.post('/api/claude/acp/prompt', {
    key: 'TAP-42',
    prompt: 'hello',
    agent: 'custom',
    command: `${process.execPath} ${MOCK_AGENT} --stdio`,
  });
  assert.equal(ok.status, 200);
  assert.equal(seenCalls[0].cwd, pathwiseDir);
  assert.equal(seenCalls[0].permissionMode, 'deny');

  // Falls back when ~/pathwise does not exist
  fs.rmSync(pathwiseDir, { recursive: true });
  const okFallback = await f.post('/api/claude/acp/prompt', {
    prompt: 'hello2',
    agent: 'custom',
    command: `${process.execPath} ${MOCK_AGENT} --stdio`,
  });
  assert.equal(okFallback.status, 200);
  assert.equal(seenCalls[1].cwd, WORK_DIR);
});

test('POST /api/claude/acp/prompt routes to multiple real stdio ACP agents and supports resume', async (t) => {
  const f = await makeHttpFixture(t);

  const alphaCmd = `${process.execPath} ${MOCK_AGENT} --stdio --agent-name=alpha --session-id=sess-alpha-1`;
  const res1 = await f.post('/api/claude/acp/prompt', {
    key: 'TAP-101',
    prompt: 'ping alpha',
    agent: 'custom',
    command: alphaCmd,
  });
  assert.equal(res1.status, 200);
  assert.deepEqual(res1.json(), {
    ok: true,
    agent: 'custom',
    command: alphaCmd,
    sessionId: 'sess-alpha-1',
    resumed: false,
    text: '[alpha] ping alpha',
    truncated: false,
    stopReason: 'end_turn',
  });

  const res1Follow = await f.post('/api/claude/acp/prompt', {
    key: 'TAP-101',
    prompt: 'second turn',
    agent: 'custom',
    command: `${alphaCmd} --replay-text=REPLAY_NOISE`,
    sessionId: 'sess-alpha-1',
  });
  assert.equal(res1Follow.status, 200);
  assert.equal(res1Follow.json().resumed, true);
  assert.equal(res1Follow.json().text, '[alpha] second turn');

  const betaCmd = `${process.execPath} ${MOCK_AGENT} --stdio --agent-name=beta --session-id=sess-beta-1`;
  const res2 = await f.post('/api/claude/acp/prompt', {
    key: 'TAP-101',
    prompt: 'ping beta',
    agent: 'custom',
    command: betaCmd,
  });
  assert.equal(res2.status, 200);
  assert.equal(res2.json().text, '[beta] ping beta');
  assert.equal(res2.json().sessionId, 'sess-beta-1');
});

test('per-sessionId chat_busy guard, MAX_ACTIVE_TURNS=4, and non-5xx user cancel', async (t) => {
  const httpLogs = [];
  const f = await makeHttpFixture(t, { log: (line) => httpLogs.push(line) });
  const slowCmd = `${process.execPath} ${MOCK_AGENT} --stdio --agent-name=slow --delay-ms=400`;
  const hangCmd = `${process.execPath} ${MOCK_AGENT} --stdio --agent-name=hang --hang`;

  // Two concurrent prompts on SAME sessionId -> second gets 409 chat_busy
  const firstInFlight = f.post('/api/claude/acp/prompt', {
    key: 'TAP-200',
    prompt: 'first',
    agent: 'custom',
    command: slowCmd,
    sessionId: 'shared-sess',
  });
  await new Promise((r) => setTimeout(r, 40));
  const busy = await f.post('/api/claude/acp/prompt', {
    key: 'TAP-200',
    prompt: 'second',
    agent: 'custom',
    command: slowCmd,
    sessionId: 'shared-sess',
  });
  assert.equal(busy.status, 409);
  assert.deepEqual([busy.json().code, busy.json().errors], ['CLAUDE_REFUSED', ['chat_busy']]);
  assert.equal((await firstInFlight).status, 200);

  // Cancel validation and 409 no_turn
  const missingBoth = await f.post('/api/claude/acp/cancel', {});
  assert.equal(missingBoth.status, 400);
  assert.equal(missingBoth.json().code, 'INVALID_SESSION');

  const noTurn = await f.post('/api/claude/acp/cancel', { key: 'TAP-999' });
  assert.equal(noTurn.status, 409);
  assert.deepEqual([noTurn.json().code, noTurn.json().errors], ['CLAUDE_REFUSED', ['no_turn']]);

  // Fill MAX_ACTIVE_TURNS (4) concurrently without sessionId -> 5th gets 409 too_many_turns
  const active = [];
  for (let i = 0; i < MAX_ACTIVE_TURNS; i += 1) {
    active.push(
      f.post('/api/claude/acp/prompt', {
        key: `TAP-${300 + i}`,
        prompt: `turn-${i}`,
        agent: 'custom',
        command: hangCmd,
      }),
    );
  }
  await new Promise((r) => setTimeout(r, 80));

  const over = await f.post('/api/claude/acp/prompt', {
    key: 'TAP-399',
    prompt: 'turn-5',
    agent: 'custom',
    command: hangCmd,
  });
  assert.equal(over.status, 409);
  assert.deepEqual([over.json().code, over.json().errors], ['CLAUDE_REFUSED', ['too_many_turns']]);

  // Cancel all 4 active turns by ticket key -> each returns 200 cancelled: true, no 5xx logs
  for (let i = 0; i < MAX_ACTIVE_TURNS; i += 1) {
    const c = await f.post('/api/claude/acp/cancel', { key: `TAP-${300 + i}` });
    assert.equal(c.status, 200);
    assert.deepEqual(c.json(), { ok: true });
  }
  const results = await Promise.all(active);
  for (const res of results) {
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    assert.equal(res.json().stopReason, 'cancelled');
    assert.equal(res.json().cancelled, true);
  }
  assert.deepEqual(httpLogs, []);
});

test('Node 24 client disconnect (res.on close) aborts active ACP child and frees slot without 5xx log', async (t) => {
  const tmp = makeTempDir(t);
  const signalLog = path.join(tmp, 'disconnect.jsonl');
  const httpLogs = [];
  const f = await makeHttpFixture(t, { log: (line) => httpLogs.push(line) });
  const hangCmd = `${process.execPath} ${MOCK_AGENT} --stdio --hang --signal-log=${signalLog}`;

  await new Promise((resolve) => {
    const req = http.request(
      `${f.base}/api/claude/acp/prompt`,
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      () => {},
    );
    req.on('error', () => {});
    req.end(
      JSON.stringify({
        key: 'TAP-500',
        prompt: 'disconnect-me',
        agent: 'custom',
        command: hangCmd,
      }),
    );
    const poll = setInterval(() => {
      if (
        fs.existsSync(signalLog) &&
        fs.readFileSync(signalLog, 'utf8').includes('session/prompt')
      ) {
        clearInterval(poll);
        req.destroy();
        resolve();
      }
    }, 10);
  });

  const cancelDeadline = Date.now() + 2000;
  while (Date.now() < cancelDeadline) {
    if (fs.readFileSync(signalLog, 'utf8').includes('session/cancel')) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(fs.readFileSync(signalLog, 'utf8').includes('session/cancel'));
  assert.deepEqual(httpLogs, []);
});

test('SILENT_MESSAGE_ROUTES omits error.message on 502 CLAUDE_FAILED and never logs prompt', async (t) => {
  const httpLogs = [];
  const claudeLogs = [];
  const acpDialog = createAcpDialog({
    log: (line) => claudeLogs.push(line),
    acpClient: {
      async call() {
        const err = new Error('sensitive prompt text leaked in error');
        err.acpReason = 'acp_protocol_error';
        throw err;
      },
    },
  });
  const f = await makeHttpFixture(t, { acpDialog, log: (line) => httpLogs.push(line) });

  const sensitivePrompt = 'PRIVATE_TICKET_SECRET_991';
  const res = await f.post('/api/claude/acp/prompt', {
    key: 'TAP-600',
    prompt: sensitivePrompt,
    agent: 'custom',
    command: `${process.execPath} ${MOCK_AGENT} --stdio`,
  });
  assert.equal(res.status, 502);
  assert.deepEqual([res.json().code, res.json().errors], ['CLAUDE_FAILED', ['acp_protocol_error']]);

  assert.equal(httpLogs.length, 1);
  assert.equal(httpLogs[0].includes('sensitive prompt text'), false);
  assert.equal(httpLogs[0].includes(sensitivePrompt), false);
  assert.equal(JSON.parse(httpLogs[0].slice('[http] '.length)).message, undefined);

  assert.equal(claudeLogs.length, 1);
  assert.equal(claudeLogs[0].includes(sensitivePrompt), false);
});

test('acpDialog binds first-turn sessionId via onSession, exposes list() on /api/claude/tickets, and stops via /api/claude/stop', async (t) => {
  const tmp = makeTempDir(t);
  const signalLog = path.join(tmp, 'live-bind.jsonl');
  const acpClient = createAcpClient();
  const acpDialog = createAcpDialog({ acpClient, home: tmp, fallbackCwd: WORK_DIR });
  const claudeChat = createClaudeChat({
    claudeSessions: {
      entries: async () => [],
      isHeld: () => false,
      transcriptFile: async () => null,
    },
    acpClient,
    acpDialog,
    stateDir: path.join(tmp, 'state'),
    home: tmp,
    log: () => {},
  });
  const f = await makeHttpFixture(t, { acpDialog, acpClient, claudeChat });

  // Initially acpSessions is omitted from /api/claude/tickets
  const initialTickets = await f.get('/api/claude/tickets');
  assert.equal(initialTickets.status, 200);
  assert.equal('acpSessions' in initialTickets.json(), false);

  const hangCmd = `${process.execPath} ${MOCK_AGENT} --stdio --hang --session-id=ses_first_turn --signal-log=${signalLog}`;
  const inFlight = f.post('/api/claude/acp/prompt', {
    prompt: 'hello first turn',
    agent: 'custom',
    command: hangCmd,
  });

  // Wait until onSession binds ses_first_turn while turn is still hanging
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (acpDialog.hasSession('ses_first_turn')) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(acpDialog.hasSession('ses_first_turn'), true);

  const midTickets = await f.get('/api/claude/tickets');
  assert.equal(midTickets.status, 200);
  assert.equal(midTickets.json().acpSessions.length, 1);
  assert.equal(midTickets.json().acpSessions[0].sessionId, 'ses_first_turn');
  assert.equal(midTickets.json().acpSessions[0].state, 'working');
  assert.equal(typeof midTickets.json().acpSessions[0].lastActiveAt, 'string');
  assert.ok(Number.isFinite(Date.parse(midTickets.json().acpSessions[0].lastActiveAt)));

  // Stop via /api/claude/stop (Sessions Drawer Stop button) while turn is live
  const stopped = await f.post('/api/claude/stop', { session: 'ses_first_turn' });
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.json(), { ok: true });

  const promptRes = await inFlight;
  assert.equal(promptRes.status, 200);
  assert.equal(promptRes.json().cancelled, true);
  assert.equal(promptRes.json().sessionId, 'ses_first_turn');

  // Unknown non-UUID sessionId is still 400 INVALID_SESSION
  const unknownStop = await f.post('/api/claude/stop', { session: 'ses_does_not_exist' });
  assert.equal(unknownStop.status, 400);
  assert.equal(unknownStop.json().code, 'INVALID_SESSION');
});

test('standalone #/chat runs over ACP with opaque sessionId, delta/tool-chip/state SSE, and history.json persistence', async (t) => {
  const tmp = makeTempDir(t);
  const acpClient = createAcpClient();
  const stateDir = path.join(tmp, 'state');
  const claudeChat = createClaudeChat({
    claudeSessions: {
      entries: async () => [],
      isHeld: () => false,
      transcriptFile: async () => null,
    },
    acpClient,
    stateDir,
    home: tmp,
    log: () => {},
  });
  const f = await makeHttpFixture(t, { acpClient, claudeChat });

  const cmd = `${process.execPath} ${MOCK_AGENT} --stdio --agent-name=chat-acp --tool-call --delay-ms=150 --session-id=ses_chat_abc123`;
  const sent = await f.post('/api/claude/chat/send', {
    message: 'inspect readme',
    agent: 'custom',
    command: cmd,
  });
  assert.equal(sent.status, 200);
  const body = sent.json();
  assert.equal(body.ok, true);
  assert.equal(body.session, 'ses_chat_abc123');
  assert.equal(body.chat.acp.agent, 'custom');
  assert.equal(body.chat.goTo, null);

  // Open SSE stream and collect hello + delta + item + state (never 'done')
  const sseText = await new Promise((resolve, reject) => {
    const req = http.get(`${f.base}/api/claude/chat/stream?session=ses_chat_abc123`, (res) => {
      assert.equal(res.statusCode, 200);
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
        if (text.includes('event: state') && text.includes('"state":"idle"')) {
          req.destroy();
          resolve(text);
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    setTimeout(() => reject(new Error('SSE stream timeout')), 5000).unref();
  });

  assert.ok(sseText.includes('event: hello\n'));
  const liveHelloLine = sseText
    .split('\n')
    .find((l) => l.startsWith('data: '))
    .slice('data: '.length);
  const liveHelloPayload = JSON.parse(liveHelloLine);
  assert.equal(
    liveHelloPayload.items.filter((it) => it.kind === 'user').length,
    1,
    'user item appears exactly once in mid-turn SSE hello.items',
  );
  assert.ok(!sseText.includes('event: done\n'));
  assert.ok(sseText.includes('event: item\n'));
  assert.ok(sseText.includes('"kind":"tool"'));
  assert.ok(sseText.includes('"mock file output"'));
  assert.ok(sseText.includes('event: state\n'));

  // Reloading history via new stream returns persisted user, tool, and assistant items from history.json
  const historyFile = path.join(stateDir, 'chat', 'ses_chat_abc123.history.json');
  assert.equal(fs.existsSync(historyFile), true);
  const persistedHistory = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  assert.equal(
    persistedHistory.items.filter((it) => it.kind === 'user').length,
    1,
    'user item appears exactly once in history.json',
  );
  const reloadText = await new Promise((resolve, reject) => {
    const req = http.get(`${f.base}/api/claude/chat/stream?session=ses_chat_abc123`, (res) => {
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
        if (text.includes('\n\n')) {
          req.destroy();
          resolve(text);
        }
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });
  const helloLine = reloadText
    .split('\n')
    .find((l) => l.startsWith('data: '))
    .slice('data: '.length);
  const helloPayload = JSON.parse(helloLine);
  assert.equal(helloPayload.state, 'idle');
  assert.equal(helloPayload.items.filter((it) => it.kind === 'user').length, 1);
  assert.ok(helloPayload.items.some((it) => it.kind === 'user' && it.text === 'inspect readme'));
  assert.ok(
    helloPayload.items.some((it) => it.kind === 'tool' && it.result?.text === 'mock file output'),
  );
  assert.ok(
    helloPayload.items.some(
      (it) => it.kind === 'assistant' && it.text.includes('[chat-acp] inspect readme'),
    ),
  );
});

test('GET /api/claude/usage accepts registered non-UUID ACP session IDs and rejects malformed IDs', async (t) => {
  const tmp = makeTempDir(t);
  const acpClient = createAcpClient();
  const acpDialog = createAcpDialog({ acpClient, home: tmp, fallbackCwd: WORK_DIR });
  const f = await makeHttpFixture(t, { acpDialog, acpClient });

  const promptRes = await f.post('/api/claude/acp/prompt', {
    prompt: 'register session',
    agent: 'custom',
    command: `${process.execPath} ${MOCK_AGENT} --stdio --session-id=ses_abc123`,
  });
  assert.equal(promptRes.status, 200);
  assert.equal(promptRes.json().sessionId, 'ses_abc123');

  const ok = await f.get('/api/claude/usage?sessions=ses_abc123');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json().sessions.ses_abc123, {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    models: {},
    messages: 0,
    complete: true,
  });

  const bad = await f.get('/api/claude/usage?sessions=../bad');
  assert.equal(bad.status, 400);
  assert.equal(bad.json().code, 'INVALID_SESSION');
});

test('concurrent new-chat sendAcp handshakes enforce MAX_TURNS = 4 startup cap', async (t) => {
  const tmp = makeTempDir(t);
  let releaseStarts;
  const startGate = new Promise((r) => {
    releaseStarts = r;
  });
  let startedCount = 0;
  const claudeChat = createClaudeChat({
    claudeSessions: {
      entries: async () => [],
      isHeld: () => false,
      transcriptFile: async () => null,
    },
    acpClient: {
      async start() {
        startedCount += 1;
        const n = startedCount;
        await startGate;
        return {
          sessionId: `ses_cap_${n}`,
          pid: 100 + n,
          cancel: () => {},
          done: new Promise(() => {}),
        };
      },
    },
    stateDir: path.join(tmp, 'state'),
    home: tmp,
    log: () => {},
  });
  t.after(() => claudeChat.close());
  const f = await makeHttpFixture(t, { claudeChat });

  // Launch 4 concurrent new chats that block during handshake
  const pending = [];
  for (let i = 0; i < 4; i += 1) {
    pending.push(f.post('/api/claude/chat/send', { message: `msg ${i}` }));
  }
  while (startedCount < 4) {
    await new Promise((r) => setTimeout(r, 5));
  }

  // 5th concurrent new chat must be refused with 409 too_many_turns while first 4 are starting
  const fifth = await f.post('/api/claude/chat/send', { message: 'msg 5' });
  assert.equal(fifth.status, 409);
  assert.deepEqual(
    [fifth.json().code, fifth.json().errors],
    ['CLAUDE_REFUSED', ['too_many_turns']],
  );
  assert.equal(startedCount, 4);

  releaseStarts();
  const settled = await Promise.all(pending);
  for (const res of settled) assert.equal(res.status, 200);
});

function parseSseFrames(text) {
  const frames = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice('event: '.length);
      else if (line.startsWith('data: ')) data = line.slice('data: '.length);
    }
    if (data) frames.push({ event, data: JSON.parse(data) });
  }
  return frames;
}

function openSseReader(base, session) {
  let text = '';
  let req;
  const ready = new Promise((resolve, reject) => {
    req = http.get(`${base}/api/claude/chat/stream?session=${session}`, (res) => {
      res.on('data', (chunk) => {
        text += chunk;
      });
      resolve({
        status: res.statusCode,
        text: () => text,
        frames: () => parseSseFrames(text),
        close: () => req.destroy(),
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });
  return ready;
}

async function waitUntil(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

test('standalone #/chat interactive permissions: SSE prompt, reconnect replay, concurrent out-of-order resolution, stop cancel, and 400/409 errors', async (t) => {
  const tmp = makeTempDir(t);
  const acpClient = createAcpClient();
  const stateDir = path.join(tmp, 'state');
  const claudeChat = createClaudeChat({
    claudeSessions: {
      entries: async () => [],
      isHeld: () => false,
      transcriptFile: async () => null,
    },
    acpClient,
    stateDir,
    home: tmp,
    log: () => {},
  });
  t.after(() => claudeChat.close());
  const f = await makeHttpFixture(t, { acpClient, claudeChat });

  // Concurrent permissions resolved in reverse order
  const cmd = `${process.execPath} ${MOCK_AGENT} --stdio --concurrent-permissions --delay-ms=80 --session-id=ses_perm_1`;
  const sent = await f.post('/api/claude/chat/send', {
    message: 'run concurrent tools',
    agent: 'custom',
    command: cmd,
  });
  assert.equal(sent.status, 200);

  const sse1 = await openSseReader(f.base, 'ses_perm_1');
  t.after(() => sse1.close());
  await waitUntil(
    () =>
      sse1.frames().filter((fr) => fr.event === 'permission' && fr.data.status === 'pending')
        .length === 2,
  );

  // Reconnect stream receives both pending permissions in hello.pendingPermissions
  const sse2 = await openSseReader(f.base, 'ses_perm_1');
  t.after(() => sse2.close());
  await waitUntil(() => sse2.frames().some((fr) => fr.event === 'hello'));
  const reconnectHello = sse2.frames().find((fr) => fr.event === 'hello').data;
  assert.equal(reconnectHello.pendingPermissions.length, 2);

  // Validation errors: 400 INVALID_SESSION / INVALID_PERMISSION and 409 permission_not_found / no_turn
  assert.equal(
    (
      await f.post('/api/claude/chat/permission', { session: 'bad', requestId: 'r', optionId: 'a' })
    ).json().code,
    'INVALID_SESSION',
  );
  assert.equal(
    (
      await f.post('/api/claude/chat/permission', {
        session: 'ses_perm_1',
        requestId: '',
        optionId: 'a',
      })
    ).json().code,
    'INVALID_PERMISSION',
  );
  assert.equal(
    (await f.post('/api/claude/chat/permission', { session: 'ses_perm_1', requestId: 'r1' })).json()
      .code,
    'INVALID_PERMISSION',
  );
  const p1 = reconnectHello.pendingPermissions[0];
  const p2 = reconnectHello.pendingPermissions[1];
  const badOpt = await f.post('/api/claude/chat/permission', {
    session: 'ses_perm_1',
    requestId: p1.requestId,
    optionId: 'bogus-opt',
  });
  assert.equal(badOpt.status, 400);
  assert.equal(badOpt.json().code, 'INVALID_PERMISSION');

  const notFound = await f.post('/api/claude/chat/permission', {
    session: 'ses_perm_1',
    requestId: 'missing-req',
    optionId: 'allow-1',
  });
  assert.equal(notFound.status, 409);
  assert.deepEqual(notFound.json().errors, ['permission_not_found']);

  // Answer p2 first, then p1
  const res2 = await f.post('/api/claude/chat/permission', {
    session: 'ses_perm_1',
    requestId: p2.requestId,
    optionId: 'reject-2',
  });
  assert.equal(res2.status, 200);
  assert.deepEqual(res2.json(), { ok: true });

  // Answering same requestId again returns 409 permission_not_found
  const dupAns = await f.post('/api/claude/chat/permission', {
    session: 'ses_perm_1',
    requestId: p2.requestId,
    optionId: 'reject-2',
  });
  assert.equal(dupAns.status, 409);
  assert.deepEqual(dupAns.json().errors, ['permission_not_found']);

  const res1 = await f.post('/api/claude/chat/permission', {
    session: 'ses_perm_1',
    requestId: p1.requestId,
    optionId: 'allow-1',
  });
  assert.equal(res1.status, 200);

  await waitUntil(() =>
    sse1.frames().some((fr) => fr.event === 'state' && fr.data.state === 'idle'),
  );
  const assistant = sse1
    .frames()
    .find((fr) => fr.event === 'item' && fr.data.item.kind === 'assistant')?.data.item;
  assert.ok(assistant.text.includes('conc=allow-1+reject-2'));

  // After turn finishes, permission endpoint returns 409 no_turn
  const afterDone = await f.post('/api/claude/chat/permission', {
    session: 'ses_perm_1',
    requestId: p1.requestId,
    optionId: 'allow-1',
  });
  assert.equal(afterDone.status, 409);
  assert.deepEqual(afterDone.json().errors, ['no_turn']);

  // Stop while permission is pending cancels permission cleanly
  const hangPermCmd = `${process.execPath} ${MOCK_AGENT} --stdio --permission-tool=Bash --delay-ms=80 --session-id=ses_perm_stop`;
  await f.post('/api/claude/chat/send', {
    message: 'stop perm',
    agent: 'custom',
    command: hangPermCmd,
  });
  const sseStop = await openSseReader(f.base, 'ses_perm_stop');
  t.after(() => sseStop.close());
  await waitUntil(() =>
    sseStop.frames().some((fr) => fr.event === 'permission' && fr.data.status === 'pending'),
  );
  await f.post('/api/claude/chat/stop', { session: 'ses_perm_stop' });
  await waitUntil(
    () =>
      sseStop.frames().some((fr) => fr.event === 'permission' && fr.data.status === 'cancelled') &&
      sseStop.frames().some((fr) => fr.event === 'state' && fr.data.state === 'idle'),
  );
});

test('standalone #/chat captures available_commands_update (including during resume), persists commands, and streams subagent hierarchy', async (t) => {
  const tmp = makeTempDir(t);
  const acpClient = createAcpClient();
  const stateDir = path.join(tmp, 'state');
  const claudeChat = createClaudeChat({
    claudeSessions: {
      entries: async () => [],
      isHeld: () => false,
      transcriptFile: async () => null,
    },
    acpClient,
    stateDir,
    home: tmp,
    log: () => {},
  });
  t.after(() => claudeChat.close());
  const f = await makeHttpFixture(t, { acpClient, claudeChat });

  // Turn 1: commands + subagent
  const cmd1 = `${process.execPath} ${MOCK_AGENT} --stdio --commands --subagent --delay-ms=50 --session-id=ses_cmd_sub_1`;
  const sent1 = await f.post('/api/claude/chat/send', {
    message: 'first turn',
    agent: 'custom',
    command: cmd1,
  });
  assert.equal(sent1.status, 200);

  const sse1 = await openSseReader(f.base, 'ses_cmd_sub_1');
  t.after(() => sse1.close());
  await waitUntil(() =>
    sse1.frames().some((fr) => fr.event === 'state' && fr.data.state === 'idle'),
  );

  const frames1 = sse1.frames();
  const cmdEvent = frames1.find((fr) => fr.event === 'commands');
  assert.ok(cmdEvent);
  assert.deepEqual(cmdEvent.data.commands, [
    { name: 'review', description: 'Review changes', inputHint: '<target>' },
    { name: 'compact', description: 'Compact conversation' },
  ]);

  // Subagent delta & items carry parentId, and parent tool has result
  assert.ok(
    frames1.some(
      (fr) =>
        fr.event === 'delta' &&
        fr.data.parentId === 'tool-parent-1' &&
        fr.data.text.includes('Subagent working'),
    ),
  );
  assert.ok(
    frames1.some(
      (fr) =>
        fr.event === 'item' &&
        fr.data.item.kind === 'tool' &&
        fr.data.item.id === 'tool-child-1' &&
        fr.data.item.parentId === 'tool-parent-1',
    ),
  );
  assert.ok(
    frames1.some(
      (fr) =>
        fr.event === 'item' &&
        fr.data.item.kind === 'assistant' &&
        fr.data.item.parentId === 'tool-parent-1' &&
        fr.data.item.text.includes('Subagent done.'),
    ),
  );

  // Reloading idle stream restores commands + nested subagent items from history.json
  const reloadSse = await openSseReader(f.base, 'ses_cmd_sub_1');
  t.after(() => reloadSse.close());
  await waitUntil(() => reloadSse.frames().some((fr) => fr.event === 'hello'));
  const reloadHello = reloadSse.frames().find((fr) => fr.event === 'hello').data;
  assert.deepEqual(reloadHello.commands, [
    { name: 'review', description: 'Review changes', inputHint: '<target>' },
    { name: 'compact', description: 'Compact conversation' },
  ]);
  assert.ok(
    reloadHello.items.some(
      (it) => it.kind === 'tool' && it.id === 'tool-child-1' && it.parentId === 'tool-parent-1',
    ),
  );
  assert.ok(
    reloadHello.items.some(
      (it) =>
        it.kind === 'assistant' &&
        it.parentId === 'tool-parent-1' &&
        it.text.includes('Subagent done.'),
    ),
  );

  // Turn 2 (resume without commands update): preserves prior commands in history.json
  const cmd3 = `${process.execPath} ${MOCK_AGENT} --stdio --delay-ms=80 --session-id=ses_cmd_sub_1`;
  await f.post('/api/claude/chat/send', {
    session: 'ses_cmd_sub_1',
    message: 'third turn without commands',
    agent: 'custom',
    command: cmd3,
  });
  const sse3 = await openSseReader(f.base, 'ses_cmd_sub_1');
  t.after(() => sse3.close());
  await waitUntil(() =>
    sse3
      .frames()
      .some((fr) => (fr.event === 'state' || fr.event === 'hello') && fr.data.state === 'idle'),
  );
  const persisted = JSON.parse(
    fs.readFileSync(path.join(stateDir, 'chat', 'ses_cmd_sub_1.history.json'), 'utf8'),
  );
  assert.deepEqual(persisted.commands, [
    { name: 'review', description: 'Review changes', inputHint: '<target>' },
    { name: 'compact', description: 'Compact conversation' },
  ]);

  // Turn 3 (resume with --commands-on-resume): captures commands during session/resume suppressText
  const cmd4 = `${process.execPath} ${MOCK_AGENT} --stdio --commands-on-resume --delay-ms=80 --session-id=ses_cmd_sub_1`;
  await f.post('/api/claude/chat/send', {
    session: 'ses_cmd_sub_1',
    message: 'fourth turn with resume commands',
    agent: 'custom',
    command: cmd4,
  });
  const sse4 = await openSseReader(f.base, 'ses_cmd_sub_1');
  t.after(() => sse4.close());
  await waitUntil(() =>
    sse4
      .frames()
      .some((fr) => (fr.event === 'state' || fr.event === 'hello') && fr.data.state === 'idle'),
  );
  const hello4 = sse4.frames().find((fr) => fr.event === 'hello').data;
  assert.equal(hello4.commands.length, 2);
});
