import { Button } from './Primitives.jsx';
import {
  branchTiming,
  ChatPlanList,
  CopyButton,
  effectiveNodeStatus,
  formatLocation,
  isSubagentNode,
  LiveElapsed,
  StatusIcon,
  ToolKindIcon,
} from './ChatTranscript.jsx';
import { tokensLabel } from '../../ui/format-tokens.js';

function formatPayload(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return raw;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

function PayloadSection({ title, text, isError = false }) {
  if (!text) return null;
  const formatted = formatPayload(text);
  return (
    <section className="chat-inspector-section">
      <div className="chat-inspector-section-head">
        <h4 className="chat-inspector-label">{title}</h4>
        <CopyButton text={text} label="Copy" className="subtle chat-inspector-copy" />
      </div>
      <pre className="chat-inspector-pre" data-error={isError ? 'true' : undefined}>
        {formatted}
      </pre>
    </section>
  );
}

function LocationsSection({ locations }) {
  if (!locations.length) return null;
  return (
    <section className="chat-inspector-section">
      <h4 className="chat-inspector-label">Locations</h4>
      <ul className="chat-inspector-locs">
        {locations.map((loc) => (
          <li key={loc} className="chat-inspector-loc-item">
            <code className="chat-inspector-loc">{loc}</code>
            <CopyButton text={loc} label="Copy" className="subtle chat-inspector-copy" />
          </li>
        ))}
      </ul>
    </section>
  );
}

function ToolDetail({ node, subagentThoughtTails, sessionWorking, onJumpToItem }) {
  const { item } = node;
  const status = effectiveNodeStatus(node, subagentThoughtTails, sessionWorking);
  const timing = branchTiming(node, subagentThoughtTails, sessionWorking);
  const locations = Array.isArray(item.locations)
    ? item.locations.map(formatLocation).filter(Boolean)
    : [];

  return (
    <div className="chat-inspector-body">
      <div className="chat-inspector-card">
        <div className="chat-inspector-title-row">
          <strong className="chat-inspector-name">{item.name}</strong>
          <StatusIcon status={status} className="chat-subagent-status" />
        </div>
        <div className="chat-inspector-tags">
          {item.toolName && item.toolName !== item.name && (
            <span className="chat-inspector-tag">{item.toolName}</span>
          )}
          {item.toolKind && <span className="chat-inspector-tag">{item.toolKind}</span>}
          <LiveElapsed
            className="chat-inspector-tag"
            startedAt={timing.startedAt}
            endedAt={timing.endedAt}
            live={timing.active}
          />
          {onJumpToItem && (
            <button
              type="button"
              className="btn subtle chat-inspector-jump"
              onClick={() => onJumpToItem(item.id)}
            >
              Show in chat
            </button>
          )}
        </div>
        {item.title && item.title !== item.name && (
          <p className="chat-inspector-subtitle">{item.title}</p>
        )}
      </div>

      <LocationsSection locations={locations} />
      <PayloadSection title="Input" text={item.input} />
      {item.result && (
        <PayloadSection
          title={item.result.isError ? 'Error' : 'Result'}
          text={item.result.text}
          isError={Boolean(item.result.isError)}
        />
      )}
      {item.truncated && <p className="chat-tool-cut">Shortened for display.</p>}
    </div>
  );
}

function SubagentDetail({
  node,
  subagentThoughtTails,
  sessionWorking,
  onSelectItem,
  onJumpToItem,
}) {
  const { item, children = [], tail } = node;
  const status = effectiveNodeStatus(node, subagentThoughtTails, sessionWorking);
  const timing = branchTiming(node, subagentThoughtTails, sessionWorking);
  const subThought = subagentThoughtTails?.[item.id] ?? '';
  const displayName = item.title || item.name || item.toolName || 'Subagent';
  const subtitle =
    item.task && item.task !== item.id
      ? item.task
      : item.title && item.name && item.title !== item.name
        ? item.name
        : '';
  const locations = Array.isArray(item.locations)
    ? item.locations.map(formatLocation).filter(Boolean)
    : [];

  return (
    <div className="chat-inspector-body">
      <div className="chat-inspector-card">
        <div className="chat-inspector-title-row">
          <strong className="chat-inspector-name">{displayName}</strong>
          <StatusIcon status={status} className="chat-subagent-status" />
        </div>
        {subtitle && <p className="chat-inspector-subtitle">{subtitle}</p>}
        <div className="chat-inspector-tags">
          {item.toolKind && <span className="chat-inspector-tag">{item.toolKind}</span>}
          <span className="chat-inspector-tag">
            {children.length} {children.length === 1 ? 'step' : 'steps'}
          </span>
          <LiveElapsed
            className="chat-inspector-tag"
            startedAt={timing.startedAt}
            endedAt={timing.endedAt}
            live={timing.active}
          />
          {onJumpToItem && (
            <button
              type="button"
              className="btn subtle chat-inspector-jump"
              onClick={() => onJumpToItem(item.id)}
            >
              Show in chat
            </button>
          )}
        </div>
      </div>

      {subThought && (
        <section className="chat-inspector-section">
          <h4 className="chat-inspector-label">Thinking…</h4>
          <pre className="chat-inspector-pre">{subThought}</pre>
        </section>
      )}

      {tail && (
        <section className="chat-inspector-section">
          <h4 className="chat-inspector-label">Live output</h4>
          <pre className="chat-inspector-pre">{tail}</pre>
        </section>
      )}

      {children.length > 0 && (
        <section className="chat-inspector-section">
          <h4 className="chat-inspector-label">Steps ({children.length})</h4>
          <ul className="chat-inspector-steps">
            {children.map((child) => {
              const childStatus = effectiveNodeStatus(child, subagentThoughtTails, sessionWorking);
              const childTiming = branchTiming(child, subagentThoughtTails, sessionWorking);
              const childLabel =
                child.item.title ||
                child.item.name ||
                child.item.text?.slice(0, 60) ||
                child.item.id;
              const inspectable = child.item.kind === 'tool' || child.item.kind === 'subagent';
              return (
                <li key={child.item.id} className="chat-inspector-step-item">
                  {inspectable && onSelectItem ? (
                    <button
                      type="button"
                      className="chat-inspector-step chat-inspector-step-btn"
                      data-status={childStatus}
                      data-testid={`chat-inspector-step-${child.item.id}`}
                      onClick={() => onSelectItem(child.item.id)}
                    >
                      {child.item.toolKind ? (
                        <ToolKindIcon kind={child.item.toolKind} />
                      ) : (
                        <span className="chat-inspector-step-kind">{child.item.kind}</span>
                      )}
                      <span className="chat-inspector-step-name">{childLabel}</span>
                      <LiveElapsed
                        className="chat-inspector-step-elapsed"
                        startedAt={childTiming.startedAt}
                        endedAt={childTiming.endedAt}
                        live={childTiming.active}
                      />
                      <StatusIcon status={childStatus} className="chat-inspector-step-status" />
                    </button>
                  ) : (
                    <div className="chat-inspector-step" data-status={childStatus}>
                      <span className="chat-inspector-step-kind">{child.item.kind}</span>
                      <span className="chat-inspector-step-name">{childLabel}</span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {item.prompt && <PayloadSection title="Prompt" text={item.prompt} />}
      <LocationsSection locations={locations} />
      {item.input && (
        <details className="chat-inspector-disclosure">
          <summary className="chat-inspector-disclosure-summary">Tool input</summary>
          <PayloadSection title="Input" text={item.input} />
        </details>
      )}
      {item.result && (
        <details className="chat-inspector-disclosure">
          <summary className="chat-inspector-disclosure-summary">
            {item.result.isError ? 'Tool error' : 'Tool result'}
          </summary>
          <PayloadSection
            title={item.result.isError ? 'Error' : 'Result'}
            text={item.result.text}
            isError={Boolean(item.result.isError)}
          />
        </details>
      )}
    </div>
  );
}

function collectSubagents(turns, subagentThoughtTails) {
  const out = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (isSubagentNode(node, subagentThoughtTails)) {
        out.push(node);
      }
      if (node.children?.length > 0) walk(node.children);
    }
  };
  for (const turn of turns || []) {
    walk(turn.steps);
    walk(turn.assistantNodes);
  }
  return out;
}

function activeChildLabel(node, subagentThoughtTails, sessionWorking) {
  const children = node.children || [];
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i];
    if (effectiveNodeStatus(child, subagentThoughtTails, sessionWorking) === 'running') {
      return child.item.title || child.item.name || child.item.task || '';
    }
  }
  if (subagentThoughtTails?.[node.item.id]) return 'Thinking…';
  return '';
}

function SubagentRow({ node, status, timing, activeTask, onSelectItem }) {
  const { item, children } = node;
  const label = item.title || item.name || item.task || 'Subagent';
  const count = children?.length ?? 0;

  return (
    <li>
      <button
        type="button"
        className="chat-inspector-subagent"
        data-status={status}
        data-testid={`chat-inspector-subagent-${item.id}`}
        onClick={() => onSelectItem?.(item.id)}
      >
        <span className="chat-inspector-subagent-head">
          <span className="chat-inspector-subagent-name">{label}</span>
          <StatusIcon status={status} className="chat-subagent-status" />
        </span>
        {activeTask && <span className="chat-inspector-subagent-task">{activeTask}</span>}
        <span className="chat-inspector-subagent-meta">
          <span>
            {count} {count === 1 ? 'step' : 'steps'}
          </span>
          <LiveElapsed startedAt={timing.startedAt} endedAt={timing.endedAt} live={timing.active} />
        </span>
      </button>
    </li>
  );
}

function SessionOverview({
  view,
  activeAcp,
  cost,
  usage,
  copyState,
  onCopyResume,
  turns,
  subagentThoughtTails,
  sessionWorking,
  onSelectItem,
}) {
  const totals = turns.reduce(
    (acc, t) => ({
      tools: acc.tools + (t.toolCount ?? 0),
      failed: acc.failed + (t.failedToolCount ?? 0),
    }),
    { tools: 0, failed: 0 },
  );
  const plan = Array.isArray(view?.plan) ? view.plan : [];
  const subagents = collectSubagents(turns, subagentThoughtTails).map((node) => ({
    node,
    status: effectiveNodeStatus(node, subagentThoughtTails, sessionWorking),
    timing: branchTiming(node, subagentThoughtTails, sessionWorking),
  }));
  const runningSubagents = subagents.filter((s) => s.status === 'running');
  const finishedSubagents = subagents.filter((s) => s.status !== 'running');

  if (!view) {
    return (
      <div className="chat-inspector-body">
        <p className="chat-inspector-empty">
          Start a session to inspect tool calls, subagents, file locations, and execution plans.
        </p>
      </div>
    );
  }

  return (
    <div className="chat-inspector-body">
      {runningSubagents.length > 0 && (
        <section className="chat-inspector-section" data-testid="chat-inspector-running-subagents">
          <h4 className="chat-inspector-label">Running subagents ({runningSubagents.length})</h4>
          <ul className="chat-inspector-subagent-list">
            {runningSubagents.map(({ node, status, timing }) => (
              <SubagentRow
                key={node.item.id}
                node={node}
                status={status}
                timing={timing}
                activeTask={activeChildLabel(node, subagentThoughtTails, sessionWorking)}
                onSelectItem={onSelectItem}
              />
            ))}
          </ul>
        </section>
      )}

      <section className="chat-inspector-section">
        <h4 className="chat-inspector-label">Session</h4>
        <div className="chat-inspector-stats">
          <div className="chat-inspector-stat">
            <span className="chat-inspector-stat-label">Turns</span>
            <strong className="chat-inspector-stat-val">{turns.length}</strong>
          </div>
          <div className="chat-inspector-stat">
            <span className="chat-inspector-stat-label">Tools</span>
            <strong className="chat-inspector-stat-val">
              {totals.tools}
              {totals.failed > 0 && (
                <span className="chat-inspector-stat-err"> ({totals.failed} failed)</span>
              )}
            </strong>
          </div>
          <div className="chat-inspector-stat">
            <span className="chat-inspector-stat-label">Subagents</span>
            <strong className="chat-inspector-stat-val">
              {subagents.length}
              {runningSubagents.length > 0 && (
                <span className="chat-inspector-stat-live">
                  {' '}
                  ({runningSubagents.length} active)
                </span>
              )}
            </strong>
          </div>
          {(usage?.total > 0 || cost) && (
            <div className="chat-inspector-stat">
              <span className="chat-inspector-stat-label">
                {usage?.total > 0 ? 'Tokens' : 'Cost'}
              </span>
              <strong className="chat-inspector-stat-val">
                {usage?.total > 0 ? tokensLabel(usage) : cost}
                {usage?.total > 0 && cost ? ` · ${cost}` : ''}
              </strong>
            </div>
          )}
        </div>
        {(activeAcp?.label || activeAcp?.agent || activeAcp?.command) && (
          <dl className="chat-inspector-meta">
            {(activeAcp?.label || activeAcp?.agent) && (
              <>
                <dt>Agent</dt>
                <dd>{activeAcp.label || activeAcp.agent}</dd>
              </>
            )}
            {activeAcp?.command && (
              <>
                <dt>Command</dt>
                <dd>
                  <code>{activeAcp.command}</code>
                </dd>
              </>
            )}
          </dl>
        )}
      </section>

      {finishedSubagents.length > 0 && (
        <section className="chat-inspector-section" data-testid="chat-inspector-subagents">
          <h4 className="chat-inspector-label">Subagents ({finishedSubagents.length})</h4>
          <ul className="chat-inspector-subagent-list">
            {finishedSubagents.map(({ node, status, timing }) => (
              <SubagentRow
                key={node.item.id}
                node={node}
                status={status}
                timing={timing}
                onSelectItem={onSelectItem}
              />
            ))}
          </ul>
        </section>
      )}

      {plan.length > 0 && (
        <section className="chat-inspector-section" data-testid="chat-inspector-plan">
          <h4 className="chat-inspector-label">Plan</h4>
          <ChatPlanList entries={plan} />
        </section>
      )}

      {view.goTo?.command && (
        <section className="chat-inspector-section">
          <div className="chat-inspector-section-head">
            <h4 className="chat-inspector-label">CLI Resume</h4>
            <Button
              className="subtle chat-inspector-copy chat-inspector-copy-icon"
              aria-label={copyState || 'Copy resume command'}
              onClick={onCopyResume}
            >
              {copyState === 'Copied' ? (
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
              ) : (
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
              )}
              <span className="sr-only">{copyState || 'Copy resume'}</span>
            </Button>
          </div>
          <code className="chat-inspector-cmd">{view.goTo.command}</code>
        </section>
      )}
    </div>
  );
}

export function ChatInspector({
  open,
  view,
  activeAcp,
  cost,
  usage,
  copyState,
  onCopyResume,
  selectedNode,
  ancestors = [],
  onSelectItem,
  onClearSelection,
  onJumpToItem,
  turns,
  sessionWorking = true,
  onClose,
}) {
  const selectedItem = selectedNode?.item ?? null;
  const subagentThoughtTails = view?.subagentThoughtTails;
  const showSubagentDetail = selectedNode && isSubagentNode(selectedNode, subagentThoughtTails);
  const heading = showSubagentDetail
    ? 'Subagent details'
    : selectedItem?.kind === 'tool'
      ? 'Tool details'
      : 'Session overview';

  return (
    <aside
      className="chat-inspector"
      aria-label="Session inspector"
      data-testid="chat-inspector"
      data-open={open ? 'true' : undefined}
      hidden={!open}
    >
      <header className="chat-inspector-head">
        <h3 className="chat-inspector-heading">{heading}</h3>
        <div className="chat-inspector-head-actions">
          {selectedItem && (
            <Button className="subtle chat-inspector-btn" onClick={onClearSelection}>
              Overview
            </Button>
          )}
          <Button
            className="subtle chat-inspector-btn"
            aria-label="Hide inspector"
            onClick={onClose}
          >
            Hide
          </Button>
        </div>
      </header>
      {selectedItem && (
        <nav className="chat-inspector-crumbs" aria-label="Inspector breadcrumb">
          <button type="button" className="chat-inspector-crumb" onClick={onClearSelection}>
            Overview
          </button>
          {ancestors.map((crumb) => (
            <span key={crumb.id} className="chat-inspector-crumb-pair">
              <span className="chat-inspector-crumb-sep" aria-hidden="true">
                /
              </span>
              <button
                type="button"
                className="chat-inspector-crumb"
                onClick={() => onSelectItem?.(crumb.id)}
              >
                {crumb.label}
              </button>
            </span>
          ))}
          <span className="chat-inspector-crumb-pair">
            <span className="chat-inspector-crumb-sep" aria-hidden="true">
              /
            </span>
            <span className="chat-inspector-crumb-current">
              {selectedItem.title || selectedItem.name || selectedItem.id}
            </span>
          </span>
        </nav>
      )}
      {showSubagentDetail ? (
        <SubagentDetail
          node={selectedNode}
          subagentThoughtTails={subagentThoughtTails}
          sessionWorking={sessionWorking}
          onSelectItem={onSelectItem}
          onJumpToItem={onJumpToItem}
        />
      ) : selectedItem?.kind === 'tool' ? (
        <ToolDetail
          node={selectedNode}
          subagentThoughtTails={subagentThoughtTails}
          sessionWorking={sessionWorking}
          onJumpToItem={onJumpToItem}
        />
      ) : (
        <SessionOverview
          view={view}
          activeAcp={activeAcp}
          cost={cost}
          usage={usage}
          copyState={copyState}
          onCopyResume={onCopyResume}
          turns={turns}
          subagentThoughtTails={subagentThoughtTails}
          sessionWorking={sessionWorking}
          onSelectItem={onSelectItem}
        />
      )}
    </aside>
  );
}
