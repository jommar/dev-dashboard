// chat-items.mjs — what the chat shows of a Claude session, as pure functions: one stdout line
// of a turn's process becomes the events the browser gets (`liveMessages`), and a session's
// transcript becomes the items of its history (`historyItems`). Both build the same items (a user
// message, an assistant text, a tool call with its result), so a reply looks the same live and
// after a reload.
//
// Nothing here reads a file, runs a process or logs: a raw CLI event never leaves this module, only
// the normalized `item`, `delta` and the turn's outcome do.

// A tool's input and result are each cut to this many characters, and a turn's error text to its own.
const TEXT_LIMIT = 8192;
const ERROR_LIMIT = 2000;
// The history keeps the newest of this many items.
const HISTORY_ITEM_LIMIT = 300;
const NON_TEXT_RESULT = '[non-text result]';

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function cutText(text) {
  return text.length > TEXT_LIMIT
    ? { text: text.slice(0, TEXT_LIMIT), cut: true }
    : { text, cut: false };
}

// A tool result's text: a string as it is, a list of text blocks joined, anything else a marker.
function resultText(content) {
  if (typeof content === 'string') return content;
  if (
    Array.isArray(content) &&
    content.length &&
    content.every((block) => block?.type === 'text' && typeof block.text === 'string')
  )
    return content.map((block) => block.text).join('\n');
  return NON_TEXT_RESULT;
}

// A transcript record's time as ISO text, or null when it has none that parses.
function stampOf(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function toolItem({ id, name, input, parentId = null, startedAt = null }) {
  const { text, cut } = cutText(JSON.stringify(input ?? {}, null, 2));
  return {
    id,
    kind: 'tool',
    name,
    input: text,
    result: null,
    truncated: cut,
    ...(parentId && { parentId }),
    ...(startedAt && { startedAt }),
  };
}

// The same tool item once its result is known (`endedAt`: when, if the record says).
function withResult(item, block, endedAt = null) {
  const { text, cut } = cutText(resultText(block.content));
  return {
    ...item,
    result: { text, isError: block.is_error === true },
    truncated: item.truncated || cut,
    ...(endedAt && { endedAt }),
  };
}

// The items of one assistant message: its text, and each tool call (a thinking block is nothing).
function itemsOfAssistant({ message, uuid, timestamp }, parentId = null) {
  const startedAt = stampOf(timestamp);
  const content = Array.isArray(message?.content) ? message.content : [];
  const items = [];
  for (const block of content) {
    if (block?.type === 'text' && block.text && typeof uuid === 'string') {
      items.push({
        id: uuid,
        kind: 'assistant',
        text: block.text,
        ...(parentId && { parentId }),
        ...(startedAt && { startedAt }),
      });
    } else if (block?.type === 'tool_use' && typeof block.id === 'string') {
      items.push(
        toolItem({
          id: block.id,
          name: String(block.name),
          input: block.input,
          parentId,
          startedAt,
        }),
      );
    }
  }
  return items;
}

const resultBlocks = ({ message }) =>
  (Array.isArray(message?.content) ? message.content : []).filter(
    (block) => block?.type === 'tool_result' && typeof block.tool_use_id === 'string',
  );

// What the turn's `result` line says: how the turn ended, and the facts the `state` event carries.
function noteResult(line, turn) {
  const aborted =
    typeof line.terminal_reason === 'string' && line.terminal_reason.startsWith('aborted');
  const outcome = aborted ? 'stopped' : line.is_error === true ? 'failed' : 'completed';
  turn.outcome = outcome;
  turn.reason = outcome === 'failed' ? 'api_error' : null;
  turn.error =
    outcome === 'failed' && typeof line.result === 'string'
      ? line.result.slice(0, ERROR_LIMIT)
      : null;
  turn.denials = (Array.isArray(line.permission_denials) ? line.permission_denials : [])
    .map((denial) => denial?.tool_name)
    .filter((name) => typeof name === 'string');
  turn.costUsd = Number.isFinite(line.total_cost_usd) ? line.total_cost_usd : null;
}

// One stdout line of the turn's process, as the events it becomes: `[{ event, data }]`, usually
// none. `turn` is one object kept for the whole turn: it remembers the tool items sent (a result
// comes as the same item again) and, once the `result` line is seen, holds `outcome`, `reason`,
// `error`, `denials` and `costUsd`. Subagent traffic carries `parentId` from `parent_tool_use_id`;
// lines that are not JSON or have no chat use are ignored.
export function liveMessages(text, turn) {
  let line;
  try {
    line = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isObject(line)) return [];
  const parentId =
    typeof line.parent_tool_use_id === 'string' && line.parent_tool_use_id
      ? line.parent_tool_use_id
      : null;
  if (line.type === 'stream_event') {
    const { event } = line;
    return event?.type === 'content_block_delta' &&
      event.delta?.type === 'text_delta' &&
      typeof event.delta.text === 'string'
      ? [{ event: 'delta', data: { text: event.delta.text, ...(parentId && { parentId }) } }]
      : [];
  }
  if (line.type === 'assistant') {
    const items = itemsOfAssistant(line, parentId);
    turn.tools ??= new Map();
    for (const item of items) if (item.kind === 'tool') turn.tools.set(item.id, item);
    return items.map((item) => ({ event: 'item', data: { item } }));
  }
  if (line.type === 'user') {
    const messages = [];
    for (const block of resultBlocks(line)) {
      const known = turn.tools?.get(block.tool_use_id);
      if (!known) continue;
      const base = parentId && !known.parentId ? { ...known, parentId } : known;
      const item = withResult(base, block);
      turn.tools.set(item.id, item);
      messages.push({ event: 'item', data: { item } });
    }
    return messages;
  }
  if (line.type === 'result') noteResult(line, turn);
  return [];
}

// The transcript's lines that have a uuid, by uuid; a line without one is bookkeeping, not a node.
function transcriptNodes(text) {
  const nodes = new Map();
  const order = [];
  for (const raw of text.split('\n')) {
    let line;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isObject(line) || typeof line.uuid !== 'string') continue;
    nodes.set(line.uuid, line);
    order.push(line);
  }
  return { nodes, order };
}

