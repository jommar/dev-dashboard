// acp-workflow.mjs — ACP runner for split per-phase ticket workflow sessions.
// Manages launch, resume, stop, restart reconciliation, {STATUS_FILE} directory access,
// fail-closed spec-review tool/path filtering, and lifecycle callbacks under ticket locks.

import { randomUUID } from 'node:crypto';
import fsDefault from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAcpClient, isAcpSessionId } from './acp-client.mjs';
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

  function flushStreamText(stream) {
    if (!stream.pendingText) return;
    const item = { id: randomUUID(), kind: 'assistant', text: stream.pendingText };
    stream.pendingText = '';
    rememberItem(stream, item);
    emit(stream.sessionId, 'item', { item });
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
      pendingText: '',
      tools: new Map(),
      denials: [],
      ended: false,
    };
    const callbacks = {
      onSession: (liveId) => {
        ensureStreamStarted(stream, liveId);
      },
      onText: (chunk) => {
        if (stream.ended || !chunk) return;
        ensureStreamStarted(stream);
        stream.pendingText += chunk;
        emit(stream.sessionId, 'delta', { text: chunk });
      },
      onUpdate: (update) => {
        if (stream.ended || !update || typeof update !== 'object') return;
        ensureStreamStarted(stream);
        if (update.sessionUpdate === 'tool_call' && typeof update.toolCallId === 'string') {
          flushStreamText(stream);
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
          stream.tools.set(item.id, item);
          rememberItem(stream, item);
          emit(stream.sessionId, 'item', { item });
        } else if (
          update.sessionUpdate === 'tool_call_update' &&
          typeof update.toolCallId === 'string' &&
          (update.status === 'completed' || update.status === 'failed')
        ) {
          const existing = stream.tools.get(update.toolCallId) ?? {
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
          stream.tools.set(item.id, item);
          rememberItem(stream, item);
          emit(stream.sessionId, 'item', { item });
        }
      },
      onDenial: (toolName) => {
        if (typeof toolName === 'string' && toolName) stream.denials.push(toolName);
      },
    };
    return { stream, callbacks };
  }

  function finishRunStream(stream, { outcome, reason = null }) {
    if (!stream || stream.ended) return;
    stream.ended = true;
    flushStreamText(stream);
    emit(stream.sessionId, 'state', {
      state: 'idle',
      turn: {
        outcome,
        reason,
        error: null,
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

  function trackRun({ entry, started, stream, finishHandler }) {
    entry.stream = stream;
    ensureStreamStarted(stream, entry.sessionId);
    runs.set(entry.sessionId, entry);
    started.done.then(
      (res) => {
        entry.state = res.cancelled ? 'stopped' : 'done';
        entry.stopReason = res.stopReason ?? 'end_turn';
        entry.lastActiveAt = now();
        entry.pid = null;
        entry.cancel = null;
        finishRunStream(stream, {
          outcome: res.cancelled ? 'stopped' : 'completed',
          reason: null,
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
        entry.pid = null;
        entry.cancel = null;
        finishRunStream(stream, {
          outcome: isCancel ? 'stopped' : 'failed',
          reason: isCancel ? null : entry.stopReason,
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
      lastActiveAt: now(),
      pid: started.pid,
      state: 'working',
      stopReason: null,
      error: null,
      allowedWritePaths: allowedWritePaths ?? [],
      limits: limits ?? null,
      cancel: started.cancel,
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
      lastActiveAt: now(),
      pid: started.pid,
      state: 'working',
      stopReason: null,
      error: null,
      allowedWritePaths: effectiveWritePaths,
      limits: effectiveLimits,
      cancel: started.cancel,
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
    return {
      sessionId: entry.sessionId,
      isResume: entry.stream.isResume,
      items: [...entry.stream.items],
      truncated: entry.stream.truncated,
      pendingText: entry.stream.pendingText,
    };
  }

  function getRunHistory(sessionId) {
    const entry = runs.get(sessionId);
    if (!entry?.stream?.items?.length) return null;
    return {
      items: [...entry.stream.items],
      truncated: entry.stream.truncated,
    };
  }

  return {
    launch,
    resume,
    stop,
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
