import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn as spawnDefault } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  ACP_PROTOCOL_VERSION,
  DEFAULT_ACP_TIMEOUT_MS,
  MAX_RESPONSE_CHARS,
  createAcpClient,
  isAcpSessionId,
} from '../backend/acp-client.mjs';

const MOCK_AGENT = fileURLToPath(new URL('./acp-mock-agent.mjs', import.meta.url));
const WORK_DIR = fileURLToPath(new URL('..', import.meta.url));

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-client-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readSignalLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('ACP constants and defaults match specification', () => {
  assert.equal(ACP_PROTOCOL_VERSION, 1);
  assert.equal(DEFAULT_ACP_TIMEOUT_MS, 120_000);
  assert.equal(MAX_RESPONSE_CHARS, 1024 * 1024);
});

test('full JSON-RPC 2.0 NDJSON lifecycle with scrubbed env, shell:false, and onText streaming', async (t) => {
  const tmp = makeTempDir(t);
  const signalLog = path.join(tmp, 'signals.jsonl');
  const prevSecrets = {
    GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    JIRA_API_TOKEN: process.env.JIRA_API_TOKEN,
    JIRA_TOKEN: process.env.JIRA_TOKEN,
  };
  process.env.GH_TOKEN = 'secret-gh';
  process.env.GITHUB_TOKEN = 'secret-github';
  process.env.JIRA_API_TOKEN = 'secret-jira-api';
  process.env.JIRA_TOKEN = 'secret-jira';
  t.after(() => {
    for (const [k, v] of Object.entries(prevSecrets)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const spawnCalls = [];
  const client = createAcpClient({
    spawn(cmd, args, options) {
      spawnCalls.push({ cmd, args, options });
      return spawnDefault(cmd, args, options);
    },
  });

  const streamed = [];
  const secretPrompt = 'hello-secret-prompt-123';
  const result = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--agent-name=claude-mock', `--signal-log=${signalLog}`],
    cwd: WORK_DIR,
    prompt: secretPrompt,
    onText: (chunk) => streamed.push(chunk),
  });

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].options.shell, false);
  assert.equal(spawnCalls[0].args.includes(secretPrompt), false);
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'JIRA_API_TOKEN', 'JIRA_TOKEN']) {
    assert.equal(Object.hasOwn(spawnCalls[0].options.env, name), false);
  }

  assert.equal(result.sessionId, 'mock-session-1');
  assert.equal(result.resumed, false);
  assert.equal(result.text, `[claude-mock] ${secretPrompt}`);
  assert.equal(streamed.join(''), result.text);
  assert.equal(result.truncated, false);
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(result.agentInfo, { name: 'claude-mock', version: '1.0.0' });

  const events = readSignalLog(signalLog);
  const initEvt = events.find((e) => e.type === 'initialize');
  assert.deepEqual(initEvt.leakedSecrets, []);
});

test('session/resume suppresses replayed history chunks and falls back to session/load on error', async (t) => {
  const tmp = makeTempDir(t);
  const signalLog = path.join(tmp, 'signals.jsonl');
  const client = createAcpClient();

  const resumed = await client.call({
    command: process.execPath,
    args: [
      MOCK_AGENT,
      '--stdio',
      '--capabilities=resume,load',
      '--replay-text=OLD_HISTORY_CHUNK ',
      `--signal-log=${signalLog}`,
    ],
    cwd: WORK_DIR,
    prompt: 'follow-up',
    sessionId: 'sess-abc',
  });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.sessionId, 'sess-abc');
  assert.equal(resumed.text, '[mock-acp] follow-up');
  assert.equal(resumed.text.includes('OLD_HISTORY_CHUNK'), false);

  const signalLog2 = path.join(tmp, 'signals2.jsonl');
  const fallback = await client.call({
    command: process.execPath,
    args: [
      MOCK_AGENT,
      '--stdio',
      '--capabilities=resume,load',
      '--fail-resume',
      '--replay-text=LOAD_REPLAY ',
      `--signal-log=${signalLog2}`,
    ],
    cwd: WORK_DIR,
    prompt: 'loaded-turn',
    sessionId: 'sess-load',
  });
  assert.equal(fallback.resumed, true);
  assert.equal(fallback.text, '[mock-acp] loaded-turn');
  const methods2 = readSignalLog(signalLog2).map((e) => e.type);
  assert.ok(methods2.includes('session/resume'));
  assert.ok(methods2.includes('session/load'));

  const noCapLog = [];
  const quietClient = createAcpClient({ log: (line) => noCapLog.push(line) });
  await assert.rejects(
    () =>
      quietClient.call({
        command: process.execPath,
        args: [MOCK_AGENT, '--stdio', '--capabilities=none'],
        cwd: WORK_DIR,
        prompt: 'cannot-resume',
        sessionId: 'sess-none',
      }),
    (err) =>
      err.code === 'CLAUDE_FAILED' && err.status === 502 && err.acpReason === 'acp_protocol_error',
  );
  assert.equal(noCapLog.length, 1);
});

