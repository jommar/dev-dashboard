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
import { isAcpSessionId } from './acp-client.mjs';
import { resolveAcpAgent } from './acp-agents.mjs';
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
import { resumeGoTo } from './claude-ticket-state.mjs';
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
const MAX_TOOL_TEXT = 8192;
const OUTCOMES = ['completed', 'stopped', 'failed'];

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
  const acpEnabled = Boolean(acpClient || acpWorkflow || acpDialog);

  const iso = () => new Date(now()).toISOString();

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
      };
    } catch {
      return null;
    }
  }

  function saveAcpHistory(id, items, truncated = false) {
    try {
      const over = items.length > MAX_TURN_ITEMS;
      writeFileAtomic(
        historyFile(id),
        `${JSON.stringify({
          items: over ? items.slice(-MAX_TURN_ITEMS) : items,
          truncated: Boolean(truncated || over),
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
    const working = turns.has(record.id) || starting.has(record.id);
    const isAcp = Boolean(record.acpAgent || record.acpSessionId);
    const resumeId = record.acpSessionId ?? record.id;
    const canResumeCli = isAcp
      ? record.acpAgent === 'claude' && isSessionId(resumeId)
      : harnessIdOf(record) === harness.id;
    return {
      id: record.id,
      title: record.title,
      state: working ? 'working' : record.lastOutcome === 'failed' ? 'failed' : 'done',
      createdAt: record.createdAt,
      lastActiveAt: record.lastTurnAt,
      goTo: working || !canResumeCli ? null : resumeGoTo(harness.commands, resumeId),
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

  // The items of the transcript up to `end` bytes (all of it when not given), reading at most the last
  // 4 MiB of that.
  function readHistory(file, end) {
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
      const history = harness.chat.historyItems(text);
      return { items: history.items, truncated: history.truncated || start > 0 };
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
      // A delta is dropped for a client that has not drained; an item or a state is always written.
      if (event === 'delta' && stream.congested) continue;
      if (stream.sink.send(event, payload) === false) stream.congested = true;
    }
  }

  if (typeof acpWorkflow?.subscribe === 'function') {
    acpWorkflow.subscribe((sessionId, event, payload) => {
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
            history = readHistory(await claudeSessions.transcriptFile(session), turn?.historyEnd);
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
          ...(goTo && { goTo }),
          ...(acpInfo && { acp: acpInfo }),
        };
        if (sink.send('hello', hello) === false) stream.congested = true;
        if (active?.pendingText && !stream.congested) {
          if (sink.send('delta', { text: active.pendingText }) === false) stream.congested = true;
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
  function startTurn({ session, turnProcess, cwd, target, record, release, historyEnd }) {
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
  function newChat(id, message) {
    const record = {
      id,
      title: titleOf(message),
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

  function flushAssistantText(turn) {
    if (!turn.pendingText) return;
    const item = { id: randomUUID(), kind: 'assistant', text: turn.pendingText };
    turn.pendingText = '';
    remember(turn, item);
    broadcast(turn.session, 'item', { item });
  }

  function endAcpTurn(turn, { outcome, reason = null, error = null }) {
    if (turn.ended) return;
    turn.ended = true;
    flushAssistantText(turn);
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
    saveAcpHistory(
      turn.session,
      merged.items,
      Boolean(prior?.truncated || turn.truncated || merged.truncated),
    );
    turns.delete(turn.session);
    finished.delete(turn.session);
    finished.set(turn.session, summary);
    if (finished.size > MAX_FINISHED_TURNS) finished.delete(finished.keys().next().value);
    if (turn.record) recordOutcome(turn.record, summary.outcome);
    broadcast(turn.session, 'state', { state: 'idle', turn: summary });
  }

  async function sendAcp({ message, session, agent, command }) {
    const resolvedAgent = resolveAcpAgent({ agent, command }, { fs });
    const resumingExisting = session !== undefined;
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
              title: titleOf(message),
              acpAgent: effectiveResolved.agent,
              acpLabel: effectiveResolved.label,
              acpCommand: effectiveResolved.displayCommand,
            },
        record,
        items: [],
        truncated: false,
        pendingText: '',
        tools: new Map(),
        denials: [],
        stopped: false,
        ended: false,
        cancel: null,
      };

      let started;
      try {
        started = await acpClient.start({
          command: effectiveResolved.command,
          args: effectiveResolved.args,
          cwd,
          prompt: message,
          sessionId: resumeSessionId,
          permissionMode: 'deny',
          onSession: (liveId) => {
            turn.session = session ?? liveId;
          },
          onText: (chunk) => {
            if (turn.ended) return;
            turn.pendingText += chunk;
            if (turn.session) broadcast(turn.session, 'delta', { text: chunk });
          },
          onUpdate: (update) => {
            if (turn.ended || !update || typeof update !== 'object') return;
            if (update.sessionUpdate === 'tool_call' && typeof update.toolCallId === 'string') {
              flushAssistantText(turn);
              const raw = update.rawInput ?? update.input ?? {};
              const rawStr = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
              const { text, cut } = cutToolText(rawStr);
              const name = String(update.title || update.name || update.kind || 'tool');
              const item = {
                id: update.toolCallId,
                kind: 'tool',
                name,
                input: text,
                result: null,
                truncated: cut,
              };
              turn.tools.set(item.id, item);
              remember(turn, item);
              if (turn.session) broadcast(turn.session, 'item', { item });
            } else if (
              update.sessionUpdate === 'tool_call_update' &&
              typeof update.toolCallId === 'string' &&
              (update.status === 'completed' || update.status === 'failed')
            ) {
              const existing = turn.tools.get(update.toolCallId) ?? {
                id: update.toolCallId,
                kind: 'tool',
                name: String(update.title || update.name || 'tool'),
                input: '{}',
                result: null,
                truncated: false,
              };
              const { text, cut } = cutToolText(formatToolOutput(update));
              const item = {
                ...existing,
                result: { text, isError: update.status === 'failed' },
                truncated: existing.truncated || cut,
              };
              turn.tools.set(item.id, item);
              remember(turn, item);
              if (turn.session) broadcast(turn.session, 'item', { item });
            }
          },
          onDenial: (toolName) => {
            if (typeof toolName === 'string' && toolName) turn.denials.push(toolName);
          },
        });
      } catch (err) {
        if (record) recordOutcome(record, 'failed');
        logClaudeFailure(log, {
          step: 'spawn',
          reason: err?.acpReason || 'spawn_failed',
          session: (session ?? 'new').slice(0, 8),
        });
        throw failed(err?.acpReason === 'timed_out' ? 'timed_out' : 'spawn_failed');
      }

      const id = session ?? started.sessionId;
      turn.session = id;
      turn.cancel = started.cancel;

      if (!resumingExisting) {
        record = {
          id,
          title: titleOf(message),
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
      if (record) saveAcpHistory(id, [...(readAcpHistory(id)?.items ?? []), user], false);

      broadcast(id, 'state', { state: 'working' });
      broadcast(id, 'item', { item: user });

      started.done.then(
        (res) => {
          endAcpTurn(turn, {
            outcome: res?.cancelled ? 'stopped' : 'completed',
          });
        },
        (err) => {
          if (err?.acpReason === 'acp_cancelled') {
            endAcpTurn(turn, { outcome: 'stopped' });
          } else {
            endAcpTurn(turn, {
              outcome: 'failed',
              reason: err?.acpReason || 'acp_protocol_error',
              error: null,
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
  async function send({ message, session, agent, command }) {
    if (agent !== undefined || command !== undefined) {
      if (!acpClient) throw refused('harness_unsupported');
      resolveAcpAgent({ agent, command }, { fs });
    }
    if (!acpClient) requireChat();
    requireMessage(message);
    if (session !== undefined) requireSession(session);
    if (acpClient) {
      return sendAcp({ message, session, agent, command });
    }
    const id = session ?? randomUUID();
    if (turns.has(id) || starting.has(id)) throw refused('chat_busy');
    starting.add(id);
    let release = null;
    try {
      const target = session === undefined ? newChat(id, message) : await resolveSession(id);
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

  return { list, send, stop, stopSession, open, close, hasAcpSession, isHeld };
}
