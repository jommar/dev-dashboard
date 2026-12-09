// acp-workflow.mjs — ACP runner for split per-phase ticket workflow sessions.
// Manages launch, resume, stop, restart reconciliation, {STATUS_FILE} directory access,
// fail-closed spec-review tool/path filtering, and lifecycle callbacks under ticket locks.

import { randomUUID } from 'node:crypto';
import fsDefault from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EARLY_STOP_REASONS, createAcpClient, isAcpSessionId } from './acp-client.mjs';
import { resolveAcpAgent } from './acp-agents.mjs';
import { defaultClaudeLog } from './claude-log.mjs';
import {
  E2E,
  GROOM,
  IMPLEMENT,
  INVESTIGATE,
  REVIEW,
  REVIEW_REQUEST,
  SPEC_REVIEW,
  isTicketKey,
} from './claude-ticket-state.mjs';
import { DASHBOARD_DIR } from './config.mjs';

const WORKFLOW_PHASE_KEYS = [
  INVESTIGATE,
  IMPLEMENT,
  GROOM,
  REVIEW,
  SPEC_REVIEW,
  E2E,
  REVIEW_REQUEST,
];

const DANGEROUS_TOOL_KINDS = new Set(['execute', 'edit', 'delete', 'move', 'fetch']);
const READ_ONLY_MCP_ACTION_RE =
  /^(?:[a-z]+_)?(?:get|list|read|search|fetch|find|view|inspect|check)(?:_|$)/i;
const EXPLICIT_REVIEW_MCP_ACTIONS = new Set([
  'github_submit_pr_review',
  'slack_prepare_write',
  'slack_confirm_write',
]);

const MAX_TURN_ITEMS = 500;
const MAX_TOOL_TEXT = 16 * 1024;
const MAX_SUBAGENT_TEXT = 64 * 1024;
const MAX_COMMANDS_PER_SESSION = 200;
const MAX_TOOL_LOCATIONS = 20;
const MAX_TOOL_LOCATION_PATH = 1024;
const MAX_TOOL_KIND = 64;
const MAX_PLAN_ENTRIES = 50;
const SUBAGENT_STATUSES = new Set(['running', 'completed', 'failed', 'cancelled', 'disconnected']);
const PLAN_STATUSES = new Set(['pending', 'in_progress', 'completed']);
const PLAN_PRIORITIES = new Set(['high', 'medium', 'low']);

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

export function normalizeToolKind(kind) {
  return typeof kind === 'string' && kind ? kind.slice(0, MAX_TOOL_KIND) : undefined;
}

export function normalizeToolLocations(rawLocations) {
  if (!Array.isArray(rawLocations)) return [];
  const out = [];
  for (const loc of rawLocations) {
    if (!loc || typeof loc !== 'object' || typeof loc.path !== 'string' || !loc.path) continue;
    const entry = { path: loc.path.slice(0, MAX_TOOL_LOCATION_PATH) };
    if (Number.isInteger(loc.line) && loc.line >= 1) entry.line = loc.line;
    out.push(entry);
    if (out.length >= MAX_TOOL_LOCATIONS) break;
  }
  return out;
}

export function normalizePlanEntries(rawEntries) {
  if (!Array.isArray(rawEntries)) return [];
  const out = [];
  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const content = typeof entry.content === 'string' ? entry.content.trim().slice(0, 512) : '';
    if (!content) continue;
    const status =
      typeof entry.status === 'string' && PLAN_STATUSES.has(entry.status)
        ? entry.status
        : 'pending';
    const priority =
      typeof entry.priority === 'string' && PLAN_PRIORITIES.has(entry.priority)
        ? entry.priority
        : undefined;
    out.push(priority ? { content, status, priority } : { content, status });
    if (out.length >= MAX_PLAN_ENTRIES) break;
  }
  return out;
}

export function extractThoughtText(update) {
  if (update?.content?.type === 'text' && typeof update.content.text === 'string') {
    return update.content.text;
  }
  if (typeof update?.content === 'string') return update.content;
  if (typeof update?.text === 'string') return update.text;
  return '';
}

function cutToolText(text) {
  if (typeof text !== 'string') return { text: '', cut: false };
  if (text.length <= MAX_TOOL_TEXT) return { text, cut: false };
  return { text: text.slice(0, MAX_TOOL_TEXT), cut: true };
}

