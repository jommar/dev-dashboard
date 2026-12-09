import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MarkdownView } from './MarkdownView.jsx';
import { Button } from './Primitives.jsx';
import { useHarness } from '../lib/harness-context.js';
import { buildChatTree, elapsedLabel, groupChatTurns } from '../../ui/chat-stream.js';
import { copyText } from '../../ui/dom.js';

const COPIED_MS = 2000;
const FOLLOW_SLACK_PX = 24;
const ELAPSED_TICK_MS = 1000;
const ACTIVE_STATUSES = new Set(['running', 'pending', 'in_progress']);

// Shared 1-second clock so all live elapsed timers tick in unison with a single interval.
const clockListeners = new Set();
let clockInterval = null;
let clockNow = Date.now();

function subscribeClock(listener) {
  clockListeners.add(listener);
  if (!clockInterval) {
    clockNow = Date.now();
    clockInterval = setInterval(() => {
      clockNow = Date.now();
      for (const fn of clockListeners) fn(clockNow);
    }, ELAPSED_TICK_MS);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockInterval) {
      clearInterval(clockInterval);
      clockInterval = null;
    }
  };
}

export function formatLocation(loc) {
  if (!loc) return '';
  if (typeof loc === 'string') return loc;
  if (!loc.path) return '';
  return Number.isInteger(loc.line) && loc.line > 0 ? `${loc.path}:${loc.line}` : loc.path;
}

function isItemActive(item) {
  if (!item) return false;
  if (item.kind === 'tool') return !item.result || ACTIVE_STATUSES.has(item.status);
  return item.kind === 'subagent' && ACTIVE_STATUSES.has(item.status);
}

export function isBranchActive(node, subagentThoughtTails, sessionWorking = true) {
  if (!sessionWorking || !node?.item) return false;
  if (node.tail || subagentThoughtTails?.[node.item.id] || isItemActive(node.item)) return true;
  return Boolean(
    node.children?.some((child) => isBranchActive(child, subagentThoughtTails, sessionWorking)),
  );
}

export function effectiveNodeStatus(node, subagentThoughtTails, sessionWorking = true) {
  if (!node?.item) return 'done';
  if (isBranchActive(node, subagentThoughtTails, sessionWorking)) return 'running';
  if (node.item.kind === 'tool') return node.item.result?.isError ? 'failed' : 'done';
  return ACTIVE_STATUSES.has(node.item.status) ? 'done' : node.item.status || 'done';
}

export function isSubagentNode(node, subagentThoughtTails) {
  if (!node?.item) return false;
  if (node.item.kind === 'subagent') return true;
  if (node.item.kind === 'tool') {
    return (
      (node.children?.length ?? 0) > 0 ||
      Boolean(node.tail) ||
      Boolean(subagentThoughtTails?.[node.item.id])
    );
  }
  return false;
}

export function branchTiming(node, subagentThoughtTails, sessionWorking = true) {
  const active = isBranchActive(node, subagentThoughtTails, sessionWorking);
  let startMs = null;
  let startAt = null;
  let endMs = null;
  let endAt = null;
  const walk = (n) => {
    if (!n?.item) return;
    const { startedAt, endedAt } = n.item;
    if (startedAt) {
      const ms = Date.parse(startedAt);
      if (Number.isFinite(ms)) {
        if (startMs === null || ms < startMs) {
          startMs = ms;
          startAt = startedAt;
        }
        if (endMs === null || ms > endMs) {
          endMs = ms;
          endAt = startedAt;
        }
      }
    }
    if (endedAt) {
      const ms = Date.parse(endedAt);
      if (Number.isFinite(ms) && (endMs === null || ms > endMs)) {
        endMs = ms;
        endAt = endedAt;
      }
    }
    if (n.children) for (const c of n.children) walk(c);
  };
  walk(node);
  return { active, startedAt: startAt, endedAt: active ? null : endAt };
}

export function LiveElapsed({ startedAt, endedAt, live = true, className, testId }) {
  const ticking = Boolean(live && startedAt && !endedAt);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return undefined;
    return subscribeClock(setNow);
  }, [ticking]);
  const label = startedAt && (endedAt || live) ? elapsedLabel(startedAt, endedAt, now) : '';
  if (!label) return null;
  return (
    <span className={className} data-testid={testId}>
      {label}
    </span>
  );
}