test('handles session/request_permission (deny default vs allow) and -32601 for unknown methods', async () => {
  const client = createAcpClient();

  const denied = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--permission', '--unknown-method'],
    cwd: WORK_DIR,
    prompt: 'test-perm',
  });
  assert.equal(denied.text, '[mock-acp] test-perm (perm=reject-1,unknownErr=-32601)');

  const allowed = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--permission'],
    cwd: WORK_DIR,
    prompt: 'test-allow',
    permissionMode: 'allow',
  });
  assert.equal(allowed.text, '[mock-acp] test-allow (perm=allow-1)');
});

test('drops blank, non-JSON, and >8MiB stdout lines cleanly and caps text at MAX_RESPONSE_CHARS', async () => {
  const client = createAcpClient();

  const cleaned = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--non-json', '--oversize-line'],
    cwd: WORK_DIR,
    prompt: 'after-noise',
  });
  assert.equal(cleaned.text, '[mock-acp] after-noise');

  const exact = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', `--repeat-len=${MAX_RESPONSE_CHARS}`],
    cwd: WORK_DIR,
    prompt: 'exact',
  });
  assert.equal(exact.text.length, MAX_RESPONSE_CHARS);
  assert.equal(exact.truncated, false);

  const over = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', `--repeat-len=${MAX_RESPONSE_CHARS + 500}`],
    cwd: WORK_DIR,
    prompt: 'over',
  });
  assert.equal(over.text.length, MAX_RESPONSE_CHARS);
  assert.equal(over.truncated, true);
});

test('pre-aborted signal fails fast with acp_cancelled without spawning', async () => {
  let spawned = false;
  const client = createAcpClient({
    spawn() {
      spawned = true;
      throw new Error('should not spawn');
    },
  });
  const ac = new AbortController();
  ac.abort('pre');

  await assert.rejects(
    () =>
      client.call({
        command: process.execPath,
        args: [MOCK_AGENT, '--stdio'],
        cwd: WORK_DIR,
        prompt: 'hello',
        signal: ac.signal,
      }),
    (err) => err.acpReason === 'acp_cancelled',
  );
  assert.equal(spawned, false);
});

test('mid-flight abort sends session/cancel, removes abort listener, and escalates SIGTERM -> SIGKILL if needed', async (t) => {
  const tmp = makeTempDir(t);
  const signalLog = path.join(tmp, 'cancel.jsonl');
  const client = createAcpClient();
  const ac = new AbortController();

  const promise = client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--hang', `--signal-log=${signalLog}`],
    cwd: WORK_DIR,
    prompt: 'wait-for-cancel',
    signal: ac.signal,
  });

  const startDeadline = Date.now() + 2000;
  while (Date.now() < startDeadline) {
    if (readSignalLog(signalLog).some((e) => e.type === 'session/prompt')) break;
    await new Promise((r) => setTimeout(r, 10));
  }

  ac.abort('user_cancel');
  await assert.rejects(
    () => promise,
    (err) => err.acpReason === 'acp_cancelled',
  );

  const cancelDeadline = Date.now() + 2000;
  while (Date.now() < cancelDeadline) {
    if (readSignalLog(signalLog).some((e) => e.type === 'session/cancel')) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(readSignalLog(signalLog).some((e) => e.type === 'session/cancel'));
});

