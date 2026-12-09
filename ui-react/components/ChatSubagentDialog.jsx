import { Button } from './Primitives.jsx';
import {
  branchTiming,
  effectiveNodeStatus,
  isBranchActive,
  LiveElapsed,
  TranscriptNode,
} from './ChatTranscript.jsx';
import { useBackdropClose, useModalDialog } from '../hooks/useModalDialog.js';

export function ChatSubagentDialog({
  subagents,
  selectedId,
  onSelectId,
  onClose,
  onInspect,
  subagentThoughtTails,
  sessionWorking,
  assistantLabel,
}) {
  const dialogRef = useModalDialog(onClose);
  const backdrop = useBackdropClose(dialogRef, onClose);
  const activeNode = subagents.find((node) => node.item.id === selectedId) ?? subagents[0] ?? null;

  if (!activeNode) return null;

  const { item, children = [], tail } = activeNode;
  const status = effectiveNodeStatus(activeNode, subagentThoughtTails, sessionWorking);
  const timing = branchTiming(activeNode, subagentThoughtTails, sessionWorking);
  const subThought = subagentThoughtTails?.[item.id] ?? '';
  const title = item.title || item.name || item.toolName || 'Subagent';

  const completed = [];
  const active = [];
  let failedCompleted = 0;
  for (const child of children) {
    if (isBranchActive(child, subagentThoughtTails, sessionWorking)) {
      active.push(child);
    } else {
      completed.push(child);
      if (effectiveNodeStatus(child, subagentThoughtTails, sessionWorking) === 'failed') {
        failedCompleted += 1;
      }
    }
  }

  const renderChild = (child) => (
    <TranscriptNode
      key={child.item.id}
      node={child}
      selectedId={null}
      onInspect={
        onInspect
          ? (id) => {
              onClose();
              onInspect(id);
            }
          : null
      }
      subagentThoughtTails={subagentThoughtTails}
      sessionWorking={sessionWorking}
      assistantLabel={assistantLabel}
    />
  );

  return (
    <dialog
      ref={dialogRef}
      className="chat-subagent-dialog"
      aria-label={`Subagent: ${title}`}
      data-testid="chat-subagent-dialog"
      {...backdrop}
    >
      <header className="chat-subagent-dialog-head">
        <div className="chat-subagent-dialog-title-wrap">
          <h3 className="chat-subagent-dialog-title">{title}</h3>
          <span className="chat-subagent-status" data-status={status}>
            {status === 'running' && <span className="chat-subagent-dot" aria-hidden="true" />}
            {status === 'running' ? 'Working' : status}
          </span>
          <span className="chat-subagent-count">
            {children.length} {children.length === 1 ? 'step' : 'steps'}
          </span>
          <LiveElapsed
            className="chat-subagent-elapsed"
            startedAt={timing.startedAt}
            endedAt={timing.endedAt}
            live={timing.active}
          />
        </div>
        <Button className="subtle" data-testid="chat-subagent-dialog-close" onClick={onClose}>
          Close
        </Button>
      </header>

      {subagents.length > 1 && (
        <div className="chat-subagent-dialog-tabs" role="tablist" aria-label="Subagents">
          {subagents.map((node) => {
            const nodeStatus = effectiveNodeStatus(node, subagentThoughtTails, sessionWorking);
            const nodeLabel = node.item.title || node.item.name || node.item.toolName || 'Subagent';
            const isSelected = node.item.id === activeNode.item.id;
            return (
              <button
                key={node.item.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className="chat-subagent-dialog-tab"
                data-active={isSelected ? 'true' : undefined}
                data-status={nodeStatus}
                data-testid={`chat-subagent-dialog-tab-${node.item.id}`}
                onClick={() => onSelectId(node.item.id)}
              >
                {nodeStatus === 'running' && (
                  <span className="chat-subagent-dot" aria-hidden="true" />
                )}
                <span className="chat-subagent-dialog-tab-label">{nodeLabel}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="chat-subagent-dialog-body">
        {completed.length > 0 && (
          <details
            className="chat-subagent-done"
            data-failed={failedCompleted > 0 ? 'true' : undefined}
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
        {subThought && (
          <details className="chat-thought" data-live="true" open>
            <summary className="chat-thought-summary">
              <span className="chat-thought-label">Thinking…</span>
            </summary>
            <p className="chat-thought-text">{subThought}</p>
          </details>
        )}
        {tail && (
          <div className="chat-message" data-kind="assistant" data-subagent="true">
            <span className="chat-who">Subagent</span>
            <p className="chat-plain">{tail}</p>
          </div>
        )}
        {children.length === 0 && !subThought && !tail && (
          <p className="chat-inspector-empty">Waiting for subagent steps…</p>
        )}
      </div>
    </dialog>
  );
}