function formatToolOutput(update) {
  if (typeof update?.rawOutput === 'string') return update.rawOutput;
  if (update?.rawOutput !== undefined && update?.rawOutput !== null) {
    try {
      return JSON.stringify(update.rawOutput, null, 2);
    } catch {
      return String(update.rawOutput);
    }
  }
  if (Array.isArray(update?.content)) {
    return update.content
      .map((part) => {
        if (typeof part?.text === 'string') return part.text;
        if (typeof part?.content?.text === 'string') return part.content.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function shortIdOf(sessionId) {
  return String(sessionId).slice(0, 8);
}

function isBundledClaudeAcp(resolved) {
  return path.basename(resolved.command) === 'claude-agent-acp';
}

function globToRegex(pattern) {
  let regex = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

function compileReadGlob(rawGlob, { cwd, home }) {
  let expanded = rawGlob;
  if (expanded.startsWith('~/')) {
    expanded = path.join(home, expanded.slice(2));
  } else if (expanded.startsWith('//')) {
    expanded = `/${expanded.slice(2)}`;
  } else if (expanded.startsWith('./')) {
    expanded = path.join(cwd, expanded.slice(2));
  }
  return globToRegex(expanded);
}

function extractToolName(toolCall) {
  const candidates = [
    toolCall?._meta?.claudeCode?.toolName,
    toolCall?.toolName,
    toolCall?.name,
    toolCall?.title,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().split(/\s+/, 1)[0];
    }
  }
  return null;
}

function extractCandidatePaths(toolCall) {
  const paths = [];
  const raw = toolCall?.rawInput;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of ['file_path', 'path', 'filePath', 'target_file', 'filename']) {
      if (typeof raw[key] === 'string' && raw[key]) paths.push(raw[key]);
    }
  }
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc?.path === 'string' && loc.path) paths.push(loc.path);
    }
  }
  return paths;
}

function buildSpecReviewFilter({ limits, cwd, home, fs }) {
  const allowedTools = new Set(
    Array.isArray(limits?.tools) ? limits.tools : ['Read', 'Skill', 'ToolSearch'],
  );
  const disallowedTools = new Set();
  const readDenyRegexes = [];

  for (const rule of limits?.disallowedTools ?? []) {
    if (typeof rule !== 'string') continue;
    const match = rule.match(/^Read\((.+)\)$/);
    if (match) {
      readDenyRegexes.push(compileReadGlob(match[1], { cwd, home }));
    } else {
      disallowedTools.add(rule);
    }
  }

  const isDeniedPath = (rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) return true;
    let expanded = rawPath;
    if (expanded === '~') {
      expanded = home;
    } else if (expanded.startsWith('~/')) {
      expanded = path.join(home, expanded.slice(2));
    } else if (expanded.startsWith('//')) {
      expanded = `/${expanded.slice(2)}`;
    }
    const resolved = path.resolve(cwd, expanded);
    const variants = [rawPath, expanded, resolved];
    try {
      variants.push(fs.realpathSync(resolved));
    } catch {}
    return variants.some((candidate) => readDenyRegexes.some((re) => re.test(candidate)));
  };

  return (toolCall) => {
    if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return false;
    if (typeof toolCall.kind === 'string' && DANGEROUS_TOOL_KINDS.has(toolCall.kind)) {
      return false;
    }

    const toolName = extractToolName(toolCall);
    if (!toolName) return false;
    if (disallowedTools.has(toolName)) return false;

    if (toolName === 'Read') {
      if (!allowedTools.has('Read')) return false;
      const paths = extractCandidatePaths(toolCall);
      if (paths.length === 0) return false;
      return paths.every((p) => !isDeniedPath(p));
    }

    if (allowedTools.has(toolName)) {
      return true;
    }

    const parts = toolName.split('__');
    if (parts.length === 3 && parts[0] === 'mcp' && parts[1] && parts[2]) {
      const action = parts[2];
      return READ_ONLY_MCP_ACTION_RE.test(action) || EXPLICIT_REVIEW_MCP_ACTIONS.has(action);
    }

    return false;
  };
}

