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

export function StatusIcon({ status, className = 'chat-status-icon' }) {
  const normalized = status || 'done';
  const label = normalized === 'running' ? 'Working' : normalized;
  return (
    <span className={className} data-status={normalized}>
      {normalized === 'running' ? (
        <span className="chat-subagent-dot" aria-hidden="true" />
      ) : normalized === 'failed' || normalized === 'cancelled' || normalized === 'disconnected' ? (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path
            d="M4.5 4.5l7 7m0-7l-7 7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path
            d="M3.5 8.5l3 3 6-6.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      <span className="sr-only">{label}</span>
    </span>
  );
}

const TOOL_KIND_PATHS = {
  execute: 'M3.5 4.5l3.5 3.5-3.5 3.5M8.5 11.5h4',
  edit: 'M10.8 3.2l2 2L6 12H4v-2l6.8-6.8z',
  read: 'M4.5 2.5h5l2.5 2.5v8.5h-7.5zM9.5 2.5v2.5H12',
  search: 'M7 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9zm3.5-1l2.8 2.8',
  think:
    'M8 2.5v2m0 7v2M2.5 8h2m7 0h2M4.2 4.2l1.4 1.4m4.8 4.8l1.4 1.4m0-7.6l-1.4 1.4m-4.8 4.8l-1.4 1.4',
  fetch:
    'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM2.8 8h10.4M8 2.5c1.6 1.5 2.2 3.5 2.2 5.5S9.6 12 8 13.5C6.4 12 5.8 10 5.8 8S6.4 4 8 2.5z',
};

export function ToolKindIcon({ kind }) {
  if (!kind) return null;
  const key = String(kind).toLowerCase();
  const d = TOOL_KIND_PATHS[key];
  if (!d) return <span className="chat-tool-kind">{kind}</span>;
  return (
    <span className="chat-tool-kind-icon" data-kind={key}>
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path
          d={d}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span className="sr-only">{kind}</span>
    </span>
  );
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

export function CopyIcon({ state }) {
  if (state === 'Copied') {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path
          d="M3.5 8.5l3 3 6-6.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (state === 'Copy failed') {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path
          d="M4.5 4.5l7 7m0-7l-7 7"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <rect
        x="5.5"
        y="5.5"
        width="8"
        height="8"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
    </svg>
  );
}

export function InspectIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <rect
        x="2"
        y="2.5"
        width="12"
        height="11"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path d="M10 2.5v11" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

export function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M4 4l8 8m0-8l-8 8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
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
      className={`${className} chat-icon-btn`}
      data-testid={testId}
      data-copy-state={outcome === 'Copied' ? 'ok' : outcome ? 'err' : undefined}
      aria-label={outcome ? undefined : name}
      onClick={async () => setOutcome((await copyText(text)) ? 'Copied' : 'Copy failed')}
    >
      <CopyIcon state={outcome} />
      <span className="sr-only">{outcome ?? label}</span>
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
        {item.toolKind && <ToolKindIcon kind={item.toolKind} />}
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
        <StatusIcon status={status} className="chat-tool-status" />
        {onInspect && (
          <button
            type="button"
            className="btn subtle chat-tool-inspect chat-icon-btn"
            aria-label="Inspect tool"
            data-testid={`chat-tool-inspect-${item.id}`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onInspect(item.id);
            }}
          >
            <InspectIcon />
            <span className="sr-only">Inspect</span>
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

function extractSubagentPrompt(item) {
  if (typeof item?.prompt === 'string' && item.prompt.trim()) return item.prompt.trim();
  if (typeof item?.input !== 'string') return '';
  const raw = item.input.trim();
  if (!raw || raw === '{}') return '';
  if (raw[0] === '{') {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.prompt === 'string' && parsed.prompt.trim()) {
        return parsed.prompt.trim();
      }
      if (typeof parsed?.task === 'string' && parsed.task.trim()) {
        return parsed.task.trim();
      }
      if (typeof parsed?.description === 'string' && parsed.description.trim()) {
        return parsed.description.trim();
      }
    } catch {
      // Fall through to raw input.
    }
  }
  return raw;
}

export function SubagentContent({
  node,
  selectedId,
  onInspect,
  subagentThoughtTails,
  sessionWorking,
  assistantLabel,
  showEmptyHint = false,
  testIdPrefix = 'chat-subagent',
}) {
  const { item, children = [], tail } = node;
  const subThought = subagentThoughtTails?.[item.id] ?? '';
  const promptText = extractSubagentPrompt(item);
  const finalReply = typeof item.result?.text === 'string' ? item.result.text.trim() : '';

  // Keep subagent assistant messages and active steps visible directly; fold consecutive
  // completed tool/thought steps between them into compact collapsed pills.
  const segments = [];
  let doneBucket = null;
  let bucketIdx = 0;
  const flushDone = () => {
    if (doneBucket) {
      segments.push(doneBucket);
      doneBucket = null;
    }
  };
  for (const child of children) {
    const active = isBranchActive(child, subagentThoughtTails, sessionWorking);
    const isMessage = child.item.kind === 'assistant';
    if (active || isMessage) {
      flushDone();
      segments.push({ kind: 'node', node: child });
    } else {
      if (!doneBucket) {
        doneBucket = {
          kind: 'done',
          key: child.item.id,
          isFirst: bucketIdx === 0,
          items: [],
          failed: 0,
        };
        bucketIdx += 1;
      }
      doneBucket.items.push(child);
      if (effectiveNodeStatus(child, subagentThoughtTails, sessionWorking) === 'failed') {
        doneBucket.failed += 1;
      }
    }
  }
  flushDone();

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
    <>
      {promptText && (
        <details className="chat-subagent-prompt" data-testid={`${testIdPrefix}-prompt-${item.id}`}>
          <summary className="chat-subagent-prompt-summary">
            <span className="chat-subagent-prompt-label">Prompt</span>
            <span className="chat-subagent-prompt-preview">{previewSnippet(promptText, 90)}</span>
          </summary>
          <div className="chat-subagent-prompt-body">
            <pre>{promptText}</pre>
          </div>
        </details>
      )}
      {segments.map((seg) =>
        seg.kind === 'node' ? (
          renderChild(seg.node)
        ) : (
          <details
            key={seg.key}
            className="chat-subagent-done"
            data-failed={seg.failed > 0 ? 'true' : undefined}
            data-testid={
              seg.isFirst
                ? `${testIdPrefix}-done-${item.id}`
                : `${testIdPrefix}-done-${item.id}-${seg.key}`
            }
          >
            <summary className="chat-subagent-done-summary">
              <span>
                {seg.items.length} completed {seg.items.length === 1 ? 'step' : 'steps'}
              </span>
              {seg.failed > 0 && (
                <span className="chat-subagent-done-failed"> · {seg.failed} failed</span>
              )}
            </summary>
            <div className="chat-subagent-done-list">{seg.items.map(renderChild)}</div>
          </details>
        ),
      )}
      {subThought && <ChatThoughtTail text={subThought} parentId={item.id} />}
      {tail && <ChatTail text={tail} parentId={item.id} assistantLabel={assistantLabel} />}
      {finalReply && (
        <article
          className="chat-subagent-reply"
          data-error={item.result?.isError ? 'true' : undefined}
          data-testid={`${testIdPrefix}-reply-${item.id}`}
        >
          <header className="chat-message-head">
            <span className="chat-who">
              {item.result?.isError ? 'Subagent error' : 'Subagent reply'}
            </span>
            <CopyButton text={finalReply} label="Copy reply" name="Copy subagent reply" />
          </header>
          <MarkdownView components={MARKDOWN_COMPONENTS}>{finalReply}</MarkdownView>
        </article>
      )}
      {showEmptyHint && children.length === 0 && !subThought && !tail && !finalReply && (
        <p className="chat-inspector-empty">Waiting for subagent steps…</p>
      )}
    </>
  );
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

  const active = [];
  for (const child of node.children) {
    if (isBranchActive(child, subagentThoughtTails, sessionWorking)) {
      active.push(child);
    }
  }
  const livePreview =
    status === 'running' && !expanded ? activeStepPreview(active, subThought, node.tail) : '';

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
        {toolKind && <ToolKindIcon kind={toolKind} />}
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
        <StatusIcon status={status} className="chat-subagent-status" />
        {onInspect && (
          <button
            type="button"
            className="btn subtle chat-tool-inspect chat-icon-btn"
            aria-label="Inspect subagent"
            data-testid={`chat-subagent-inspect-${node.item.id}`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onInspect(node.item.id);
            }}
          >
            <InspectIcon />
            <span className="sr-only">Inspect</span>
          </button>
        )}
      </summary>
      <div className="chat-subagent-children">
        <SubagentContent
          node={node}
          selectedId={selectedId}
          onInspect={onInspect}
          subagentThoughtTails={subagentThoughtTails}
          sessionWorking={sessionWorking}
          assistantLabel={assistantLabel}
        />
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

  // Partition steps into visible items (running steps + subagent milestones) and folded runs of
  // completed leaf tools/thoughts so subagents remain visible inline while leaf chatter stays tucked away.
  const segments = [];
  let leafBucket = null;
  let hasActive = false;
  let hasSubagent = false;
  let failedTotal = 0;

  const flushLeaves = () => {
    if (leafBucket) {
      segments.push(leafBucket);
      leafBucket = null;
    }
  };

  for (const step of turn.steps) {
    const active = isBranchActive(step, subagentThoughtTails, sessionWorking);
    const subagent = isSubagentNode(step, subagentThoughtTails);
    const failed = effectiveNodeStatus(step, subagentThoughtTails, sessionWorking) === 'failed';
    if (active) hasActive = true;
    if (subagent) hasSubagent = true;
    if (failed) failedTotal += 1;

    if (active || subagent) {
      flushLeaves();
      segments.push({ kind: 'node', node: step });
    } else {
      if (!leafBucket) leafBucket = { kind: 'leaves', key: step.item.id, items: [], failed: 0 };
      leafBucket.items.push(step);
      if (failed) leafBucket.failed += 1;
    }
  }
  flushLeaves();

  // Keep the turn drawer open whenever it contains an active step or any subagent milestone;
  // collapse turns that contain only completed leaf tools/thoughts.
  const autoOpen = hasActive || hasSubagent;
  const isOpen = autoOpen || expanded;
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
      data-failed={failedTotal > 0 ? 'true' : undefined}
      data-testid={`chat-steps-${turn.id}`}
      onToggle={(event) => {
        if (!autoOpen) setExpanded(event.currentTarget.open);
      }}
    >
      <summary className="chat-turn-summary">{summaryLabel}</summary>
      <div className="chat-turn-steps-body">
        {autoOpen
          ? segments.map((seg) =>
              seg.kind === 'node' ? (
                renderStep(seg.node)
              ) : (
                <details
                  key={seg.key}
                  className="chat-subagent-done"
                  data-failed={seg.failed > 0 ? 'true' : undefined}
                  data-testid={`chat-steps-done-${seg.key}`}
                >
                  <summary className="chat-subagent-done-summary">
                    <span>
                      {seg.items.length} completed {seg.items.length === 1 ? 'step' : 'steps'}
                    </span>
                    {seg.failed > 0 && (
                      <span className="chat-subagent-done-failed"> · {seg.failed} failed</span>
                    )}
                  </summary>
                  <div className="chat-subagent-done-list">{seg.items.map(renderStep)}</div>
                </details>
              ),
            )
          : turn.steps.map(renderStep)}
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
          const segments =
            Array.isArray(turn.segments) && turn.segments.length > 0
              ? turn.segments
              : [
                  ...(turn.steps.length > 0
                    ? [
                        {
                          kind: 'activity',
                          id: turn.id,
                          nodes: turn.steps,
                          toolCount: turn.toolCount,
                          subagentCount: turn.subagentCount,
                          failedToolCount: turn.failedToolCount,
                        },
                      ]
                    : []),
                  ...turn.assistantNodes.map((node) => ({ kind: 'assistant', node })),
                ];
          return (
            <section key={turn.id} className="chat-turn" data-testid={`chat-turn-${turn.id}`}>
              {turn.userNode && (
                <ChatMessage item={turn.userNode.item} assistantLabel={assistantLabel} />
              )}
              {segments.map((seg) =>
                seg.kind === 'activity' ? (
                  <TurnSteps
                    key={seg.id}
                    turn={{ ...turn, id: seg.id, steps: seg.nodes }}
                    summary={turnSummaryParts(seg)}
                    selectedId={selectedId}
                    onInspect={onInspect}
                    subagentThoughtTails={subagentThoughtTails}
                    sessionWorking={sessionWorking}
                    assistantLabel={assistantLabel}
                  />
                ) : (
                  <TranscriptNode
                    key={seg.node.item.id}
                    node={seg.node}
                    selectedId={selectedId}
                    onInspect={onInspect}
                    subagentThoughtTails={subagentThoughtTails}
                    sessionWorking={sessionWorking}
                    assistantLabel={assistantLabel}
                  />
                ),
              )}
              {isLast && thoughtTail && <ChatThoughtTail text={thoughtTail} />}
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
