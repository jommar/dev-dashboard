// ClaudeAcpPrompt.jsx — multi-turn direct prompt/response over ACP inside ClaudeDialog. Kept
// apart from the eager bundle by living only under the lazy ClaudeDialog import.
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from './Primitives.jsx';
import { ACP_PRESETS, labelForAcpAgent } from '../lib/acp-preference.js';

export const MAX_ACP_MESSAGES = 100;

const ACP_ERROR_TEXT = {
  invalid_message: 'Enter a prompt of at most 32,000 characters.',
  invalid_ticket: 'Invalid ticket key.',
  invalid_session: 'The ACP session ID is not valid. Start a new session.',
  invalid_agent: 'Select a valid ACP agent preset or Custom command.',
  invalid_agent_command: 'Enter a valid ACP command without shell operators.',
  chat_busy: 'This ACP session already has a turn in flight.',
  too_many_turns: 'Too many ACP turns are running right now. Try again shortly.',
  spawn_failed: 'Could not start the ACP agent command. Check that it is installed.',
  timed_out: 'The ACP agent timed out before completing the turn.',
  acp_protocol_error: 'The ACP agent returned a protocol error or exited unexpectedly.',
};

let nextMessageSeq = 1;
const makeMessageId = () => `acp-msg-${nextMessageSeq++}`;

function formatAcpError(payload) {
  const code = payload?.errors?.[0];
  const words = ACP_ERROR_TEXT[code] ?? payload?.error ?? payload?.message ?? 'ACP request failed.';
  return typeof payload?.detail === 'string' && payload.detail
    ? `${words} ${payload.detail}`
    : words;
}

