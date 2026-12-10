// acp-dialog.mjs — ACP prompt/response service for the Claude dialog.
// Tracks active turns by unique requestId, binds live sessionId via onSession, guards
// per-session and global concurrency, tracks recent session summaries, and logs redacted failures.

import { randomUUID } from 'node:crypto';
import fsDefault from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAcpClient, isAcpSessionId } from './acp-client.mjs';
import { listAcpAgents, resolveAcpAgent } from './acp-agents.mjs';
import { failed, invalid, refused } from './claude-launcher.mjs';
import { defaultClaudeLog, logClaudeFailure } from './claude-log.mjs';
import { isTicketKey } from './claude-ticket-state.mjs';
import { DASHBOARD_DIR } from './config.mjs';

export const MAX_ACTIVE_TURNS = 4;
const MAX_PROMPT_LENGTH = 32_000;
const MAX_SESSIONS = 50;

export function createAcpDialog({
  acpClient = createAcpClient(),
  home = os.homedir(),
  fallbackCwd = DASHBOARD_DIR,
  fs = fsDefault,
  now = Date.now,
  log = defaultClaudeLog,
} = {}) {
  const activeTurns = new Map();
  const sessions = new Map();

  function resolveCwd() {
    const preferred = path.join(home, 'pathwise');
    try {
      if (fs.statSync(preferred).isDirectory()) return preferred;
    } catch {}
    return fallbackCwd;
  }

  const isoNow = () => new Date(now()).toISOString();

  function upsertSession(sessionKey, patch) {
    if (!sessionKey) return;
    const existing = sessions.get(sessionKey);
    if (existing) sessions.delete(sessionKey);
    const next = {
      key: null,
      sessionId: null,
      agent: null,
      label: null,
      command: null,
      state: 'working',
      lastActiveAt: isoNow(),
      lastError: null,
      ...existing,
      ...patch,
    };
    sessions.set(sessionKey, next);
    while (sessions.size > MAX_SESSIONS) {
      sessions.delete(sessions.keys().next().value);
    }
  }

  function listAgents() {
    return listAcpAgents({ fs });
  }

  function list() {
    return [...sessions.values()]
      .filter((entry) => entry.sessionId || entry.state === 'working')
      .reverse()
      .map((entry) => ({
        key: entry.key,
        sessionId: entry.sessionId,
        agent: entry.agent,
        label: entry.label,
        command: entry.command,
        state: entry.state,
        lastActiveAt: entry.lastActiveAt,
        lastError: entry.lastError,
      }));
  }

  function hasSession(sessionId) {
    if (!isAcpSessionId(sessionId)) return false;
    for (const entry of activeTurns.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    for (const entry of sessions.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  async function runWithClient(callOptions) {
    if (typeof acpClient.start === 'function') {
      const started = await acpClient.start(callOptions);
      return await started.done;
    }
    return await acpClient.call(callOptions);
  }

  async function prompt({ key, prompt: message, agent, command, sessionId, signal } = {}) {
    if (typeof message !== 'string' || !message.trim() || message.length > MAX_PROMPT_LENGTH) {
      throw invalid('INVALID_MESSAGE', 'Invalid message.');
    }
    if (key !== undefined && !isTicketKey(key)) {
      throw invalid('INVALID_TICKET', 'Invalid ticket.');
    }
    if (sessionId !== undefined && !isAcpSessionId(sessionId)) {
      throw invalid('INVALID_SESSION', 'Invalid session id.');
    }

    const resolved = resolveAcpAgent({ agent, command }, { fs });

    if (sessionId !== undefined) {
      for (const entry of activeTurns.values()) {
        if (entry.sessionId === sessionId) {
          throw refused('chat_busy');
        }
      }
    }
    if (activeTurns.size >= MAX_ACTIVE_TURNS) {
      throw refused('too_many_turns');
    }

    const requestId = randomUUID();
    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(signal?.reason || 'disconnect');
    };
    if (signal?.aborted) {
      onExternalAbort();
    } else {
      signal?.addEventListener('abort', onExternalAbort, { once: true });
    }

    const turnEntry = {
      requestId,
      key: key ?? null,
      sessionId: sessionId ?? null,
      controller,
    };
    activeTurns.set(requestId, turnEntry);

    let sessionKey = key ?? sessionId ?? null;
    if (sessionKey) {
      upsertSession(sessionKey, {
        key: key ?? null,
        sessionId: sessionId ?? null,
        agent: resolved.agent,
        label: resolved.label,
        command: resolved.displayCommand,
        state: 'working',
        lastActiveAt: isoNow(),
        lastError: null,
      });
    }

    try {
      const result = await runWithClient({
        command: resolved.command,
        args: resolved.args,
        cwd: resolveCwd(),
        prompt: message,
        sessionId,
        permissionMode: 'deny',
        signal: controller.signal,
        onSession: (liveSessionId) => {
          turnEntry.sessionId = liveSessionId;
          sessionKey = key ?? liveSessionId;
          upsertSession(sessionKey, {
            key: key ?? null,
            sessionId: liveSessionId,
            agent: resolved.agent,
            label: resolved.label,
            command: resolved.displayCommand,
            state: 'working',
            lastActiveAt: isoNow(),
            lastError: null,
          });
        },
      });

      sessionKey = key ?? result.sessionId ?? sessionKey;
      if (sessionKey) {
        upsertSession(sessionKey, {
          key: key ?? null,
          sessionId: result.sessionId,
          agent: resolved.agent,
          label: resolved.label,
          command: resolved.displayCommand,
          state: 'done',
          lastActiveAt: isoNow(),
          lastError: null,
        });
      }

      return {
        ok: true,
        agent: resolved.agent,
        command: resolved.displayCommand,
        sessionId: result.sessionId,
        resumed: Boolean(result.resumed),
        text: result.text,
        truncated: Boolean(result.truncated),
        stopReason: result.stopReason ?? null,
      };
    } catch (error) {
      if (error?.acpReason === 'acp_cancelled' || controller.signal.aborted) {
        const knownSessionId = turnEntry.sessionId ?? sessionId ?? null;
        if (sessionKey && (knownSessionId || key)) {
          upsertSession(sessionKey, {
            key: key ?? null,
            sessionId: knownSessionId,
            agent: resolved.agent,
            label: resolved.label,
            command: resolved.displayCommand,
            state: 'done',
            lastActiveAt: isoNow(),
            lastError: null,
          });
        }
        if (controller.signal.reason === 'user_cancel') {
          return {
            ok: true,
            agent: resolved.agent,
            command: resolved.displayCommand,
            sessionId: knownSessionId,
            resumed: Boolean(sessionId),
            text: '',
            truncated: false,
            stopReason: 'cancelled',
            cancelled: true,
          };
        }
        throw Object.assign(new Error('ACP request cancelled.'), {
          code: 'ACP_CANCELLED',
          status: 499,
          errors: ['acp_cancelled'],
        });
      }

      const reason = error?.acpReason || error?.errors?.[0] || 'acp_protocol_error';
      if (sessionKey) {
        upsertSession(sessionKey, {
          key: key ?? null,
          sessionId: turnEntry.sessionId ?? sessionId ?? null,
          agent: resolved.agent,
          label: resolved.label,
          command: resolved.displayCommand,
          state: 'failed',
          lastActiveAt: isoNow(),
          lastError: reason,
        });
      }
      logClaudeFailure(log, {
        step: 'acp',
        reason,
        agent: resolved.agent,
        ticket: key ?? null,
      });
      throw failed(reason, error?.agentMessage);
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      activeTurns.delete(requestId);
    }
  }

  async function cancel({ key, sessionId } = {}) {
    if (key !== undefined && !isTicketKey(key)) {
      throw invalid('INVALID_TICKET', 'Invalid ticket.');
    }
    if (sessionId !== undefined && !isAcpSessionId(sessionId)) {
      throw invalid('INVALID_SESSION', 'Invalid session id.');
    }
    if (key === undefined && sessionId === undefined) {
      throw invalid('INVALID_SESSION', 'Key or sessionId required.');
    }

    const matched = [];
    for (const entry of activeTurns.values()) {
      const sessionMatch = sessionId !== undefined ? entry.sessionId === sessionId : true;
      const keyMatch = key !== undefined ? entry.key === key : true;
      if (sessionMatch && keyMatch) {
        matched.push(entry);
      }
    }

    if (matched.length === 0) {
      throw refused('no_turn');
    }

    for (const entry of matched) {
      entry.controller.abort('user_cancel');
    }
    return { ok: true };
  }

  async function stopSession({ session } = {}) {
    if (!isAcpSessionId(session)) {
      throw invalid('INVALID_SESSION', 'Invalid session id.');
    }
    let stopped = false;
    for (const entry of activeTurns.values()) {
      if (entry.sessionId === session) {
        entry.controller.abort('user_cancel');
        stopped = true;
      }
    }
    if (stopped || hasSession(session)) {
      return { ok: true };
    }
    throw refused('no_turn');
  }

  function close() {
    for (const entry of activeTurns.values()) {
      entry.controller.abort('shutdown');
    }
  }

  return {
    listAgents,
    list,
    hasSession,
    prompt,
    cancel,
    stopSession,
    close,
  };
}
