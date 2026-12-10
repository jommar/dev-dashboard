import { Button } from './Primitives.jsx';
import {
  branchTiming,
  CloseIcon,
  effectiveNodeStatus,
  LiveElapsed,
  StatusIcon,
  SubagentContent,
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

  const { item, children = [] } = activeNode;
  const status = effectiveNodeStatus(activeNode, subagentThoughtTails, sessionWorking);
  const timing = branchTiming(activeNode, subagentThoughtTails, sessionWorking);
  const title = item.title || item.name || item.toolName || 'Subagent';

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
          <StatusIcon status={status} className="chat-subagent-status" />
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
        <Button
          className="subtle chat-icon-btn"
          data-testid="chat-subagent-dialog-close"
          onClick={onClose}
        >
          <CloseIcon />
          <span className="sr-only">Close</span>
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
        <SubagentContent
          node={activeNode}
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
          showEmptyHint
          testIdPrefix="chat-subagent-dialog"
        />
      </div>
    </dialog>
  );
}