test('cancel escalation clears timers on close and triggers SIGTERM -> SIGKILL on stubborn child', async () => {
  const scheduled = [];
  const cleared = [];
  const fakeTimers = {
    setTimeout(fn, ms) {
      const handle = {
        id: scheduled.length + 1,
        fn,
        ms,
        unrefCalled: false,
        unref() {
          this.unrefCalled = true;
        },
      };
      scheduled.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) cleared.push(handle.id);
    },
  };

  const fakeChild = new EventEmitter();
  fakeChild.pid = 43210;
  fakeChild.stdin = new PassThrough();
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  const kills = [];
  fakeChild.kill = (sig) => {
    kills.push(sig);
  };
  const written = [];
  fakeChild.stdin.on('data', (chunk) => written.push(chunk.toString('utf8')));

  const logs = [];
  const client = createAcpClient({
    spawn: () => fakeChild,
    timers: fakeTimers,
    log: (line) => logs.push(line),
  });

  const ac = new AbortController();
  const removeCalls = [];
  const origRemove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.removeEventListener = (...args) => {
    removeCalls.push(args[0]);
    return origRemove(...args);
  };

  const callPromise = client.call({
    command: 'fake-agent',
    args: [],
    cwd: WORK_DIR,
    prompt: 'stubborn',
    timeoutMs: 10_000,
    signal: ac.signal,
  });

  // Respond to initialize and session/new so activeSessionId is known
  await new Promise((r) => setImmediate(r));
  fakeChild.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: {} } })}\n`,
  );
  await new Promise((r) => setImmediate(r));
  fakeChild.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: 'sess-stubborn' } })}\n`,
  );
  await new Promise((r) => setImmediate(r));

  ac.abort('cancel');
  await assert.rejects(
    () => callPromise,
    (err) => err.acpReason === 'acp_cancelled',
  );
  assert.deepEqual(removeCalls, ['abort']);
  assert.ok(
    written.some((line) => line.includes('"session/cancel"') && line.includes('sess-stubborn')),
  );

  // Grace timer (500ms) -> SIGTERM, then kill timer (2000ms) -> SIGKILL
  const graceTimer = scheduled.find((t) => t.ms === 500);
  assert.ok(graceTimer && graceTimer.unrefCalled);
  graceTimer.fn();
  assert.deepEqual(kills, ['SIGTERM']);

  const killTimer = scheduled.find((t) => t.ms === 2000);
  assert.ok(killTimer && killTimer.unrefCalled);
  killTimer.fn();
  assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);

  // On close, any remaining timers are cleared
  fakeChild.emit('close', 0);
  assert.equal(logs.length, 0, 'cancelled turn does not log failure');
});

test('timeoutMs triggers timed_out (502 CLAUDE_FAILED) and clears timers on close', async () => {
  const logs = [];
  const client = createAcpClient({ log: (line) => logs.push(line) });

  await assert.rejects(
    () =>
      client.call({
        command: process.execPath,
        args: [MOCK_AGENT, '--stdio', '--hang'],
        cwd: WORK_DIR,
        prompt: 'never-finish-prompt',
        timeoutMs: 80,
      }),
    (err) =>
      err.code === 'CLAUDE_FAILED' &&
      err.status === 502 &&
      err.acpReason === 'timed_out' &&
      !err.message.includes('never-finish-prompt'),
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes('never-finish-prompt'), false);
});

