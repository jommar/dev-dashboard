import { useEffect, useMemo, useState } from 'react';
import { Button } from './Primitives.jsx';
import { BOT_STATE_WORDS } from '../../ui/bot-bar.js';
import { chatHref, elapsedLabel } from '../../ui/chat-stream.js';
import { timeAgo } from '../../ui/dom.js';

const ELAPSED_TICK_MS = 1000;

function matchesFilter(chat, needle) {
  if (!needle) return true;
  const fields = [chat.title, chat.acp?.label, chat.acp?.agent, chat.id];
  return fields.some((value) => typeof value === 'string' && value.toLowerCase().includes(needle));
}

function SessionItem({ chat, current, now }) {
  const running = chat.state === 'working';
  const pendingCount = Number.isFinite(chat.pendingPermissions) ? chat.pendingPermissions : 0;
  const startedAt = chat.runningSince ?? chat.startedAt ?? chat.updatedAt ?? chat.lastActiveAt;
  const elapsed = running && startedAt ? elapsedLabel(startedAt, null, now) : '';
  const metaParts = [BOT_STATE_WORDS[chat.state], timeAgo(chat.lastActiveAt), chat.acp?.label];

  return (
    <li>
      <a
        className="chat-list-item"
        href={chatHref(chat.id)}
        data-testid={`chat-list-item-${chat.id}`}
        data-state={chat.state}
        data-pending-permissions={pendingCount > 0 ? String(pendingCount) : undefined}
        aria-current={current ? 'page' : undefined}
      >
        <span className="chat-list-title">{chat.title}</span>
        {(running || pendingCount > 0) && (
          <span className="chat-list-badges">
            {running && (
              <span className="chat-session-running" data-testid="chat-session-running">
                <span className="chat-session-dot" aria-hidden="true" />
                Running
              </span>
            )}
            {elapsed && (
              <span className="chat-session-elapsed" data-testid="chat-session-elapsed">
                {elapsed}
              </span>
            )}
            {pendingCount > 0 && (
              <span
                className="chat-session-permission"
                data-testid={`chat-session-permission-${chat.id}`}
              >
                {pendingCount === 1 ? 'Approval needed' : `${pendingCount} approvals`}
              </span>
            )}
          </span>
        )}
        <span className="chat-list-meta">{metaParts.filter(Boolean).join(' · ')}</span>
      </a>
    </li>
  );
}

export function ChatSessionsRail({ chats, session }) {
  const [query, setQuery] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const hasRunning = useMemo(() => chats.some((chat) => chat.state === 'working'), [chats]);

  useEffect(() => {
    if (!hasRunning) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, [hasRunning]);

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const active = [];
    const tickets = [];
    const standalone = [];
    for (const chat of chats) {
      if (!matchesFilter(chat, needle)) continue;
      const pending = Number.isFinite(chat.pendingPermissions) ? chat.pendingPermissions : 0;
      if (chat.state === 'working' || pending > 0) {
        active.push(chat);
      } else if (chat.isTicket) {
        tickets.push(chat);
      } else {
        standalone.push(chat);
      }
    }
    return [
      { id: 'active', label: 'Active', items: active },
      { id: 'tickets', label: 'Tickets', items: tickets },
      { id: 'standalone', label: 'Standalone', items: standalone },
    ].filter((group) => group.items.length > 0);
  }, [chats, query]);

  return (
    <nav className="chat-list" aria-label="Chats" data-testid="chat-list">
      <div className="chat-rail-top">
        <Button
          href="#/chat"
          className="chat-new"
          data-testid="chat-new"
          aria-current={session ? undefined : 'page'}
        >
          New chat
        </Button>
        <input
          type="search"
          className="chat-session-filter"
          data-testid="chat-session-filter"
          aria-label="Filter sessions"
          placeholder="Filter sessions…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="chat-rail-groups">
        {groups.length === 0 && query.trim() ? (
          <p className="chat-rail-empty">No matching sessions.</p>
        ) : (
          groups.map((group) => (
            <section key={group.id} className="chat-rail-group" aria-label={group.label}>
              <h3 className="chat-rail-heading">
                <span>{group.label}</span>
                <span className="chat-rail-count">{group.items.length}</span>
              </h3>
              <ul>
                {group.items.map((chat) => (
                  <SessionItem key={chat.id} chat={chat} current={chat.id === session} now={now} />
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
    </nav>
  );
}
