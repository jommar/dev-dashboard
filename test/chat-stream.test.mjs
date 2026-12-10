// chat-stream.test.mjs — plan scenario 21: the Chat screen's client of the chat SSE stream.
// `chatReducer(view, event)` folds one event, `{ type, data }` (the SSE event name and its parsed
// JSON), into the view; `createChatStream({ open })` is the hello-first client over an EventSource.
// The source is a fake: nothing here touches a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as chatStream from '../ui/chat-stream.js';
import {
  buildChatTree,
  chatReducer,
  chatSessionFromQuery,
  costLabel,
  createChatStream,
} from '../ui/chat-stream.js';

const SESSION = '3f2b8c1a-5d4e-4f60-9a7b-1c2d3e4f5a6b';
const USER = { id: 'u1', kind: 'user', text: 'hello' };
const ANSWER = { id: 'a1', kind: 'assistant', text: 'Hi there' };
const hello = (overrides = {}) => ({
  session: SESSION,
  kind: 'chat',
  title: 'hello',
  state: 'idle',
  live: false,
  items: [USER],
  truncated: false,
  turn: null,
  ...overrides,
});
const say = (view, type, data) => chatReducer(view, { type, data });

// Freezes a view all the way down: a reducer that edits its input throws instead of passing.
const frozen = (value) => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
};

test('scenario 21: hello replaces the whole view, whatever it held', () => {
  const stale = say(say(null, 'hello', hello({ title: 'old' })), 'delta', { text: 'half a sent' });
  const view = say(stale, 'hello', hello({ title: 'new', items: [USER, ANSWER] }));
  assert.equal(view.session, SESSION);
  assert.equal(view.kind, 'chat');
  assert.equal(view.title, 'new');
  assert.equal(view.state, 'idle');
  assert.equal(view.live, false);
  assert.equal(view.truncated, false);
  assert.equal(view.turn, null);
  assert.deepEqual(view.items, [USER, ANSWER]);
  assert.equal(view.tail, '', 'the old tail is gone');
});

test('scenario 21: an item with a known id replaces in place, a new id appends, twice is once', () => {
  let view = say(null, 'hello', hello());
  const tool = { id: 'toolu_1', kind: 'tool', name: 'Read', input: '{}', result: null };
  view = say(view, 'item', { item: tool });
  view = say(view, 'item', { item: ANSWER });
  assert.deepEqual(
    view.items.map(({ id }) => id),
    ['u1', 'toolu_1', 'a1'],
  );
  const done = { ...tool, result: { text: 'ok', isError: false } };
  view = say(view, 'item', { item: done });
  view = say(view, 'item', { item: done });
  assert.deepEqual(
    view.items.map(({ id }) => id),
    ['u1', 'toolu_1', 'a1'],
    'the tool item kept its place',
  );
  assert.deepEqual(view.items[1], done);
});

test('scenario 21: a delta grows the tail; the assistant item or an idle state clears it', () => {
  let view = say(null, 'hello', hello({ state: 'working', live: true }));
  view = say(view, 'delta', { text: 'Hel' });
  view = say(view, 'delta', { text: 'lo' });
  assert.equal(view.tail, 'Hello');
  assert.deepEqual(view.items, [USER], 'the tail is not an item yet');

  const replied = say(view, 'item', { item: { id: 'a2', kind: 'assistant', text: 'Hello' } });
  assert.equal(replied.tail, '');
  assert.equal(replied.items.at(-1).id, 'a2');

  const turn = { outcome: 'stopped', reason: null, error: null, denials: [], costUsd: null };
  const stopped = say(view, 'state', { state: 'idle', turn });
  assert.equal(stopped.tail, '');
});

test('scenario 21: a working state is live; an idle state ends it and keeps the turn', () => {
  let view = say(null, 'hello', hello());
  view = say(view, 'state', { state: 'working' });
  assert.equal(view.state, 'working');
  assert.equal(view.live, true, 'a turn this dashboard runs is one it streams and can stop');
  const turn = {
    outcome: 'completed',
    reason: null,
    error: null,
    denials: ['Write'],
    costUsd: 0.1,
  };
  view = say(view, 'state', { state: 'idle', turn });
  assert.equal(view.state, 'idle');
  assert.equal(view.live, false);
  assert.deepEqual(view.turn, turn);
});

