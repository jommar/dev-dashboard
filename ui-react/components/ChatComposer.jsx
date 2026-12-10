import { useLayoutEffect } from 'react';
import { Button } from './Primitives.jsx';
import { formatLocation, LiveElapsed } from './ChatTranscript.jsx';
import { say } from '../../ui/harness.js';

function permissionOptionClass(kind) {
  if (kind === 'allow_once') return 'primary';
  if (kind === 'allow_always') return 'chat-permission-always';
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
  activeCommandHint,
  activeIndex,
  activeOptionId,
  menuId,
  menuRef,
  fieldRef,
  fieldId,
  reasonId,
  onKeyDown,
  onSelectCommand,
  onOpenSlashMenu,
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
  useLayoutEffect(() => {
    const el = fieldRef?.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text, fieldRef]);

  return (
    <div className="chat-composer-dock">
      {pendingPermissions.length > 0 && (
        <div className="chat-permissions" data-testid="chat-permissions">
          {pendingPermissions.length > 1 && (
            <div className="chat-permissions-banner">
              {pendingPermissions.length} approvals pending
            </div>
          )}
          {pendingPermissions.map((perm, idx) => {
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
                  <span className="chat-permission-badge">
                    {pendingPermissions.length > 1
                      ? `Permission ${idx + 1}/${pendingPermissions.length}`
                      : 'Permission requested'}
                  </span>
                  {tool?.parentId && <span className="chat-permission-subagent">Subagent</span>}
                  <strong className="chat-permission-title">{title}</strong>
                  {showSubName && <span className="chat-permission-tool">{tool.name}</span>}
                  {tool?.kind && <span className="chat-permission-kind">{tool.kind}</span>}
                  {perm.createdAt && (
                    <LiveElapsed
                      className="chat-permission-elapsed"
                      startedAt={perm.createdAt}
                      live
                    />
                  )}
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
                      title={
                        opt.kind === 'allow_always'
                          ? 'Grants this permission for the rest of the session'
                          : undefined
                      }
                      data-testid={`chat-permission-${perm.requestId}-option-${opt.optionId}`}
                      onClick={() => onSubmitPermission(perm.requestId, { optionId: opt.optionId })}
                    >
                      {opt.name || opt.optionId}
                    </Button>
                  ))}
                  <Button
                    className="subtle"
                    disabled={busy}
                    title="Dismiss this request without granting or permanently rejecting"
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
        <div className="chat-field" data-live={live ? 'true' : undefined}>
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
          {activeCommandHint && !menuOpen && (
            <div className="chat-slash-active-hint" data-testid="chat-slash-active-hint">
              <span className="chat-slash-name">/{activeCommandHint.name}</span>
              {activeCommandHint.inputHint && (
                <span className="chat-slash-hint">{activeCommandHint.inputHint}</span>
              )}
              {activeCommandHint.description && (
                <span className="chat-slash-desc">{activeCommandHint.description}</span>
              )}
            </div>
          )}
          <textarea
            id={fieldId}
            ref={fieldRef}
            rows={2}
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
              {commands.length > 0 && !blocked && onOpenSlashMenu && (
                <button
                  type="button"
                  tabIndex={-1}
                  className="btn subtle chat-slash-trigger"
                  aria-label="Insert slash command"
                  onClick={onOpenSlashMenu}
                >
                  /
                </button>
              )}
              {live ? (
                <span className="chat-steering-badge" data-testid="chat-steering-indicator">
                  Mid-turn steering active
                </span>
              ) : (
                <span className="chat-composer-hint">Enter to send · Shift+Enter newline</span>
              )}
            </span>
            <div className="chat-composer-actions">
              <Button type="submit" className="primary" data-testid="chat-send" disabled={!canSend}>
                <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                  <path
                    d="M8 12.5V3.5m0 0L4 7.5m4-4l4 4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <span className="sr-only">Send</span>
              </Button>
              {live && (
                <Button
                  className="chat-icon-btn chat-stop-btn"
                  data-testid="chat-stop"
                  disabled={stopping}
                  onClick={onStop}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" />
                  </svg>
                  <span className="sr-only">Stop</span>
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