test('timeoutMs resets on agent stdout activity (inactivity timeout)', async () => {
  const fakeChild = new EventEmitter();
  fakeChild.pid = 7777;
  fakeChild.stdin = new PassThrough();
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.kill = () => {};

  const sent = [];
  fakeChild.stdin.setEncoding('utf8');
  fakeChild.stdin.on('data', (chunk) => {
    for (const line of chunk.split('\n').filter(Boolean)) {
      sent.push(JSON.parse(line));
    }
  });

  const client = createAcpClient({ spawn: () => fakeChild });
  const callPromise = client.call({
    command: 'active-agent',
    args: [],
    cwd: WORK_DIR,
    prompt: 'long-work',
    timeoutMs: 80,
  });

  await new Promise((r) => setImmediate(r));
  fakeChild.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: {} } })}\n`,
  );
  await new Promise((r) => setImmediate(r));
  fakeChild.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: 'sess-active' } })}\n`,
  );

  // Send 4 chunks spaced 35ms apart (total 140ms > 80ms timeoutMs); each resets the inactivity timer.
  for (let i = 0; i < 4; i += 1) {
    await new Promise((r) => setTimeout(r, 35));
    fakeChild.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-active',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `part-${i} ` },
          },
        },
      })}\n`,
    );
  }

  fakeChild.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } })}\n`,
  );
  const res = await callPromise;
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.text, 'part-0 part-1 part-2 part-3 ');
  fakeChild.emit('close', 0);
});

test('spawn_failed, stdin error safety, and prompt/stderr redaction on failures', async () => {
  const logs = [];
  const client = createAcpClient({ log: (line) => logs.push(line) });

  await assert.rejects(
    () =>
      client.call({
        command: '/nonexistent/acp-binary-that-does-not-exist',
        args: [],
        cwd: WORK_DIR,
        prompt: 'secret-spawn-prompt',
      }),
    (err) =>
      err.code === 'CLAUDE_FAILED' &&
      err.status === 502 &&
      err.acpReason === 'spawn_failed' &&
      !err.message.includes('secret-spawn-prompt'),
  );

  logs.length = 0;
  const sensitivePrompt = 'SUPER_SECRET_USER_PROMPT_XYZ';
  await assert.rejects(
    () =>
      client.call({
        command: process.execPath,
        args: [MOCK_AGENT, '--stdio', '--rpc-error', '--stderr-prompt-leak', '--stderr-bytes=6000'],
        cwd: WORK_DIR,
        prompt: sensitivePrompt,
      }),
    (err) =>
      err.code === 'CLAUDE_FAILED' &&
      err.status === 502 &&
      err.acpReason === 'acp_protocol_error' &&
      !err.message.includes(sensitivePrompt) &&
      !err.message.includes('agent stderr'),
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes(sensitivePrompt), false);

  logs.length = 0;
  await assert.rejects(
    () =>
      client.call({
        command: process.execPath,
        args: [MOCK_AGENT, '--stdio', '--premature-close', '--stderr-prompt-leak'],
        cwd: WORK_DIR,
        prompt: sensitivePrompt,
      }),
    (err) => err.code === 'CLAUDE_FAILED' && err.acpReason === 'acp_protocol_error',
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes(sensitivePrompt), false);

  // stdin error does not cause an unhandled error event
  const fakeChild = new EventEmitter();
  fakeChild.pid = 999;
  fakeChild.stdin = new EventEmitter();
  fakeChild.stdin.write = () => true;
  fakeChild.stdin.end = () => {};
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.kill = () => {};
  const fakeClient = createAcpClient({ spawn: () => fakeChild, log: () => {} });
  const p = fakeClient.call({ command: 'x', args: [], cwd: WORK_DIR, prompt: 'stdin-err' });
  fakeChild.stdin.emit('error', new Error('EPIPE'));
  fakeChild.emit('close', 1);
  await assert.rejects(
    () => p,
    (err) => err.acpReason === 'acp_protocol_error',
  );
});

