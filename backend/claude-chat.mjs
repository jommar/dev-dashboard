// claude-chat.mjs — a conversation with a Claude session from the dashboard. A turn is one `claude -p`
// process (stream-json both ways): the message goes in on stdin, the CLI's lines are turned into the
// chat's events (the harness's `chat.liveMessages`, harness/claude-code/chat-items.mjs) and sent to
// every stream open on the session, and the process ends with the turn. Three kinds of session can be
// chatted with: a standalone chat, which the dashboard keeps a record of under
// `<stateDir>/chat/<uuid>.json` (no ticket, no listing entry, because the CLI does not list a `-p`
// run), any listed session, which includes every ticket session, and an orphan: a session a launch
// record names that the CLI no longer lists but whose transcript is on disk (`orphanSession`). A
// session is addressed by its UUID only; the directory it runs in comes from the record or the
// listing (`~/pathwise` for an orphan), never from a request.
//
// One writer per session: a turn holds `claudeSessions.beginTurn`, which every other writer (the
// launcher, the Slack watcher, a resume) reads as work in progress. A listed session that is idle is
// stopped first, so the turn continues it instead of copying it; one that is working is never touched.
//
// The module has no HTTP in it: a stream is a sink (`send(event, payload)`, false when the client is
// not keeping up, and `end()`), like the DevTools streams. Nothing is read, written or started until
// a call asks for it. Nothing said is logged: a failure is one `[claude]` line with the step, the
// reason, the exit code and the session's short id (see claude-log.mjs).

import { randomUUID } from 'node:crypto';
import fsDefault from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as spawnDefault } from 'node:child_process';
import { EARLY_STOP_REASONS, isAcpSessionId } from './acp-client.mjs';
import { resolveAcpAgent } from './acp-agents.mjs';
import {
  extractThoughtText,
  normalizePlanEntries,
  normalizeToolKind,
  normalizeToolLocations,
} from './acp-workflow.mjs';
import { fail as tooMany } from './browser-devtools.mjs';
import { DASHBOARD_DIR, withoutSecrets } from './config.mjs';
import { newestEntries, writeFileAtomic } from './credentials.mjs';
import { defaultClaudeLog, logClaudeFailure } from './claude-log.mjs';
import {
  CLAUDE_STATE_DIR,
  FINISH_POLL_LIMIT,
  failed,
  invalid,
  pause,
  refused,
} from './claude-launcher.mjs';
import { isTicketKey, resumeGoTo } from './claude-ticket-state.mjs';
import { defaultHarness, harnessIdOf, harnessStamp } from './harness/index.mjs';
import { settleSession } from './harness/session-entry.mjs';
import { isSessionId } from './slack-watch-store.mjs';

const MAX_MESSAGE_LENGTH = 32_000;
const MAX_TURNS = 4;
const MAX_STREAMS = 8;
// What a chat keeps: the records read and listed, the items of the turn in flight, the part of the
// transcript read, and the longest stdout line taken (a longer one is dropped).
const MAX_RECORDS = 500;
const MAX_LISTED = 100;
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_TURN_ITEMS = 500;
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const MAX_LINE_CHARS = 8 * 1024 * 1024;
const TITLE_LENGTH = 60;
// After SIGINT a process that has not closed is ended with SIGTERM.
const STOP_GRACE_MS = 5_000;
// How many finished turns are remembered for `hello`.
const MAX_FINISHED_TURNS = 100;
const MAX_COMMAND_SESSIONS = 100;
const MAX_COMMANDS_PER_SESSION = 200;
const MAX_TOOL_TEXT = 8192;
const MAX_SUBAGENT_TEXT = 64 * 1024;
const MAX_SUBAGENT_HISTORY_BYTES = 2 * 1024 * 1024;
const MAX_SUBAGENT_FILES = 64;
const OUTCOMES = ['completed', 'stopped', 'failed'];
const SUBAGENT_STATUSES = new Set(['running', 'completed', 'failed', 'cancelled', 'disconnected']);

function boundCommands(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const cmd of raw) {
    if (!cmd || typeof cmd.name !== 'string' || !cmd.name || /\s/.test(cmd.name)) continue;
    const name = cmd.name.slice(0, 128);
    if (seen.has(name)) continue;
    seen.add(name);
    const entry = {
      name,
      description: typeof cmd.description === 'string' ? cmd.description.slice(0, 512) : '',
    };
    if (typeof cmd.inputHint === 'string' && cmd.inputHint) {
      entry.inputHint = cmd.inputHint.slice(0, 256);
    }
    out.push(entry);
    if (out.length >= MAX_COMMANDS_PER_SESSION) break;
  }
  return out;
}

function extractParentId(update, updateSessionId, rootSessionId) {
  const metaParent =
    update?._meta?.claudeCode?.parentToolUseId ??
    update?.parentToolUseId ??
    update?.parent_tool_use_id;
  if (typeof metaParent === 'string' && metaParent) return metaParent;
  if (
    typeof updateSessionId === 'string' &&
    updateSessionId &&
    rootSessionId &&
    updateSessionId !== rootSessionId
  ) {
    return updateSessionId;
  }
  return null;
}

function normalizeSubagentStatus(status, fallback = 'running') {
  if (typeof status !== 'string') return fallback;
  const lowered = status.toLowerCase();
  if (lowered === 'done') return 'completed';
  if (lowered === 'error') return 'failed';
  return SUBAGENT_STATUSES.has(lowered) ? lowered : fallback;
}

function normalizePermissionToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return null;
  const raw = toolCall.rawInput ?? toolCall.input;
  let input = '';
  let truncated = false;
  if (raw !== undefined) {
    const rawStr = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
    const cut = cutToolText(rawStr);
    input = cut.text;
    truncated = cut.cut;
  }
  const locations = normalizeToolLocations(toolCall.locations);
  const parentId =
    toolCall._meta?.claudeCode?.parentToolUseId ??
    toolCall.parentToolUseId ??
    toolCall.parent_tool_use_id ??
    null;
  const name =
    toolCall._meta?.claudeCode?.toolName ??
    toolCall.toolName ??
    toolCall.name ??
    toolCall.title ??
    toolCall.kind ??
    'tool';
  return {
    toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : null,
    name: String(name),
    title: typeof toolCall.title === 'string' ? toolCall.title : String(name),
    kind: typeof toolCall.kind === 'string' ? toolCall.kind : null,
    input,
    truncated,
    locations,
    parentId: typeof parentId === 'string' && parentId ? parentId : null,
  };
}

function normalizePermissionOptions(options) {
  if (!Array.isArray(options)) return [];
  return options
    .filter((o) => o && typeof o.optionId === 'string' && o.optionId)
    .map((o) => ({
      optionId: o.optionId,
      kind: typeof o.kind === 'string' ? o.kind : 'allow_once',
      name: String(o.name ?? o.label ?? o.optionId),
    }));
}

const requireMessage = (message) => {
  if (typeof message !== 'string' || !message.trim() || message.length > MAX_MESSAGE_LENGTH)
    throw invalid('INVALID_MESSAGE', 'Invalid message.');
};

function cutToolText(text) {
  return text.length > MAX_TOOL_TEXT
    ? { text: text.slice(0, MAX_TOOL_TEXT), cut: true }
    : { text, cut: false };
}

function formatToolOutput(update) {
  if (typeof update?.content === 'string') return update.content;
  if (Array.isArray(update?.content)) {
    const texts = [];
    for (const block of update.content) {
      if (block?.content?.type === 'text' && typeof block.content.text === 'string') {
        texts.push(block.content.text);
      } else if (block?.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text);
      }
    }
    if (texts.length > 0) return texts.join('\n');
    return JSON.stringify(update.content);
  }
  if (update?.rawOutput !== undefined) {
    return typeof update.rawOutput === 'string'
      ? update.rawOutput
      : JSON.stringify(update.rawOutput);
  }
  return '';
}

// The first line of the first message, whitespace collapsed.
const titleOf = (message) =>
  message.trim().split('\n')[0].replace(/\s+/g, ' ').slice(0, TITLE_LENGTH);

