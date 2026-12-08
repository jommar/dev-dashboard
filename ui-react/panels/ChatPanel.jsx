import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { BoardPanel } from '../components/BoardShell.jsx';
import { ChatComposer } from '../components/ChatComposer.jsx';
import { ChatInspector } from '../components/ChatInspector.jsx';
import { ChatSessionsRail } from '../components/ChatSessionsRail.jsx';
import { ChatLog, ChatPlanBar } from '../components/ChatTranscript.jsx';
import { Button, Card } from '../components/Primitives.jsx';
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
import { botsFromTickets } from '../../ui/bot-bar.js';
import { buildChatTree, chatHref, costLabel, groupChatTurns } from '../../ui/chat-stream.js';
import { tokensLabel } from '../../ui/format-tokens.js';
import { copyText } from '../../ui/dom.js';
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
const EARLY_STOP_WORDS = {
  refusal: '{name} declined to continue.',
  max_tokens: '{name} hit its output limit, so the reply is cut short.',
  max_turn_requests: '{name} reached its step limit for this turn.',
};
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
const wording = (table, key, harness) => table[key] && say(table[key], harness);
const refusal = ({ errors, code, detail }, fallback, harness) =>
  [wording(REFUSAL_WORDS, errors?.[0] ?? code, harness) ?? fallback, detail]
    .filter(Boolean)
    .join(' ');
const UNAVAILABLE_WORDS = 'Chat is not available with {label}.';
const OUTSIDE_WORDS =
  'This session is running outside the chat, so it is read-only here. Refresh to read its latest messages.';

const turnPhase = (view) => (view.state === 'working' ? 'working' : (view.turn?.outcome ?? 'idle'));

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

function turnSeverity(turn) {
  if (!turn) return undefined;
  if (turn.outcome === 'failed') return 'error';
  if (turn.denials?.length) return 'warning';
  if (turn.outcome === 'completed' && EARLY_STOP_WORDS[turn.reason]) return 'warning';
  if (turn.outcome === 'stopped') return 'info';
  return undefined;
}

const OUTCOME_LABELS = { failed: 'Failed', stopped: 'Stopped' };
function stateLabel(view) {
  if (view.state === 'working') return view.live ? 'Working' : 'Working elsewhere';
  return OUTCOME_LABELS[view.turn?.outcome] ?? 'Idle';
}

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

const LOCAL_REFUSAL_CODES = new Set([
  'chat_busy',
  'too_many_turns',
  'INVALID_MESSAGE',
  'no_turn',
  'session_running',
  'session_not_found',
  'permission_not_found',
  'INVALID_PERMISSION',
  'live_at_resume',
  'harness_unsupported',
]);

function isProviderSendFailure(result) {
  if (!result || result.ok) return false;
  const code = result.errors?.[0] ?? result.code;
  if (code === 'spawn_failed' || code === 'listing_unavailable') return true;
  if (code && LOCAL_REFUSAL_CODES.has(code)) return false;
  return !result.status || result.status >= 500;
}

const PROVIDER_FAILURE_REASONS = new Set([
  'api_error',
  'spawn_failed',
  'acp_protocol_error',
  'timed_out',
]);

function deriveConnectionHealth({ online, connectionState, error, providerProblem, view }) {
  if (!online) {
    return {
      health: 'offline',
      label: 'Offline',
      banner: 'No internet connection. Check your network and reconnect when ready.',
    };
  }
  if (
    connectionState === 'offline' ||
    connectionState === 'closed' ||
    (error && /could not be opened/i.test(error))
  ) {
    return {
      health: 'offline',
      label: 'Disconnected',
      banner: error || 'The chat stream is unreachable.',
    };
  }
  if (connectionState === 'reconnecting' || (error && /reconnecting/i.test(error))) {
    return {
      health: 'degraded',
      label: 'Reconnecting…',
      banner: '',
    };
  }
  const providerFailed =
    view?.state !== 'working' &&
    view?.turn?.outcome === 'failed' &&
    PROVIDER_FAILURE_REASONS.has(view.turn.reason);
  if (connectionState === 'degraded' || error || providerProblem || providerFailed) {
    return {
      health: 'degraded',
      label: 'Provider error',
      banner: '',
    };
  }
  return { health: 'healthy', label: 'Connected', banner: '' };
}

function findNodeById(nodes, id) {
  if (!id) return null;
  for (const node of nodes) {
    if (node.item.id === id) return node;
    const nested = findNodeById(node.children, id);
    if (nested) return nested;
  }
  return null;
}

