import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { BoardPanel, BoardSection } from '../components/BoardShell.jsx';
import { ChatLog } from '../components/ChatTranscript.jsx';
import { Button } from '../components/Primitives.jsx';
import { useChatSession } from '../hooks/useChatSession.js';
import { notifyClaudeTicketsChanged, useClaudeTickets } from '../hooks/useClaudeTickets.js';
import { useClaudeUsage } from '../hooks/useClaudeUsage.js';
import { useHarness } from '../lib/harness-context.js';
import {
  ACP_PRESETS,
  acpOverrideOptions,
  getAcpPreference,
  labelForAcpAgent,
  matchAcpPresetByCommand,
  setAcpPreference,
} from '../lib/acp-preference.js';
import { BOT_STATE_WORDS, botsFromTickets } from '../../ui/bot-bar.js';
import { chatHref, costLabel } from '../../ui/chat-stream.js';
import { tokensLabel } from '../../ui/format-tokens.js';
import { copyText, timeAgo } from '../../ui/dom.js';
import { can, say } from '../../ui/harness.js';
import { phaseWords } from '../../ui/session-phases.js';

const ANNOUNCEMENTS = {
  working: '{name} is working',
  completed: '{name} replied',
  stopped: 'Turn stopped',
  failed: 'Turn failed',
};
const FAILURE_WORDS = {
  spawn_failed: '{name} could not be started.',
  api_error: '{name} returned an error.',
  exited: '{name} stopped unexpectedly.',
  timed_out: '{name} went quiet for too long, so the turn was stopped.',
  acp_protocol_error: '{name} ended the turn with an error.',
};
// Why a turn that completed ended before {name} finished its answer.
const EARLY_STOP_WORDS = {
  refusal: '{name} declined to continue.',
  max_tokens: '{name} hit its output limit, so the reply is cut short.',
  max_turn_requests: '{name} reached its step limit for this turn.',
};
// Why a send, stop, or permission response was refused, by the server's reason (`errors[0]`) or code.
const REFUSAL_WORDS = {
  chat_busy: 'A turn is already running in this chat.',
  session_running: 'This session is running outside the chat.',
  session_not_found: 'That session could not be found.',
  too_many_turns: 'Four chats are already replying. Wait for one to finish.',
  no_turn: 'There is no turn to stop.',
  permission_not_found: 'That permission request is no longer pending.',
  INVALID_PERMISSION: 'That permission response is not valid.',
  listing_unavailable: '{name} status is unavailable.',
  live_at_resume: 'The {name} session is still running.',
  spawn_failed: 'Could not start {name}. Is the {command} command installed?',
  harness_unsupported: 'This action is not available with {label}.',
  INVALID_MESSAGE: 'A message cannot be empty or longer than 32000 characters.',
};
// A table entry with the harness's words in it, or undefined when the table has no such key.
const wording = (table, key, harness) => table[key] && say(table[key], harness);
// The agent's own words (`detail`), when the server has them, follow the reason.
const refusal = ({ errors, code, detail }, fallback, harness) =>
  [wording(REFUSAL_WORDS, errors?.[0] ?? code, harness) ?? fallback, detail]
    .filter(Boolean)
    .join(' ');
const UNAVAILABLE_WORDS = 'Chat is not available with {label}.';
const OUTSIDE_WORDS =
  'This session is running outside the chat, so it is read-only here. Refresh to read its latest messages.';

// Where a chat stands, as one word: working, then how its last turn ended.
const turnPhase = (view) => (view.state === 'working' ? 'working' : (view.turn?.outcome ?? 'idle'));

// Follows the chat being read from turn to turn: `onChange()` runs when its phase changes, and the
// text of the one polite status line says what changed. Nothing for the first view of a chat, so
// opening one is silent.
function useTurnChanges(view, onChange) {
  const harness = useHarness();
  const [message, setMessage] = useState('');
  const seen = useRef(null);
  const id = view?.session;
  const phase = view && turnPhase(view);
  useEffect(() => {
    const before = seen.current;
    seen.current = id ? { id, phase } : null;
    if (!id || before?.id !== id || before.phase === phase) return;
    setMessage(wording(ANNOUNCEMENTS, phase, harness) ?? '');
    onChange();
  }, [id, phase, onChange, harness]);
  return message;
}

