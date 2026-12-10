// acp-client.mjs — zero-dependency JSON-RPC 2.0 over stdio NDJSON ACP client.
// Spawns an ACP-compatible agent with scrubbed environment (`withoutSecrets`), drives
// initialize -> session/new (or session/resume / session/load with replay suppression) ->
// session/prompt, handles session/update chunks and session/request_permission safely, and
// cleans up timers/child processes on timeout, abort, or exit.

import { spawn as spawnDefault } from 'node:child_process';
import { withoutSecrets } from './config.mjs';
import { cliOutputForLog, defaultClaudeLog, logClaudeFailure } from './claude-log.mjs';

export const ACP_PROTOCOL_VERSION = 1;
export const DEFAULT_ACP_TIMEOUT_MS = 120_000;
export const DEFAULT_ACP_STARTUP_TIMEOUT_MS = 30_000;
export const DEFAULT_ACP_RUN_TIMEOUT_MS = 30 * 60_000;
export const MAX_RESPONSE_CHARS = 1024 * 1024;

const MAX_LINE_CHARS = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const MAX_STDERR_CAPTURE_BYTES = 64 * 1024;
const CANCEL_GRACE_MS = 500;
const KILL_GRACE_MS = 2_000;
const ACP_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const ERROR_MESSAGES = {
  spawn_failed: 'ACP agent failed to start.',
  timed_out: 'ACP agent timed out.',
  acp_cancelled: 'ACP request cancelled.',
  acp_protocol_error: 'ACP protocol error.',
  steer_unsupported: 'ACP agent cannot take a message mid-turn.',
};

export function isAcpSessionId(value) {
  return typeof value === 'string' && ACP_SESSION_ID_RE.test(value) && !value.includes('..');
}

function acpError(reason, extra = {}) {
  const isCancel = reason === 'acp_cancelled';
  return Object.assign(new Error(ERROR_MESSAGES[reason] ?? 'ACP call failed.'), {
    code: isCancel ? 'ACP_CANCELLED' : 'CLAUDE_FAILED',
    status: isCancel ? 499 : 502,
    errors: [reason],
    acpReason: reason,
    ...extra,
  });
}

const MAX_AGENT_MESSAGE_CHARS = 500;

// Stop reasons that end a turn without the agent finishing its answer: the turn still completes,
// but the app says why it ended.
export const EARLY_STOP_REASONS = new Set(['refusal', 'max_tokens', 'max_turn_requests']);

// The words of a JSON-RPC error the agent sent, for the app to show (never logged): control
// characters become spaces, runs of space collapse, and the text is capped. Null when there are none.
export function agentErrorText(error) {
  const raw = typeof error?.message === 'string' ? error.message : '';
  const kind = typeof error?.data?.errorKind === 'string' ? error.data.errorKind : '';
  const text = raw
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = text || (kind ? kind.replaceAll('_', ' ') : '');
  if (!words) return null;
  return words.length > MAX_AGENT_MESSAGE_CHARS
    ? `${words.slice(0, MAX_AGENT_MESSAGE_CHARS - 1)}…`
    : words;
}

function toolNameOf(toolCall) {
  const raw =
    toolCall?._meta?.claudeCode?.toolName ??
    toolCall?.toolName ??
    toolCall?.name ??
    toolCall?.title ??
    toolCall?.kind;
  if (typeof raw !== 'string') return 'unknown';
  const trimmed = raw.trim();
  if (!trimmed) return 'unknown';
  return trimmed.split(/\s+/, 1)[0];
}