function ChatConversation({
  active,
  session,
  chats,
  focusOnMount,
  inspectorOpen,
  onToggleInspector,
  onOpenInspector,
  onCloseInspector,
}) {
  const harness = useHarness();
  const {
    view,
    error,
    connectionState,
    online = typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    send,
    stop,
    respondPermission,
    refresh,
  } = useChatSession({
    active,
    session,
  });
  const [acpPref, setAcpPref] = useState(() => getAcpPreference());
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState('');
  const [providerProblem, setProviderProblem] = useState(false);
  const [copyState, setCopyState] = useState('');
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [slashNav, setSlashNav] = useState({ query: '', index: 0 });
  const [submittingPermissions, setSubmittingPermissions] = useState(() => new Set());
  const [dismissedPermissions, setDismissedPermissions] = useState(() => new Set());
  const [permissionErrors, setPermissionErrors] = useState({});
  const [selectedItemId, setSelectedItemId] = useState(null);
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
  const severity = view && !working ? turnSeverity(view.turn) : undefined;
  const cost = view && !working ? costLabel(view.turn?.costUsd) : '';
  const { total: usage } = useClaudeUsage({
    sessions: view ? [view.session] : [],
    active: active && Boolean(view) && !working,
  });

  const tree = useMemo(() => (view ? buildChatTree(view.items, view.subagentTails) : []), [view]);
  const turns = useMemo(() => groupChatTurns(tree), [tree]);
  const selectedNode = useMemo(() => findNodeById(tree, selectedItemId), [tree, selectedItemId]);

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

  useEffect(() => {
    if (!focusOnMount.current) return;
    focusOnMount.current = false;
    field.current.focus();
  }, [focusOnMount]);

  useEffect(() => {
    if (!menuOpen || !activeOptionId) return;
    menuRef.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [menuOpen, activeOptionId]);

  async function deliver(message) {
    if (sendingNow.current) return false;
    sendingNow.current = true;
    setSending(true);
    setProblem('');
    setProviderProblem(false);
    const result = await send(message, !session ? acpOverrideOptions(acpPref) : undefined);
    sendingNow.current = false;
    setSending(false);
    if (!result.ok) {
      setProblem(refusal(result, 'Could not send the message.', harness));
      setProviderProblem(isProviderSendFailure(result));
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
    if (!result.ok) {
      setProblem(refusal(result, 'Could not stop the turn.', harness));
      setProviderProblem(isProviderSendFailure(result));
    } else {
      setProviderProblem(false);
    }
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

  const handleInspect = (itemId) => {
    setSelectedItemId(itemId);
    onOpenInspector();
  };

  const handleKeyDown = (event) => {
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
  };

  const canSend =
    !blocked && Boolean(text.trim()) && (Boolean(session) || Boolean(acpPref.command.trim()));
  const connHealth = deriveConnectionHealth({
    online,
    connectionState,
    error,
    providerProblem,
    view,
  });

  return (
    <>
      <div className="chat-main" data-testid="chat-main">
        <header className="chat-head">
          <h3 className="chat-title" data-testid="chat-title">
            {view?.title ?? (session ? '' : 'New chat')}
          </h3>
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
          <span
            className="chat-connection-health"
            data-testid="chat-connection-health"
            data-health={connHealth.health}
          >
            {connHealth.label}
          </span>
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
          <div className="chat-head-actions">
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
            <Button
              className="subtle chat-inspector-toggle"
              data-testid="chat-inspector-toggle"
              aria-expanded={inspectorOpen}
              onClick={onToggleInspector}
            >
              {inspectorOpen ? 'Hide inspector' : 'Inspector'}
            </Button>
          </div>
        </header>

        <p className="sr-only" role="status" aria-live="polite" data-testid="chat-announce">
          {announcement}
        </p>

        {view?.truncated && <p className="chat-note">Only the latest messages are shown.</p>}

        {view && <ChatPlanBar entries={view.plan} />}

        {view ? (
          <ChatLog
            key={view.session}
            items={view.items}
            tail={view.tail}
            thoughtTail={view.thoughtTail}
            subagentTails={view.subagentTails}
            subagentThoughtTails={view.subagentThoughtTails}
            selectedId={selectedItemId}
            onInspect={handleInspect}
            turns={turns}
            sessionWorking={working}
          />
        ) : !session ? (
          <div className="chat-launch">
            <p className="chat-launch-sub">
              {say('Talk to {A} {name} session, with or without a ticket.', harness)}
            </p>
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
            <p className="chat-empty" data-testid="chat-empty">
              {say('Send a message to start a new {name} session. It has no ticket.', harness)}
            </p>
          </div>
        ) : (
          <p className="chat-empty" data-testid="chat-empty">
            Loading the conversation…
          </p>
        )}

        {connHealth.health === 'offline' && (
          <div
            className="chat-turn-note chat-connection-banner"
            data-severity="error"
            role="alert"
            data-testid="chat-connection-banner"
          >
            <span data-testid={online && error ? 'chat-stream-error' : undefined}>
              {connHealth.banner}
            </span>
            {session && (
              <Button className="subtle chat-reconnect-btn" onClick={refresh}>
                Reconnect
              </Button>
            )}
          </div>
        )}
        {error && connHealth.health !== 'offline' && (
          <p className="chat-turn-note" data-severity="error" data-testid="chat-stream-error">
            {error}
          </p>
        )}
        {note && (
          <p className="chat-turn-note" data-severity={severity} data-testid="chat-turn-note">
            {note}
          </p>
        )}

        <ChatComposer
          pendingPermissions={pendingPermissions}
          submittingPermissions={submittingPermissions}
          permissionErrors={permissionErrors}
          onSubmitPermission={submitPermission}
          text={text}
          onTextChange={(nextText) => {
            setText(nextText);
            setMenuDismissed(false);
          }}
          onSubmit={submit}
          blocked={blocked}
          reason={reason}
          problem={problem}
          commands={commands}
          menuOpen={menuOpen}
          filteredCommands={filteredCommands}
          activeIndex={activeIndex}
          activeOptionId={activeOptionId}
          menuId={menuId}
          menuRef={menuRef}
          fieldRef={field}
          fieldId={fieldId}
          reasonId={reasonId}
          onKeyDown={handleKeyDown}
          onSelectCommand={selectCommand}
          canSend={canSend}
          live={live}
          stopping={stopping}
          onStop={halt}
          retryable={Boolean(retryable)}
          onRetry={() => deliver(lastUser.text)}
          showRefresh={outside || Boolean(error)}
          onRefresh={refresh}
          harness={harness}
        />
      </div>

      <ChatInspector
        open={inspectorOpen}
        view={view}
        activeAcp={activeAcp}
        cost={cost}
        usage={usage}
        copyState={copyState}
        onCopyResume={copyResume}
        selectedNode={selectedNode}
        onSelectItem={setSelectedItemId}
        onClearSelection={() => setSelectedItemId(null)}
        turns={turns}
        sessionWorking={working}
        onClose={onCloseInspector}
      />
    </>
  );
}

export function ChatPanel({ active, session }) {
  const claude = useClaudeTickets({ active, source: 'chat' });
  const focusOnMount = useRef(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);

  const allChats = useMemo(() => {
    const byId = new Map();
    const acpById = new Map();
    for (const entry of claude.acpSessions ?? []) {
      if (entry?.sessionId) acpById.set(entry.sessionId, entry);
    }
    for (const chat of claude.chats) byId.set(chat.id, chat);
    for (const bot of botsFromTickets(claude.byTicket)) {
      const id = claude.sessionIds?.[bot.ticket]?.[bot.phase];
      if (!id || byId.has(id)) continue;
      const runningSince =
        acpById.get(id)?.runningSince ??
        claude.byTicket?.[bot.ticket]?.acpSessions?.[bot.phase]?.runningSince ??
        null;
      byId.set(id, {
        id,
        title: `${bot.ticket} · ${phaseWords(bot.phase)}`,
        state: bot.state,
        lastActiveAt: claude.lastActive?.[bot.ticket]?.[bot.phase] ?? null,
        ...(runningSince ? { runningSince } : {}),
        acp: bot.acp ?? null,
        isTicket: true,
      });
    }
    return [...byId.values()].sort((a, b) => {
      if (a.state === 'working' && b.state !== 'working') return -1;
      if (b.state === 'working' && a.state !== 'working') return 1;
      const ta = Date.parse(a.lastActiveAt) || 0;
      const tb = Date.parse(b.lastActiveAt) || 0;
      return tb - ta;
    });
  }, [claude.chats, claude.byTicket, claude.sessionIds, claude.lastActive, claude.acpSessions]);

  return (
    <BoardPanel id="chat" active={active}>
      <Card className="board-section chat-workbench-card" data-testid="chat-section">
        <div className="board-body chat-board-body" data-testid="chat-body">
          <div className="board-pane chat-pane">
            <div className="chat" data-inspector={inspectorOpen ? 'open' : 'closed'}>
              <ChatSessionsRail chats={allChats} session={session} />
              <ChatConversation
                key={session ?? 'new'}
                active={active}
                session={session}
                chats={allChats}
                focusOnMount={focusOnMount}
                inspectorOpen={inspectorOpen}
                onToggleInspector={() => setInspectorOpen((open) => !open)}
                onOpenInspector={() => setInspectorOpen(true)}
                onCloseInspector={() => setInspectorOpen(false)}
              />
            </div>
          </div>
        </div>
      </Card>
    </BoardPanel>
  );
}
