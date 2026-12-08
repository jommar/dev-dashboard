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

function SessionOverview({ view, activeAcp, cost, usage, copyState, onCopyResume, turns }) {
  const totals = turns.reduce(
    (acc, t) => ({
      tools: acc.tools + (t.toolCount ?? 0),
      subagents: acc.subagents + (t.subagentCount ?? 0),
      failed: acc.failed + (t.failedToolCount ?? 0),
    }),
    { tools: 0, subagents: 0, failed: 0 },
  );
  const plan = Array.isArray(view?.plan) ? view.plan : [];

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
          {totals.subagents > 0 && (
            <>
              <dt>Subagents</dt>
              <dd>{totals.subagents}</dd>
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
        />
      )}
    </aside>
  );
}