function pickPermissionOption(options, permissionMode = 'deny') {
  if (!Array.isArray(options) || options.length === 0) {
    return { response: { outcome: { outcome: 'cancelled' } }, denied: true };
  }
  if (permissionMode === 'allow') {
    const allow =
      options.find((option) => option?.kind === 'allow_once') ||
      options.find((option) => option?.kind === 'allow_always') ||
      options[0];
    return allow?.optionId !== undefined
      ? { response: { outcome: { outcome: 'selected', optionId: allow.optionId } }, denied: false }
      : { response: { outcome: { outcome: 'cancelled' } }, denied: true };
  }
  const reject =
    options.find((option) => option?.kind === 'reject_once') ||
    options.find((option) => option?.kind === 'reject_always');
  if (reject?.optionId !== undefined) {
    return {
      response: { outcome: { outcome: 'selected', optionId: reject.optionId } },
      denied: true,
    };
  }
  return { response: { outcome: { outcome: 'cancelled' } }, denied: true };
}

function normalizeCommands(rawCommands) {
  if (!Array.isArray(rawCommands)) return [];
  const seen = new Set();
  const normalized = [];
  for (const cmd of rawCommands) {
    const name = cmd?.name;
    if (typeof name !== 'string' || !name || /\s/.test(name) || seen.has(name)) continue;
    seen.add(name);
    const entry = {
      name,
      description: typeof cmd.description === 'string' ? cmd.description : '',
    };
    if (typeof cmd.input?.hint === 'string' && cmd.input.hint.length > 0) {
      entry.inputHint = cmd.input.hint;
    }
    normalized.push(entry);
  }
  return normalized;
}