function chatTitleOf(message, ticket) {
  if (!ticket) return titleOf(message);
  const trimmed = message.trim();
  const body = trimmed.startsWith(`Ticket: ${ticket}`)
    ? trimmed.replace(/^Ticket:[^\n]*(?:\n\(Orchestrator notes[^\n]*)?\s*/, '')
    : trimmed;
  const snippet = titleOf(body || trimmed);
  return `${ticket} · ${snippet}`.slice(0, TITLE_LENGTH);
}

const isRecord = (value, file, allowAcpId = false) =>
  Boolean(value) &&
  typeof value === 'object' &&
  value.id === path.basename(file, '.json') &&
  (isSessionId(value.id) || (allowAcpId && isAcpSessionId(value.id))) &&
  [value.title, value.cwd].every((text) => typeof text === 'string' && text) &&
  [value.createdAt, value.lastTurnAt].every((time) => Number.isFinite(Date.parse(time))) &&
  (value.lastOutcome === null || OUTCOMES.includes(value.lastOutcome));

export function createClaudeChat({
  claudeSessions,
  harness = defaultHarness(),
  spawn = spawnDefault,
  acpClient = null,
  acpWorkflow = null,
  acpDialog = null,
  onSessionTurnState = null,
  stateDir = CLAUDE_STATE_DIR,
  home = os.homedir(),
  fs = fsDefault,
  now = Date.now,
  timers = { setTimeout, clearTimeout },
  log = defaultClaudeLog,
  // The session name of the dashboard's launch record that has this session's short id, or null:
  // what lets the chat continue a session the CLI listing lost (see `orphanSession`).
  launchedName = () => null,
}) {
  const recordsDir = path.join(stateDir, 'chat');
  const recordFile = (id) => path.join(recordsDir, `${id}.json`);
  const historyFile = (id) => path.join(recordsDir, `${id}.history.json`);
  // The turns in flight, by session id; the sessions a turn is still being started for; the streams
  // open; the last finished turn of each session this process ran.
  const turns = new Map();
  const starting = new Set();
  const streams = new Set();
  const finished = new Map();
  const sessionCommands = new Map();
  const acpEnabled = Boolean(acpClient || acpWorkflow || acpDialog);

  const iso = () => new Date(now()).toISOString();

  function setSessionCommands(sessionId, commands) {
    if (!sessionId) return;
    const bounded = boundCommands(commands);
    sessionCommands.delete(sessionId);
    sessionCommands.set(sessionId, bounded);
    if (sessionCommands.size > MAX_COMMAND_SESSIONS) {
      sessionCommands.delete(sessionCommands.keys().next().value);
    }
  }

  // ---- the standalone store ----

  // The record of a standalone chat, or null when there is none or it is not a record.
  function readRecord(id) {
    const file = recordFile(id);
    try {
      if (fs.statSync(file).size > MAX_RECORD_BYTES) return null;
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      return isRecord(value, file, acpEnabled) ? value : null;
    } catch {
      return null;
    }
  }

  function hasAcpSession(session) {
    if (!isAcpSessionId(session)) return false;
    return Boolean(
      turns.has(session) ||
      starting.has(session) ||
      readRecord(session) ||
      acpWorkflow?.hasSession(session) ||
      acpDialog?.hasSession(session),
    );
  }

  function isHeld(session) {
    return Boolean(typeof session === 'string' && (turns.has(session) || starting.has(session)));
  }

  function mergeItems(baseItems = [], turnItems = []) {
    const merged = [...baseItems];
    const indexById = new Map(merged.map((item, idx) => [item.id, idx]));
    for (const item of turnItems) {
      const existingIdx = indexById.get(item.id);
      if (existingIdx !== undefined) {
        merged[existingIdx] = item;
      } else {
        indexById.set(item.id, merged.length);
        merged.push(item);
      }
    }
    const over = merged.length > MAX_TURN_ITEMS;
    return {
      items: over ? merged.slice(-MAX_TURN_ITEMS) : merged,
      truncated: over,
    };
  }

  const requireSession = (session) => {
    if (isSessionId(session)) return;
    if (acpEnabled && hasAcpSession(session)) return;
    throw invalid('INVALID_SESSION', 'Invalid session id.');
  };

  const saveRecord = (record) =>
    writeFileAtomic(recordFile(record.id), `${JSON.stringify(record, null, 2)}\n`, fs);

  function readAcpHistory(id) {
    const file = historyFile(id);
    try {
      if (fs.statSync(file).size > MAX_TRANSCRIPT_BYTES) return null;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
      const over = rawItems.length > MAX_TURN_ITEMS;
      return {
        items: over ? rawItems.slice(-MAX_TURN_ITEMS) : rawItems,
        truncated: Boolean(parsed?.truncated || over),
        commands: boundCommands(parsed?.commands),
      };
    } catch {
      return null;
    }
  }

  function saveAcpHistory(id, items, truncated = false, commands = []) {
    try {
      const over = items.length > MAX_TURN_ITEMS;
      writeFileAtomic(
        historyFile(id),
        `${JSON.stringify({
          items: over ? items.slice(-MAX_TURN_ITEMS) : items,
          truncated: Boolean(truncated || over),
          commands: boundCommands(commands),
        })}\n`,
        fs,
      );
    } catch {}
  }

  function readRecords() {
    let names;
    try {
      names = fs
        .readdirSync(recordsDir)
        .filter((name) => name.endsWith('.json') && !name.endsWith('.history.json'));
    } catch {
      return [];
    }
    return newestEntries(recordsDir, names, MAX_RECORDS, fs)
      .map((name) => name.slice(0, -'.json'.length))
      .filter((id) => isSessionId(id) || (acpEnabled && isAcpSessionId(id)))
      .map(readRecord)
      .filter(Boolean);
  }

  const publicChat = (record) => {
    const turn = turns.get(record.id);
    const working = Boolean(turn) || starting.has(record.id);
    const pendingPermissions = turn?.pendingPermissions?.size ?? 0;
    const runningSince = working ? (turn?.runningSince ?? record.lastTurnAt) : null;
    const isAcp = Boolean(record.acpAgent || record.acpSessionId);
    const resumeId = record.acpSessionId ?? record.id;
    const canResumeCli = isAcp
      ? record.acpAgent === 'claude' && isSessionId(resumeId)
      : harnessIdOf(record) === harness.id;
    return {
      id: record.id,
      title: record.title,
      ...(record.ticket && { ticket: record.ticket }),
      state: working ? 'working' : record.lastOutcome === 'failed' ? 'failed' : 'done',
      createdAt: record.createdAt,
      lastActiveAt: record.lastTurnAt,
      goTo: working || !canResumeCli ? null : resumeGoTo(harness.commands, resumeId),
      ...(runningSince && { runningSince }),
      ...(pendingPermissions > 0 && { pendingPermissions }),
      ...(isAcp && {
        acp: {
          agent: record.acpAgent ?? null,
          label: record.acpLabel ?? null,
          command: record.acpCommand ?? null,
        },
      }),
    };
  };

  // The standalone chats, newest turn first.
  async function list() {
    return readRecords()
      .sort((a, b) => Date.parse(b.lastTurnAt) - Date.parse(a.lastTurnAt))
      .slice(0, MAX_LISTED)
      .map(publicChat);
  }

  // ---- what a session is ----

  // What the chat needs to know of a session: a standalone chat (its record) or a listed session (its
  // entry), or the refusal. A listing is read fresh, since a decision rests on it.
  async function resolveSession(id) {
    const record = readRecord(id);
    if (record) {
      return {
        kind: 'chat',
        record,
        title: record.title,
        cwd: record.cwd,
        ...(record.acpAgent && {
          acpAgent: record.acpAgent,
          acpLabel: record.acpLabel ?? null,
          acpCommand: record.acpCommand ?? null,
          acpSessionId: record.acpSessionId ?? record.id,
        }),
      };
    }
    if (acpWorkflow) {
      const found = acpWorkflow.findSession(id);
      if (found) {
        return {
          kind: 'session',
          acp: true,
          title: found.name,
          cwd: found.cwd,
          acpWorking: acpWorkflow.isHeld(id),
          acpAgent: found.agent,
          acpLabel: found.label,
          acpCommand: found.command,
          acpSessionId: found.sessionId,
        };
      }
    }
    const entries = await claudeSessions.entries({ fresh: true });
    if (!entries) {
      if (acpWorkflow) throw refused('session_not_found');
      throw failed('listing_unavailable');
    }
    const entry = entries.find((candidate) => candidate.sessionId === id);
    if (!entry) return orphanSession(id);
    return {
      kind: 'session',
      entry,
      title: typeof entry.name === 'string' ? entry.name : String(entry.id),
      cwd: entry.cwd,
    };
  }

  // A session the CLI no longer lists (removed or pruned, its conversation kept) that this dashboard
  // launched: some launch record names its short id, and the transcript on disk for that short id is
  // exactly this session. Anything else unlisted is still `session_not_found`. It is idle (it has no
  // process), runs from the standalone directory (the CLI finds a session by id, not by directory),
  // and has no listing entry to stop or wait for.
  async function orphanSession(id) {
    const short = id.slice(0, 8);
    const name = launchedName(id);
    if (name === null || (await claudeSessions.recoverSessionIds([short])).get(short) !== id)
      throw refused('session_not_found');
    return { kind: 'session', orphan: true, title: name, cwd: path.join(home, 'pathwise') };
  }

  // A harness without a chat facet has no turn to run, stop or stream.
  function requireChat() {
    if (!harness.chat) throw refused('harness_unsupported');
  }

  // The size of the session's transcript now, 0 when it has none.
  const transcriptSize = (file) => {
    try {
      return file ? fs.statSync(file).size : 0;
    } catch {
      return 0;
    }
  };

  function snapshotSubagentMtimes(file) {
    if (!file) return null;
    const subagentsDir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
    let names;
    try {
      names = fs
        .readdirSync(subagentsDir)
        .filter((name) => name.startsWith('agent-') && name.endsWith('.jsonl'));
    } catch {
      return null;
    }
    const mtimes = new Map();
    for (const name of names) {
      try {
        mtimes.set(name, fs.statSync(path.join(subagentsDir, name)).mtimeMs);
      } catch {}
    }
    return mtimes;
  }

  function readSubagentTranscripts(file, end, liveTurn) {
    const subagentsDir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
    let names;
    try {
      names = fs
        .readdirSync(subagentsDir)
        .filter((name) => name.startsWith('agent-') && name.endsWith('.jsonl'));
    } catch {
      return { subagents: [], truncated: false };
    }
    if (names.length === 0) return { subagents: [], truncated: false };

    const entries = [];
    for (const name of names) {
      const jsonlPath = path.join(subagentsDir, name);
      try {
        const stat = fs.statSync(jsonlPath);
        entries.push({ name, jsonlPath, stat });
      } catch {}
    }
    entries.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.name.localeCompare(b.name));
    let truncated = false;
    if (entries.length > MAX_SUBAGENT_FILES) {
      entries.splice(0, entries.length - MAX_SUBAGENT_FILES);
      truncated = true;
    }

    const guardActive = end !== undefined || liveTurn !== null;
    let remainingBudget = MAX_SUBAGENT_HISTORY_BYTES;
    const subagents = [];
    for (const { name, jsonlPath, stat } of entries) {
      const metaPath = path.join(subagentsDir, `${name.slice(0, -'.jsonl'.length)}.meta.json`);
      let meta;
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {
        continue;
      }
      const parentToolUseId =
        typeof meta?.toolUseId === 'string' && meta.toolUseId ? meta.toolUseId : null;
      if (!parentToolUseId) continue;

      if (guardActive && liveTurn) {
        const seenInLiveTurn =
          liveTurn.tools?.has?.(parentToolUseId) || liveTurn.result?.tools?.has?.(parentToolUseId);
        let writtenAfterStart = false;
        if (liveTurn.priorSubagentMtimes instanceof Map) {
          const priorMtime = liveTurn.priorSubagentMtimes.get(name);
          writtenAfterStart = priorMtime === undefined || stat.mtimeMs > priorMtime;
        } else if (Number.isFinite(liveTurn.startedAt)) {
          writtenAfterStart = stat.mtimeMs > liveTurn.startedAt;
        }
        if (seenInLiveTurn || writtenAfterStart) continue;
      }

      if (remainingBudget <= 0) {
        truncated = true;
        break;
      }
      const readBytes = Math.min(stat.size, remainingBudget);
      const subStart = Math.max(0, stat.size - readBytes);
      let subFd;
      try {
        subFd = fs.openSync(jsonlPath, 'r');
        const subBuf = Buffer.alloc(readBytes);
        fs.readSync(subFd, subBuf, 0, readBytes, subStart);
        let subText = subBuf.toString('utf8');
        if (subStart > 0) {
          const nl = subText.indexOf('\n');
          subText = nl === -1 ? '' : subText.slice(nl + 1);
          truncated = true;
        }
        remainingBudget -= readBytes;
        subagents.push({ parentToolUseId, text: subText });
      } catch {
      } finally {
        if (subFd !== undefined) fs.closeSync(subFd);
      }
    }
    return { subagents, truncated };
  }

  // The items of the transcript up to `end` bytes (all of it when not given), reading at most the last
  // 4 MiB of that, plus any `<sessionId>/subagents/agent-*.jsonl` files under a 2 MiB budget.
  function readHistory(file, end, liveTurn = null) {
    if (!file) return { items: [], truncated: false };
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const limit = Math.min(end ?? Infinity, fs.fstatSync(fd).size);
      const start = Math.max(0, limit - MAX_TRANSCRIPT_BYTES);
      const buffer = Buffer.alloc(limit - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      let text = buffer.toString('utf8');
      // The read may begin inside a line: that line is dropped.
      if (start > 0) text = text.slice(text.indexOf('\n') + 1);
      const sub = readSubagentTranscripts(file, end, liveTurn);
      const history =
        sub.subagents.length > 0
          ? harness.chat.historyItems(text, sub.subagents)
          : harness.chat.historyItems(text);
      return {
        items: history.items,
        truncated: history.truncated || start > 0 || sub.truncated,
      };
    } catch {
      return { items: [], truncated: false };
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  // ---- streams ----

  function broadcast(session, event, payload) {
    for (const stream of streams) {
      if (stream.session !== session || !stream.ready) continue;
      // Streaming text chunks are dropped for a client that has not drained; items and state are always written.
      if ((event === 'delta' || event === 'thought') && stream.congested) continue;
      if (stream.sink.send(event, payload) === false) stream.congested = true;
    }
  }

  if (typeof acpWorkflow?.subscribe === 'function') {
    acpWorkflow.subscribe((sessionId, event, payload) => {
      if (event === 'commands' && Array.isArray(payload?.commands)) {
        setSessionCommands(sessionId, payload.commands);
      }
      if (event === 'state' && payload?.state === 'idle' && payload.turn) {
        finished.delete(sessionId);
        finished.set(sessionId, payload.turn);
        if (finished.size > MAX_FINISHED_TURNS) finished.delete(finished.keys().next().value);
      }
      broadcast(sessionId, event, payload);
    });
  }

  // Starts a stream on `sink` for `session`: `hello` first (the history, then the turn in flight),
  // then every event of the session. Reports the client's drain and departure on the handle.
  async function open({ session, sink }) {
    requireChat();
    requireSession(session);
    if (streams.size >= MAX_STREAMS)
      throw tooMany('TOO_MANY_STREAMS', 'Too many chat streams are open.', 429);
    const stream = { session, sink, ready: false, congested: false };
    streams.add(stream);
    try {
      // Everything that waits comes first; if a turn started or ended meanwhile it is read again, so
      // the history and the turn's items never overlap or leave a gap.
      for (;;) {
        const turn = turns.get(session);
        const liveRun =
          !turn && acpWorkflow?.getLiveRun?.(session) ? acpWorkflow.getLiveRun(session) : null;
        const target = turn?.target ?? (await resolveSession(session));
        const acpHistory = readAcpHistory(session);
        let history = acpHistory;
        if (!history) {
          if (liveRun && !liveRun.isResume) {
            history = { items: [], truncated: false };
          } else {
            history = readHistory(
              await claudeSessions.transcriptFile(session),
              turn?.historyEnd,
              turn ?? null,
            );
            if (!turn && !liveRun && history.items.length === 0) {
              history = acpWorkflow?.getRunHistory?.(session) ?? history;
            }
          }
        }
        if (turns.get(session) !== turn) continue;
        const active = turn ?? liveRun;
        stream.ready = true;
        const acpInfo =
          target.acpAgent || target.record?.acpAgent
            ? {
                agent: target.acpAgent ?? target.record?.acpAgent ?? null,
                label: target.acpLabel ?? target.record?.acpLabel ?? null,
                command: target.acpCommand ?? target.record?.acpCommand ?? null,
              }
            : null;
        const resumeId = target.acpSessionId ?? target.record?.acpSessionId ?? session;
        const canResumeCli = acpInfo
          ? acpInfo.agent === 'claude' && isSessionId(resumeId)
          : isSessionId(resumeId);
        const goTo = canResumeCli ? resumeGoTo(harness.commands, resumeId) : null;
        const merged = mergeItems(history.items, active?.items ?? []);
        const commands = boundCommands(
          active?.commands ??
            sessionCommands.get(session) ??
            acpHistory?.commands ??
            history?.commands ??
            [],
        );
        const pendingPermissions = turn?.pendingPermissions
          ? [...turn.pendingPermissions.values()].map((p) => ({
              requestId: p.requestId,
              status: 'pending',
              toolCall: p.toolCall,
              options: p.options,
              createdAt: p.createdAt,
            }))
          : [];
        const hello = {
          session,
          kind: target.kind,
          title: target.title,
          state:
            active || target.entry?.state === 'working' || target.acpWorking ? 'working' : 'idle',
          live: Boolean(active),
          items: merged.items,
          truncated: history.truncated || Boolean(active?.truncated) || merged.truncated,
          turn: finished.get(session) ?? null,
          commands,
          pendingPermissions,
          ...(active?.plan?.length ? { plan: active.plan } : {}),
          ...(active?.runningSince && { runningSince: active.runningSince }),
          ...(goTo && { goTo }),
          ...(acpInfo && { acp: acpInfo }),
        };
        if (sink.send('hello', hello) === false) stream.congested = true;
        if (active?.pendingThought && !stream.congested) {
          if (sink.send('thought', { text: active.pendingThought }) === false) {
            stream.congested = true;
          }
        }
        if (active?.pendingSubagentThought && !stream.congested) {
          const subThoughtEntries =
            active.pendingSubagentThought instanceof Map
              ? [...active.pendingSubagentThought.entries()]
              : Object.entries(active.pendingSubagentThought);
          for (const [parentId, text] of subThoughtEntries) {
            if (!text || stream.congested) continue;
            if (sink.send('thought', { text, parentId }) === false) stream.congested = true;
          }
        }
        if (active?.pendingText && !stream.congested) {
          if (sink.send('delta', { text: active.pendingText }) === false) stream.congested = true;
        }
        if (active?.pendingSubagentText && !stream.congested) {
          const subEntries =
            active.pendingSubagentText instanceof Map
              ? [...active.pendingSubagentText.entries()]
              : Object.entries(active.pendingSubagentText);
          for (const [parentId, text] of subEntries) {
            if (!text || stream.congested) continue;
            if (sink.send('delta', { text, parentId }) === false) stream.congested = true;
          }
        }
        break;
      }
    } catch (error) {
      streams.delete(stream);
      throw error;
    }
    return {
      drained: () => {
        stream.congested = false;
      },
      close: () => streams.delete(stream),
    };
  }

  // ---- a turn ----

  // The turn's items are an upsert by id, the newest 500 kept.
  function remember(turn, item) {
    const at = turn.items.findIndex((known) => known.id === item.id);
    if (at !== -1) turn.items[at] = item;
    else turn.items.push(item);
    if (turn.items.length > MAX_TURN_ITEMS) {
      turn.items.shift();
      turn.truncated = true;
    }
  }

  function takeLine(turn, line) {
    if (line.length > MAX_LINE_CHARS) return;
    for (const { event, data } of harness.chat.liveMessages(line, turn.result)) {
      if (event === 'item') remember(turn, data.item);
      broadcast(turn.session, event, data);
    }
    // The first result ends the turn's input; the process ends it by itself.
    if ('outcome' in turn.result && !turn.input.writableEnded) turn.input.end();
  }

  function takeOutput(turn, chunk) {
    turn.pending += chunk;
    for (let end = turn.pending.indexOf('\n'); end !== -1; end = turn.pending.indexOf('\n')) {
      const line = turn.pending.slice(0, end);
      turn.pending = turn.pending.slice(end + 1);
      if (turn.dropping) turn.dropping = false;
      else takeLine(turn, line);
    }
    // A line that is still open and already over the limit is dropped, to its end.
    if (turn.pending.length > MAX_LINE_CHARS) {
      turn.pending = '';
      turn.dropping = true;
    }
  }

  // The turn is over: its mark is let go, the record and the streams say how it ended.
  function endTurn(turn, { code = null, spawnFailed = false } = {}) {
    if (turn.ended) return;
    turn.ended = true;
    timers.clearTimeout(turn.killTimer);
    if (turn.pending && !turn.dropping) takeLine(turn, turn.pending);
    const { result } = turn;
    const ending = turn.stopped
      ? { outcome: 'stopped', reason: null, error: null }
      : spawnFailed
        ? { outcome: 'failed', reason: 'spawn_failed', error: null }
        : 'outcome' in result
          ? { outcome: result.outcome, reason: result.reason, error: result.error }
          : { outcome: 'failed', reason: 'exited', error: null };
    const summary = { ...ending, denials: result.denials ?? [], costUsd: result.costUsd ?? null };
    if (summary.outcome === 'failed')
      logClaudeFailure(log, {
        step: 'turn',
        reason: summary.reason,
        exitCode: code,
        session: turn.session.slice(0, 8),
      });
    turn.release();
    turns.delete(turn.session);
    finished.delete(turn.session);
    finished.set(turn.session, summary);
    if (finished.size > MAX_FINISHED_TURNS) finished.delete(finished.keys().next().value);
    if (turn.record) recordOutcome(turn.record, summary.outcome);
    if (onSessionTurnState && turn.session) {
      const state =
        summary.outcome === 'completed' || summary.outcome === 'done'
          ? 'done'
          : summary.outcome === 'stopped'
            ? 'stopped'
            : 'failed';
      const stopReason =
        summary.reason ??
        (state === 'done' ? 'end_turn' : state === 'stopped' ? 'cancelled' : null);
      Promise.resolve(
        onSessionTurnState(turn.session, { state, stopReason, finishedAt: now() }),
      ).catch(() => {});
    }
    broadcast(turn.session, 'state', { state: 'idle', turn: summary });
  }

  function recordOutcome(record, outcome) {
    try {
      saveRecord({ ...record, lastTurnAt: iso(), lastOutcome: outcome });
    } catch {
      logClaudeFailure(log, {
        step: 'record',
        reason: 'not_saved',
        session: record.id.slice(0, 8),
      });
    }
  }

  // Starts the process of a turn and sends the message. Throws `spawn_failed` when it cannot start.
  function startTurn({
    session,
    turnProcess,
    cwd,
    target,
    record,
    release,
    historyEnd,
    priorSubagentMtimes = null,
  }) {
    let child;
    try {
      child = spawn(turnProcess.command, turnProcess.args, {
        cwd,
        env: withoutSecrets(process.env),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      logClaudeFailure(log, {
        step: 'spawn',
        reason: 'spawn_failed',
        exitCode: error.code ?? null,
        session: session.slice(0, 8),
      });
      throw failed('spawn_failed');
    }
    const turn = {
      session,
      target,
      record,
      release,
      historyEnd,
      priorSubagentMtimes,
      startedAt: now(),
      runningSince: iso(),
      input: child.stdin,
      items: [],
      truncated: false,
      result: {},
      pending: '',
      dropping: false,
      stopped: false,
      killTimer: null,
      ended: false,
      child,
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => takeOutput(turn, chunk));
    // What the CLI says on stderr is never read.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    // A process that never started has no pid; any other `error` (a signal that could not be sent)
    // leaves it running, so the turn goes on.
    child.on('error', () => {
      if (child.pid === undefined) endTurn(turn, { spawnFailed: true });
    });
    child.on('close', (code) => endTurn(turn, { code }));
    child.stdin.write(turnProcess.input);
    return turn;
  }

  // Brings a listed session to a stop, so the turn continues it. Answers the entry it settled on.
  async function settle(id) {
    const settled = await settleSession({
      observe: async () => {
        const listing = await claudeSessions.entries({ fresh: true });
        return { listing, session: listing?.find((entry) => entry.sessionId === id) ?? null };
      },
      stop: (session) => claudeSessions.stop({ sessionId: session.sessionId }),
      wait: () => pause(timers),
      limit: FINISH_POLL_LIMIT,
    });
    if (settled.status === 'settled') return settled.session;
    const { reason } = settled;
    if (reason === 'session_running' || reason === 'session_not_found') throw refused(reason);
    // A stop the CLI could not make leaves the session as it was: the turn cannot start.
    throw failed(reason === 'resume_failed' ? 'spawn_failed' : reason);
  }

  // A standalone chat that does not exist yet: its record, as `resolveSession` gives one.
  function newChat(id, message, ticket) {
    const record = {
      id,
      title: chatTitleOf(message, ticket),
      ...(ticket && { ticket }),
      cwd: path.join(home, 'pathwise'),
      createdAt: iso(),
      lastTurnAt: iso(),
      lastOutcome: null,
      ...harnessStamp(harness),
    };
    return { kind: 'chat', record, title: record.title, cwd: record.cwd };
  }

  function resolveDefaultCwd() {
    const preferred = path.join(home, 'pathwise');
    try {
      if (fs.statSync(preferred).isDirectory()) return preferred;
    } catch {}
    return DASHBOARD_DIR;
  }

  function flushThought(turn) {
    if (!turn.pendingThought) return;
    const item = { id: randomUUID(), kind: 'thought', text: turn.pendingThought };
    turn.pendingThought = '';
    remember(turn, item);
    if (turn.session) broadcast(turn.session, 'item', { item });
  }

  function flushSubagentThought(turn, parentId) {
    if (!parentId || !turn.pendingSubagentThought) return;
    const text = turn.pendingSubagentThought.get(parentId);
    if (!text) return;
    turn.pendingSubagentThought.delete(parentId);
    const item = { id: randomUUID(), kind: 'thought', text, parentId };
    remember(turn, item);
    if (turn.session) broadcast(turn.session, 'item', { item });
  }

  function flushAllSubagentThought(turn) {
    if (!turn.pendingSubagentThought) return;
    for (const parentId of [...turn.pendingSubagentThought.keys()]) {
      flushSubagentThought(turn, parentId);
    }
  }

  function flushAssistantText(turn) {
    if (!turn.pendingText) return;
    const item = { id: randomUUID(), kind: 'assistant', text: turn.pendingText };
    turn.pendingText = '';
    remember(turn, item);
    broadcast(turn.session, 'item', { item });
  }

  function flushSubagentText(turn, parentId) {
    if (!parentId || !turn.pendingSubagentText) return;
    const text = turn.pendingSubagentText.get(parentId);
    if (!text) return;
    turn.pendingSubagentText.delete(parentId);
    const item = { id: randomUUID(), kind: 'assistant', text, parentId };
    remember(turn, item);
    if (turn.session) broadcast(turn.session, 'item', { item });
  }

  function flushAllSubagentText(turn) {
    if (!turn.pendingSubagentText) return;
    for (const parentId of [...turn.pendingSubagentText.keys()]) {
      flushSubagentText(turn, parentId);
    }
  }

  function cancelPendingPermissions(turn) {
    if (!turn?.pendingPermissions?.size) return;
    for (const [requestId, pending] of [...turn.pendingPermissions.entries()]) {
      turn.pendingPermissions.delete(requestId);
      pending.cleanupAbort?.();
      try {
        pending.resolve({ outcome: { outcome: 'cancelled' } });
      } catch {}
      if (turn.session) {
        broadcast(turn.session, 'permission', { requestId, status: 'cancelled' });
      }
    }
  }

  function endAcpTurn(turn, { outcome, reason = null, error = null }) {
    if (turn.ended) return;
    turn.ended = true;
    flushThought(turn);
    flushAllSubagentThought(turn);
    flushAssistantText(turn);
    flushAllSubagentText(turn);
    cancelPendingPermissions(turn);
    const finalOutcome = turn.stopped ? 'stopped' : outcome;
    const summary = {
      outcome: finalOutcome,
      reason: turn.stopped ? null : reason,
      error: turn.stopped ? null : error,
      denials: turn.denials,
      costUsd: null,
    };
    if (summary.outcome === 'failed') {
      logClaudeFailure(log, {
        step: 'turn',
        reason: summary.reason,
        session: turn.session.slice(0, 8),
      });
    }
    const prior = readAcpHistory(turn.session);
    const merged = mergeItems(prior?.items ?? [], turn.items);
    const commands = turn.commandsReceived ? turn.commands : (prior?.commands ?? []);
    saveAcpHistory(
      turn.session,
      merged.items,
      Boolean(prior?.truncated || turn.truncated || merged.truncated),
      commands,
    );
    turns.delete(turn.session);
    finished.delete(turn.session);
    finished.set(turn.session, summary);
    if (finished.size > MAX_FINISHED_TURNS) finished.delete(finished.keys().next().value);
    if (turn.record) recordOutcome(turn.record, summary.outcome);
    if (onSessionTurnState && turn.session) {
      const state =
        summary.outcome === 'completed' || summary.outcome === 'done'
          ? 'done'
          : summary.outcome === 'stopped'
            ? 'stopped'
            : 'failed';
      const stopReason =
        summary.reason ??
        (state === 'done' ? 'end_turn' : state === 'stopped' ? 'cancelled' : null);
      Promise.resolve(
        onSessionTurnState(turn.session, { state, stopReason, finishedAt: now() }),
      ).catch(() => {});
    }
    broadcast(turn.session, 'state', { state: 'idle', turn: summary });
  }

  // Adds `message` to a turn that is still running (the agent's steering), shown as a user item at once.
  async function steerTurn(turn, message) {
    try {
      await turn.steer(message);
    } catch {
      throw refused('chat_busy');
    }
    const item = { id: randomUUID(), kind: 'user', text: message };
    remember(turn, item);
    broadcast(turn.session, 'item', { item });
    return { ok: true, session: turn.session, chat: turn.record ? publicChat(turn.record) : null };
  }

  async function sendAcp({ message, session, agent, command, ticket }) {
    const resolvedAgent = resolveAcpAgent({ agent, command }, { fs });
    const resumingExisting = session !== undefined;
    const live = resumingExisting ? turns.get(session) : null;
    if (live && !live.ended && typeof live.steer === 'function') {
      return steerTurn(live, message);
    }
    if (resumingExisting && !live && !starting.has(session) && acpWorkflow?.isHeld?.(session)) {
      if (typeof acpWorkflow.steer === 'function') {
        await acpWorkflow.steer({ sessionId: session, message });
        return { ok: true, session, chat: null };
      }
    }
    if (resumingExisting && (turns.has(session) || starting.has(session))) {
      throw refused('chat_busy');
    }
    const startKey = resumingExisting ? session : Symbol('new-chat');
    starting.add(startKey);
    try {
      if (turns.size + starting.size > MAX_TURNS) {
        throw refused('too_many_turns');
      }

      const target = resumingExisting ? await resolveSession(session) : null;
      if (target?.kind === 'session' && target.acpWorking) {
        throw refused('session_running');
      }
      if (target?.kind === 'session' && !target.acp && !target.orphan) {
        if (target.entry?.state === 'working') throw refused('session_running');
      }

      const effectiveResolved =
        agent !== undefined || command !== undefined
          ? resolvedAgent
          : resolveAcpAgent(
              {
                agent: target?.record?.acpAgent ?? target?.acpAgent ?? undefined,
                command: target?.record?.acpCommand ?? target?.acpCommand ?? undefined,
              },
              { fs },
            );

      const cwd = target?.cwd || resolveDefaultCwd();
      let record = target?.record ?? null;
      if (record) {
        record = {
          ...record,
          lastTurnAt: iso(),
          lastOutcome: null,
          acpAgent: effectiveResolved.agent,
          acpLabel: effectiveResolved.label,
          acpCommand: effectiveResolved.displayCommand,
        };
        saveRecord(record);
      }

      const resumeSessionId = resumingExisting
        ? (record?.acpSessionId ?? target?.acpSessionId ?? session)
        : undefined;
      const priorHistory = resumingExisting ? readAcpHistory(session) : null;
      const initialCommands = boundCommands(
        priorHistory?.commands ?? (resumingExisting ? sessionCommands.get(session) : null) ?? [],
      );

      const turn = {
        session: session ?? null,
        target: target
          ? {
              kind: target.kind,
              title: target.title,
              acpAgent: effectiveResolved.agent,
              acpLabel: effectiveResolved.label,
              acpCommand: effectiveResolved.displayCommand,
            }
          : {
              kind: 'chat',
              title: chatTitleOf(message, ticket),
              acpAgent: effectiveResolved.agent,
              acpLabel: effectiveResolved.label,
              acpCommand: effectiveResolved.displayCommand,
            },
        record,
        runningSince: iso(),
        items: [],
        truncated: false,
        pendingThought: '',
        pendingSubagentThought: new Map(),
        pendingText: '',
        pendingSubagentText: new Map(),
        pendingPermissions: new Map(),
        plan: [],
        commands: initialCommands,
        commandsReceived: false,
        tools: new Map(),
        subagents: new Map(),
        denials: [],
        stopped: false,
        ended: false,
        cancel: null,
      };

      let registeredSession = null;
      let started;
      try {
        started = await acpClient.start({
          command: effectiveResolved.command,
          args: effectiveResolved.args,
          cwd,
          prompt: message,
          sessionId: resumeSessionId,
          permissionMode: 'interactive',
          onPermissionRequest: ({ toolCall, options, signal }) => {
            if (turn.ended || signal?.aborted) {
              return Promise.resolve({ outcome: { outcome: 'cancelled' } });
            }
            const requestId = randomUUID();
            const normToolCall = normalizePermissionToolCall(toolCall);
            const normOptions = normalizePermissionOptions(options);
            const createdAt = iso();
            return new Promise((resolve) => {
              let onAbort = null;
              const cleanupAbort = () => {
                if (onAbort && signal) {
                  signal.removeEventListener('abort', onAbort);
                  onAbort = null;
                }
              };
              const pending = {
                requestId,
                session: turn.session,
                toolCall: normToolCall,
                options: normOptions,
                createdAt,
                cleanupAbort,
                resolve,
              };
              turn.pendingPermissions.set(requestId, pending);
              onAbort = () => {
                onAbort = null;
                if (!turn.pendingPermissions.has(requestId)) return;
                turn.pendingPermissions.delete(requestId);
                if (turn.session) {
                  broadcast(turn.session, 'permission', { requestId, status: 'cancelled' });
                }
                resolve({ outcome: { outcome: 'cancelled' } });
              };
              signal?.addEventListener('abort', onAbort, { once: true });
              if (turn.session) {
                broadcast(turn.session, 'permission', {
                  requestId,
                  status: 'pending',
                  toolCall: normToolCall,
                  options: normOptions,
                  createdAt,
                });
              }
            });
          },
          onSession: (liveId) => {
            const boundId = session ?? liveId;
            turn.session = boundId;
            registeredSession = boundId;
            turns.set(boundId, turn);
            if (turn.commandsReceived) {
              setSessionCommands(boundId, turn.commands);
            }
          },
          onCommands: (commands) => {
            if (turn.ended || !Array.isArray(commands)) return;
            const bounded = boundCommands(commands);
            turn.commands = bounded;
            turn.commandsReceived = true;
            if (turn.session) {
              setSessionCommands(turn.session, bounded);
              broadcast(turn.session, 'commands', { commands: bounded });
              if (turn.record) {
                const prior = readAcpHistory(turn.session);
                saveAcpHistory(
                  turn.session,
                  prior?.items ?? [],
                  Boolean(prior?.truncated),
                  bounded,
                );
              }
            }
          },
          onText: (chunk) => {
            if (turn.ended) return;
            flushThought(turn);
            turn.pendingText += chunk;
            if (turn.session) broadcast(turn.session, 'delta', { text: chunk });
          },
          onUpdate: (update, updateSessionId) => {
            if (turn.ended || !update || typeof update !== 'object') return;
            const parentId = extractParentId(update, updateSessionId, turn.session);

            if (update.sessionUpdate === 'agent_thought_chunk') {
              const thoughtText = extractThoughtText(update);
              if (!thoughtText) return;
              if (parentId) {
                const prev = turn.pendingSubagentThought.get(parentId) ?? '';
                const remaining = MAX_SUBAGENT_TEXT - prev.length;
                if (remaining > 0) {
                  const chunk = thoughtText.slice(0, remaining);
                  turn.pendingSubagentThought.set(parentId, prev + chunk);
                  if (turn.session) broadcast(turn.session, 'thought', { text: chunk, parentId });
                }
              } else {
                const remaining = MAX_TOOL_TEXT - turn.pendingThought.length;
                if (remaining > 0) {
                  const chunk = thoughtText.slice(0, remaining);
                  turn.pendingThought += chunk;
                  if (turn.session) broadcast(turn.session, 'thought', { text: chunk });
                }
              }
              return;
            }

            if (update.sessionUpdate === 'plan' && Array.isArray(update.entries)) {
              const entries = normalizePlanEntries(update.entries);
              turn.plan = entries;
              if (turn.session) broadcast(turn.session, 'plan', { entries });
              return;
            }

            if (
              parentId &&
              update.sessionUpdate === 'agent_message_chunk' &&
              update?.content?.type === 'text' &&
              typeof update.content.text === 'string' &&
              update.content.text
            ) {
              flushSubagentThought(turn, parentId);
              const prev = turn.pendingSubagentText.get(parentId) ?? '';
              const remaining = MAX_SUBAGENT_TEXT - prev.length;
              if (remaining > 0) {
                const chunk = update.content.text.slice(0, remaining);
                turn.pendingSubagentText.set(parentId, prev + chunk);
                if (turn.session) broadcast(turn.session, 'delta', { text: chunk, parentId });
              }
              return;
            }

            if (update.sessionUpdate === 'tool_call' && typeof update.toolCallId === 'string') {
              if (parentId) {
                flushSubagentThought(turn, parentId);
                flushSubagentText(turn, parentId);
              } else {
                flushThought(turn);
                flushAssistantText(turn);
              }
              const raw = update.rawInput ?? update.input ?? {};
              const rawStr = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
              const { text, cut } = cutToolText(rawStr);
              const name = String(update.title || update.name || update.kind || 'tool');
              const toolName = update?._meta?.claudeCode?.toolName ?? update?.name ?? undefined;
              const toolKind = normalizeToolKind(update.kind);
              const locations = normalizeToolLocations(update.locations);
              const item = {
                id: update.toolCallId,
                kind: 'tool',
                name,
                input: text,
                result: null,
                truncated: cut,
                ...(typeof toolName === 'string' && toolName ? { toolName } : {}),
                ...(toolKind && { toolKind }),
                ...(locations.length > 0 && { locations }),
                ...(parentId && { parentId }),
                startedAt: iso(),
              };
              turn.tools.set(item.id, item);
              remember(turn, item);
              if (turn.session) broadcast(turn.session, 'item', { item });
            } else if (
              update.sessionUpdate === 'tool_call_update' &&
              typeof update.toolCallId === 'string'
            ) {
              const existing = turn.tools.get(update.toolCallId);
              const effectiveParentId = parentId || existing?.parentId || null;
              const toolKind = normalizeToolKind(update.kind);
              const locations = normalizeToolLocations(update.locations);
              if (update.status === 'completed' || update.status === 'failed') {
                flushSubagentThought(turn, update.toolCallId);
                flushSubagentText(turn, update.toolCallId);
                const base = existing ?? {
                  id: update.toolCallId,
                  kind: 'tool',
                  name: String(update.title || update.name || 'tool'),
                  input: '{}',
                  result: null,
                  truncated: false,
                };
                const { text, cut } = cutToolText(formatToolOutput(update));
                const item = {
                  ...base,
                  ...(toolKind && { toolKind }),
                  ...(locations.length > 0 && { locations }),
                  ...(effectiveParentId && { parentId: effectiveParentId }),
                  result: { text, isError: update.status === 'failed' },
                  truncated: base.truncated || cut,
                  endedAt: iso(),
                };
                turn.tools.set(item.id, item);
                remember(turn, item);
                if (turn.session) broadcast(turn.session, 'item', { item });
              } else if (existing) {
                const hasRaw = update.rawInput !== undefined || update.input !== undefined;
                const nextName =
                  typeof update.title === 'string' && update.title
                    ? update.title
                    : typeof update.name === 'string' && update.name
                      ? update.name
                      : null;
                if (
                  hasRaw ||
                  nextName ||
                  (effectiveParentId && !existing.parentId) ||
                  (toolKind && toolKind !== existing.toolKind) ||
                  locations.length > 0
                ) {
                  const raw = hasRaw ? (update.rawInput ?? update.input ?? {}) : null;
                  const rawStr =
                    raw === null
                      ? null
                      : typeof raw === 'string'
                        ? raw
                        : JSON.stringify(raw, null, 2);
                  const cutRes = rawStr === null ? null : cutToolText(rawStr);
                  const item = {
                    ...existing,
                    ...(nextName && { name: nextName }),
                    ...(toolKind && { toolKind }),
                    ...(locations.length > 0 && { locations }),
                    ...(cutRes && {
                      input: cutRes.text,
                      truncated: existing.truncated || cutRes.cut,
                    }),
                    ...(effectiveParentId && { parentId: effectiveParentId }),
                  };
                  turn.tools.set(item.id, item);
                  remember(turn, item);
                  if (turn.session) broadcast(turn.session, 'item', { item });
                }
              }
            } else if (
              update.sessionUpdate === 'subagent_spawned' &&
              typeof update.subagentSessionId === 'string' &&
              update.subagentSessionId
            ) {
              const item = {
                id: update.subagentSessionId,
                kind: 'subagent',
                name: String(update.name || 'Subagent'),
                task: String(update.task || ''),
                ...(typeof update.prompt === 'string' && update.prompt
                  ? { prompt: update.prompt }
                  : {}),
                status: 'running',
                ...(parentId && { parentId }),
              };
              turn.subagents.set(item.id, item);
              remember(turn, item);
              if (turn.session) broadcast(turn.session, 'item', { item });
            } else if (
              update.sessionUpdate === 'subagent_state_update' &&
              typeof update.subagentSessionId === 'string' &&
              update.subagentSessionId
            ) {
              const existing = turn.subagents.get(update.subagentSessionId);
              if (existing) {
                const status = normalizeSubagentStatus(
                  update.state ?? update.status,
                  existing.status,
                );
                if (status !== 'running') {
                  flushSubagentThought(turn, existing.id);
                  flushSubagentText(turn, existing.id);
                }
                const item = { ...existing, status };
                turn.subagents.set(item.id, item);
                remember(turn, item);
                if (turn.session) broadcast(turn.session, 'item', { item });
              }
            } else if (
              update.sessionUpdate === 'subagent_update' &&
              typeof (update.sessionId ?? update.subagentSessionId) === 'string'
            ) {
              const subId = update.sessionId ?? update.subagentSessionId;
              if (!subId) return;
              const existing = turn.subagents.get(subId);
              const status = normalizeSubagentStatus(
                update.state ?? update.status,
                existing?.status ?? 'running',
              );
              if (status !== 'running') {
                flushSubagentThought(turn, subId);
                flushSubagentText(turn, subId);
              }
              const item = existing
                ? {
                    ...existing,
                    ...(update.name ? { name: String(update.name) } : {}),
                    ...(update.task ? { task: String(update.task) } : {}),
                    status,
                  }
                : {
                    id: subId,
                    kind: 'subagent',
                    name: String(update.name || 'Subagent'),
                    task: String(update.task || ''),
                    status,
                    ...(parentId && { parentId }),
                  };
              turn.subagents.set(item.id, item);
              remember(turn, item);
              if (turn.session) broadcast(turn.session, 'item', { item });
            } else if (update.sessionUpdate === 'session_message') {
              const msgParentId =
                (typeof update.sessionId === 'string' && update.sessionId) || parentId || null;
              const msgText =
                typeof update.text === 'string'
                  ? update.text
                  : typeof update.content?.text === 'string'
                    ? update.content.text
                    : typeof update.content === 'string'
                      ? update.content
                      : '';
              if (msgText) {
                const item = {
                  id: typeof update.id === 'string' && update.id ? update.id : randomUUID(),
                  kind: update.role === 'user' ? 'user' : 'assistant',
                  text: msgText,
                  ...(msgParentId && { parentId: msgParentId }),
                };
                remember(turn, item);
                if (turn.session) broadcast(turn.session, 'item', { item });
              }
            }
          },
          onDenial: (toolName) => {
            if (typeof toolName === 'string' && toolName) turn.denials.push(toolName);
          },
        });
      } catch (err) {
        if (registeredSession && turns.get(registeredSession) === turn) {
          turns.delete(registeredSession);
        }
        cancelPendingPermissions(turn);
        if (record) recordOutcome(record, 'failed');
        logClaudeFailure(log, {
          step: 'spawn',
          reason: err?.acpReason || 'spawn_failed',
          session: (session ?? 'new').slice(0, 8),
        });
        throw failed(
          err?.acpReason === 'timed_out' ? 'timed_out' : 'spawn_failed',
          err?.agentMessage,
        );
      }

      const id = session ?? started.sessionId;
      turn.session = id;
      turn.cancel = started.cancel;
      turn.steer = started.canSteer ? started.steer : null;

      if (!resumingExisting) {
        record = {
          id,
          title: chatTitleOf(message, ticket),
          ...(ticket && { ticket }),
          cwd,
          createdAt: iso(),
          lastTurnAt: iso(),
          lastOutcome: null,
          acpAgent: effectiveResolved.agent,
          acpLabel: effectiveResolved.label,
          acpCommand: effectiveResolved.displayCommand,
          acpSessionId: started.sessionId,
          ...harnessStamp(harness),
        };
        saveRecord(record);
        turn.record = record;
      }

      const user = { id: randomUUID(), kind: 'user', text: message };
      remember(turn, user);
      turns.set(id, turn);
      if (record) {
        const priorForWrite = readAcpHistory(id);
        const commandsForWrite = turn.commandsReceived
          ? turn.commands
          : (priorForWrite?.commands ?? []);
        saveAcpHistory(
          id,
          [...(priorForWrite?.items ?? []), user],
          Boolean(priorForWrite?.truncated),
          commandsForWrite,
        );
      }

      broadcast(id, 'state', { state: 'working' });
      if (resumingExisting && onSessionTurnState) {
        Promise.resolve(onSessionTurnState(id, { state: 'working' })).catch(() => {});
      }
      broadcast(id, 'item', { item: user });

      started.done.then(
        (res) => {
          endAcpTurn(turn, {
            outcome: res?.cancelled ? 'stopped' : 'completed',
            reason: EARLY_STOP_REASONS.has(res?.stopReason) ? res.stopReason : null,
          });
        },
        (err) => {
          if (err?.acpReason === 'acp_cancelled') {
            endAcpTurn(turn, { outcome: 'stopped' });
          } else {
            endAcpTurn(turn, {
              outcome: 'failed',
              reason: err?.acpReason || 'acp_protocol_error',
              error: err?.agentMessage ?? null,
            });
          }
        },
      );

      return { ok: true, session: id, chat: record ? publicChat(record) : null };
    } finally {
      starting.delete(startKey);
    }
  }

  // Sends `message` to the session `session`, or to a new standalone chat when none is given. Answers
  // once the process has started.
  async function send({ message, session, agent, command, ticket }) {
    if (agent !== undefined || command !== undefined) {
      if (!acpClient) throw refused('harness_unsupported');
      resolveAcpAgent({ agent, command }, { fs });
    }
    if (ticket !== undefined && !isTicketKey(ticket)) {
      throw invalid('INVALID_TICKET', 'Invalid ticket.');
    }
    if (!acpClient) requireChat();
    requireMessage(message);
    if (session !== undefined) requireSession(session);
    if (acpClient) {
      return sendAcp({ message, session, agent, command, ticket });
    }
    const id = session ?? randomUUID();
    if (turns.has(id) || starting.has(id)) throw refused('chat_busy');
    starting.add(id);
    let release = null;
    try {
      const target =
        session === undefined ? newChat(id, message, ticket) : await resolveSession(id);
      // One harness's CLI never resumes another harness's chat; refused before the mark or any write.
      if (target.kind === 'chat' && harnessIdOf(target.record) !== harness.id)
        throw refused('harness_unsupported');
      // Counted after the session is known, so a listing that fails says so before the cap does.
      if (turns.size + starting.size > MAX_TURNS) throw refused('too_many_turns');
      let { record = null, cwd } = target;
      if (target.kind === 'session' && !target.orphan) {
        if (target.entry.state === 'working') throw refused('session_running');
        cwd = (await settle(id)).cwd;
        // Without a directory the process would run in the dashboard's own.
        if (typeof cwd !== 'string' || !cwd) throw failed('spawn_failed');
      }
      // The mark comes after the stop-poll, not before the listing reads: a held session reads as
      // working (so it could never be told from work elsewhere, or settle). Nothing awaits between the
      // last read and here, and another writer that holds the mark first gives `session_running`; the
      // stop-poll itself, up to FINISH_POLL_LIMIT seconds, is unguarded, as it is for the launcher.
      release = claudeSessions.beginTurn(id);
      if (!release) throw refused('session_running');
      const file = await claudeSessions.transcriptFile(id);
      if (record) {
        record = { ...record, lastTurnAt: iso(), lastOutcome: null };
        saveRecord(record);
      }
      const resuming = target.kind === 'session' || Boolean(file);
      let turn;
      try {
        turn = startTurn({
          session: id,
          turnProcess: harness.chat.buildTurn({ sessionId: id, resuming, message }),
          cwd,
          target: { kind: target.kind, title: target.title },
          record,
          release,
          historyEnd: transcriptSize(file),
          priorSubagentMtimes: snapshotSubagentMtimes(file),
        });
      } catch (error) {
        if (record) recordOutcome(record, 'failed');
        throw error;
      }
      release = null;
      turns.set(id, turn);
      const user = { id: randomUUID(), kind: 'user', text: message };
      remember(turn, user);
      broadcast(id, 'state', { state: 'working' });
      if (resuming && onSessionTurnState) {
        Promise.resolve(onSessionTurnState(id, { state: 'working' })).catch(() => {});
      }
      broadcast(id, 'item', { item: user });
      return { ok: true, session: id, chat: record ? publicChat(record) : null };
    } catch (error) {
      release?.();
      throw error;
    } finally {
      starting.delete(id);
    }
  }

  // One timer that does not keep the process alive.
  const later = (delay, action) => {
    const handle = timers.setTimeout(action, delay);
    handle.unref?.();
    return handle;
  };

  // Interrupts the session's turn: SIGINT, SIGTERM if the process has not closed 5 s later, and
  // SIGKILL 5 s after that, so a process that ignores both cannot hold the session for good.
  async function stop({ session }) {
    if (!acpClient) requireChat();
    requireSession(session);
    const turn = turns.get(session);
    if (!turn) {
      if (acpWorkflow?.isHeld?.(session)) {
        await acpWorkflow.stop({ sessionId: session });
        return { ok: true };
      }
      throw refused('no_turn');
    }
    if (!turn.stopped) {
      turn.stopped = true;
      if (typeof turn.cancel === 'function') {
        turn.cancel('user_cancel');
        cancelPendingPermissions(turn);
      } else {
        turn.child.kill('SIGINT');
        turn.killTimer = later(STOP_GRACE_MS, () => {
          turn.child.kill('SIGTERM');
          turn.killTimer = later(STOP_GRACE_MS, () => turn.child.kill('SIGKILL'));
        });
      }
    }
    return { ok: true };
  }

  async function respondPermission({ session, requestId, optionId, outcome } = {}) {
    if (!acpClient) requireChat();
    requireSession(session);
    if (typeof requestId !== 'string' || !requestId) {
      throw invalid('INVALID_PERMISSION', 'Invalid permission request.');
    }
    const hasOption = typeof optionId === 'string' && optionId.length > 0;
    const isCancelled = outcome === 'cancelled';
    if ((!hasOption && !isCancelled) || (hasOption && isCancelled)) {
      throw invalid('INVALID_PERMISSION', 'Invalid permission decision.');
    }
    const turn = turns.get(session);
    if (!turn) throw refused('no_turn');
    const pending = turn.pendingPermissions?.get(requestId);
    if (!pending) throw refused('permission_not_found');
    if (hasOption && !pending.options.some((o) => o.optionId === optionId)) {
      throw invalid('INVALID_PERMISSION', 'Invalid permission option.');
    }
    turn.pendingPermissions.delete(requestId);
    pending.cleanupAbort?.();
    pending.resolve(
      isCancelled
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId } },
    );
    broadcast(session, 'permission', {
      requestId,
      status: isCancelled ? 'cancelled' : 'resolved',
      ...(hasOption ? { optionId } : {}),
    });
    return { ok: true };
  }

  // Ends a listed session's process, for a session the CLI still labels `working` after its turn
  // ended: the same stop-and-poll a send does first, so the session can be resumed or answered
  // afterwards. A turn this dashboard runs has its own Stop (`stop`), a session that is mid-turn
  // is refused by the CLI's idle check, and one already finished is settled with nothing to stop.
  async function stopSession({ session }) {
    requireSession(session);
    if (turns.has(session) || starting.has(session) || claudeSessions.isHeld(session))
      throw refused('chat_busy');
    if (acpDialog?.hasSession?.(session)) {
      return acpDialog.stopSession({ session });
    }
    if (acpWorkflow?.hasSession?.(session)) {
      if (acpWorkflow.isHeld(session)) {
        const stopped = await acpWorkflow.stop({ sessionId: session });
        if (stopped.status !== 'stopped' && stopped.status !== 'not_listed') {
          throw refused('session_running');
        }
      }
      return { ok: true };
    }
    await settle(session);
    return { ok: true };
  }

  // The service stops: every turn's process is ended and every stream with it.
  function close() {
    for (const turn of turns.values()) {
      timers.clearTimeout(turn.killTimer);
      cancelPendingPermissions(turn);
      if (typeof turn.cancel === 'function') {
        turn.cancel('shutdown');
      } else {
        turn.child?.kill('SIGTERM');
      }
    }
    for (const stream of streams) {
      try {
        stream.sink.end();
      } catch {}
    }
    streams.clear();
  }

  return { list, send, stop, stopSession, respondPermission, open, close, hasAcpSession, isHeld };
}
