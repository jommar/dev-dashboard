// The ACP client keeps the agent's own error words (never in `message`, so never logged), names early
// stop reasons, and steers a running turn only when the agent advertises steering.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { EARLY_STOP_REASONS, agentErrorText, createAcpClient } from '../backend/acp-client.mjs';
import { failed } from '../backend/claude-launcher.mjs';
import { elapsedLabel } from '../ui/chat-stream.js';

const WORK_DIR = fileURLToPath(new URL('..', import.meta.url));
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeAgent() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  const sent = [];
  child.stdin.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean))
      sent.push(JSON.parse(line));
  });
  const reply = (message) =>
    child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  return { child, sent, reply };
}

async function startedRun({ initMeta } = {}) {
  const agent = fakeAgent();
  const logs = [];
  const client = createAcpClient({ spawn: () => agent.child, log: (line) => logs.push(line) });
  const starting = client.start({ command: 'fake', cwd: WORK_DIR, prompt: 'go' });
  await tick();
  agent.reply({
    id: 1,
    result: { protocolVersion: 1, agentCapabilities: {}, ...(initMeta && { _meta: initMeta }) },
  });
  await tick();
  agent.reply({ id: 2, result: { sessionId: 'sess-1' } });
  const started = await starting;
  await tick();
  return { agent, started, logs };
}

test('agentErrorText cleans, caps and falls back to the error kind', () => {
  assert.equal(
    agentErrorText({ message: ' API Error:\n\tConnection  lost ' }),
    'API Error: Connection lost',
  );
  assert.equal(agentErrorText({ message: '', data: { errorKind: 'rate_limit' } }), 'rate limit');
  assert.equal(agentErrorText({}), null);
  assert.equal(agentErrorText(null), null);
  const long = agentErrorText({ message: 'x'.repeat(900) });
  assert.equal(long.length, 500);
  assert.ok(long.endsWith('…'));
});

test('a failed prompt keeps the agent words on agentMessage, not message, and logs none of them', async () => {
  const { agent, started, logs } = await startedRun();
  const prompt = agent.sent.find((m) => m.method === 'session/prompt');
  agent.reply({
    id: prompt.id,
    error: {
      code: -32603,
      message: 'Login expired · Run /login',
      data: { errorKind: 'authentication_failed' },
    },
  });
  agent.child.emit('close', 1);
  await assert.rejects(started.done, (err) => {
    assert.equal(err.acpReason, 'acp_protocol_error');
    assert.equal(err.agentMessage, 'Login expired · Run /login');
    assert.ok(!err.message.includes('Login'));
    return true;
  });
  assert.ok(logs.every((line) => !String(line).includes('Login expired')));
});

test('steer sends _session/steering only when the agent advertises it', async () => {
  const supported = await startedRun({ initMeta: { steering: { supported: true } } });
  assert.equal(supported.started.canSteer, true);
  const steering = supported.started.steer('also run lint');
  await tick();
  const sent = supported.agent.sent.find((m) => m.method === '_session/steering');
  assert.deepEqual(sent.params, {
    sessionId: 'sess-1',
    prompt: [{ type: 'text', text: 'also run lint' }],
  });
  supported.agent.reply({ id: sent.id, result: {} });
  await steering;

  const plain = await startedRun();
  assert.equal(plain.started.canSteer, false);
  await assert.rejects(plain.started.steer('hi'), (err) => err.acpReason === 'steer_unsupported');
  assert.equal(plain.agent.sent.filter((m) => m.method === '_session/steering').length, 0);
  for (const run of [supported, plain]) {
    run.started.cancel();
    await assert.rejects(run.started.done, (err) => err.acpReason === 'acp_cancelled');
  }
});

test('early stop reasons are the ones that end a turn before the answer', () => {
  assert.deepEqual([...EARLY_STOP_REASONS].sort(), ['max_tokens', 'max_turn_requests', 'refusal']);
  assert.equal(EARLY_STOP_REASONS.has('end_turn'), false);
});

test('failed() carries detail only when there is one', () => {
  assert.equal(failed('spawn_failed', 'Login expired').detail, 'Login expired');
  assert.equal('detail' in failed('spawn_failed'), false);
  assert.equal('detail' in failed('spawn_failed', ''), false);
});

test('elapsedLabel words a subagent run', () => {
  const start = '2026-12-08T00:00:00.000Z';
  assert.equal(elapsedLabel(start, '2026-12-08T00:00:42.900Z'), '42s');
  assert.equal(elapsedLabel(start, '2026-12-08T00:04:12.000Z'), '4m 12s');
  assert.equal(elapsedLabel(start, '2026-12-08T01:03:59.000Z'), '1h 3m');
  assert.equal(elapsedLabel(start, null, Date.parse(start) + 5000), '5s');
  assert.equal(elapsedLabel(undefined, null), '');
  assert.equal(elapsedLabel(start, '2026-12-07T23:59:00.000Z'), '0s');
});