test('scenario 21: events before hello are ignored, and the reducer never edits its input', () => {
  assert.equal(say(null, 'item', { item: ANSWER }), null);
  assert.equal(say(null, 'delta', { text: 'x' }), null);
  assert.equal(say(null, 'state', { state: 'working' }), null);

  const view = frozen(say(null, 'hello', hello()));
  const next = say(view, 'item', { item: ANSWER });
  assert.deepEqual(view.items, [USER]);
  assert.deepEqual(next.items, [USER, ANSWER]);
});

test('an idle state keeps the part of a reply that never became an item, as an assistant item', () => {
  let view = say(null, 'hello', hello({ state: 'working', live: true }));
  const turn = { outcome: 'stopped', reason: null, error: null, denials: [], costUsd: null };
  const quiet = say(view, 'state', { state: 'idle', turn });
  assert.deepEqual(quiet.items, [USER], 'nothing written, nothing kept');

  view = say(view, 'delta', { text: 'One is the loneliest, two' });
  const stopped = say(view, 'state', { state: 'idle', turn });
  assert.equal(stopped.tail, '');
  assert.equal(stopped.items.length, view.items.length + 1);
  assert.equal(stopped.items.at(-1).kind, 'assistant');
  assert.equal(stopped.items.at(-1).text, 'One is the loneliest, two');
});

function fakeSource() {
  const source = {
    readyState: 0,
    closes: 0,
    listeners: {},
    addEventListener(type, listener) {
      (source.listeners[type] ||= []).push(listener);
    },
    close() {
      source.closes += 1;
      source.readyState = 2;
    },
    // What the server sends.
    say(type, payload) {
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
      for (const listener of source.listeners[type] || []) listener({ data });
    },
  };
  return source;
}

test('scenario 21: the stream hands on nothing before hello, then every event as it comes', () => {
  const source = fakeSource();
  let opened = 0;
  const stream = createChatStream({
    open: () => {
      opened += 1;
      return source;
    },
  });
  assert.equal(opened, 0, 'nothing is opened until someone listens');
  const heard = [];
  stream.listen((event) => heard.push(event));
  assert.equal(opened, 1);

  source.say('item', { item: ANSWER });
  source.say('delta', { text: 'early' });
  assert.deepEqual(heard, [], 'hello comes first');

  source.say('hello', hello());
  source.say('item', { item: ANSWER });
  source.say('delta', { text: 'x' });
  source.say('state', { state: 'working' });
  assert.deepEqual(heard, [
    { type: 'hello', data: hello() },
    { type: 'item', data: { item: ANSWER } },
    { type: 'delta', data: { text: 'x' } },
    { type: 'state', data: { state: 'working' } },
  ]);

  // The browser reconnects by itself and the server starts over with a hello.
  source.say('hello', hello({ title: 'again' }));
  assert.deepEqual(heard.at(-1), { type: 'hello', data: hello({ title: 'again' }) });
});

test('scenario 21: closing closes the source once and silences the stream', () => {
  const source = fakeSource();
  const stream = createChatStream({ open: () => source });
  const heard = [];
  stream.listen((event) => heard.push(event));
  source.say('hello', hello());
  stream.close();
  stream.close();
  assert.equal(source.closes, 1);
  source.say('item', { item: ANSWER });
  assert.equal(heard.length, 1, 'nothing after close');
});

test('cost label: dollars to the cent, "under $0.01" below a cent, nothing for a non-cost', () => {
  assert.equal(costLabel(0.4213), 'Session cost so far $0.42');
  assert.equal(costLabel(12), 'Session cost so far $12.00');
  assert.equal(costLabel(0.01), 'Session cost so far $0.01');
  assert.equal(costLabel(0.004), 'Session cost so far under $0.01');
  assert.equal(costLabel(0), 'Session cost so far under $0.01');
  for (const bad of [null, undefined, NaN, Infinity, -0.5, '0.42', {}])
    assert.equal(costLabel(bad), '');
});