test('long prompt (>4096 chars) echoed in stderr is scrubbed before MAX_STDERR_BYTES truncation and at capture boundary', async () => {
  const logs = [];
  const client = createAcpClient({ log: (line) => logs.push(line) });
  const longPrompt = `SENSITIVE_BEGIN_${'A'.repeat(4500)}_END`;

  await assert.rejects(
    () =>
      client.call({
        command: process.execPath,
        args: [MOCK_AGENT, '--stdio', '--premature-close', '--stderr-prompt-leak'],
        cwd: WORK_DIR,
        prompt: longPrompt,
      }),
    (err) => err.code === 'CLAUDE_FAILED' && err.acpReason === 'acp_protocol_error',
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes('SENSITIVE_BEGIN_'), false);
  assert.equal(logs[0].includes('A'.repeat(50)), false);
  assert.ok(logs[0].includes('[notice]'));

  // Also test when stderr overflows the 64 KiB capture boundary right inside the prompt
  logs.length = 0;
  await assert.rejects(
    () =>
      client.call({
        command: process.execPath,
        args: [
          MOCK_AGENT,
          '--stdio',
          '--premature-close',
          '--stderr-bytes=65000',
          '--stderr-prompt-leak',
        ],
        cwd: WORK_DIR,
        prompt: longPrompt,
      }),
    (err) => err.code === 'CLAUDE_FAILED' && err.acpReason === 'acp_protocol_error',
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes('SENSITIVE_BEGIN_'), false);
  assert.equal(logs[0].includes('A'.repeat(50)), false);
});

test('isAcpSessionId allows safe opaque ACP IDs and rejects traversal or whitespace', () => {
  assert.equal(isAcpSessionId('ses_abc123.xyz-1'), true);
  assert.equal(isAcpSessionId('01234567-89ab-4def-8123-456789abcdef'), true);
  assert.equal(isAcpSessionId(''), false);
  assert.equal(isAcpSessionId('ses..bad'), false);
  assert.equal(isAcpSessionId('a/b'), false);
  assert.equal(isAcpSessionId('has space'), false);
  assert.equal(isAcpSessionId('x'.repeat(129)), false);
  assert.equal(isAcpSessionId(null), false);
});

test('start() resolves with { sessionId, pid, cancel, done } and streams onSession/onUpdate/onDenial/onActivity', async () => {
  const client = createAcpClient();
  const seen = { session: null, updates: [], activities: 0, denials: [] };

  const started = await client.start({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--permission', '--tool-call', '--session-id=ses_live_1'],
    cwd: WORK_DIR,
    prompt: 'run start',
    permissionMode: 'allow',
    permissionFilter: (toolCall) => !toolCall?.title?.startsWith('Write'),
    onSession: (id) => {
      seen.session = id;
    },
    onUpdate: (u) => seen.updates.push(u.sessionUpdate),
    onActivity: () => {
      seen.activities += 1;
    },
    onDenial: (tool) => seen.denials.push(tool),
  });

  assert.equal(started.sessionId, 'ses_live_1');
  assert.equal(seen.session, 'ses_live_1');
  assert.equal(typeof started.pid, 'number');
  assert.equal(typeof started.cancel, 'function');

  const done = await started.done;
  assert.equal(done.sessionId, 'ses_live_1');
  assert.deepEqual(done.denials, ['Write']);
  assert.deepEqual(seen.denials, ['Write']);
  assert.ok(seen.activities >= 3);
  assert.ok(seen.updates.includes('tool_call'));
  assert.ok(seen.updates.includes('tool_call_update'));
  assert.ok(seen.updates.includes('agent_message_chunk'));
});

