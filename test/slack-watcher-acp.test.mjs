import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSlackWatcher } from '../backend/slack-watcher.mjs';
import { createSlackWatchStore } from '../backend/slack-watch-store.mjs';
import { createAcpClient } from '../backend/acp-client.mjs';
import { createAcpWorkflow } from '../backend/acp-workflow.mjs';
import { fileURLToPath } from 'node:url';

const MOCK_AGENT = fileURLToPath(new URL('./acp-mock-agent.mjs', import.meta.url));
const SLACK_LINK = 'https://example.slack.com/archives/C12345678/p1700000000000100';

function makeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      const handle = { id: nextId++, fn, ms, unref() {} };
      pending.set(handle.id, handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) pending.delete(handle.id);
    },
    async flushAll() {
      for (const [id, h] of [...pending]) {
        pending.delete(id);
        await h.fn();
      }
    },
  };
}

test('slack-watcher lists and wakes finished ACP workflow sessions via acpWorkflow.resume', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-acp-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const stateDir = path.join(root, 'claude');
  fs.mkdirSync(path.join(home, 'pathwise'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'TAP-800'), { recursive: true });

  let currentMs = 1_000_000;
  const now = () => currentMs;

  // Seed persisted ACP session in launch.json so acpWorkflow knows how to resume it
  const acpSessionId = '22222222-2222-4222-8222-222222222222';
  const cmd = `${process.execPath} ${MOCK_AGENT} --stdio --agent-name=slack-acp --session-id=${acpSessionId}`;
  fs.writeFileSync(
    path.join(stateDir, 'TAP-800', 'launch.json'),
    JSON.stringify({
      'investigate-and-plan': {
        name: 'TAP-800-investigate-and-plan',
        launchedAt: currentMs - 60_000,
        id: '22222222',
        acpSessionId,
        acpAgent: 'custom',
        acpLabel: 'Custom',
        acpCommand: cmd,
        acpState: 'done',
      },
    }),
  );

  const acpClient = createAcpClient();
  const acpWorkflow = createAcpWorkflow({ acpClient, stateDir, home, now });
  t.after(() => acpWorkflow.close());

  const store = createSlackWatchStore({ home, now });
  await store.addLink({
    key: 'C12345678:1700000000.000100',
    channelId: 'C12345678',
    threadTs: '1700000000.000100',
    link: SLACK_LINK,
  });
  await store.attach('C12345678:1700000000.000100', acpSessionId);

  const legacyCalls = [];
  const watcher = createSlackWatcher({
    slack: {
      lastInThread: async () => ({
        ok: true,
        asOf: '1700000000.000100',
        me: 'U_BOT',
        last: { ts: '1700000005.000200', user: 'U_HUMAN', text: 'please check' },
      }),
    },
    store,
    settings: {
      getPublicSettings: () => ({
        slackWatch: {
          intervalSeconds: 60,
          paused: false,
          noticeTemplate: 'New reply on {link}',
        },
      }),
    },
    sessions: {
      listSessions: async () => ({ source: 'map', sessions: [] }),
      resume: async (args) => {
        legacyCalls.push(args);
        return { status: 'delivered' };
      },
      stop: async () => ({ status: 'stopped' }),
    },
    acpWorkflow,
    now,
    timers: makeTimers(),
    claudeHomeReadable: () => true,
  });

  // Advance past initial SETTLE_MS builtAt window
  currentMs += 20_000;
  await watcher.tickOnce();

  assert.equal(legacyCalls.length, 0, 'legacy sessions.resume was NOT called for ACP session');
  const status = watcher.list();
  assert.equal(status.links[0].sessions[0].delivery.status, 'delivered');
  assert.equal(status.links[0].sessions[0].delivery.reason, 'resumed');
});

test('slack-watcher falls back to legacy sessions.* for non-ACP sessions when acpWorkflow is wired', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-legacy-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const stateDir = path.join(root, 'claude');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  let currentMs = 1_000_000;
  const now = () => currentMs;
  const acpWorkflow = createAcpWorkflow({ acpClient: createAcpClient(), stateDir, home, now });
  const legacyId = '11111111-1111-4111-8111-111111111111';

  const store = createSlackWatchStore({ home, now });
  await store.addLink({
    key: 'C12345678:1700000000.000100',
    channelId: 'C12345678',
    threadTs: '1700000000.000100',
    link: SLACK_LINK,
  });
  await store.attach('C12345678:1700000000.000100', legacyId);

  const legacyResumes = [];
  const watcher = createSlackWatcher({
    slack: {
      lastInThread: async () => ({
        ok: true,
        asOf: '1700000000.000100',
        me: 'U_BOT',
        last: { ts: '1700000005.000200', user: 'U_HUMAN', text: 'hello' },
      }),
    },
    store,
    settings: {
      getPublicSettings: () => ({
        slackWatch: {
          intervalSeconds: 60,
          paused: false,
          noticeTemplate: 'New reply on {link}',
        },
      }),
    },
    sessions: {
      listSessions: async () => ({
        source: 'claude',
        sessions: [{ sessionId: legacyId, state: 'finished', attached: true, activity: null }],
      }),
      resume: async (args) => {
        legacyResumes.push(args);
        return { status: 'delivered', reason: 'resumed' };
      },
      stop: async () => ({ status: 'stopped' }),
    },
    acpWorkflow,
    now,
    timers: makeTimers(),
    claudeHomeReadable: () => true,
  });

  currentMs += 20_000;
  await watcher.tickOnce();
  assert.equal(legacyResumes.length, 1);
  assert.equal(legacyResumes[0].sessionId, legacyId);
});