test('chatSessionFromQuery accepts UUIDs and safe opaque ACP session IDs', () => {
  assert.equal(chatSessionFromQuery(`?session=${SESSION}`), SESSION);
  assert.equal(chatSessionFromQuery('?session=ses_01abcXYZ-._9'), 'ses_01abcXYZ-._9');
  for (const bad of ['', 'bad..id', 'a/b', 'has space', 'x'.repeat(129)]) {
    assert.equal(chatSessionFromQuery(`?session=${encodeURIComponent(bad)}`), null);
  }
});

test('chatReducer tracks session commands from hello and commands events', () => {
  const cmd1 = [{ name: 'review', description: 'Review PR', inputHint: '<pr>' }];
  const cmd2 = [{ name: 'plan', description: 'Plan work' }];
  let view = say(null, 'hello', hello({ commands: cmd1 }));
  assert.deepEqual(view.commands, cmd1);

  view = say(view, 'commands', { commands: cmd2 });
  assert.deepEqual(view.commands, cmd2);

  // Explicit empty array replaces previous commands.
  view = say(view, 'commands', { commands: [] });
  assert.deepEqual(view.commands, []);

  // Commands before hello are ignored.
  assert.equal(say(null, 'commands', { commands: cmd1 }), null);
});

test('chatReducer tracks pending interactive permissions across hello, permission, and idle', () => {
  const perm1 = {
    requestId: 'req-1',
    status: 'pending',
    toolCall: { toolCallId: 't1', name: 'Bash', title: 'Run tests', kind: 'execute' },
    options: [{ optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' }],
    createdAt: '2026-12-07T00:00:00.000Z',
  };
  const perm2 = {
    requestId: 'req-2',
    status: 'pending',
    toolCall: { toolCallId: 't2', name: 'Write', title: 'Write file', kind: 'edit' },
    options: [{ optionId: 'allow-2', kind: 'allow_once', name: 'Allow once' }],
    createdAt: '2026-12-07T00:00:01.000Z',
  };

  let view = frozen(
    say(null, 'hello', hello({ state: 'working', live: true, pendingPermissions: [perm1] })),
  );
  assert.deepEqual(view.permissions, [perm1]);

  // Upsert perm2 concurrently without disturbing perm1.
  view = frozen(say(view, 'permission', perm2));
  assert.deepEqual(view.permissions, [perm1, perm2]);

  // Resolve perm1 -> only perm2 remains.
  view = frozen(
    say(view, 'permission', { requestId: 'req-1', status: 'resolved', optionId: 'allow-1' }),
  );
  assert.deepEqual(view.permissions, [perm2]);

  // Idle clears any remaining permissions.
  view = say(view, 'state', {
    state: 'idle',
    turn: { outcome: 'stopped', reason: null, error: null, denials: [], costUsd: null },
  });
  assert.deepEqual(view.permissions, []);
});

test('chatReducer isolates subagent delta tails by parentId and flushes them on assistant item or idle', () => {
  let view = frozen(say(null, 'hello', hello({ state: 'working', live: true })));
  view = frozen(say(view, 'delta', { text: 'Top ' }));
  view = frozen(say(view, 'delta', { text: 'Sub1 ', parentId: 'toolu_p1' }));
  view = frozen(say(view, 'delta', { text: 'part2', parentId: 'toolu_p1' }));
  view = frozen(say(view, 'delta', { text: 'Sub2', parentId: 'toolu_p2' }));

  assert.equal(view.tail, 'Top ');
  assert.deepEqual(view.subagentTails, { toolu_p1: 'Sub1 part2', toolu_p2: 'Sub2' });

  // Finalizing subagent assistant item clears only that parentId's tail.
  view = frozen(
    say(view, 'item', {
      item: { id: 'sub-a1', kind: 'assistant', text: 'Sub1 part2', parentId: 'toolu_p1' },
    }),
  );
  assert.equal(view.tail, 'Top ');
  assert.deepEqual(view.subagentTails, { toolu_p2: 'Sub2' });

  // Idle flushes both top-level tail and remaining subagentTails.
  const idle = say(view, 'state', {
    state: 'idle',
    turn: { outcome: 'stopped', reason: null, error: null, denials: [], costUsd: null },
  });
  assert.equal(idle.tail, '');
  assert.deepEqual(idle.subagentTails, {});
  assert.equal(idle.items.at(-2).kind, 'assistant');
  assert.equal(idle.items.at(-2).text, 'Top ');
  assert.equal(idle.items.at(-1).kind, 'assistant');
  assert.equal(idle.items.at(-1).parentId, 'toolu_p2');
  assert.equal(idle.items.at(-1).text, 'Sub2');
});

test('createChatStream forwards commands and permission events only after hello', () => {
  const source = fakeSource();
  const stream = createChatStream({ open: () => source });
  const heard = [];
  stream.listen((event) => heard.push(event));

  source.say('commands', { commands: [{ name: 'ignored' }] });
  source.say('permission', { requestId: 'r0', status: 'pending' });
  assert.deepEqual(heard, []);

  source.say('hello', hello());
  source.say('commands', { commands: [{ name: 'review' }] });
  source.say('permission', { requestId: 'r1', status: 'pending', options: [] });
  assert.deepEqual(
    heard.map((e) => e.type),
    ['hello', 'commands', 'permission'],
  );
});

test('buildChatTree groups nested subagent items, attaches live tails, synthesizes missing parents, and resists cycles', () => {
  const items = [
    { id: 'u1', kind: 'user', text: 'Investigate' },
    { id: 't1', kind: 'tool', name: 'Agent', input: '{}', result: null },
    {
      id: 't2',
      kind: 'tool',
      name: 'Read',
      input: '{}',
      result: { text: 'ok', isError: false },
      parentId: 't1',
    },
    { id: 't3', kind: 'tool', name: 'Grep', input: '{}', result: null, parentId: 't2' },
    { id: 'a_sub', kind: 'assistant', text: 'Found it', parentId: 't1' },
    // Missing parent (e.g., truncated history) gets synthesized at this position.
    {
      id: 'orphan_child',
      kind: 'assistant',
      text: 'Orphan subagent reply',
      parentId: 'missing_parent',
    },
    // Cyclic items must not cause infinite recursion.
    { id: 'cyc1', kind: 'tool', name: 'A', input: '{}', result: null, parentId: 'cyc2' },
    { id: 'cyc2', kind: 'tool', name: 'B', input: '{}', result: null, parentId: 'cyc1' },
  ];

  const tree = buildChatTree(items, { t1: 'Still thinking...', live_only: 'Fresh subagent' });
  assert.deepEqual(
    tree.map((n) => n.item.id),
    ['u1', 't1', 'missing_parent', 'cyc2', 'live_only'],
  );

  const t1Node = tree[1];
  assert.equal(t1Node.tail, 'Still thinking...');
  assert.deepEqual(
    t1Node.children.map((n) => n.item.id),
    ['t2', 'a_sub'],
  );
  assert.deepEqual(
    t1Node.children[0].children.map((n) => n.item.id),
    ['t3'],
  );

  const synth = tree[2];
  assert.equal(synth.item.kind, 'subagent');
  assert.equal(synth.children[0].item.id, 'orphan_child');

  const cyc2Node = tree[3];
  assert.equal(cyc2Node.children[0].item.id, 'cyc1');

  const liveOnly = tree[4];
  assert.equal(liveOnly.item.kind, 'subagent');
  assert.equal(liveOnly.item.status, 'running');
  assert.equal(liveOnly.tail, 'Fresh subagent');
});

test('createChatStream forwards thought and plan events only after hello', () => {
  const source = fakeSource();
  const stream = createChatStream({ open: () => source });
  const heard = [];
  stream.listen((event) => heard.push(event));

  source.say('thought', { text: 'before hello' });
  source.say('plan', { entries: [{ content: 'Ignored', status: 'pending' }] });
  assert.deepEqual(heard, []);

  source.say('hello', hello());
  source.say('thought', { text: 'Checking files' });
  source.say('plan', { entries: [{ content: 'Read code', status: 'in_progress' }] });
  assert.deepEqual(heard, [
    { type: 'hello', data: hello() },
    { type: 'thought', data: { text: 'Checking files' } },
    { type: 'plan', data: { entries: [{ content: 'Read code', status: 'in_progress' }] } },
  ]);
});

test('chatReducer tracks thought tails by parentId, clears on thought item or idle, without mutating input', () => {
  assert.equal(say(null, 'thought', { text: 'ignored' }), null);

  let view = frozen(say(null, 'hello', hello({ state: 'working', live: true })));
  assert.equal(view.thoughtTail, '');
  assert.deepEqual(view.subagentThoughtTails, {});

  view = frozen(say(view, 'thought', { text: 'First ' }));
  view = frozen(say(view, 'thought', { text: 'thought' }));
  view = frozen(say(view, 'thought', { text: 'Sub ', parentId: 'toolu_p1' }));
  view = frozen(say(view, 'thought', { text: 'idea', parentId: 'toolu_p1' }));
  view = frozen(say(view, 'thought', { text: 'Other', parentId: 'toolu_p2' }));
  assert.equal(view.thoughtTail, 'First thought');
  assert.deepEqual(view.subagentThoughtTails, { toolu_p1: 'Sub idea', toolu_p2: 'Other' });

  // Finalized subagent thought clears only that parentId's live thought tail.
  view = frozen(
    say(view, 'item', {
      item: { id: 'th-sub1', kind: 'thought', text: 'Sub idea', parentId: 'toolu_p1' },
    }),
  );
  assert.equal(view.thoughtTail, 'First thought');
  assert.deepEqual(view.subagentThoughtTails, { toolu_p2: 'Other' });

  // Finalized top-level thought clears only top-level thoughtTail.
  view = frozen(
    say(view, 'item', {
      item: { id: 'th-1', kind: 'thought', text: 'First thought' },
    }),
  );
  assert.equal(view.thoughtTail, '');
  assert.deepEqual(view.subagentThoughtTails, { toolu_p2: 'Other' });

  // Idle clears any remaining live thought tails.
  view = frozen(say(view, 'thought', { text: 'Interrupted' }));
  const idle = say(view, 'state', {
    state: 'idle',
    turn: { outcome: 'stopped', reason: null, error: null, denials: [], costUsd: null },
  });
  assert.equal(idle.thoughtTail, '');
  assert.deepEqual(idle.subagentThoughtTails, {});
});

test('chatReducer initializes and updates plan from hello and plan events without mutating input', () => {
  assert.equal(say(null, 'plan', { entries: [{ content: 'No hello', status: 'pending' }] }), null);

  const emptyHello = frozen(say(null, 'hello', hello()));
  assert.deepEqual(emptyHello.plan, []);

  const initialPlan = [
    { content: 'Inspect reducer', status: 'completed', priority: 'high' },
    { content: 'Add tests', status: 'in_progress', priority: 'medium' },
  ];
  let view = frozen(say(null, 'hello', hello({ plan: initialPlan })));
  assert.deepEqual(view.plan, initialPlan);

  const updatedPlan = [
    { content: 'Inspect reducer', status: 'completed', priority: 'high' },
    { content: 'Add tests', status: 'completed', priority: 'medium' },
    { content: 'Run suite', status: 'pending', priority: 'low' },
  ];
  view = frozen(say(view, 'plan', { entries: updatedPlan }));
  assert.deepEqual(view.plan, updatedPlan);

  view = frozen(say(view, 'plan', { entries: [] }));
  assert.deepEqual(view.plan, []);
});

test('groupChatTurns partitions tree roots into ordered turns with counts and without mutating input', () => {
  assert.equal(typeof chatStream.groupChatTurns, 'function');
  assert.deepEqual(chatStream.groupChatTurns([]), []);

  const items = [
    { id: 'pre-th', kind: 'thought', text: 'Bootstrapping workflow' },
    {
      id: 'pre-t1',
      kind: 'tool',
      name: 'Read',
      input: '{}',
      result: { text: 'ok', isError: false },
    },
    { id: 'pre-a1', kind: 'assistant', text: 'Workflow ready' },
    { id: 'u1', kind: 'user', text: 'Check tests' },
    { id: 'th1', kind: 'thought', text: 'Running test suite' },
    {
      id: 't1',
      kind: 'tool',
      name: 'Bash',
      input: '{}',
      result: { text: 'pass', isError: false },
    },
    {
      id: 't2',
      kind: 'tool',
      name: 'Bash',
      input: '{}',
      result: { text: 'exit 1', isError: true },
    },
    { id: 'sub1', kind: 'subagent', name: 'Explorer', task: 'Find failing test', status: 'done' },
    { id: 'a1', kind: 'assistant', text: 'One test failed.' },
    { id: 'u2', kind: 'user', text: 'Summarize' },
    { id: 'a2', kind: 'assistant', text: 'All clear now.' },
  ];

  const tree = frozen(buildChatTree(items));
  const turns = chatStream.groupChatTurns(tree);

  assert.equal(turns.length, 3);
  assert.equal(new Set(turns.map((t) => t.id)).size, 3);
  for (const turn of turns) {
    assert.equal(typeof turn.id, 'string');
    assert.ok(turn.id.length > 0);
  }

  // Turn 0: leading non-user nodes form an initial turn with userNode: null.
  assert.equal(turns[0].userNode, null);
  assert.deepEqual(
    turns[0].steps.map((n) => n.item.id),
    ['pre-th', 'pre-t1'],
  );
  assert.deepEqual(
    turns[0].assistantNodes.map((n) => n.item.id),
    ['pre-a1'],
  );
  assert.equal(turns[0].toolCount, 1);
  assert.equal(turns[0].subagentCount, 0);
  assert.equal(turns[0].failedToolCount, 0);

  // Turn 1: user prompt + thought/tools/subagent steps + assistant response.
  assert.equal(turns[1].userNode.item.id, 'u1');
  assert.deepEqual(
    turns[1].steps.map((n) => n.item.id),
    ['th1', 't1', 't2', 'sub1'],
  );
  assert.deepEqual(
    turns[1].assistantNodes.map((n) => n.item.id),
    ['a1'],
  );
  assert.equal(turns[1].toolCount, 2);
  assert.equal(turns[1].subagentCount, 1);
  assert.equal(turns[1].failedToolCount, 1);

  // Turn 2: user prompt + direct assistant response with zero steps.
  assert.equal(turns[2].userNode.item.id, 'u2');
  assert.deepEqual(turns[2].steps, []);
  assert.deepEqual(
    turns[2].assistantNodes.map((n) => n.item.id),
    ['a2'],
  );
  assert.equal(turns[2].toolCount, 0);
  assert.equal(turns[2].subagentCount, 0);
  assert.equal(turns[2].failedToolCount, 0);
});

test('groupChatTurns preserves interleaved chat/activity segments and relocates finished subagents to completion order', () => {
  const runningItems = [
    { id: 'u1', kind: 'user', text: 'Run checks' },
    { id: 'a1', kind: 'assistant', text: 'Starting coder.', startedAt: '2026-01-01T00:00:01Z' },
    {
      id: 'agent1',
      kind: 'tool',
      name: 'Agent',
      title: 'Backend coder',
      input: '{}',
      result: null,
      startedAt: '2026-01-01T00:00:02Z',
    },
    {
      id: 'child1',
      kind: 'tool',
      name: 'Bash',
      input: '{}',
      result: null,
      parentId: 'agent1',
      startedAt: '2026-01-01T00:00:03Z',
    },
    { id: 'a2', kind: 'assistant', text: 'Checking status...', startedAt: '2026-01-01T00:00:10Z' },
    { id: 'a3', kind: 'assistant', text: 'Still waiting...', startedAt: '2026-01-01T00:00:20Z' },
  ];

  // While running, subagent stays at its launch position between a1 and a2.
  const runningTurns = chatStream.groupChatTurns(buildChatTree(runningItems));
  assert.deepEqual(
    runningTurns[0].segments.map((s) =>
      s.kind === 'assistant' ? s.node.item.id : s.nodes.map((n) => n.item.id),
    ),
    ['a1', ['agent1'], 'a2', 'a3'],
  );

  // Once finished at 00:00:25Z (after a2 and a3), it relocates after a3.
  const finishedItems = runningItems.map((it) =>
    it.id === 'agent1'
      ? { ...it, result: { text: 'Done', isError: false }, endedAt: '2026-01-01T00:00:25Z' }
      : it.id === 'child1'
        ? { ...it, result: { text: 'ok', isError: false }, endedAt: '2026-01-01T00:00:24Z' }
        : it,
  );
  const finishedTurns = chatStream.groupChatTurns(buildChatTree(finishedItems));
  assert.deepEqual(
    finishedTurns[0].segments.map((s) =>
      s.kind === 'assistant' ? s.node.item.id : s.nodes.map((n) => n.item.id),
    ),
    ['a1', 'a2', 'a3', ['agent1']],
  );
});
