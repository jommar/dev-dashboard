import { Button } from './Primitives.jsx';
import {
  branchTiming,
  ChatPlanList,
  CopyButton,
  effectiveNodeStatus,
  formatLocation,
  LiveElapsed,
} from './ChatTranscript.jsx';
import { tokensLabel } from '../../ui/format-tokens.js';

function ToolDetail({ node, subagentThoughtTails, sessionWorking }) {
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
          <span className="chat-subagent-status" data-status={status}>
            {status === 'running' && <span className="chat-subagent-dot" aria-hidden="true" />}
            {status === 'running' ? 'Working' : status}
          </span>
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
        </div>
        {item.title && item.title !== item.name && (
          <p className="chat-inspector-subtitle">{item.title}</p>
        )}
      </div>

      {locations.length > 0 && (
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
      )}

      {item.input && (
        <section className="chat-inspector-section">
          <h4 className="chat-inspector-label">Input</h4>
          <pre className="chat-inspector-pre">{item.input}</pre>
        </section>
      )}

      {item.result && (
        <section className="chat-inspector-section">
          <h4 className="chat-inspector-label">{item.result.isError ? 'Error' : 'Result'}</h4>
          <pre className="chat-inspector-pre">{item.result.text}</pre>
        </section>
      )}

      {item.truncated && <p className="chat-tool-cut">Shortened for display.</p>}
    </div>
  );
}

function SubagentDetail({ node, subagentThoughtTails, sessionWorking }) {
  const { item, children } = node;
  const status = effectiveNodeStatus(node, subagentThoughtTails, sessionWorking);
  const timing = branchTiming(node, subagentThoughtTails, sessionWorking);

  return (
    <div className="chat-inspector-body">
      <div className="chat-inspector-card">
        <div className="chat-inspector-title-row">
          <strong className="chat-inspector-name">{item.name || 'Subagent'}</strong>
          <span className="chat-subagent-status" data-status={status}>
            {status === 'running' && <span className="chat-subagent-dot" aria-hidden="true" />}
            {status === 'running' ? 'Working' : status}
          </span>
        </div>
        {item.task && item.task !== item.id && (
          <p className="chat-inspector-subtitle">{item.task}</p>
        )}
        <div className="chat-inspector-tags">
          <span className="chat-inspector-tag">
            {children.length} {children.length === 1 ? 'step' : 'steps'}
          </span>
          <LiveElapsed
            className="chat-inspector-tag"
            startedAt={timing.startedAt}
            endedAt={timing.endedAt}
            live={timing.active}
          />
        </div>
      </div>

      {children.length > 0 && (
        <section className="chat-inspector-section">
          <h4 className="chat-inspector-label">Steps</h4>
          <ul className="chat-inspector-steps">
            {children.map((child) => (
              <li key={child.item.id} className="chat-inspector-step">
                <span className="chat-inspector-step-kind">{child.item.kind}</span>
                <span className="chat-inspector-step-name">
                  {child.item.name ||
                    child.item.title ||
                    child.item.text?.slice(0, 60) ||
                    child.item.id}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function collectSubagents(turns) {
  const out = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      const { item, children } = node;
      if (item.kind === 'subagent' || (item.kind === 'tool' && children?.length > 0)) {
        out.push(node);
      }
      if (children?.length > 0) walk(children);
    }
  };
  for (const turn of turns || []) walk(turn.items);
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
          <span className="chat-subagent-status" data-status={status}>
            {status === 'running' && <span className="chat-subagent-dot" aria-hidden="true" />}
            {status === 'running' ? 'Working' : status}
          </span>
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
  const subagents = collectSubagents(turns).map((node) => ({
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
          Start a session to inspect tool calls, file locations, and execution plans.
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
          <dt>Turns</dt>
          <dd>{turns.length}</dd>
          <dt>Tools</dt>
          <dd>
            {totals.tools}
            {totals.failed > 0 ? ` (${totals.failed} failed)` : ''}
          </dd>
          {subagents.length > 0 && (
            <>
              <dt>Subagents</dt>
              <dd>
                {subagents.length}
                {runningSubagents.length > 0 ? ` (${runningSubagents.length} working)` : ''}
              </dd>
            </>
          )}
          {cost && (
            <>
              <dt>Cost</dt>
              <dd>{cost}</dd>
            </>
          )}
          {usage?.total > 0 && (
            <>
              <dt>Tokens</dt>
              <dd>{tokensLabel(usage)}</dd>
            </>
          )}
        </dl>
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
          <h4 className="chat-inspector-label">CLI Resume</h4>
          <code className="chat-inspector-cmd">{view.goTo.command}</code>
          <Button className="subtle chat-inspector-copy" onClick={onCopyResume}>
            {copyState || 'Copy resume'}
          </Button>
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
  onSelectItem,
  onClearSelection,
  turns,
  sessionWorking = true,
  onClose,
}) {
  const selectedItem = selectedNode?.item ?? null;
  const subagentThoughtTails = view?.subagentThoughtTails;
  const heading =
    selectedItem?.kind === 'tool'
      ? 'Tool details'
      : selectedItem?.kind === 'subagent'
        ? 'Subagent details'
        : 'Session overview';

  return (
    <aside
      className="chat-inspector"
      aria-label="Session inspector"
      data-testid="chat-inspector"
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
      {selectedItem?.kind === 'tool' ? (
        <ToolDetail
          node={selectedNode}
          subagentThoughtTails={subagentThoughtTails}
          sessionWorking={sessionWorking}
        />
      ) : selectedItem?.kind === 'subagent' ? (
        <SubagentDetail
          node={selectedNode}
          subagentThoughtTails={subagentThoughtTails}
          sessionWorking={sessionWorking}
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