// What an ended turn says under the conversation: that it was stopped, why it failed, and the tools it
// was not allowed to use.
function turnNote(turn, harness) {
  if (!turn) return '';
  const ended =
    turn.outcome === 'stopped'
      ? [say('Stopped before {name} finished.', harness)]
      : turn.outcome === 'failed'
        ? [turn.error || wording(FAILURE_WORDS, turn.reason, harness) || 'The turn failed.']
        : turn.outcome === 'completed' && wording(EARLY_STOP_WORDS, turn.reason, harness)
          ? [wording(EARLY_STOP_WORDS, turn.reason, harness)]
          : [];
  const denied = turn.denials?.length ? [`Not allowed to use ${turn.denials.join(', ')}.`] : [];
  return [...ended, ...denied].join(' ');
}

const OUTCOME_LABELS = { failed: 'Failed', stopped: 'Stopped' };
function stateLabel(view) {
  if (view.state === 'working') return view.live ? 'Working' : 'Working elsewhere';
  return OUTCOME_LABELS[view.turn?.outcome] ?? 'Idle';
}

// Why the composer waits, in words: nothing when it does not.
function blockedReason(
  { unavailable, sending, loading, outside, working, awaitingPermission },
  harness,
) {
  if (unavailable) return say(UNAVAILABLE_WORDS, harness);
  if (sending) return 'Sending…';
  if (loading) return 'Loading the conversation…';
  if (outside) return OUTSIDE_WORDS;
  if (awaitingPermission) return 'Waiting for your permission decision…';
  return working ? say('{name} is replying. What you send now joins this turn.', harness) : '';
}

function permissionOptionClass(kind) {
  if (kind === 'allow_once') return 'primary';
  if (kind === 'reject_once' || kind === 'reject_always') return 'danger';
  return '';
}