export function createAcpWorkflow({
  acpClient = createAcpClient(),
  stateDir = path.join(DASHBOARD_DIR, 'claude'),
  fallbackCwd = DASHBOARD_DIR,
  home = os.homedir(),
  fs = fsDefault,
  now = Date.now,
  log = defaultClaudeLog,
  onFinish,
} = {}) {
  const runs = new Map();
  const heldSessionIds = new Set();
  const listeners = new Set();

  function emit(sessionId, event, payload) {
    if (!sessionId) return;
    for (const listener of listeners) {
      try {
        listener(sessionId, event, payload);
      } catch {}
    }
  }

  function rememberItem(stream, item) {
    const at = stream.items.findIndex((known) => known.id === item.id);
    if (at !== -1) stream.items[at] = item;
    else stream.items.push(item);
    if (stream.items.length > MAX_TURN_ITEMS) {
      stream.items.shift();
      stream.truncated = true;
    }
  }

  function flushStreamThought(stream) {
    if (!stream.pendingThought) return;
    const item = { id: randomUUID(), kind: 'thought', text: stream.pendingThought };
    stream.pendingThought = '';
    rememberItem(stream, item);
    emit(stream.sessionId, 'item', { item });
  }

  function flushSubagentThought(stream, parentId) {
    if (!parentId) return;
    const text = stream.pendingSubagentThought.get(parentId);
    if (!text) return;
    stream.pendingSubagentThought.delete(parentId);
    const item = { id: randomUUID(), kind: 'thought', text, parentId };
    rememberItem(stream, item);
    emit(stream.sessionId, 'item', { item });
  }

  function flushAllSubagentThought(stream) {
    for (const parentId of [...stream.pendingSubagentThought.keys()]) {
      flushSubagentThought(stream, parentId);
    }
  }

  function flushStreamText(stream) {
    if (!stream.pendingText) return;
    const item = {
      id: randomUUID(),
      kind: 'assistant',
      text: stream.pendingText,
      startedAt: new Date(now()).toISOString(),
    };
    stream.pendingText = '';
    rememberItem(stream, item);
    emit(stream.sessionId, 'item', { item });
  }

  function flushSubagentText(stream, parentId) {
    if (!parentId) return;
    const text = stream.pendingSubagentText.get(parentId);
    if (!text) return;
    stream.pendingSubagentText.delete(parentId);
    const item = { id: randomUUID(), kind: 'assistant', text, parentId };
    rememberItem(stream, item);
    emit(stream.sessionId, 'item', { item });
  }

  function flushAllSubagentText(stream) {
    for (const parentId of [...stream.pendingSubagentText.keys()]) {
      flushSubagentText(stream, parentId);
    }
  }

  function ensureStreamStarted(stream, sessionId) {
    if (sessionId && !stream.sessionId) stream.sessionId = sessionId;
    if (!stream.sessionId || stream.startedEmitted) return;
    stream.startedEmitted = true;
    emit(stream.sessionId, 'state', { state: 'working' });
    if (stream.userPrompt) {
      const user = { id: randomUUID(), kind: 'user', text: stream.userPrompt };
      rememberItem(stream, user);
      emit(stream.sessionId, 'item', { item: user });
    }
  }

  function createRunStream({ sessionId = null, prompt = null, isResume = false, prior = null }) {
    const stream = {
      sessionId,
      isResume,
      userPrompt: typeof prompt === 'string' && prompt ? prompt : null,
      startedEmitted: false,
      items: prior?.items ? [...prior.items] : [],
      truncated: Boolean(prior?.truncated),
      pendingThought: '',
      pendingSubagentThought: new Map(),
      pendingText: '',
      pendingSubagentText: new Map(),
      plan: Array.isArray(prior?.plan) ? [...prior.plan] : [],
      commands: Array.isArray(prior?.commands) ? [...prior.commands] : [],
      tools: new Map(),
      subagents: new Map(),
      denials: [],
      ended: false,
    };
    const callbacks = {
      onSession: (liveId) => {
        ensureStreamStarted(stream, liveId);
      },
      onCommands: (commands) => {
        if (stream.ended || !Array.isArray(commands)) return;
        const bounded = boundCommands(commands);
        stream.commands = bounded;
        if (stream.sessionId) emit(stream.sessionId, 'commands', { commands: bounded });
      },
      onText: (chunk) => {
        if (stream.ended || !chunk) return;
        ensureStreamStarted(stream);
        flushStreamThought(stream);
        stream.pendingText += chunk;
        emit(stream.sessionId, 'delta', { text: chunk });
      },
      onUpdate: (update, updateSessionId) => {
        if (stream.ended || !update || typeof update !== 'object') return;
        ensureStreamStarted(stream);
        const parentId = extractParentId(update, updateSessionId, stream.sessionId);

        if (update.sessionUpdate === 'agent_thought_chunk') {
          const thoughtText = extractThoughtText(update);
          if (!thoughtText) return;
          if (parentId) {
            const prev = stream.pendingSubagentThought.get(parentId) ?? '';
            const remaining = MAX_SUBAGENT_TEXT - prev.length;
            if (remaining > 0) {
              const chunk = thoughtText.slice(0, remaining);
              stream.pendingSubagentThought.set(parentId, prev + chunk);
              emit(stream.sessionId, 'thought', { text: chunk, parentId });
            }
          } else {
            const remaining = MAX_TOOL_TEXT - stream.pendingThought.length;
            if (remaining > 0) {
              const chunk = thoughtText.slice(0, remaining);
              stream.pendingThought += chunk;
              emit(stream.sessionId, 'thought', { text: chunk });
            }
          }
          return;
        }

        if (update.sessionUpdate === 'plan' && Array.isArray(update.entries)) {
          const entries = normalizePlanEntries(update.entries);
          stream.plan = entries;
          emit(stream.sessionId, 'plan', { entries });
          return;
        }

        if (
          parentId &&
          update.sessionUpdate === 'agent_message_chunk' &&
          update?.content?.type === 'text' &&
          typeof update.content.text === 'string' &&
          update.content.text
        ) {
          flushSubagentThought(stream, parentId);
          const prev = stream.pendingSubagentText.get(parentId) ?? '';
          const remaining = MAX_SUBAGENT_TEXT - prev.length;
          if (remaining > 0) {
            const chunk = update.content.text.slice(0, remaining);
            stream.pendingSubagentText.set(parentId, prev + chunk);
            emit(stream.sessionId, 'delta', { text: chunk, parentId });
          }
          return;
        }

        if (update.sessionUpdate === 'tool_call' && typeof update.toolCallId === 'string') {
          if (parentId) {
            flushSubagentThought(stream, parentId);
            flushSubagentText(stream, parentId);
          } else {
            flushStreamThought(stream);
            flushStreamText(stream);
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
            startedAt: new Date(now()).toISOString(),
          };
          stream.tools.set(item.id, item);
          rememberItem(stream, item);
          emit(stream.sessionId, 'item', { item });
        } else if (
          update.sessionUpdate === 'tool_call_update' &&
          typeof update.toolCallId === 'string'
        ) {
          const existing = stream.tools.get(update.toolCallId);
          const effectiveParentId = parentId || existing?.parentId || null;
          const toolKind = normalizeToolKind(update.kind);
          const locations = normalizeToolLocations(update.locations);
          if (update.status === 'completed' || update.status === 'failed') {
            flushSubagentThought(stream, update.toolCallId);
            flushSubagentText(stream, update.toolCallId);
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
              endedAt: new Date(now()).toISOString(),
            };
            stream.tools.set(item.id, item);
            rememberItem(stream, item);
            emit(stream.sessionId, 'item', { item });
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
                raw === null ? null : typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
              const cutRes = rawStr === null ? null : cutToolText(rawStr);
              const item = {
                ...existing,
                ...(nextName && { name: nextName }),
                ...(toolKind && { toolKind }),
                ...(locations.length > 0 && { locations }),
                ...(cutRes && { input: cutRes.text, truncated: existing.truncated || cutRes.cut }),
                ...(effectiveParentId && { parentId: effectiveParentId }),
              };
              stream.tools.set(item.id, item);
              rememberItem(stream, item);
              emit(stream.sessionId, 'item', { item });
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
          stream.subagents.set(item.id, item);
          rememberItem(stream, item);
          emit(stream.sessionId, 'item', { item });
        } else if (
          update.sessionUpdate === 'subagent_state_update' &&
          typeof update.subagentSessionId === 'string' &&
          update.subagentSessionId
        ) {
          const existing = stream.subagents.get(update.subagentSessionId);
          if (existing) {
            const status = normalizeSubagentStatus(update.state ?? update.status, existing.status);
            if (status !== 'running') {
              flushSubagentThought(stream, existing.id);
              flushSubagentText(stream, existing.id);
            }
            const item = { ...existing, status };
            stream.subagents.set(item.id, item);
            rememberItem(stream, item);
            emit(stream.sessionId, 'item', { item });
          }
        } else if (
          update.sessionUpdate === 'subagent_update' &&
          typeof (update.sessionId ?? update.subagentSessionId) === 'string'
        ) {
          const subId = update.sessionId ?? update.subagentSessionId;
          if (!subId) return;
          const existing = stream.subagents.get(subId);
          const status = normalizeSubagentStatus(
            update.state ?? update.status,
            existing?.status ?? 'running',
          );
          if (status !== 'running') {
            flushSubagentThought(stream, subId);
            flushSubagentText(stream, subId);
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
          stream.subagents.set(item.id, item);
          rememberItem(stream, item);
          emit(stream.sessionId, 'item', { item });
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
            rememberItem(stream, item);
            emit(stream.sessionId, 'item', { item });
          }
        }
      },
      onDenial: (toolName) => {
        if (typeof toolName === 'string' && toolName) stream.denials.push(toolName);
      },
    };
    return { stream, callbacks };
  }

  function finishRunStream(stream, { outcome, reason = null, error = null }) {
    if (!stream || stream.ended) return;
    stream.ended = true;
    flushStreamThought(stream);
    flushAllSubagentThought(stream);
    flushStreamText(stream);
    flushAllSubagentText(stream);
    emit(stream.sessionId, 'state', {
      state: 'idle',
      turn: {
        outcome,
        reason,
        error,
        denials: [...stream.denials],
        costUsd: null,
      },
    });
  }

  function defaultCwd() {
    const preferred = path.join(home, 'pathwise');
    try {
      if (fs.statSync(preferred).isDirectory()) return preferred;
    } catch {}
    return fallbackCwd;
  }

  function readAllTicketLaunches() {
    const launches = new Map();
    let entries;
    try {
      entries = fs.readdirSync(stateDir, { withFileTypes: true });
    } catch {
      return launches;
    }
    for (const dirent of entries) {
      if (!dirent.isDirectory() || !isTicketKey(dirent.name)) continue;
      const launchFile = path.join(stateDir, dirent.name, 'launch.json');
      try {
        const parsed = JSON.parse(fs.readFileSync(launchFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          launches.set(dirent.name, parsed);
        }
      } catch {}
    }
    return launches;
  }

  function findPersistedRun(sessionId) {
    if (!isAcpSessionId(sessionId)) return null;
    for (const [ticketKey, launchObj] of readAllTicketLaunches()) {
      for (const phase of WORKFLOW_PHASE_KEYS) {
        const record = launchObj?.[phase];
        if (record && record.acpSessionId === sessionId) {
          return {
            sessionId,
            id: record.id ?? shortIdOf(sessionId),
            ticketKey,
            phase,
            name: record.name ?? `${ticketKey}-${phase}`,
            agent: record.acpAgent ?? null,
            label: record.acpLabel ?? null,
            command: record.acpCommand ?? null,
            cwd: defaultCwd(),
            launchedAt: record.launchedAt,
            acpState: record.acpState ?? null,
            acpFinishedAt: record.acpFinishedAt ?? null,
            allowedWritePaths: WORKFLOW_PHASE_KEYS.slice(0, 2).includes(phase)
              ? [path.join(stateDir, ticketKey, 'status.json')]
              : [],
            limits: null,
          };
        }
      }
    }
    return null;
  }

  function buildExecutionOptions({ resolved, cwd, limits, allowedWritePaths, addDir }) {
    const uniqueDirs = [];
    if (typeof addDir === 'string' && addDir) uniqueDirs.push(addDir);
    if (Array.isArray(allowedWritePaths)) {
      for (const p of allowedWritePaths) {
        if (typeof p !== 'string' || !p) continue;
        const dir = path.dirname(p);
        const coveredByAddDir =
          typeof addDir === 'string' &&
          addDir &&
          (dir === addDir ||
            dir.startsWith(addDir.endsWith(path.sep) ? addDir : `${addDir}${path.sep}`));
        if (!coveredByAddDir && !uniqueDirs.includes(dir)) uniqueDirs.push(dir);
      }
    }

    const extraArgs = [];
    if (isBundledClaudeAcp(resolved)) {
      for (const dir of uniqueDirs) {
        extraArgs.push('--add-dir', dir);
      }
      if (limits) {
        if (Array.isArray(limits.tools) && limits.tools.length > 0) {
          extraArgs.push('--tools', limits.tools.join(','));
        }
        if (Array.isArray(limits.disallowedTools) && limits.disallowedTools.length > 0) {
          extraArgs.push('--disallowedTools', limits.disallowedTools.join(','));
        }
        if (typeof limits.mcpConfig === 'string' && limits.mcpConfig) {
          extraArgs.push('--strict-mcp-config', '--mcp-config', limits.mcpConfig);
        }
      }
    }

    const sessionMeta =
      uniqueDirs.length > 0 || limits
        ? {
            ...(uniqueDirs.length > 0 && { additionalRoots: uniqueDirs }),
            ...(limits && {
              claudeCode: {
                options: {
                  ...(Array.isArray(limits.tools) && { tools: limits.tools }),
                  ...(Array.isArray(limits.disallowedTools) && {
                    disallowedTools: limits.disallowedTools,
                  }),
                  ...(typeof limits.mcpConfig === 'string' &&
                    limits.mcpConfig && {
                      extraArgs: { 'mcp-config': limits.mcpConfig },
                      strictMcpConfig: true,
                    }),
                },
              },
            }),
          }
        : undefined;

    return {
      command: resolved.command,
      args: [...resolved.args, ...extraArgs],
      additionalDirectories: uniqueDirs,
      sessionMeta,
      permissionMode: 'allow',
      permissionFilter: limits ? buildSpecReviewFilter({ limits, cwd, home, fs }) : undefined,
    };
  }

  // Adds the user's message to a run that is still working, through the agent's steering. Refuses
  // `session_running` when the run cannot take one (no steering, or not working any more).
  async function steer({ sessionId, message }) {
    const entry = runs.get(sessionId);
    if (!entry || entry.state !== 'working' || typeof entry.steer !== 'function') {
      throw Object.assign(new Error('Claude action refused.'), {
        code: 'CLAUDE_REFUSED',
        status: 409,
        errors: ['session_running'],
      });
    }
    await entry.steer(message);
    const item = { id: randomUUID(), kind: 'user', text: message };
    if (entry.stream && !entry.stream.ended) {
      rememberItem(entry.stream, item);
      emit(sessionId, 'item', { item });
    }
    entry.lastActiveAt = now();
    return { ok: true, session: sessionId };
  }

  function trackRun({ entry, started, stream, finishHandler }) {
    entry.stream = stream;
    ensureStreamStarted(stream, entry.sessionId);
    runs.set(entry.sessionId, entry);
    started.done.then(
      (res) => {
        entry.state = res.cancelled ? 'stopped' : 'done';
        entry.stopReason = res.stopReason ?? 'end_turn';
        entry.lastActiveAt = now();
        entry.runningSince = null;
        entry.pid = null;
        entry.cancel = null;
        finishRunStream(stream, {
          outcome: res.cancelled ? 'stopped' : 'completed',
          reason: !res.cancelled && EARLY_STOP_REASONS.has(res.stopReason) ? res.stopReason : null,
        });
        Promise.resolve(
          finishHandler?.({
            sessionId: entry.sessionId,
            ticketKey: entry.ticketKey,
            phase: entry.phase,
            launchedAt: entry.launchedAt,
            state: entry.state,
            stopReason: entry.stopReason,
            finishedAt: entry.lastActiveAt,
          }),
        ).catch(() => {});
      },
      (err) => {
        const isCancel = err?.acpReason === 'acp_cancelled' || entry.state === 'stopped';
        entry.state = isCancel ? 'stopped' : 'failed';
        entry.stopReason = isCancel ? 'cancelled' : err?.acpReason || 'acp_protocol_error';
        entry.error = isCancel ? null : entry.stopReason;
        entry.lastActiveAt = now();
        entry.runningSince = null;
        entry.pid = null;
        entry.cancel = null;
        finishRunStream(stream, {
          outcome: isCancel ? 'stopped' : 'failed',
          reason: isCancel ? null : entry.stopReason,
          error: isCancel ? null : (err?.agentMessage ?? null),
        });
        Promise.resolve(
          finishHandler?.({
            sessionId: entry.sessionId,
            ticketKey: entry.ticketKey,
            phase: entry.phase,
            launchedAt: entry.launchedAt,
            state: entry.state,
            stopReason: entry.stopReason,
            finishedAt: entry.lastActiveAt,
          }),
        ).catch(() => {});
      },
    );
  }

  async function launch({
    key,
    phase,
    name,
    prompt,
    cwd = defaultCwd(),
    agent,
    command,
    limits,
    allowedWritePaths,
    addDir,
    permissionMode,
    onPermissionRequest,
    onFinish: perCallOnFinish,
  } = {}) {
    const resolved = resolveAcpAgent({ agent, command }, { fs });
    const execOpts = buildExecutionOptions({
      resolved,
      cwd,
      limits,
      allowedWritePaths,
      addDir,
    });
    const launchedAt = now();
    const { stream, callbacks } = createRunStream({ prompt, isResume: false });
    let entry = null;
    let started;
    try {
      started = await acpClient.start({
        ...execOpts,
        ...(permissionMode !== undefined && { permissionMode }),
        ...(typeof onPermissionRequest === 'function' && { onPermissionRequest }),
        cwd,
        prompt,
        ...callbacks,
        onActivity: () => {
          if (entry) entry.lastActiveAt = now();
        },
      });
    } catch (error) {
      const reason = error?.acpReason || 'spawn_failed';
      return {
        status: 'failed-transient',
        reason: reason === 'acp_cancelled' ? 'spawn_failed' : reason,
      };
    }

    entry = {
      sessionId: started.sessionId,
      id: shortIdOf(started.sessionId),
      ticketKey: key ?? null,
      phase: phase ?? null,
      name: name ?? `${key ?? 'acp'}-${phase ?? 'run'}`,
      agent: resolved.agent,
      label: resolved.label,
      command: resolved.displayCommand,
      cwd,
      launchedAt,
      startedAt: now(),
      runningSince: new Date(now()).toISOString(),
      lastActiveAt: now(),
      pid: started.pid,
      state: 'working',
      stopReason: null,
      error: null,
      allowedWritePaths: allowedWritePaths ?? [],
      limits: limits ?? null,
      cancel: started.cancel,
      steer: started.canSteer ? started.steer : null,
    };

    trackRun({ entry, started, stream, finishHandler: perCallOnFinish ?? onFinish });

    return {
      status: 'delivered',
      sessionId: entry.sessionId,
      id: entry.id,
      agent: entry.agent,
      label: entry.label,
      command: entry.command,
    };
  }

  async function resume({
    sessionId,
    notice,
    ticket,
    phase,
    cwd,
    agent,
    command,
    allowedWritePaths,
    addDir,
    permissionMode,
    onPermissionRequest,
    onFinish: perCallOnFinish,
  } = {}) {
    if (!isAcpSessionId(sessionId)) {
      return { status: 'delivered', reason: 'not_listed' };
    }

    const existing = runs.get(sessionId) ?? findPersistedRun(sessionId);
    if (!existing && agent === undefined && command === undefined && cwd === undefined) {
      return { status: 'delivered', reason: 'not_listed' };
    }
    if (existing?.state === 'working' || heldSessionIds.has(sessionId)) {
      return { status: 'waiting', reason: 'live_at_resume', pid: existing?.pid ?? null };
    }

    const resolved = resolveAcpAgent(
      {
        agent: agent ?? existing?.agent ?? undefined,
        command: command ?? existing?.command ?? undefined,
      },
      { fs },
    );
    const effectiveCwd = cwd ?? existing?.cwd ?? defaultCwd();
    const effectiveWritePaths = allowedWritePaths ?? existing?.allowedWritePaths ?? [];
    const effectiveLimits = existing?.limits ?? null;

    const execOpts = buildExecutionOptions({
      resolved,
      cwd: effectiveCwd,
      limits: effectiveLimits,
      allowedWritePaths: effectiveWritePaths,
      addDir,
    });

    heldSessionIds.add(sessionId);
    const { stream, callbacks } = createRunStream({
      sessionId,
      prompt: notice,
      isResume: true,
      prior: existing?.stream ?? null,
    });
    let entry = null;
    let started;
    try {
      started = await acpClient.start({
        ...execOpts,
        ...(permissionMode !== undefined && { permissionMode }),
        ...(typeof onPermissionRequest === 'function' && { onPermissionRequest }),
        cwd: effectiveCwd,
        prompt: notice,
        sessionId,
        ...callbacks,
        onActivity: () => {
          if (entry) entry.lastActiveAt = now();
        },
      });
    } catch (error) {
      const reason = error?.acpReason || 'spawn_failed';
      return {
        status: 'failed-transient',
        reason: reason === 'acp_cancelled' ? 'spawn_failed' : reason,
      };
    } finally {
      heldSessionIds.delete(sessionId);
    }

    entry = {
      sessionId: started.sessionId,
      id: existing?.id ?? shortIdOf(started.sessionId),
      ticketKey: ticket ?? existing?.ticketKey ?? null,
      phase: phase ?? existing?.phase ?? null,
      name: existing?.name ?? `${ticket ?? 'acp'}-${phase ?? 'run'}`,
      agent: resolved.agent,
      label: resolved.label,
      command: resolved.displayCommand,
      cwd: effectiveCwd,
      launchedAt: existing?.launchedAt ?? now(),
      startedAt: existing?.startedAt ?? now(),
      runningSince: new Date(now()).toISOString(),
      lastActiveAt: now(),
      pid: started.pid,
      state: 'working',
      stopReason: null,
      error: null,
      allowedWritePaths: effectiveWritePaths,
      limits: effectiveLimits,
      cancel: started.cancel,
      steer: started.canSteer ? started.steer : null,
    };

    trackRun({ entry, started, stream, finishHandler: perCallOnFinish ?? onFinish });

    return {
      status: 'delivered',
      reason: 'resumed',
      sessionId: entry.sessionId,
      agent: entry.agent,
      label: entry.label,
      command: entry.command,
    };
  }

  async function stop({ sessionId } = {}) {
    if (!isAcpSessionId(sessionId)) return { status: 'not_listed' };
    const entry = runs.get(sessionId);
    if (entry && entry.state === 'working' && typeof entry.cancel === 'function') {
      entry.state = 'stopped';
      entry.stopReason = 'cancelled';
      entry.lastActiveAt = now();
      entry.runningSince = null;
      entry.cancel('user_cancel');
      return { status: 'stopped' };
    }
    if (entry || findPersistedRun(sessionId)) {
      return { status: 'stopped' };
    }
    return { status: 'not_listed' };
  }

  function isHeld(sessionId) {
    if (!isAcpSessionId(sessionId)) return false;
    return runs.get(sessionId)?.state === 'working' || heldSessionIds.has(sessionId);
  }

  function hasSession(sessionId) {
    if (!isAcpSessionId(sessionId)) return false;
    return runs.has(sessionId) || Boolean(findPersistedRun(sessionId));
  }

  function findSession(sessionId) {
    if (!isAcpSessionId(sessionId)) return null;
    const entry = runs.get(sessionId) ?? findPersistedRun(sessionId);
    if (!entry) return null;
    return {
      sessionId: entry.sessionId,
      id: entry.id,
      ticketKey: entry.ticketKey,
      phase: entry.phase,
      name: entry.name,
      agent: entry.agent,
      label: entry.label,
      command: entry.command,
      cwd: entry.cwd,
      state: entry.state ?? (entry.acpState === 'stopped' ? 'stopped' : 'done'),
      ...(entry.state === 'working' && entry.runningSince
        ? { runningSince: entry.runningSince }
        : {}),
    };
  }

  function entries(ticketLaunches) {
    const launches =
      ticketLaunches instanceof Map
        ? ticketLaunches
        : ticketLaunches && typeof ticketLaunches === 'object'
          ? new Map(Object.entries(ticketLaunches))
          : readAllTicketLaunches();

    const bySessionId = new Map();

    for (const run of runs.values()) {
      bySessionId.set(run.sessionId, {
        id: run.id,
        sessionId: run.sessionId,
        name: run.name,
        cwd: run.cwd,
        kind: 'acp',
        acp: true,
        agent: run.agent,
        label: run.label,
        command: run.command,
        startedAt: run.startedAt,
        state: run.state === 'working' ? 'working' : run.state === 'stopped' ? 'stopped' : 'done',
        status: run.state === 'working' ? 'busy' : null,
        ...(run.state === 'working' && run.pid != null ? { pid: run.pid } : {}),
        ...(run.state === 'working' && run.runningSince ? { runningSince: run.runningSince } : {}),
      });
    }

    for (const [ticketKey, launchObj] of launches) {
      if (!launchObj || typeof launchObj !== 'object') continue;
      for (const phase of WORKFLOW_PHASE_KEYS) {
        const record = launchObj[phase];
        if (!record || !isAcpSessionId(record.acpSessionId)) continue;
        if (bySessionId.has(record.acpSessionId)) continue;
        bySessionId.set(record.acpSessionId, {
          id: record.id ?? shortIdOf(record.acpSessionId),
          sessionId: record.acpSessionId,
          name: record.name ?? `${ticketKey}-${phase}`,
          cwd: defaultCwd(),
          kind: 'acp',
          acp: true,
          agent: record.acpAgent ?? null,
          label: record.acpLabel ?? null,
          command: record.acpCommand ?? null,
          startedAt: record.launchedAt,
          state: record.acpState === 'stopped' ? 'stopped' : 'done',
          status: null,
        });
      }
    }

    return [...bySessionId.values()];
  }

  async function lastActive(entriesList = []) {
    const times = new Map();
    const persisted = readAllTicketLaunches();
    const persistedById = new Map();
    for (const launchObj of persisted.values()) {
      for (const phase of WORKFLOW_PHASE_KEYS) {
        const rec = launchObj?.[phase];
        if (rec?.acpSessionId) persistedById.set(rec.acpSessionId, rec);
      }
    }
    for (const entry of entriesList) {
      const id = entry?.sessionId;
      if (!id) continue;
      const live = runs.get(id);
      if (live && Number.isFinite(live.lastActiveAt)) {
        times.set(id, live.lastActiveAt);
        continue;
      }
      const rec = persistedById.get(id);
      const ts = rec?.acpFinishedAt ?? rec?.launchedAt;
      if (Number.isFinite(ts)) times.set(id, ts);
    }
    return times;
  }

  function close() {
    for (const entry of runs.values()) {
      if (entry.state === 'working' && typeof entry.cancel === 'function') {
        entry.state = 'stopped';
        entry.stopReason = 'cancelled';
        entry.runningSince = null;
        try {
          entry.cancel('shutdown');
        } catch (error) {
          log(`[claude] acp-workflow close error ${error?.code ?? 'unknown'}`);
        }
      }
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function getLiveRun(sessionId) {
    const entry = runs.get(sessionId);
    if (!entry || entry.state !== 'working' || !entry.stream) return null;
    const pendingSubagentText = {};
    for (const [parentId, text] of entry.stream.pendingSubagentText) {
      if (text) pendingSubagentText[parentId] = text;
    }
    const pendingSubagentThought = {};
    for (const [parentId, text] of entry.stream.pendingSubagentThought) {
      if (text) pendingSubagentThought[parentId] = text;
    }
    return {
      sessionId: entry.sessionId,
      isResume: entry.stream.isResume,
      runningSince: entry.runningSince ?? null,
      items: [...entry.stream.items],
      truncated: entry.stream.truncated,
      pendingThought: entry.stream.pendingThought,
      pendingSubagentThought,
      pendingText: entry.stream.pendingText,
      pendingSubagentText,
      plan: [...(entry.stream.plan ?? [])],
      commands: [...(entry.stream.commands ?? [])],
    };
  }

  function getRunHistory(sessionId) {
    const entry = runs.get(sessionId);
    if (!entry?.stream?.items?.length) return null;
    return {
      items: [...entry.stream.items],
      truncated: entry.stream.truncated,
      commands: [...(entry.stream.commands ?? [])],
    };
  }

  return {
    launch,
    resume,
    stop,
    steer,
    isHeld,
    hasSession,
    findSession,
    entries,
    lastActive,
    subscribe,
    getLiveRun,
    getRunHistory,
    close,
  };
}
