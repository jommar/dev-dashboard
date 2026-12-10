// ClaudeAcpPrompt.jsx — starts a full ticket-scoped Chat session over ACP from ClaudeDialog and
// navigates straight to #/chat?session=<id> so the conversation streams, persists, and can be
// continued from Chat or the Sessions drawer. Kept apart from the eager bundle under ClaudeDialog.
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from './Primitives.jsx';

const ACP_ERROR_TEXT = {
  invalid_message: 'Enter a prompt of at most 31,000 characters.',
  invalid_ticket: 'Invalid ticket key.',
  invalid_agent: 'Select a valid ACP agent preset or Custom command.',
  invalid_agent_command: 'Enter a valid ACP command without shell operators.',
  chat_busy: 'This ACP session already has a turn in flight.',
  too_many_turns: 'Too many ACP turns are running right now. Try again shortly.',
  spawn_failed: 'Could not start the ACP agent command. Check that it is installed.',
  timed_out: 'The ACP agent timed out before starting the chat.',
  harness_unsupported: 'ACP chat is not enabled on this server.',
  acp_protocol_error: 'The ACP agent returned a protocol error or exited unexpectedly.',
};

function formatAcpError(payload) {
  const code = payload?.errors?.[0];
  const words = ACP_ERROR_TEXT[code] ?? payload?.error ?? payload?.message ?? 'ACP request failed.';
  return typeof payload?.detail === 'string' && payload.detail
    ? `${words} ${payload.detail}`
    : words;
}

export function buildTicketChatMessage(ticketKey, summary, prompt) {
  const cleanSummary = typeof summary === 'string' ? summary.trim() : '';
  const titleLine = cleanSummary
    ? `Ticket: ${ticketKey} — ${cleanSummary}`
    : `Ticket: ${ticketKey}`;
  const slug = ticketKey.toLowerCase();
  return `${titleLine}\n(Orchestrator notes, if any: ~/pathwise/.orchestrator/${slug}/)\n\n${prompt}`;
}

export function ClaudeAcpPrompt({
  ticketKey,
  summary = '',
  agent,
  command,
  prompt,
  onPromptChange,
  error,
  onErrorChange,
  onSendingChange,
  onChatStarted,
}) {
  const headingId = useId();
  const [sending, setSending] = useState(false);
  const mountedRef = useRef(true);
  const abortRef = useRef(null);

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

  const handleSend = async () => {
    const trimmedPrompt = prompt.trim();
    const trimmedCommand = command.trim();
    if (!trimmedPrompt || !trimmedCommand || sending) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setSending(true);
    onErrorChange('');

    try {
      const res = await fetch('/api/claude/chat/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          message: buildTicketChatMessage(ticketKey, summary, trimmedPrompt),
          ticket: ticketKey,
          agent,
          command: trimmedCommand,
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!mountedRef.current || controller.signal.aborted) return;

      if (!res.ok) {
        onErrorChange(formatAcpError(payload));
        return;
      }

      if (!payload?.session) {
        onErrorChange('Chat started, but no session id was returned.');
        return;
      }

      onPromptChange('');
      onChatStarted?.(payload.session);
    } catch {
      if (!mountedRef.current || controller.signal.aborted) return;
      onErrorChange('The dashboard server could not be reached.');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (mountedRef.current) setSending(false);
    }
  };

  return (
    <section className="claude-acp" aria-labelledby={headingId} data-testid="claude-acp">
      <div className="claude-acp-head">
        <h4 className="claude-section-title" id={headingId}>
          Agent prompt (ACP)
        </h4>
      </div>
      <p className="claude-note">
        Start a new Chat session for this ticket using the agent selected above.
      </p>

      <textarea
        className="claude-acp-prompt"
        data-testid="claude-acp-prompt"
        aria-label="Prompt agent"
        rows={3}
        maxLength={31000}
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
          className="primary"
          data-testid="claude-acp-send"
          disabled={sending || !prompt.trim() || !command.trim()}
          onClick={handleSend}
        >
          {sending ? 'Opening chat…' : 'Open in Chat'}
        </Button>
      </div>

      {error && (
        <p className="claude-error" role="alert" data-testid="claude-acp-error">
          {error}
        </p>
      )}
    </section>
  );
}