export function ClaudeAcpPrompt({
  ticketKey,
  agent,
  command,
  presets = ACP_PRESETS,
  prompt,
  onPromptChange,
  sessionId,
  onSessionIdChange,
  messages,
  onMessagesChange,
  stopReason,
  onStopReasonChange,
  error,
  onErrorChange,
  onSendingChange,
}) {
  const headingId = useId();
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const mountedRef = useRef(true);
  const abortRef = useRef(null);
  const sendRef = useRef(null);
  const cancelRef = useRef(null);
  const promptRef = useRef(null);
  const transcriptRef = useRef(null);
  const wasSendingRef = useRef(false);
  const returnFocusRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort('unmount');
    };
  }, []);

  useEffect(() => {
    onSendingChange?.(sending);
  }, [sending, onSendingChange]);

  useEffect(() => {
    if (!wasSendingRef.current && sending) {
      cancelRef.current?.focus();
    } else if (wasSendingRef.current && !sending && returnFocusRef.current) {
      returnFocusRef.current = false;
      if (sendRef.current && !sendRef.current.disabled) {
        sendRef.current.focus();
      } else {
        promptRef.current?.focus();
      }
    }
    wasSendingRef.current = sending;
  }, [sending]);

  useEffect(() => {
    const el = transcriptRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, sending]);

  const resetSession = () => {
    onSessionIdChange('');
    onStopReasonChange('');
    onMessagesChange([]);
    onErrorChange('');
  };

  const handleSend = async () => {
    const trimmedPrompt = prompt.trim();
    const trimmedCommand = command.trim();
    if (!trimmedPrompt || !trimmedCommand || sending) return;

    const currentAgent = agent;
    const controller = new AbortController();
    abortRef.current = controller;
    setSending(true);
    setCancelling(false);
    onErrorChange('');

    try {
      const res = await fetch('/api/claude/acp/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          key: ticketKey,
          prompt: trimmedPrompt,
          agent: currentAgent,
          command: trimmedCommand,
          ...(sessionId && { sessionId }),
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!mountedRef.current || controller.signal.aborted) return;

      if (!res.ok) {
        onErrorChange(formatAcpError(payload));
        return;
      }

      if (payload.cancelled || payload.stopReason === 'cancelled') {
        onStopReasonChange('cancelled');
        return;
      }

      if (payload.sessionId) onSessionIdChange(payload.sessionId);
      const nextStopReason = payload.stopReason ?? '';
      onStopReasonChange(nextStopReason);
      const resolvedAgent = payload.agent ?? currentAgent;
      onMessagesChange((prev) =>
        [
          ...prev,
          { id: makeMessageId(), role: 'user', text: trimmedPrompt },
          {
            id: makeMessageId(),
            role: 'assistant',
            text: typeof payload.text === 'string' ? payload.text : '',
            agent: resolvedAgent,
            agentLabel: labelForAcpAgent(resolvedAgent, presets),
            stopReason: nextStopReason,
            truncated: Boolean(payload.truncated),
          },
        ].slice(-MAX_ACP_MESSAGES),
      );
      onPromptChange('');
    } catch {
      if (!mountedRef.current || controller.signal.aborted) return;
      onErrorChange('The dashboard server could not be reached.');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (mountedRef.current) {
        if (document.activeElement === cancelRef.current) {
          returnFocusRef.current = true;
        }
        setSending(false);
        setCancelling(false);
      }
    }
  };

  const handleCancel = async () => {
    if (cancelling) return;
    returnFocusRef.current = true;
    setCancelling(true);
    try {
      const res = await fetch('/api/claude/acp/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: ticketKey,
          ...(sessionId && { sessionId }),
        }),
      });
      if (!res.ok && mountedRef.current) {
        const payload = await res.json().catch(() => ({}));
        if (payload?.errors?.[0] !== 'no_turn') {
          onErrorChange(formatAcpError(payload));
        }
      }
    } catch {
      /* Ignore transient cancel errors; abort the in-flight prompt fetch below. */
    } finally {
      abortRef.current?.abort('user_cancel');
      if (mountedRef.current) {
        onStopReasonChange('cancelled');
        setSending(false);
        setCancelling(false);
      }
    }
  };

  let lastAssistantIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') {
      lastAssistantIndex = i;
      break;
    }
  }

  return (
    <section className="claude-acp" aria-labelledby={headingId} data-testid="claude-acp">
      <div className="claude-acp-head">
        <h4 className="claude-section-title" id={headingId}>
          Agent prompt (ACP)
        </h4>
        {sessionId && (
          <span className="claude-acp-session" data-testid="claude-acp-session">
            {`${agent} · ${sessionId.slice(0, 8)}${stopReason ? ` · ${stopReason}` : ''}`}
          </span>
        )}
      </div>
      <p className="claude-note">
        Send a direct multi-turn prompt over ACP using the agent selected above.
      </p>

      {(messages.length > 0 || sending) && (
        <div
          ref={transcriptRef}
          className="claude-acp-transcript"
          data-testid="claude-acp-transcript"
          role="log"
          aria-label="ACP chat transcript"
          aria-live="polite"
        >
          {messages.map((msg, index) => {
            const meta =
              msg.role === 'assistant'
                ? [msg.stopReason, msg.truncated ? 'truncated' : ''].filter(Boolean).join(' · ')
                : '';
            return (
              <div
                key={msg.id}
                className="claude-acp-message"
                data-testid="claude-acp-message"
                data-role={msg.role}
              >
                <div className="claude-acp-message-head">
                  <span className="claude-acp-message-sender">
                    {msg.role === 'user' ? 'You' : msg.agentLabel || msg.agent || 'Agent'}
                  </span>
                  {meta && <span className="claude-acp-message-meta">{meta}</span>}
                </div>
                <div
                  className="claude-acp-message-text"
                  data-testid={index === lastAssistantIndex ? 'claude-acp-response' : undefined}
                >
                  {msg.text}
                </div>
              </div>
            );
          })}
          {sending && (
            <div className="claude-acp-pending" data-testid="claude-acp-pending" role="status">
              {`Waiting for ${labelForAcpAgent(agent, presets)}…`}
            </div>
          )}
        </div>
      )}

      <textarea
        ref={promptRef}
        className="claude-acp-prompt"
        data-testid="claude-acp-prompt"
        aria-label="Prompt agent"
        rows={3}
        maxLength={32000}
        disabled={sending}
        autoComplete="off"
        data-lpignore="true"
        data-1p-ignore="true"
        data-bwignore="true"
        placeholder="Ask the ACP agent about this ticket…"
        value={prompt}
        onChange={(event) => onPromptChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent?.isComposing) return;
          event.preventDefault();
          handleSend();
        }}
      />

      <div className="claude-acp-actions">
        <Button
          ref={sendRef}
          className="primary"
          data-testid="claude-acp-send"
          disabled={sending || !prompt.trim() || !command.trim()}
          onClick={handleSend}
        >
          Send
        </Button>
        {sending && (
          <Button
            ref={cancelRef}
            data-testid="claude-acp-cancel"
            disabled={cancelling}
            onClick={handleCancel}
          >
            Cancel
          </Button>
        )}
        {sessionId && (
          <Button
            className="subtle"
            data-testid="claude-acp-new-session"
            disabled={sending}
            onClick={resetSession}
          >
            New session
          </Button>
        )}
      </div>

      {error && (
        <p className="claude-error" role="alert" data-testid="claude-acp-error">
          {error}
        </p>
      )}
    </section>
  );
}