function ChatList({ chats, session }) {
  return (
    <nav className="chat-list" aria-label="Chats" data-testid="chat-list">
      <Button
        href="#/chat"
        className="chat-new"
        data-testid="chat-new"
        aria-current={session ? undefined : 'page'}
      >
        New chat
      </Button>
      <ul>
        {chats.map((chat) => (
          <li key={chat.id}>
            <a
              className="chat-list-item"
              href={chatHref(chat.id)}
              data-testid={`chat-list-item-${chat.id}`}
              data-state={chat.state}
              aria-current={chat.id === session ? 'page' : undefined}
            >
              <span className="chat-list-title">{chat.title}</span>
              <span className="chat-list-meta">
                {[BOT_STATE_WORDS[chat.state], timeAgo(chat.lastActiveAt), chat.acp?.label]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

// The conversation with one session, or the empty page of a chat not yet sent (no `session`). The
// composer is a form: Enter sends, Shift+Enter is a new line, and `/` opens matching session slash
// commands. While a turn runs or the session is working outside the chat it is read-only and says
// why in words; it stays aria-disabled, not disabled, so the focus the writer had is still there
// when the turn ends.
function ChatConversation({ active, session, chats, focusOnMount }) {
  const harness = useHarness();
  const { view, error, send, stop, respondPermission, refresh } = useChatSession({
    active,
    session,
  });
  const [acpPref, setAcpPref] = useState(() => getAcpPreference());
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState('');
  const [copyState, setCopyState] = useState('');
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [slashNav, setSlashNav] = useState({ query: '', index: 0 });
  const [submittingPermissions, setSubmittingPermissions] = useState(() => new Set());
  const [dismissedPermissions, setDismissedPermissions] = useState(() => new Set());
  const [permissionErrors, setPermissionErrors] = useState({});
  const fieldId = useId();
  const reasonId = useId();
  const menuId = useId();
  const sendingNow = useRef(false);
  const copyTimer = useRef(null);
  const field = useRef(null);
  const menuRef = useRef(null);
  const announcement = useTurnChanges(view, notifyClaudeTicketsChanged);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const copyResume = async () => {
    const command = view?.goTo?.command;
    if (!command) return;
    const ok = await copyText(command);
    setCopyState(ok ? 'Copied' : 'Copy failed');
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopyState(''), 2000);
  };

  const working = view?.state === 'working';
  const live = view?.live === true;
  const outside = working && !live;
  const loading = Boolean(session) && !view && !error;
  const listedChat = session ? chats?.find((chat) => chat.id === session) : null;
  const activeAcp = view?.acp ?? listedChat?.acp;
  const unavailable = !can(harness, 'chat');
  // A live turn takes a message mid-turn (the server steers it in), so only a session working outside
  // the chat keeps the composer read-only.
  const blocked = sending || loading || outside || unavailable;
  const pendingPermissions = (view?.permissions ?? []).filter(
    (perm) => !dismissedPermissions.has(perm.requestId),
  );
  const awaitingPermission = pendingPermissions.length > 0;
  const reason = blockedReason(
    { unavailable, sending, loading, outside, working, awaitingPermission },
    harness,
  );
  const lastUser = view?.items.findLast(({ kind }) => kind === 'user');
  const retryable = !working && ['stopped', 'failed'].includes(view?.turn?.outcome) && lastUser;
  const note = view && !working ? turnNote(view.turn, harness) : '';
  // Shown only while idle: the CLI's cost is the session's total so far, stale once a turn starts. The
  // token tally is asked for when a chat opens and again each time a turn ends, never on a timer.
  const cost = view && !working ? costLabel(view.turn?.costUsd) : '';
  const { total: usage } = useClaudeUsage({
    sessions: view ? [view.session] : [],
    active: active && Boolean(view) && !working,
  });
  // How many controls float over the field: Send, then Stop, Retry and Refresh when they show. The field
  // keeps room on its right for them (chat.css).
  const controls =
    1 + Number(live) + Number(Boolean(retryable)) + Number(outside || Boolean(error));

  const commands = useMemo(() => view?.commands ?? [], [view?.commands]);
  const slashMatch = !blocked && commands.length > 0 ? text.match(/^\/([^\s]*)$/) : null;
  const slashQuery = slashMatch ? slashMatch[1].toLowerCase() : null;
  const filteredCommands = useMemo(() => {
    if (slashQuery === null) return [];
    const starts = [];
    const contains = [];
    for (const cmd of commands) {
      const lower = cmd.name.toLowerCase();
      if (lower.startsWith(slashQuery)) starts.push(cmd);
      else if (lower.includes(slashQuery)) contains.push(cmd);
    }
    return [...starts, ...contains];
  }, [commands, slashQuery]);
  const menuOpen = Boolean(slashMatch && filteredCommands.length > 0 && !menuDismissed);
  const rawActiveIndex = slashNav.query === slashQuery ? slashNav.index : 0;
  const activeIndex =
    filteredCommands.length > 0 ? Math.min(rawActiveIndex, filteredCommands.length - 1) : 0;
  const activeOptionId = menuOpen ? `${menuId}-${filteredCommands[activeIndex].name}` : undefined;

  const selectCommand = (cmd) => {
    if (!cmd) return;
    setText(`/${cmd.name} `);
    setMenuDismissed(false);
    setSlashNav({ query: '', index: 0 });
    field.current?.focus();
  };

  // A chat started from here is this component again under its own key: the writer keeps the focus.
  useEffect(() => {
    if (!focusOnMount.current) return;
    focusOnMount.current = false;
    field.current.focus();
  }, [focusOnMount]);

  useEffect(() => {
    if (!menuOpen || !activeOptionId) return;
    menuRef.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [menuOpen, activeOptionId]);

  // Sends `message`; true once the turn has started. A new chat then moves to its own address. One
  // send at a time: a second submit in the same tick is not a second message.
  async function deliver(message) {
    if (sendingNow.current) return false;
    sendingNow.current = true;
    setSending(true);
    setProblem('');
    const result = await send(message, !session ? acpOverrideOptions(acpPref) : undefined);
    sendingNow.current = false;
    setSending(false);
    if (!result.ok) {
      setProblem(refusal(result, 'Could not send the message.', harness));
      return false;
    }
    notifyClaudeTicketsChanged();
    if (!session) {
      focusOnMount.current = true;
      location.hash = chatHref(result.session);
    }
    return true;
  }
  const submit = async (event) => {
    event.preventDefault();
    const message = text.trim();
    if (message && !blocked && (session || acpPref.command.trim()) && (await deliver(message))) {
      setText('');
    }
  };
  const halt = async () => {
    setStopping(true);
    const result = await stop();
    setStopping(false);
    if (!result.ok) setProblem(refusal(result, 'Could not stop the turn.', harness));
  };
  const submitPermission = async (requestId, decision) => {
    if (submittingPermissions.has(requestId)) return;
    setSubmittingPermissions((prev) => new Set(prev).add(requestId));
    setPermissionErrors((prev) => {
      if (!prev[requestId]) return prev;
      const next = { ...prev };
      delete next[requestId];
      return next;
    });
    const result = await respondPermission({ requestId, ...decision });
    setSubmittingPermissions((prev) => {
      const next = new Set(prev);
      next.delete(requestId);
      return next;
    });
    if (!result.ok) {
      const code = result.errors?.[0];
      if (result.status === 409 && (code === 'permission_not_found' || code === 'no_turn')) {
        setDismissedPermissions((prev) => new Set(prev).add(requestId));
        if (code === 'no_turn') refresh();
        return;
      }
      setPermissionErrors((prev) => ({
        ...prev,
        [requestId]: refusal(
          result,
          result.error || 'Could not submit the permission decision.',
          harness,
        ),
      }));
    }
  };

  return (
    <div className="chat-main" data-testid="chat-main">
      <div className="chat-head">
        <h3 className="chat-title" data-testid="chat-title">
          {view?.title ?? (session ? '' : 'New chat')}
        </h3>
        {!session && (
          <div className="chat-acp-picker">
            <select
              className="chat-acp-select"
              data-testid="chat-acp-agent"
              aria-label="ACP agent"
              value={acpPref.agent}
              disabled={sending}
              onChange={(event) => {
                const nextAgent = event.target.value;
                const preset = ACP_PRESETS.find((item) => item.id === nextAgent);
                const nextCommand =
                  nextAgent === 'custom'
                    ? acpPref.command
                    : (preset?.defaultCommand ?? acpPref.command);
                const next = {
                  agent: nextAgent,
                  command: nextCommand,
                  label: labelForAcpAgent(nextAgent),
                };
                setAcpPref(next);
                setAcpPreference(next);
              }}
            >
              {ACP_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
              <option value="custom">Custom command</option>
            </select>
            <input
              type="text"
              className="chat-acp-command"
              data-testid="chat-acp-command"
              aria-label="ACP command"
              value={acpPref.command}
              disabled={sending}
              autoComplete="off"
              data-lpignore="true"
              data-1p-ignore="true"
              data-bwignore="true"
              onChange={(event) => {
                const nextCommand = event.target.value;
                const matched = matchAcpPresetByCommand(nextCommand);
                const nextAgent = matched ? matched.id : 'custom';
                const next = {
                  agent: nextAgent,
                  command: nextCommand,
                  label: labelForAcpAgent(nextAgent),
                };
                setAcpPref(next);
                setAcpPreference(next);
              }}
            />
          </div>
        )}
        {session && (activeAcp?.label || activeAcp?.agent) && (
          <span className="chat-acp-badge" data-testid="chat-acp-badge">
            {activeAcp.label || activeAcp.agent}
          </span>
        )}
        {view && (
          <span className="chat-state" data-testid="chat-state" data-state={turnPhase(view)}>
            {stateLabel(view)}
          </span>
        )}
        {cost && (
          <span className="chat-meta" data-testid="chat-cost">
            {cost}
          </span>
        )}
        {usage?.total > 0 && (
          <span className="chat-meta" data-testid="chat-usage">
            {tokensLabel(usage)}
          </span>
        )}
        {view?.goTo?.command && (
          <Button
            className="subtle chat-copy-resume"
            data-testid="chat-copy-resume"
            title={view.goTo.command}
            onClick={copyResume}
          >
            {copyState || 'Copy resume'}
          </Button>
        )}
      </div>
      <p className="sr-only" role="status" aria-live="polite" data-testid="chat-announce">
        {announcement}
      </p>
      {view?.truncated && <p className="chat-note">Only the latest messages are shown.</p>}
      {view ? (
        <ChatLog
          key={view.session}
          items={view.items}
          tail={view.tail}
          subagentTails={view.subagentTails}
        />
      ) : (
        <p className="chat-empty" data-testid="chat-empty">
          {session
            ? 'Loading the conversation…'
            : say('Send a message to start a new {name} session. It has no ticket.', harness)}
        </p>
      )}
      {error && (
        <p className="chat-turn-note" data-testid="chat-stream-error">
          {error}
        </p>
      )}
      {note && (
        <p className="chat-turn-note" data-testid="chat-turn-note">
          {note}
        </p>
      )}
      {pendingPermissions.length > 0 && (
        <div className="chat-permissions" data-testid="chat-permissions">
          {pendingPermissions.map((perm) => {
            const busy = submittingPermissions.has(perm.requestId);
            const tool = perm.toolCall;
            const title = tool?.title || tool?.name || 'Tool call';
            const showSubName = tool?.name && tool?.title && tool.title !== tool.name;
            const locations = Array.isArray(tool?.locations)
              ? tool.locations.map((loc) => loc?.path || loc).filter(Boolean)
              : [];
            return (
              <section
                key={perm.requestId}
                className="chat-permission-card"
                aria-label={`Permission request: ${title}`}
                data-testid={`chat-permission-${perm.requestId}`}
              >
                <header className="chat-permission-head">
                  <span className="chat-permission-badge">Permission requested</span>
                  <strong className="chat-permission-title">{title}</strong>
                  {showSubName && <span className="chat-permission-tool">{tool.name}</span>}
                  {tool?.kind && <span className="chat-permission-kind">{tool.kind}</span>}
                </header>
                {locations.length > 0 && (
                  <div className="chat-permission-locations">
                    {locations.map((loc) => (
                      <code key={loc} className="chat-permission-location">
                        {loc}
                      </code>
                    ))}
                  </div>
                )}
                {tool?.input && (
                  <div className="chat-permission-input">
                    <pre>{tool.input}</pre>
                    {tool.truncated && <p className="chat-tool-cut">Shortened for display.</p>}
                  </div>
                )}
                {permissionErrors[perm.requestId] && (
                  <p
                    className="chat-turn-note"
                    role="alert"
                    data-testid={`chat-permission-${perm.requestId}-error`}
                  >
                    {permissionErrors[perm.requestId]}
                  </p>
                )}
                <div className="chat-permission-actions">
                  {perm.options.map((opt) => (
                    <Button
                      key={opt.optionId}
                      className={permissionOptionClass(opt.kind)}
                      disabled={busy}
                      data-testid={`chat-permission-${perm.requestId}-option-${opt.optionId}`}
                      onClick={() => submitPermission(perm.requestId, { optionId: opt.optionId })}
                    >
                      {opt.name || opt.optionId}
                    </Button>
                  ))}
                  <Button
                    className="subtle"
                    disabled={busy}
                    data-testid={`chat-permission-${perm.requestId}-cancel`}
                    onClick={() => submitPermission(perm.requestId, { outcome: 'cancelled' })}
                  >
                    Cancel
                  </Button>
                </div>
              </section>
            );
          })}
        </div>
      )}
      <form className="chat-composer" onSubmit={submit}>
        <label className="sr-only" htmlFor={fieldId}>
          Message
        </label>
        {reason && (
          <p id={reasonId} className="chat-disabled-reason" data-testid="chat-disabled-reason">
            {reason}
          </p>
        )}
        {problem && (
          <p className="chat-turn-note" role="alert" data-testid="chat-send-error">
            {problem}
          </p>
        )}
        <div className="chat-field" data-controls={controls}>
          {menuOpen && (
            <div
              ref={menuRef}
              id={menuId}
              className="chat-slash-menu"
              role="listbox"
              aria-label="Slash commands"
              data-testid="chat-slash-menu"
            >
              {filteredCommands.map((cmd, idx) => {
                const activeOption = idx === activeIndex;
                return (
                  <button
                    key={cmd.name}
                    type="button"
                    id={`${menuId}-${cmd.name}`}
                    className="chat-slash-option"
                    role="option"
                    aria-selected={activeOption}
                    data-active={activeOption ? 'true' : undefined}
                    data-testid={`chat-slash-option-${cmd.name}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => selectCommand(cmd)}
                  >
                    <span className="chat-slash-name">/{cmd.name}</span>
                    {cmd.inputHint && <span className="chat-slash-hint">{cmd.inputHint}</span>}
                    {cmd.description && <span className="chat-slash-desc">{cmd.description}</span>}
                  </button>
                );
              })}
            </div>
          )}
          <textarea
            id={fieldId}
            ref={field}
            rows={4}
            value={text}
            readOnly={blocked}
            aria-disabled={blocked || undefined}
            aria-describedby={reason ? reasonId : undefined}
            aria-autocomplete={commands.length > 0 ? 'list' : undefined}
            aria-expanded={menuOpen ? 'true' : undefined}
            aria-controls={menuOpen ? menuId : undefined}
            aria-activedescendant={activeOptionId}
            placeholder={
              commands.length > 0
                ? `${say('Message {name}', harness)} (type / for commands)`
                : say('Message {name}', harness)
            }
            onChange={(event) => {
              setText(event.target.value);
              setMenuDismissed(false);
            }}
            onKeyDown={(event) => {
              if (menuOpen) {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setSlashNav({
                    query: slashQuery ?? '',
                    index: (activeIndex + 1) % filteredCommands.length,
                  });
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setSlashNav({
                    query: slashQuery ?? '',
                    index: (activeIndex - 1 + filteredCommands.length) % filteredCommands.length,
                  });
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setMenuDismissed(true);
                  return;
                }
                if (event.key === 'Tab') {
                  event.preventDefault();
                  selectCommand(filteredCommands[activeIndex]);
                  return;
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  selectCommand(filteredCommands[activeIndex]);
                  return;
                }
              }
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.currentTarget.form.requestSubmit();
            }}
          />
          <div className="chat-actions">
            <Button
              type="submit"
              className="primary"
              data-testid="chat-send"
              disabled={blocked || !text.trim() || (!session && !acpPref.command.trim())}
            >
              Send
            </Button>
            {live && (
              <Button data-testid="chat-stop" disabled={stopping} onClick={halt}>
                Stop
              </Button>
            )}
            {retryable && (
              <Button
                data-testid="chat-retry"
                disabled={blocked}
                onClick={() => deliver(lastUser.text)}
              >
                Retry
              </Button>
            )}
            {(outside || error) && (
              <Button data-testid="chat-refresh" onClick={refresh}>
                Refresh
              </Button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}

// The Chat screen: the standalone chats on the left, one conversation on the right. `session` is the
// chat the address names (`#/chat?session=<id>`), or null for a new one. The conversation is keyed by
// it, so another chat starts from nothing: no transcript, draft or Retry of the last one. Its stream is
// open only while this screen is.
export function ChatPanel({ active, session }) {
  const harness = useHarness();
  const claude = useClaudeTickets({ active, source: 'chat' });
  const focusOnMount = useRef(false);
  const allChats = useMemo(() => {
    const byId = new Map();
    for (const chat of claude.chats) byId.set(chat.id, chat);
    for (const bot of botsFromTickets(claude.byTicket)) {
      const id = claude.sessionIds?.[bot.ticket]?.[bot.phase];
      if (!id || byId.has(id)) continue;
      byId.set(id, {
        id,
        title: `${bot.ticket} · ${phaseWords(bot.phase)}`,
        state: bot.state,
        lastActiveAt: claude.lastActive?.[bot.ticket]?.[bot.phase] ?? null,
        acp: bot.acp ?? null,
      });
    }
    return [...byId.values()].sort((a, b) => {
      if (a.state === 'working' && b.state !== 'working') return -1;
      if (b.state === 'working' && a.state !== 'working') return 1;
      const ta = Date.parse(a.lastActiveAt) || 0;
      const tb = Date.parse(b.lastActiveAt) || 0;
      return tb - ta;
    });
  }, [claude.chats, claude.byTicket, claude.sessionIds, claude.lastActive]);
  return (
    <BoardPanel id="chat" active={active}>
      <BoardSection
        name="chat"
        title="Chat"
        sub={say('Talk to {A} {name} session, with or without a ticket.', harness)}
        testIds={{ title: 'chat-heading', list: 'chat-body' }}
      >
        <div className="board-pane chat-pane">
          <div className="chat">
            <ChatList chats={allChats} session={session} />
            <ChatConversation
              key={session ?? 'new'}
              active={active}
              session={session}
              chats={allChats}
              focusOnMount={focusOnMount}
            />
          </div>
        </div>
      </BoardSection>
    </BoardPanel>
  );
}