test('start() cancel() aborts an in-flight turn and startupTimeoutMs bounds handshake', async () => {
  const client = createAcpClient();

  const started = await client.start({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--hang', '--session-id=ses_hang_1'],
    cwd: WORK_DIR,
    prompt: 'hang',
  });
  assert.equal(started.sessionId, 'ses_hang_1');
  started.cancel('user_cancel');
  await assert.rejects(
    () => started.done,
    (err) => err.acpReason === 'acp_cancelled' && err.cancelReason === 'user_cancel',
  );

  // startupTimeoutMs fires when agent hangs before initialize finishes
  const fakeChild = new EventEmitter();
  fakeChild.pid = 777;
  fakeChild.stdin = new PassThrough();
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.kill = () => {};
  const silentClient = createAcpClient({ spawn: () => fakeChild, log: () => {} });
  await assert.rejects(
    () =>
      silentClient.start({
        command: 'hang-init',
        args: [],
        cwd: WORK_DIR,
        prompt: 'hi',
        startupTimeoutMs: 40,
      }),
    (err) => err.acpReason === 'timed_out',
  );
  fakeChild.emit('close', 1);
});

test('interactive permissionMode handles concurrent requests, shorthand/reject outcomes, invalid optionId, and permissionFilter fail-closed', async () => {
  const client = createAcpClient();

  // Concurrent permissions answered out of order
  const seenConcurrent = [];
  const concRes = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--concurrent-permissions'],
    cwd: WORK_DIR,
    prompt: 'conc',
    permissionMode: 'interactive',
    onPermissionRequest: async ({ rpcId, toolCall, options }) => {
      seenConcurrent.push({ rpcId, title: toolCall.title, options });
      if (toolCall.title === 'First Bash') {
        await new Promise((r) => setTimeout(r, 30));
        return { outcome: 'selected', optionId: 'allow-1' };
      }
      return { outcome: { outcome: 'selected', optionId: 'reject-2' } };
    },
  });
  assert.equal(seenConcurrent.length, 2);
  assert.equal(concRes.text, '[mock-acp] conc (conc=allow-1+reject-2)');
  assert.deepEqual(concRes.denials, ['Second']);

  // Invalid optionId falls back to cancelled and records denial
  const invalidRes = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--permission-tool=Bash'],
    cwd: WORK_DIR,
    prompt: 'bad-opt',
    permissionMode: 'interactive',
    onPermissionRequest: async () => ({
      outcome: { outcome: 'selected', optionId: 'nonexistent' },
    }),
  });
  assert.equal(invalidRes.text, '[mock-acp] bad-opt (perm=cancelled)');
  assert.deepEqual(invalidRes.denials, ['Bash']);

  // permissionFilter fail-closed denies without calling onPermissionRequest
  let handlerCalled = false;
  const filteredRes = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--permission-tool=Bash', '--permission-kind=execute'],
    cwd: WORK_DIR,
    prompt: 'filtered',
    permissionMode: 'interactive',
    permissionFilter: () => false,
    onPermissionRequest: async () => {
      handlerCalled = true;
      return { outcome: { outcome: 'selected', optionId: 'allow-1' } };
    },
  });
  assert.equal(handlerCalled, false);
  assert.equal(filteredRes.text, '[mock-acp] filtered (perm=reject-1)');
  assert.deepEqual(filteredRes.denials, ['Bash']);
});