export function createAcpClient({
  spawn = spawnDefault,
  timers = { setTimeout, clearTimeout },
  log = defaultClaudeLog,
  env = process.env,
} = {}) {
  async function start({
    command,
    args = [],
    cwd,
    prompt,
    sessionId,
    permissionMode = 'deny',
    permissionFilter,
    onPermissionRequest,
    startupTimeoutMs = DEFAULT_ACP_STARTUP_TIMEOUT_MS,
    timeoutMs = DEFAULT_ACP_RUN_TIMEOUT_MS,
    signal,
    onSession,
    onText,
    onUpdate,
    onCommands,
    onActivity,
    onDenial,
    additionalDirectories,
    sessionMeta,
  }) {
    if (signal?.aborted) {
      throw acpError('acp_cancelled', { cancelReason: signal.reason || 'user_cancel' });
    }
    if (typeof command !== 'string' || !command || !Array.isArray(args)) {
      throw acpError('spawn_failed');
    }
    if (typeof prompt !== 'string' || !prompt) {
      throw acpError('acp_protocol_error');
    }

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: withoutSecrets(env),
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      logClaudeFailure(log, {
        step: 'acp',
        reason: 'spawn_failed',
        exitCode: error?.code ?? null,
        output: '',
      });
      throw acpError('spawn_failed');
    }

    let nextId = 1;
    const pendingRequests = new Map();
    const pendingPermissions = new Map();
    const stderrChunks = [];
    let stderrBytes = 0;
    let stderrTruncated = false;
    const textParts = [];
    const denials = [];
    let totalChars = 0;
    let truncated = false;
    let suppressText = false;
    let pendingLine = '';
    let droppingLine = false;
    let closed = false;
    let exitCode = null;
    let activeSessionId = sessionId ?? null;
    let terminationReason = null;
    let terminationCancelReason = null;
    let failureLogged = false;
    let startupTimer = null;
    let timeoutTimer = null;
    let cancelGraceTimer = null;
    let killTimer = null;

    const stderrText = () => {
      let text = Buffer.concat(stderrChunks).toString('utf8');
      if (typeof prompt === 'string' && prompt) {
        text = text.replaceAll(prompt, '[notice]');
        const minPrefix = stderrTruncated ? Math.min(16, prompt.length) : 32;
        if (prompt.length >= minPrefix) {
          const cleaned = text.replace(/\uFFFD+$/, '');
          const head = prompt.slice(0, minPrefix);
          const idx = cleaned.lastIndexOf(head);
          if (idx !== -1 && prompt.startsWith(cleaned.slice(idx))) {
            text = `${cleaned.slice(0, idx)}[notice]`;
          }
        }
      }
      return text.length > MAX_STDERR_BYTES ? text.slice(0, MAX_STDERR_BYTES) : text;
    };

    const logFailureOnce = (reason, code = exitCode) => {
      if (failureLogged || reason === 'acp_cancelled') return;
      failureLogged = true;
      logClaudeFailure(log, {
        step: 'acp',
        reason,
        exitCode: code,
        output: cliOutputForLog(stderrText(), prompt),
      });
    };

    const scheduleTimer = (delay, action) => {
      const handle = timers.setTimeout(action, delay);
      handle?.unref?.();
      return handle;
    };

    const clearStartupTimer = () => {
      if (startupTimer !== null) {
        timers.clearTimeout(startupTimer);
        startupTimer = null;
      }
    };

    const clearTimeoutTimer = () => {
      if (timeoutTimer !== null) {
        timers.clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };

    const resetTimeoutTimer = () => {
      if (closed || terminationReason) return;
      clearTimeoutTimer();
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timeoutTimer = scheduleTimer(timeoutMs, () => {
          timeoutTimer = null;
          terminate('timed_out', 'timeout');
        });
      }
    };

    const clearAllTimers = () => {
      clearStartupTimer();
      clearTimeoutTimer();
      if (cancelGraceTimer !== null) {
        timers.clearTimeout(cancelGraceTimer);
        cancelGraceTimer = null;
      }
      if (killTimer !== null) {
        timers.clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const makeError = (reason) =>
      acpError(reason, {
        ...(reason === 'acp_cancelled' && {
          cancelReason: terminationCancelReason || 'user_cancel',
          text: textParts.join(''),
          denials: [...denials],
        }),
      });

    const rejectAllPending = (reason) => {
      for (const entry of pendingRequests.values()) {
        entry.reject(makeError(reason));
      }
      pendingRequests.clear();
    };

    const abortAllPendingPermissions = (reason = 'cancelled') => {
      for (const entry of pendingPermissions.values()) {
        try {
          entry.ac.abort(reason);
        } catch {}
      }
      pendingPermissions.clear();
    };

    const sendMessage = (message) => {
      if (closed || child.stdin?.destroyed || child.stdin?.writableEnded) return false;
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
        return true;
      } catch {
        return false;
      }
    };

    const startKillEscalation = () => {
      if (closed || child.pid === undefined) return;
      try {
        child.kill?.('SIGTERM');
      } catch {}
      if (killTimer === null && !closed) {
        killTimer = scheduleTimer(KILL_GRACE_MS, () => {
          killTimer = null;
          if (!closed) {
            try {
              child.kill?.('SIGKILL');
            } catch {}
          }
        });
      }
    };

    const terminate = (reason, cancelReason = 'user_cancel') => {
      if (terminationReason) return;
      terminationReason = reason;
      terminationCancelReason = cancelReason;
      clearStartupTimer();
      clearTimeoutTimer();
      if (activeSessionId) {
        sendMessage({
          jsonrpc: '2.0',
          method: 'session/cancel',
          params: { sessionId: activeSessionId },
        });
      }
      if (!closed && child.pid !== undefined && cancelGraceTimer === null) {
        cancelGraceTimer = scheduleTimer(CANCEL_GRACE_MS, () => {
          cancelGraceTimer = null;
          startKillEscalation();
        });
      }
      if (reason !== 'acp_cancelled') {
        logFailureOnce(reason);
      }
      abortAllPendingPermissions(cancelReason || reason);
      rejectAllPending(reason);
    };

    const handleLine = (line) => {
      if (line.length > MAX_LINE_CHARS) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      const hasId = Object.hasOwn(msg, 'id') && msg.id !== null && msg.id !== undefined;
      const hasMethod = typeof msg.method === 'string';

      if (hasId && !hasMethod) {
        const entry = pendingRequests.get(msg.id);
        if (!entry) return;
        pendingRequests.delete(msg.id);
        if (Object.hasOwn(msg, 'error') && msg.error !== undefined) {
          entry.reject(acpError('acp_protocol_error', { agentMessage: agentErrorText(msg.error) }));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      if (hasMethod && hasId) {
        if (msg.method === 'session/request_permission') {
          try {
            onActivity?.();
          } catch {}
          const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
          const toolName = toolNameOf(msg.params?.toolCall);
          if (typeof permissionFilter === 'function') {
            let allowed = false;
            try {
              const verdict = permissionFilter(msg.params?.toolCall, msg.params);
              allowed = verdict === true || verdict?.allow === true;
            } catch {
              allowed = false;
            }
            if (!allowed) {
              const picked = pickPermissionOption(options, 'deny');
              denials.push(toolName);
              try {
                onDenial?.(toolName);
              } catch {}
              sendMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result: picked.response,
              });
              return;
            }
          }
          if (permissionMode !== 'interactive' || typeof onPermissionRequest !== 'function') {
            const picked = pickPermissionOption(options, permissionMode);
            if (picked.denied) {
              denials.push(toolName);
              try {
                onDenial?.(toolName);
              } catch {}
            }
            sendMessage({
              jsonrpc: '2.0',
              id: msg.id,
              result: picked.response,
            });
            return;
          }
          if (pendingPermissions.has(msg.id)) {
            return;
          }
          const reqAc = new AbortController();
          pendingPermissions.set(msg.id, { ac: reqAc });
          let reqPromise;
          try {
            reqPromise = Promise.resolve(
              onPermissionRequest({
                rpcId: msg.id,
                sessionId: activeSessionId,
                toolCall: msg.params?.toolCall ?? null,
                options,
                signal: reqAc.signal,
              }),
            );
          } catch (err) {
            reqPromise = Promise.reject(err);
          }
          reqPromise.then(
            (res) => {
              if (!pendingPermissions.has(msg.id) || closed || terminationReason) return;
              pendingPermissions.delete(msg.id);
              const normalized = res?.outcome?.outcome ? res.outcome : res;
              let result;
              if (
                normalized?.outcome === 'selected' &&
                normalized.optionId !== undefined &&
                options.some((o) => o?.optionId === normalized.optionId)
              ) {
                result = { outcome: { outcome: 'selected', optionId: normalized.optionId } };
                const chosen = options.find((o) => o?.optionId === normalized.optionId);
                if (chosen?.kind === 'reject_once' || chosen?.kind === 'reject_always') {
                  denials.push(toolName);
                  try {
                    onDenial?.(toolName);
                  } catch {}
                }
              } else {
                result = { outcome: { outcome: 'cancelled' } };
                denials.push(toolName);
                try {
                  onDenial?.(toolName);
                } catch {}
              }
              sendMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result,
              });
            },
            () => {
              if (!pendingPermissions.has(msg.id) || closed || terminationReason) return;
              pendingPermissions.delete(msg.id);
              denials.push(toolName);
              try {
                onDenial?.(toolName);
              } catch {}
              sendMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result: { outcome: { outcome: 'cancelled' } },
              });
            },
          );
        } else {
          sendMessage({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not found' },
          });
        }
        return;
      }

      if (hasMethod && !hasId && msg.method === '$/cancel_request') {
        const requestId = msg.params?.requestId ?? msg.params?.id;
        const entry = pendingPermissions.get(requestId);
        if (entry) {
          pendingPermissions.delete(requestId);
          try {
            entry.ac.abort('agent_cancel');
          } catch {}
        }
        return;
      }

      if (hasMethod && msg.method === 'session/update') {
        const update = msg.params?.update;
        if (update?.sessionUpdate === 'available_commands_update') {
          const commands = normalizeCommands(update.availableCommands);
          try {
            onCommands?.(commands);
          } catch {}
        }
        if (suppressText) return;
        const msgSessionId = msg.params?.sessionId ?? activeSessionId;
        try {
          onActivity?.();
        } catch {}
        try {
          onUpdate?.(update, msgSessionId);
        } catch {}
        const parentId =
          update?._meta?.claudeCode?.parentToolUseId ??
          update?.parentToolUseId ??
          update?.parent_tool_use_id ??
          null;
        if (
          !parentId &&
          (!msgSessionId || msgSessionId === activeSessionId) &&
          update?.sessionUpdate === 'agent_message_chunk' &&
          update?.content?.type === 'text' &&
          typeof update.content.text === 'string'
        ) {
          const text = update.content.text;
          if (totalChars < MAX_RESPONSE_CHARS) {
            const available = MAX_RESPONSE_CHARS - totalChars;
            const chunk = text.length > available ? text.slice(0, available) : text;
            if (chunk) {
              textParts.push(chunk);
              totalChars += chunk.length;
              try {
                onText?.(chunk);
              } catch {}
            }
            if (text.length > available) {
              truncated = true;
            }
          } else if (text.length > 0) {
            truncated = true;
          }
        }
      }
    };

    const request = (method, params) => {
      if (terminationReason) {
        return Promise.reject(makeError(terminationReason));
      }
      if (closed) {
        return Promise.reject(acpError('acp_protocol_error'));
      }
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        pendingRequests.set(id, { resolve, reject });
        const sent = sendMessage({ jsonrpc: '2.0', id, method, params });
        if (!sent) {
          pendingRequests.delete(id);
          reject(makeError(terminationReason || 'acp_protocol_error'));
        }
      });
    };

    child.stdin?.on('error', () => {});

    child.stderr?.on('data', (chunk) => {
      if (stderrBytes >= MAX_STDERR_CAPTURE_BYTES) {
        stderrTruncated = true;
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const remaining = MAX_STDERR_CAPTURE_BYTES - stderrBytes;
      if (buf.length > remaining) {
        stderrChunks.push(buf.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      }
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      resetTimeoutTimer();
      pendingLine += chunk;
      for (let end = pendingLine.indexOf('\n'); end !== -1; end = pendingLine.indexOf('\n')) {
        const line = pendingLine.slice(0, end);
        pendingLine = pendingLine.slice(end + 1);
        if (droppingLine) droppingLine = false;
        else handleLine(line);
      }
      if (pendingLine.length > MAX_LINE_CHARS) {
        pendingLine = '';
        droppingLine = true;
      }
    });

    child.on('error', () => {
      if (child.pid === undefined) {
        terminationReason = terminationReason || 'spawn_failed';
        clearAllTimers();
        logFailureOnce('spawn_failed', null);
        rejectAllPending('spawn_failed');
      }
    });

    child.on('close', (code) => {
      closed = true;
      exitCode = code;
      clearAllTimers();
      if (pendingLine && !droppingLine) {
        const tail = pendingLine;
        pendingLine = '';
        handleLine(tail);
      }
      abortAllPendingPermissions(terminationReason || 'closed');
      if (pendingRequests.size > 0) {
        const reason = terminationReason || 'acp_protocol_error';
        if (reason !== 'acp_cancelled') {
          logFailureOnce(reason, code);
        }
        rejectAllPending(reason);
      }
    });

    const onAbort = () => terminate('acp_cancelled', signal?.reason || 'user_cancel');
    signal?.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(startupTimeoutMs) && startupTimeoutMs > 0) {
      startupTimer = scheduleTimer(startupTimeoutMs, () => {
        startupTimer = null;
        terminate('timed_out', 'timeout');
      });
    }
    resetTimeoutTimer();

    const cleanup = () => {
      clearStartupTimer();
      clearTimeoutTimer();
      signal?.removeEventListener('abort', onAbort);
      try {
        child.stdin?.end?.();
      } catch {}
      if (!closed && !terminationReason && child.pid !== undefined) {
        startKillEscalation();
      }
    };

    let init;
    let resumed = false;
    try {
      init = await request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'dev-dashboard', version: '0.1.0' },
      });

      const caps = init?.agentCapabilities || {};
      const extraSessionParams = {
        ...(Array.isArray(additionalDirectories) &&
          additionalDirectories.length > 0 &&
          caps?.sessionCapabilities?.additionalDirectories && {
            additionalDirectories,
          }),
        ...(sessionMeta && { _meta: sessionMeta }),
      };

      let session;
      if (sessionId) {
        const canResume = Boolean(caps?.sessionCapabilities?.resume);
        const canLoad = Boolean(caps?.loadSession);
        suppressText = true;
        try {
          if (canResume) {
            try {
              session = await request('session/resume', {
                sessionId,
                cwd,
                mcpServers: [],
                ...extraSessionParams,
              });
            } catch (resumeErr) {
              if (!canLoad || closed || terminationReason) throw resumeErr;
              session = await request('session/load', {
                sessionId,
                cwd,
                mcpServers: [],
                ...extraSessionParams,
              });
            }
          } else if (canLoad) {
            session = await request('session/load', {
              sessionId,
              cwd,
              mcpServers: [],
              ...extraSessionParams,
            });
          } else {
            throw acpError('acp_protocol_error');
          }
        } finally {
          suppressText = false;
        }
        activeSessionId = session?.sessionId || sessionId;
        resumed = true;
      } else {
        session = await request('session/new', {
          cwd,
          mcpServers: [],
          ...extraSessionParams,
        });
        activeSessionId = session?.sessionId;
        if (typeof activeSessionId !== 'string' || !activeSessionId) {
          throw acpError('acp_protocol_error');
        }
      }
      clearStartupTimer();
    } catch (err) {
      if (err?.acpReason && err.acpReason !== 'acp_cancelled') {
        logFailureOnce(err.acpReason);
      }
      cleanup();
      throw err;
    }

    try {
      onSession?.(activeSessionId);
    } catch {}

    const promptPromise = request('session/prompt', {
      sessionId: activeSessionId,
      prompt: [{ type: 'text', text: prompt }],
    });

    const done = promptPromise
      .then((promptResp) => ({
        sessionId: activeSessionId,
        agentInfo: init?.agentInfo ?? null,
        resumed,
        text: textParts.join(''),
        truncated,
        stopReason: promptResp?.stopReason ?? null,
        denials: [...denials],
        cancelled: promptResp?.stopReason === 'cancelled',
      }))
      .catch((err) => {
        if (err?.acpReason && err.acpReason !== 'acp_cancelled') {
          logFailureOnce(err.acpReason);
        }
        throw err;
      })
      .finally(cleanup);

    // Adds a message to the running turn (`_session/steering`), when the agent says it can.
    const canSteer = init?._meta?.steering?.supported === true;
    const steer = (text) => {
      if (!canSteer) return Promise.reject(acpError('steer_unsupported'));
      if (typeof text !== 'string' || !text) return Promise.reject(acpError('acp_protocol_error'));
      return request('_session/steering', {
        sessionId: activeSessionId,
        prompt: [{ type: 'text', text }],
      });
    };

    return {
      sessionId: activeSessionId,
      pid: child.pid ?? null,
      cancel: (reason = 'user_cancel') => terminate('acp_cancelled', reason),
      canSteer,
      steer,
      done,
    };
  }

  async function call(options) {
    const started = await start({
      ...options,
      timeoutMs: options?.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS,
      startupTimeoutMs: options?.startupTimeoutMs ?? options?.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS,
    });
    return started.done;
  }

  return { call, start };
}

const defaultAcpClient = createAcpClient();

export function runAcpPrompt(options) {
  return defaultAcpClient.call(options);
}
