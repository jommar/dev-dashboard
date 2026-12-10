// chat-stream.js — this dashboard tab's end of one chat's server-sent events (GET
// /api/claude/chat/stream?session=<id>).
//
// The server speaks eight events, always `hello` first: `hello` (the whole chat so far), `item` (a
// message, thought, tool call, or subagent item, an upsert by id), `delta` (more text of a reply or
// subagent reply being written), `thought` (more text of live reasoning), `plan` (latest agent plan
// entries), `commands` (available slash commands for the session), `permission` (interactive tool
// permission request updates), and `state` (a turn starts or ends). `chatReducer` folds each into
// one view; `createChatStream` is the hello-first client over an EventSource-like. Both are pure of
// the page: `open` makes the source.

const KINDS = ['hello', 'item', 'delta', 'thought', 'plan', 'state', 'commands', 'permission'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACP_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

// The Chat screen's address for a session, and the session an address names (null for none or junk).
export const chatHref = (session) => `#/chat?session=${session}`;
export const chatSessionFromQuery = (query) => {
  const session = new URLSearchParams(query).get('session');
  if (!session) return null;
  if (UUID.test(session)) return session;
  return ACP_SESSION_ID.test(session) && !session.includes('..') ? session : null;
};

// How long a subagent ran, from its tool item's ISO `startedAt` to `endedAt` (or `now`, in ms, while it
// runs): "42s", "4m 12s", "1h 3m". Empty when there is no usable start.
export function elapsedLabel(startedAt, endedAt, now = Date.now()) {
  const start = Date.parse(startedAt);
  const end = endedAt ? Date.parse(endedAt) : now;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '';
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// The line the Chat head shows for a turn's `costUsd`, which the CLI reports as the session's total so
// far (cumulative, not this turn's). Empty for anything that is not a finite, non-negative number, so
// a chat this process has not run a turn on shows nothing.
export function costLabel(cost) {
  if (!Number.isFinite(cost) || cost < 0) return '';
  return `Session cost so far ${cost < 0.01 ? 'under $0.01' : `$${cost.toFixed(2)}`}`;
}

// The view after one event, `{ type, data }` (the event's name and its parsed JSON). `view` is null
// before `hello`, and every other event leaves it null: a stream that has not said hello has said
// nothing yet. The view is the hello's fields plus `tail` (top-level reply being written),
// `subagentTails` (live text keyed by `parentId`), `thoughtTail` (live top-level reasoning),
// `subagentThoughtTails` (live reasoning keyed by `parentId`), `plan` (latest agent plan entries),
// `commands` (session slash commands), and `permissions` (pending interactive permission prompts).
// Never edits `view`.
export function chatReducer(view, { type, data }) {
  if (type === 'hello') {
    return {
      ...data,
      tail: '',
      subagentTails: {},
      thoughtTail: '',
      subagentThoughtTails: {},
      plan: Array.isArray(data.plan) ? data.plan : [],
      commands: Array.isArray(data.commands) ? data.commands : [],
      permissions: Array.isArray(data.pendingPermissions) ? data.pendingPermissions : [],
    };
  }
  if (!view) return null;
  switch (type) {
    case 'item': {
      const { item } = data;
      const at = view.items.findIndex(({ id }) => id === item.id);
      const items =
        at < 0 ? [...view.items, item] : view.items.map((it, index) => (index === at ? item : it));
      let tail = view.tail;
      let subagentTails = view.subagentTails ?? {};
      let thoughtTail = view.thoughtTail ?? '';
      let subagentThoughtTails = view.subagentThoughtTails ?? {};
      if (item.kind === 'assistant') {
        if (item.parentId) {
          if (Object.hasOwn(subagentTails, item.parentId)) {
            const nextTails = { ...subagentTails };
            delete nextTails[item.parentId];
            subagentTails = nextTails;
          }
        } else {
          tail = '';
        }
      } else if (item.kind === 'thought') {
        if (item.parentId) {
          if (Object.hasOwn(subagentThoughtTails, item.parentId)) {
            const nextThoughtTails = { ...subagentThoughtTails };
            delete nextThoughtTails[item.parentId];
            subagentThoughtTails = nextThoughtTails;
          }
        } else {
          thoughtTail = '';
        }
      }
      return { ...view, items, tail, subagentTails, thoughtTail, subagentThoughtTails };
    }
    case 'delta': {
      const text = typeof data?.text === 'string' ? data.text : '';
      if (!text) return view;
      if (data.parentId) {
        const prev = view.subagentTails ?? {};
        return {
          ...view,
          subagentTails: {
            ...prev,
            [data.parentId]: (prev[data.parentId] ?? '') + text,
          },
        };
      }
      return { ...view, tail: view.tail + text };
    }
    case 'thought': {
      const text = typeof data?.text === 'string' ? data.text : '';
      if (!text) return view;
      if (data.parentId) {
        const prev = view.subagentThoughtTails ?? {};
        return {
          ...view,
          subagentThoughtTails: {
            ...prev,
            [data.parentId]: (prev[data.parentId] ?? '') + text,
          },
        };
      }
      return { ...view, thoughtTail: (view.thoughtTail ?? '') + text };
    }
    case 'plan':
      return {
        ...view,
        plan: Array.isArray(data?.entries) ? data.entries : [],
      };
    case 'commands':
      return {
        ...view,
        commands: Array.isArray(data?.commands) ? data.commands : [],
      };
    case 'permission': {
      const current = view.permissions ?? [];
      if (data?.status === 'pending' && typeof data.requestId === 'string') {
        const entry = {
          requestId: data.requestId,
          status: 'pending',
          toolCall: data.toolCall ?? null,
          options: Array.isArray(data.options) ? data.options : [],
          createdAt: data.createdAt ?? null,
        };
        const at = current.findIndex((p) => p.requestId === data.requestId);
        const permissions =
          at < 0 ? [...current, entry] : current.map((p, index) => (index === at ? entry : p));
        return { ...view, permissions };
      }
      if (data?.status === 'resolved' || data?.status === 'cancelled') {
        const permissions = current.filter((p) => p.requestId !== data.requestId);
        return permissions.length === current.length ? view : { ...view, permissions };
      }
      return view;
    }
    case 'state': {
      // A turn this dashboard runs is one it streams and can stop, so working here is live.
      if (data.state === 'working') return { ...view, state: 'working', live: true };
      // A reply cut short (Stop, a failure) never became an item; what was written stays, as one.
      const flushed = [];
      if (view.tail) {
        flushed.push({ id: `partial-${view.items.length}`, kind: 'assistant', text: view.tail });
      }
      const subTails = view.subagentTails ?? {};
      let subIdx = 0;
      for (const [parentId, text] of Object.entries(subTails)) {
        if (!text) continue;
        flushed.push({
          id: `partial-sub-${parentId}-${subIdx++}`,
          kind: 'assistant',
          text,
          parentId,
        });
      }
      return {
        ...view,
        state: 'idle',
        live: false,
        turn: data.turn,
        items: flushed.length ? [...view.items, ...flushed] : view.items,
        tail: '',
        subagentTails: {},
        thoughtTail: '',
        subagentThoughtTails: {},
        permissions: [],
      };
    }
    default:
      return view;
  }
}

// Groups flat transcript items + live `subagentTails` into a forest of `{ item, children, tail }`
// nodes while preserving insertion order, supporting arbitrary nesting depth, synthesizing fallback
// subagent containers when a parent item is missing (e.g. truncated history), and guarding against
// cyclic `parentId` chains.
export function buildChatTree(items = [], subagentTails = {}) {
  const nodesById = new Map();
  const ordered = [];
  for (const item of items) {
    if (!item || typeof item.id !== 'string') continue;
    const node = { item, children: [], tail: '' };
    nodesById.set(item.id, node);
    ordered.push(node);
  }

  const attachedParent = new Map();
  const wouldCycle = (childId, parentId) => {
    const seen = new Set([childId]);
    let cursor = parentId;
    while (cursor) {
      if (seen.has(cursor)) return true;
      seen.add(cursor);
      cursor = attachedParent.get(cursor);
    }
    return false;
  };

  const roots = [];
  const syntheticParents = new Set();
  for (const node of ordered) {
    const parentId = node.item.parentId;
    if (!parentId || wouldCycle(node.item.id, parentId)) {
      roots.push(node);
      continue;
    }
    let parent = nodesById.get(parentId);
    if (!parent) {
      parent = {
        item: {
          id: parentId,
          kind: 'subagent',
          name: 'Subagent',
          task: parentId,
          status: 'done',
        },
        children: [],
        tail: '',
      };
      nodesById.set(parentId, parent);
      syntheticParents.add(parentId);
      roots.push(parent);
    }
    attachedParent.set(node.item.id, parentId);
    parent.children.push(node);
  }

  for (const [parentId, tailText] of Object.entries(subagentTails ?? {})) {
    if (!tailText) continue;
    let parent = nodesById.get(parentId);
    if (!parent) {
      parent = {
        item: {
          id: parentId,
          kind: 'subagent',
          name: 'Subagent',
          task: parentId,
          status: 'running',
        },
        children: [],
        tail: tailText,
      };
      nodesById.set(parentId, parent);
      roots.push(parent);
    } else {
      parent.tail = tailText;
      if (syntheticParents.has(parentId)) {
        parent.item = { ...parent.item, status: 'running' };
      }
    }
  }

  return roots;
}

function tallyTurnNode(node, turn) {
  if (!node?.item) return;
  if (node.item.kind === 'tool') {
    turn.toolCount += 1;
    if (node.item.result?.isError) turn.failedToolCount += 1;
    if (node.children?.length > 0 || node.tail) turn.subagentCount += 1;
  } else if (node.item.kind === 'subagent') {
    turn.subagentCount += 1;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) tallyTurnNode(child, turn);
  }
}

const SUBAGENT_ACTIVE_STATUSES = new Set(['running', 'pending', 'in_progress']);

function isSubagentRoot(node) {
  if (!node?.item) return false;
  if (node.item.kind === 'subagent') return true;
  return node.item.kind === 'tool' && (node.children?.length > 0 || Boolean(node.tail));
}

function nodeHasActiveDescendant(node) {
  if (!node?.item) return false;
  if (node.tail) return true;
  if (
    node.item.kind === 'tool' &&
    (!node.item.result || SUBAGENT_ACTIVE_STATUSES.has(node.item.status))
  ) {
    return true;
  }
  if (node.item.kind === 'subagent' && SUBAGENT_ACTIVE_STATUSES.has(node.item.status)) {
    return true;
  }
  return Boolean(node.children?.some(nodeHasActiveDescendant));
}

function subagentCompletionMs(node) {
  if (!isSubagentRoot(node) || nodeHasActiveDescendant(node)) return null;
  let maxMs = null;
  const walk = (n) => {
    if (!n?.item) return;
    for (const stamp of [n.item.endedAt, n.item.startedAt]) {
      if (!stamp) continue;
      const ms = Date.parse(stamp);
      if (Number.isFinite(ms) && (maxMs === null || ms > maxMs)) maxMs = ms;
    }
    if (n.children) for (const c of n.children) walk(c);
  };
  walk(node);
  return maxMs;
}

function nodeTimestampMs(node) {
  const stamp = node?.item?.startedAt ?? node?.item?.endedAt;
  if (!stamp) return null;
  const ms = Date.parse(stamp);
  return Number.isFinite(ms) ? ms : null;
}

// Relocates finished subagents from their launch position to right after the last sibling
// whose timestamp is at or before the subagent's completion timestamp.
function orderTurnNodes(nodes) {
  if (nodes.length < 2) return nodes;
  const ordered = nodes.slice();
  const moved = new Set();
  for (let i = 0; i < ordered.length; i += 1) {
    const node = ordered[i];
    if (moved.has(node)) continue;
    const doneMs = subagentCompletionMs(node);
    if (doneMs === null) continue;
    let targetIdx = i;
    for (let j = i + 1; j < ordered.length; j += 1) {
      const sibling = ordered[j];
      const siblingMs = subagentCompletionMs(sibling) ?? nodeTimestampMs(sibling);
      if (siblingMs !== null && siblingMs < doneMs) {
        targetIdx = j;
      }
    }
    if (targetIdx > i) {
      ordered.splice(i, 1);
      ordered.splice(targetIdx, 0, node);
      moved.add(node);
      i -= 1;
    }
  }
  return ordered;
}

function buildTurnSegments(turnId, rawNodes) {
  const ordered = orderTurnNodes(rawNodes);
  const segments = [];
  let activity = null;
  let activityIndex = 0;
  for (const node of ordered) {
    if (node.item.kind === 'assistant') {
      activity = null;
      segments.push({ kind: 'assistant', node });
    } else {
      if (!activity) {
        activity = {
          kind: 'activity',
          id: activityIndex === 0 ? turnId : `${turnId}-seg-${activityIndex}`,
          nodes: [],
          toolCount: 0,
          subagentCount: 0,
          failedToolCount: 0,
        };
        activityIndex += 1;
        segments.push(activity);
      }
      activity.nodes.push(node);
      tallyTurnNode(node, activity);
    }
  }
  return segments;
}

// Partitions root nodes from `buildChatTree` into ordered execution turns without mutating `tree`.
// Each `user` node opens a new turn; leading non-user nodes form an initial turn with `userNode: null`.
export function groupChatTurns(tree = []) {
  if (!Array.isArray(tree) || !tree.length) return [];
  const turns = [];
  let current = null;
  const rawByTurn = new Map();
  const openTurn = (userNode) => {
    const turn = {
      id: userNode?.item?.id || 'turn-initial',
      userNode,
      steps: [],
      assistantNodes: [],
      segments: [],
      toolCount: 0,
      subagentCount: 0,
      failedToolCount: 0,
    };
    turns.push(turn);
    rawByTurn.set(turn, []);
    current = turn;
  };
  for (const node of tree) {
    if (!node?.item) continue;
    if (node.item.kind === 'user') {
      openTurn(node);
      continue;
    }
    if (!current) openTurn(null);
    rawByTurn.get(current).push(node);
    if (node.item.kind === 'assistant') {
      current.assistantNodes.push(node);
    } else {
      current.steps.push(node);
      tallyTurnNode(node, current);
    }
  }
  for (const turn of turns) {
    turn.segments = buildTurnSegments(turn.id, rawByTurn.get(turn));
  }
  return turns;
}

// Opens the source on `listen(fn)` and hands `fn({ type, data })` every event after the first hello (a
// later hello, after the browser reconnected, is handed on again). `close()` closes the source once and
// silences the stream.
export function createChatStream({ open }) {
  let source = null;
  let closed = false;

  function listen(fn) {
    const opened = open();
    source = opened;
    let greeted = false;
    for (const type of KINDS)
      opened.addEventListener(type, (event) => {
        if (closed) return;
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        if (type === 'hello') greeted = true;
        if (greeted) fn({ type, data });
      });
  }

  function close() {
    if (closed) return;
    closed = true;
    source?.close();
  }

  return { listen, close };
}