// The newest branch of the transcript, root first: it starts at the last user or assistant line that
// is not a sidechain (unless `allowSidechain` is true, used for subagent transcripts) and follows
// `parentUuid` up. A resume that interleaves two writers leaves the older branch behind.
function newestBranch(text, { allowSidechain = false } = {}) {
  const { nodes, order } = transcriptNodes(text);
  const leaf = order.findLast(
    (line) =>
      (line.type === 'user' || line.type === 'assistant') &&
      (allowSidechain || line.isSidechain !== true),
  );
  const branch = [];
  const seen = new Set();
  for (let node = leaf; node && !seen.has(node.uuid); node = nodes.get(node.parentUuid)) {
    seen.add(node.uuid);
    branch.push(node);
  }
  return branch.reverse();
}

function userText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string' && block.text)
    .map((block) => block.text);
  return parts.length > 0 ? parts.join('\n') : null;
}

function parseBranchItems(branch, defaultParentId = null) {
  const items = [];
  const tools = new Map();
  for (const line of branch) {
    const parentId =
      (typeof line.parent_tool_use_id === 'string' && line.parent_tool_use_id) ||
      defaultParentId ||
      null;
    if (line.type === 'assistant' && line.message?.model !== '<synthetic>') {
      for (const item of itemsOfAssistant(line, parentId)) {
        items.push(item);
        if (item.kind === 'tool') tools.set(item.id, item);
      }
    } else if (line.type === 'user') {
      if (line.isMeta !== true) {
        const promptText = userText(line.message?.content);
        if (promptText !== null) {
          items.push({
            id: line.uuid,
            kind: 'user',
            text: promptText,
            ...(parentId && { parentId }),
          });
        }
      }
      for (const block of resultBlocks(line)) {
        const tool = tools.get(block.tool_use_id);
        if (tool) {
          const updated = withResult(tool, block, stampOf(line.timestamp));
          const idx = items.indexOf(tool);
          if (idx !== -1) items[idx] = updated;
          tools.set(updated.id, updated);
        }
      }
    }
  }
  return items;
}

// The items of a session's transcript (the text of its `.jsonl`): the newest branch only, in order.
// A user line with string content or text content blocks (and no `isMeta`) is a user item; an
// assistant line gives its text and tool calls (a `<synthetic>` one gives nothing); a tool result
// goes inside its tool item. Optional `subagents` (`Array<{ parentToolUseId, text }>`) are parsed
// with `isSidechain: true` allowed and recursively interleaved right after their launching `tool`
// item before keeping at most the newest 300 items.
export function historyItems(text, subagents = []) {
  const mainItems = parseBranchItems(newestBranch(text));
  let combined = mainItems;
  if (Array.isArray(subagents) && subagents.length > 0) {
    const byParent = new Map();
    for (const sub of subagents) {
      if (
        !sub ||
        typeof sub.parentToolUseId !== 'string' ||
        !sub.parentToolUseId ||
        typeof sub.text !== 'string'
      ) {
        continue;
      }
      const subItems = parseBranchItems(
        newestBranch(sub.text, { allowSidechain: true }),
        sub.parentToolUseId,
      );
      if (subItems.length === 0) continue;
      const existing = byParent.get(sub.parentToolUseId);
      if (existing) existing.push(...subItems);
      else byParent.set(sub.parentToolUseId, subItems);
    }
    if (byParent.size > 0) {
      const consumed = new Set();
      const expand = (list) => {
        const out = [];
        for (const item of list) {
          out.push(item);
          if (item.kind === 'tool' && byParent.has(item.id) && !consumed.has(item.id)) {
            consumed.add(item.id);
            out.push(...expand(byParent.get(item.id)));
          }
        }
        return out;
      };
      combined = expand(mainItems);
      for (const [parentId, subItems] of byParent) {
        if (!consumed.has(parentId)) {
          consumed.add(parentId);
          combined.push(...expand(subItems));
        }
      }
    }
  }
  const truncated = combined.length > HISTORY_ITEM_LIMIT;
  return { items: truncated ? combined.slice(-HISTORY_ITEM_LIMIT) : combined, truncated };
}