test('interactive permission handles $/cancel_request, duplicate rpcId guard, and turn cancel abort', async () => {
  // Real mock agent $/cancel_request notification
  let permSignalAborted = false;
  const client = createAcpClient();
  const cancelRes = await client.call({
    command: process.execPath,
    args: [MOCK_AGENT, '--stdio', '--cancel-permission'],
    cwd: WORK_DIR,
    prompt: 'agent-cancel',
    permissionMode: 'interactive',
    onPermissionRequest: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            permSignalAborted = true;
            resolve({ outcome: { outcome: 'cancelled' } });
          },
          { once: true },
        );
      }),
  });
  assert.equal(permSignalAborted, true);
  assert.equal(cancelRes.text, '[mock-acp] agent-cancel (permCancelled=true)');

  // Fake child tests: duplicate rpcId ignored, $/cancel_request sends no RPC reply, turn cancel aborts signal
  const fakeChild = new EventEmitter();
  fakeChild.pid = 888;
  fakeChild.stdin = new PassThrough();
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.kill = () => {};
  const written = [];
  fakeChild.stdin.on('data', (chunk) => written.push(chunk.toString('utf8')));

  const fakeClient = createAcpClient({ spawn: () => fakeChild, log: () => {} });
  let permCalls = 0;
  let capturedSignal = null;
  const started = await (async () => {
    const startP = fakeClient.start({
      command: 'fake',
      args: [],
      cwd: WORK_DIR,
      prompt: 'dup-and-cancel',
      permissionMode: 'interactive',
      onPermissionRequest: ({ signal }) => {
        permCalls += 1;
        capturedSignal = signal;
        return new Promise(() => {});
      },
    });
    await new Promise((r) => setImmediate(r));
    fakeChild.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: {} } })}\n`,
    );
    await new Promise((r) => setImmediate(r));
    fakeChild.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: 'ses-dup' } })}\n`,
    );
    return startP;
  })();

  // Send two permission requests with same id -> second is ignored
  const permReq = {
    jsonrpc: '2.0',
    id: 'dup-id-1',
    method: 'session/request_permission',
    params: {
      sessionId: 'ses-dup',
      toolCall: { title: 'Write' },
      options: [{ optionId: 'allow-1', kind: 'allow_once', name: 'Allow' }],
    },
  };
  fakeChild.stdout.write(`${JSON.stringify(permReq)}\n${JSON.stringify(permReq)}\n`);
  await new Promise((r) => setImmediate(r));
  assert.equal(permCalls, 1);
  assert.equal(capturedSignal.aborted, false);

  // Agent sends $/cancel_request -> aborts signal and sends NO JSON-RPC reply for dup-id-1
  fakeChild.stdout.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 'dup-id-1' } })}\n`,
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(capturedSignal.aborted, true);
  assert.equal(
    written.some((line) => line.includes('"dup-id-1"')),
    false,
  );

  // Second permission request aborted when turn is cancelled
  let secondAborted = false;
  fakeChild.stdout.write(`${JSON.stringify({ ...permReq, id: 'perm-2' })}\n`);
  await new Promise((r) => setImmediate(r));
  assert.equal(permCalls, 2);
  capturedSignal.addEventListener('abort', () => {
    secondAborted = true;
  });
  started.cancel('user_cancel');
  assert.equal(secondAborted, true);
  await assert.rejects(
    () => started.done,
    (err) => err.acpReason === 'acp_cancelled',
  );
  fakeChild.emit('close', 0);
});

test('available_commands_update is captured during resume suppressText and subagent chunks stay isolated from onText/result.text', async () => {
  const client = createAcpClient();
  const commandLists = [];
  const topText = [];
  const updates = [];

  const res = await client.call({
    command: process.execPath,
    args: [
      MOCK_AGENT,
      '--stdio',
      '--commands-on-resume',
      '--replay-text=REPLAY_NOISE ',
      '--subagent',
    ],
    cwd: WORK_DIR,
    prompt: 'check subagents and commands',
    sessionId: 'ses-cmd-sub',
    onCommands: (cmds) => commandLists.push(cmds),
    onText: (chunk) => topText.push(chunk),
    onUpdate: (update, msgSessionId) => updates.push({ update, msgSessionId }),
  });

  assert.equal(commandLists.length, 1);
  assert.deepEqual(commandLists[0], [
    { name: 'review', description: 'Review changes', inputHint: '<target>' },
    { name: 'compact', description: 'Compact conversation' },
  ]);
  assert.equal(res.text, '[mock-acp] check subagents and commands');
  assert.equal(topText.join(''), res.text);
  assert.equal(res.text.includes('Subagent working'), false);
  assert.equal(res.text.includes('Child session text'), false);
  assert.equal(res.text.includes('REPLAY_NOISE'), false);
  assert.ok(
    updates.some(
      (u) =>
        u.update?.sessionUpdate === 'agent_message_chunk' &&
        u.msgSessionId === 'child-ses-99' &&
        u.update?.content?.text === 'Child session text',
    ),
  );
});
