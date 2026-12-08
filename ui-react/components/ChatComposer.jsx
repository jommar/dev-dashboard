import { Button } from './Primitives.jsx';
import { formatLocation } from './ChatTranscript.jsx';
import { say } from '../../ui/harness.js';

function permissionOptionClass(kind) {
  if (kind === 'allow_once') return 'primary';
  if (kind === 'reject_once' || kind === 'reject_always') return 'danger';
  return '';
}

export function ChatComposer({
  pendingPermissions,
  submittingPermissions,
  permissionErrors,
  onSubmitPermission,
  text,
  onTextChange,
  onSubmit,
  blocked,
  reason,
  problem,
  commands,
  menuOpen,
  filteredCommands,
  activeIndex,
  activeOptionId,
  menuId,
  menuRef,
  fieldRef,
  fieldId,
  reasonId,
  onKeyDown,
  onSelectCommand,
  canSend,
  live,
  stopping,
  onStop,
  retryable,
  onRetry,
  showRefresh,
  onRefresh,
  harness,
}) {
  return (
    <div className="chat-composer-dock">
      {pendingPermissions.length > 0 && (
        <div className="chat-permissions" data-testid="chat-permissions">
          {pendingPermissions.map((perm) => {
            const busy = submittingPermissions.has(perm.requestId);
            const tool = perm.toolCall;
            const title = tool?.title || tool?.name || 'Tool call';
            const showSubName = tool?.name && tool?.title && tool.title !== tool.name;
            const locations = Array.isArray(tool?.locations)
              ? tool.locations.map(formatLocation).filter(Boolean)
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
                    data-severity="error"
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
                      onClick={() => onSubmitPermission(perm.requestId, { optionId: opt.optionId })}
                    >
                      {opt.name || opt.optionId}
                    </Button>
                  ))}
                  <Button
                    className="subtle"
                    disabled={busy}
                    data-testid={`chat-permission-${perm.requestId}-cancel`}
                    onClick={() => onSubmitPermission(perm.requestId, { outcome: 'cancelled' })}
                  >
                    Cancel
                  </Button>
                </div>
              </section>
            );
          })}
        </div>
      )}

      <form className="chat-composer" onSubmit={onSubmit}>
        <label className="sr-only" htmlFor={fieldId}>
          Message
        </label>
        {reason && (
          <p id={reasonId} className="chat-disabled-reason" data-testid="chat-disabled-reason">
            {reason}
          </p>
        )}
        {problem && (
          <p
            className="chat-turn-note"
            data-severity="error"
            role="alert"
            data-testid="chat-send-error"
          >
            {problem}
          </p>
        )}
        <div className="chat-field">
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
                    onClick={() => onSelectCommand(cmd)}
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
            ref={fieldRef}
            rows={3}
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
            onChange={(event) => onTextChange(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className="chat-composer-bar">
            <span className="chat-composer-status">
              {live ? (
                <span className="chat-steering-badge" data-testid="chat-steering-indicator">
                  Mid-turn steering active
                </span>
              ) : (
                <span className="chat-composer-hint">
                  Enter to send{commands.length > 0 ? ' · / for commands' : ''}
                </span>
              )}
            </span>
            <div className="chat-composer-actions">
              <Button type="submit" className="primary" data-testid="chat-send" disabled={!canSend}>
                Send
              </Button>
              {live && (
                <Button data-testid="chat-stop" disabled={stopping} onClick={onStop}>
                  Stop
                </Button>
              )}
              {retryable && (
                <Button data-testid="chat-retry" disabled={blocked} onClick={onRetry}>
                  Retry
                </Button>
              )}
              {showRefresh && (
                <Button data-testid="chat-refresh" onClick={onRefresh}>
                  Refresh
                </Button>
              )}
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}