export function CopyButton({ text, label, name, testId, className = 'subtle chat-copy' }) {
  const [outcome, setOutcome] = useState(null);
  useEffect(() => {
    if (!outcome) return undefined;
    const timer = setTimeout(() => setOutcome(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [outcome]);
  return (
    <Button
      className={className}
      data-testid={testId}
      aria-label={outcome ? undefined : name}
      onClick={async () => setOutcome((await copyText(text)) ? 'Copied' : 'Copy failed')}
    >
      {outcome ?? label}
    </Button>
  );
}

const codeText = (node) =>
  (node?.children ?? [])
    .flatMap((code) => code.children ?? [])
    .map(({ value }) => value ?? '')
    .join('')
    .replace(/\n$/, '');

const codeLanguage = (node) => {
  const className = node?.children?.[0]?.properties?.className;
  const list = Array.isArray(className)
    ? className
    : typeof className === 'string'
      ? [className]
      : [];
  for (const token of list) {
    if (typeof token === 'string' && token.startsWith('language-')) {
      return token.slice('language-'.length);
    }
  }
  return '';
};

function CodeBlock({ node, children }) {
  const lang = codeLanguage(node);
  return (
    <div className="chat-code">
      <div className="chat-code-bar">
        <span className="chat-code-lang">{lang || 'code'}</span>
        <CopyButton text={codeText(node)} label="Copy code" className="subtle chat-code-copy" />
      </div>
      <pre>{children}</pre>
    </div>
  );
}
const MARKDOWN_COMPONENTS = { pre: CodeBlock };

export function ChatPlanList({ entries }) {
  return (
    <ol className="chat-plan-list">
      {entries.map((entry, idx) => {
        const status = String(entry.status || 'pending');
        const priority = entry.priority ? String(entry.priority) : '';
        return (
          <li
            key={`${idx}-${entry.content}`}
            className="chat-plan-item"
            data-status={status}
            data-priority={priority || undefined}
          >
            <span className="chat-plan-status" data-status={status}>
              {status.replace('_', ' ')}
            </span>
            <span className="chat-plan-content">{entry.content}</span>
            {priority && priority !== 'medium' && (
              <span className="chat-plan-priority" data-priority={priority}>
                {priority}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function ChatPlanBar({ entries }) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const completed = entries.filter((entry) => entry.status === 'completed').length;
  const activeEntry = entries.find((entry) => entry.status === 'in_progress');
  const pct = Math.round((completed / entries.length) * 100);
  return (
    <details className="chat-plan" open aria-label="Agent plan" data-testid="chat-plan">
      <summary className="chat-plan-head">
        <span className="chat-plan-title">Plan</span>
        {activeEntry && <span className="chat-plan-active">{activeEntry.content}</span>}
        <span className="chat-plan-progress">
          {completed}/{entries.length} completed
        </span>
      </summary>
      <div className="chat-plan-meter" aria-hidden="true">
        <span className="chat-plan-meter-fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="chat-plan-body">
        <ChatPlanList entries={entries} />
      </div>
    </details>
  );
}

function previewSnippet(text, max = 96) {
  const first = String(text ?? '')
    .trim()
    .split(/\r?\n/)[0]
    ?.trim();
  if (!first) return '';
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

const ChatThought = memo(function ChatThought({ item }) {
  const snippet = previewSnippet(item.text);
  return (
    <details className="chat-thought" data-testid={`chat-thought-${item.id}`}>
      <summary className="chat-thought-summary">
        <span className="chat-thought-label">Thought</span>
        {snippet && <span className="chat-thought-preview">{snippet}</span>}
      </summary>
      <p className="chat-thought-text">{item.text}</p>
    </details>
  );
});

function ChatThoughtTail({ text, parentId }) {
  const bodyRef = useRef(null);
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [text]);
  return (
    <details
      className="chat-thought"
      data-live="true"
      open
      data-testid={parentId ? `chat-thought-tail-${parentId}` : 'chat-thought-tail'}
    >
      <summary className="chat-thought-summary">
        <span className="chat-thought-label">Thinking…</span>
      </summary>
      <p ref={bodyRef} className="chat-thought-text">
        {text}
      </p>
    </details>
  );
}

const ChatMessage = memo(function ChatMessage({ item, assistantLabel }) {
  const { name } = useHarness();
  const mine = item.kind === 'user';
  const speaker = mine ? 'You' : assistantLabel || name;
  return (
    <article className="chat-message" data-kind={item.kind} data-testid={`chat-message-${item.id}`}>
      <header className="chat-message-head">
        <span className="chat-who">{speaker}</span>
        <CopyButton
          text={item.text}
          label="Copy"
          name={mine ? 'Copy your text' : 'Copy reply'}
          testId={`chat-copy-${item.id}`}
        />
      </header>
      {mine ? (
        <p className="chat-plain">{item.text}</p>
      ) : (
        <MarkdownView components={MARKDOWN_COMPONENTS}>{item.text}</MarkdownView>
      )}
    </article>
  );
});

const ChatToolChip = memo(function ChatToolChip({
  item,
  status: forcedStatus,
  startedAt,
  endedAt,
  sessionWorking = true,
  selected,
  onInspect,
}) {
  const status =
    forcedStatus ??
    (sessionWorking && !item.result ? 'running' : item.result?.isError ? 'failed' : 'done');
  const subtitle = item.title && item.title !== item.name ? item.title : '';
  const effStart = startedAt ?? item.startedAt;
  const effEnd = status === 'running' ? null : (endedAt ?? item.endedAt);
  const locations = Array.isArray(item.locations)
    ? item.locations.map(formatLocation).filter(Boolean)
    : [];

  return (
    <details
      className="chat-tool"
      data-status={status}
      data-selected={selected ? 'true' : undefined}
      data-testid={`chat-tool-${item.id}`}
    >
      <summary>
        {item.toolKind && <span className="chat-tool-kind">{item.toolKind}</span>}
        <span className="chat-tool-name">{item.name}</span>
        {subtitle && <span className="chat-tool-subtitle">{subtitle}</span>}
        {locations.length > 0 && (
          <span className="chat-tool-loc">
            {locations[0]}
            {locations.length > 1 ? ` +${locations.length - 1}` : ''}
          </span>
        )}
        <LiveElapsed
          className="chat-tool-elapsed"
          startedAt={effStart}
          endedAt={effEnd}
          live={status === 'running'}
        />
        <span className="chat-tool-status">{status}</span>
        {onInspect && (
          <button
            type="button"
            className="btn subtle chat-tool-inspect"
            data-testid={`chat-tool-inspect-${item.id}`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onInspect(item.id);
            }}
          >
            Inspect
          </button>
        )}
      </summary>
      <div className="chat-tool-body">
        {locations.length > 0 && (
          <>
            <span className="chat-tool-label">Locations</span>
            <ul className="chat-tool-locs">
              {locations.map((loc) => (
                <li key={loc}>
                  <code>{loc}</code>
                </li>
              ))}
            </ul>
          </>
        )}
        <span className="chat-tool-label">Input</span>
        <pre>{item.input}</pre>
        {item.result && (
          <>
            <span className="chat-tool-label">{item.result.isError ? 'Error' : 'Result'}</span>
            <pre data-error={item.result.isError ? 'true' : undefined}>{item.result.text}</pre>
          </>
        )}
        {item.truncated && <p className="chat-tool-cut">Shortened for display.</p>}
      </div>
    </details>
  );
});

function ChatTail({ text, parentId, assistantLabel }) {
  const { name } = useHarness();
  return (
    <div
      className="chat-message"
      data-kind="assistant"
      data-subagent={parentId ? 'true' : undefined}
    >
      <span className="chat-who">{parentId ? 'Subagent' : assistantLabel || name}</span>
      <p className="chat-plain" data-testid={parentId ? `chat-tail-${parentId}` : 'chat-tail'}>
        {text}
      </p>
    </div>
  );
}

function activeStepPreview(active, subThought, tail) {
  if (active.length > 0) {
    const latest = active[active.length - 1];
    const loc = Array.isArray(latest.item.locations)
      ? formatLocation(latest.item.locations[0])
      : '';
    const title = latest.item.title || latest.item.name || latest.item.task || '';
    return loc ? `${title} · ${loc}` : title;
  }
  if (subThought) return 'Thinking…';
  if (tail) return previewSnippet(tail, 60);
  return '';
}

function SubagentBranch({
  node,
  label,
  task,
  toolKind,
  status,
  timing,
  selectedId,
  onInspect,
  subagentThoughtTails,
  sessionWorking,
  assistantLabel,
}) {
  const [expanded, setExpanded] = useState(false);
  const count = node.children.length;
  const subThought = subagentThoughtTails?.[node.item.id] ?? '';
  const liveSuffix = node.tail || subThought ? ' · live' : '';
  const countLabel =
    count > 0 ? `${count} ${count === 1 ? 'step' : 'steps'}${liveSuffix}` : 'streaming';

  const completed = [];
  const active = [];
  let failedCompleted = 0;
  for (const child of node.children) {
    if (isBranchActive(child, subagentThoughtTails, sessionWorking)) {
      active.push(child);
    } else {
      completed.push(child);
      if (effectiveNodeStatus(child, subagentThoughtTails, sessionWorking) === 'failed') {
        failedCompleted += 1;
      }
    }
  }
  const livePreview =
    status === 'running' && !expanded ? activeStepPreview(active, subThought, node.tail) : '';

  const renderChild = (child) => (
    <TranscriptNode
      key={child.item.id}
      node={child}
      selectedId={selectedId}
      onInspect={onInspect}
      subagentThoughtTails={subagentThoughtTails}
      sessionWorking={sessionWorking}
      assistantLabel={assistantLabel}
    />
  );

  return (
    <details
      className="chat-subagent-tree"
      data-status={status}
      data-selected={selectedId === node.item.id ? 'true' : undefined}
      data-testid={`chat-subagent-tree-${node.item.id}`}
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="chat-subagent-summary">
        {toolKind && <span className="chat-tool-kind">{toolKind}</span>}
        <span className="chat-subagent-label">{label}</span>
        {task && <span className="chat-subagent-task">{task}</span>}
        {livePreview && <span className="chat-subagent-live-preview">{livePreview}</span>}
        <span className="chat-subagent-count">{countLabel}</span>
        <LiveElapsed
          className="chat-subagent-elapsed"
          testId="chat-subagent-elapsed"
          startedAt={timing.startedAt}
          endedAt={timing.endedAt}
          live={timing.active}
        />
        <span className="chat-subagent-status" data-status={status}>
          {status === 'running' && <span className="chat-subagent-dot" aria-hidden="true" />}
          {status === 'running' ? 'Working' : status}
        </span>
        {onInspect && (
          <button
            type="button"
            className="btn subtle chat-tool-inspect"
            data-testid={`chat-subagent-inspect-${node.item.id}`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onInspect(node.item.id);
            }}
          >
            Inspect
          </button>
        )}
      </summary>
      <div className="chat-subagent-children">
        {completed.length > 0 && (
          <details
            className="chat-subagent-done"
            data-failed={failedCompleted > 0 ? 'true' : undefined}
            data-testid={`chat-subagent-done-${node.item.id}`}
          >
            <summary className="chat-subagent-done-summary">
              <span>
                {completed.length} completed {completed.length === 1 ? 'step' : 'steps'}
              </span>
              {failedCompleted > 0 && (
                <span className="chat-subagent-done-failed"> · {failedCompleted} failed</span>
              )}
            </summary>
            <div className="chat-subagent-done-list">{completed.map(renderChild)}</div>
          </details>
        )}
        {active.map(renderChild)}
        {subThought && <ChatThoughtTail text={subThought} parentId={node.item.id} />}
        {node.tail && (
          <ChatTail text={node.tail} parentId={node.item.id} assistantLabel={assistantLabel} />
        )}
      </div>
    </details>
  );
}

export function TranscriptNode({
  node,
  selectedId,
  onInspect,
  subagentThoughtTails,
  sessionWorking,
  assistantLabel,
}) {
  const { item, children, tail } = node;
  if (item.kind === 'thought') return <ChatThought item={item} />;
  if (item.kind === 'subagent') {
    const status = effectiveNodeStatus(node, subagentThoughtTails, sessionWorking);
    const timing = branchTiming(node, subagentThoughtTails, sessionWorking);
    return (
      <SubagentBranch
        node={node}
        label={item.name || 'Subagent'}
        task={item.task && item.task !== item.id ? item.task : ''}
        status={status}
        timing={timing}
        selectedId={selectedId}
        onInspect={onInspect}
        subagentThoughtTails={subagentThoughtTails}
        sessionWorking={sessionWorking}
        assistantLabel={assistantLabel}
      />
    );
  }
  if (item.kind === 'tool') {
    const subThought = subagentThoughtTails?.[item.id] ?? '';
    if (children.length === 0 && !tail && !subThought) {
      return (
        <ChatToolChip
          item={item}
          sessionWorking={sessionWorking}
          selected={selectedId === item.id}
          onInspect={onInspect}
        />
      );
    }
    const status = effectiveNodeStatus(node, subagentThoughtTails, sessionWorking);
    const timing = branchTiming(node, subagentThoughtTails, sessionWorking);
    const branchLabel = item.title || item.name || item.toolName || 'Agent';
    const branchTask = item.title && item.name && item.title !== item.name ? item.name : '';
    return (
      <div className="chat-tree-node" data-testid={`chat-tree-node-${item.id}`}>
        <SubagentBranch
          node={node}
          label={branchLabel}
          task={branchTask}
          toolKind={item.toolKind}
          status={status}
          timing={timing}
          selectedId={selectedId}
          onInspect={onInspect}
          subagentThoughtTails={subagentThoughtTails}
          sessionWorking={sessionWorking}
          assistantLabel={assistantLabel}
        />
      </div>
    );
  }
  return <ChatMessage item={item} assistantLabel={assistantLabel} />;
}

function turnSummaryParts(turn) {
  const parts = [];
  if (turn.toolCount > 0)
    parts.push(`${turn.toolCount} ${turn.toolCount === 1 ? 'tool' : 'tools'}`);
  if (turn.subagentCount > 0)
    parts.push(`${turn.subagentCount} ${turn.subagentCount === 1 ? 'subagent' : 'subagents'}`);
  if (turn.failedToolCount > 0) parts.push(`${turn.failedToolCount} failed`);
  return parts;
}

function TurnSteps({
  turn,
  summary,
  selectedId,
  onInspect,
  subagentThoughtTails,
  sessionWorking,
  assistantLabel,
}) {
  const [expanded, setExpanded] = useState(false);
  const completed = [];
  const active = [];
  let failedCompleted = 0;
  for (const step of turn.steps) {
    if (isBranchActive(step, subagentThoughtTails, sessionWorking)) {
      active.push(step);
    } else {
      completed.push(step);
      if (effectiveNodeStatus(step, subagentThoughtTails, sessionWorking) === 'failed') {
        failedCompleted += 1;
      }
    }
  }

  const hasActive = active.length > 0;
  const isOpen = hasActive || expanded;
  const summaryLabel = summary.length > 0 ? summary.join(' · ') : `${turn.steps.length} steps`;

  const renderStep = (step) => (
    <TranscriptNode
      key={step.item.id}
      node={step}
      selectedId={selectedId}
      onInspect={onInspect}
      subagentThoughtTails={subagentThoughtTails}
      sessionWorking={sessionWorking}
      assistantLabel={assistantLabel}
    />
  );

  return (
    <details
      className="chat-turn-steps"
      open={isOpen}
      data-failed={failedCompleted > 0 ? 'true' : undefined}
      data-testid={`chat-steps-${turn.id}`}
      onToggle={(event) => {
        if (!hasActive) setExpanded(event.currentTarget.open);
      }}
    >
      <summary className="chat-turn-summary">{summaryLabel}</summary>
      <div className="chat-turn-steps-body">
        {hasActive ? (
          <>
            {completed.length > 0 && (
              <details
                className="chat-subagent-done"
                data-failed={failedCompleted > 0 ? 'true' : undefined}
                data-testid={`chat-steps-done-${turn.id}`}
              >
                <summary className="chat-subagent-done-summary">
                  <span>
                    {completed.length} completed {completed.length === 1 ? 'step' : 'steps'}
                  </span>
                  {failedCompleted > 0 && (
                    <span className="chat-subagent-done-failed"> · {failedCompleted} failed</span>
                  )}
                </summary>
                <div className="chat-subagent-done-list">{completed.map(renderStep)}</div>
              </details>
            )}
            {active.map(renderStep)}
          </>
        ) : (
          completed.map(renderStep)
        )}
      </div>
    </details>
  );
}

export function ChatLog({
  items,
  tail,
  thoughtTail = '',
  subagentTails = {},
  subagentThoughtTails = {},
  selectedId = null,
  onInspect = null,
  turns: providedTurns = null,
  sessionWorking = true,
  assistantLabel = '',
}) {
  const log = useRef(null);
  const following = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const lastSent = useRef(null);
  const computedTurns = useMemo(
    () => (providedTurns ? null : groupChatTurns(buildChatTree(items, subagentTails))),
    [providedTurns, items, subagentTails],
  );
  const turns = providedTurns ?? computedTurns;

  useLayoutEffect(() => {
    const sent = items.findLast(({ kind }) => kind === 'user')?.id;
    if (sent !== lastSent.current) {
      following.current = true;
      setShowJump(false);
    }
    lastSent.current = sent;
    if (following.current && log.current) {
      log.current.scrollTop = log.current.scrollHeight;
    }
  }, [items, tail, thoughtTail, subagentTails, subagentThoughtTails]);

  const jumpToLatest = useCallback(() => {
    if (!log.current) return;
    following.current = true;
    setShowJump(false);
    log.current.scrollTop = log.current.scrollHeight;
  }, []);

  return (
    <div className="chat-log-wrap">
      <div
        ref={log}
        className="chat-log"
        role="log"
        aria-live="off"
        aria-label="Conversation"
        tabIndex={0}
        data-testid="chat-log"
        onScroll={() => {
          const { scrollHeight, scrollTop, clientHeight } = log.current;
          const atBottom = scrollHeight - scrollTop - clientHeight <= FOLLOW_SLACK_PX;
          following.current = atBottom;
          const shouldShow = !atBottom && scrollHeight > clientHeight + 120;
          setShowJump((prev) => (prev === shouldShow ? prev : shouldShow));
        }}
      >
        {turns.map((turn, idx) => {
          const isLast = idx === turns.length - 1;
          const summary = turnSummaryParts(turn);
          return (
            <section key={turn.id} className="chat-turn" data-testid={`chat-turn-${turn.id}`}>
              {turn.userNode && (
                <ChatMessage item={turn.userNode.item} assistantLabel={assistantLabel} />
              )}
              {turn.steps.length > 0 && (
                <TurnSteps
                  turn={turn}
                  summary={summary}
                  selectedId={selectedId}
                  onInspect={onInspect}
                  subagentThoughtTails={subagentThoughtTails}
                  sessionWorking={sessionWorking}
                  assistantLabel={assistantLabel}
                />
              )}
              {isLast && thoughtTail && <ChatThoughtTail text={thoughtTail} />}
              {turn.assistantNodes.map((node) => (
                <TranscriptNode
                  key={node.item.id}
                  node={node}
                  selectedId={selectedId}
                  onInspect={onInspect}
                  subagentThoughtTails={subagentThoughtTails}
                  sessionWorking={sessionWorking}
                  assistantLabel={assistantLabel}
                />
              ))}
              {isLast && tail && <ChatTail text={tail} assistantLabel={assistantLabel} />}
            </section>
          );
        })}
        {turns.length === 0 && thoughtTail && <ChatThoughtTail text={thoughtTail} />}
        {turns.length === 0 && tail && <ChatTail text={tail} assistantLabel={assistantLabel} />}
      </div>
      {showJump && (
        <button
          type="button"
          className="btn subtle chat-jump-latest"
          data-testid="chat-jump-latest"
          onClick={jumpToLatest}
        >
          ↓ {sessionWorking ? 'Live output' : 'Jump to latest'}
        </button>
      )}
    </div>
  );
}
