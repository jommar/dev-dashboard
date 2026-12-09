import { memo, useMemo, useState } from 'react';
import { Button } from './Primitives.jsx';
import { LiveElapsed } from './ChatTranscript.jsx';
import { BOT_STATE_WORDS } from '../../ui/bot-bar.js';
import { chatHref } from '../../ui/chat-stream.js';
import { timeAgo } from '../../ui/dom.js';

function matchesFilter(chat, needle) {
  if (!needle) return true;
  const fields = [chat.title, chat.acp?.label, chat.acp?.agent, chat.id];
  return fields.some((value) => typeof value === 'string' && value.toLowerCase().includes(needle));
}

const SessionItem = memo(function SessionItem({ chat, current }) {
  const running = chat.state === 'working';
  const pendingCount = Number.isFinite(chat.pendingPermissions) ? chat.pendingPermissions : 0;
  const startedAt = chat.runningSince ?? chat.startedAt ?? chat.updatedAt ?? chat.lastActiveAt;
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
        <span className="chat-list-title-row">
          <span className="chat-list-dot" data-state={chat.state} aria-hidden="true" />
          <span className="chat-list-title">{chat.title}</span>
        </span>
        {(running || pendingCount > 0) && (
          <span className="chat-list-badges">
            {running && (
              <span className="chat-session-running" data-testid="chat-session-running">
                <span className="chat-session-dot" aria-hidden="true" />
                Running
              </span>
            )}
            {running && startedAt && (
              <LiveElapsed
                className="chat-session-elapsed"
                testId="chat-session-elapsed"
                startedAt={startedAt}
                live
              />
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
});

const RAIL_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'tickets', label: 'Tickets' },
  { id: 'standalone', label: 'Chats' },
];

export function ChatSessionsRail({ chats, session }) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('all');

  const { groups, counts } = useMemo(() => {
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
    active.sort((a, b) => {
      const pa = Number.isFinite(a.pendingPermissions) ? a.pendingPermissions : 0;
      const pb = Number.isFinite(b.pendingPermissions) ? b.pendingPermissions : 0;
      if (pa > 0 && pb === 0) return -1;
      if (pb > 0 && pa === 0) return 1;
      return (Date.parse(b.lastActiveAt) || 0) - (Date.parse(a.lastActiveAt) || 0);
    });
    const allGroups = [
      { id: 'active', label: 'Active', items: active },
      { id: 'tickets', label: 'Tickets', items: tickets },
      { id: 'standalone', label: 'Standalone', items: standalone },
    ];
    return {
      counts: {
        all: active.length + tickets.length + standalone.length,
        active: active.length,
        tickets: tickets.length,
        standalone: standalone.length,
      },
      groups: allGroups.filter(
        (group) => group.items.length > 0 && (scope === 'all' || scope === group.id),
      ),
    };
  }, [chats, query, scope]);

  const showFilterTabs =
    [counts.active > 0, counts.tickets > 0, counts.standalone > 0].filter(Boolean).length > 1;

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
        {showFilterTabs && (
          <div className="chat-rail-tabs" role="tablist" aria-label="Session categories">
            {RAIL_FILTERS.map((tab) => {
              if (tab.id !== 'all' && counts[tab.id] === 0 && scope !== tab.id) return null;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={scope === tab.id}
                  className="chat-rail-tab"
                  data-active={scope === tab.id ? 'true' : undefined}
                  onClick={() => setScope(tab.id)}
                >
                  {tab.label}
                  {tab.id !== 'all' && (
                    <span className="chat-rail-tab-count">{counts[tab.id]}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="chat-rail-groups">
        {groups.length === 0 && (query.trim() || scope !== 'all') ? (
          <p className="chat-rail-empty">No matching sessions.</p>
        ) : (
          groups.map((group) => (
            <details key={group.id} className="chat-rail-group" open aria-label={group.label}>
              <summary className="chat-rail-heading">
                <span>{group.label}</span>
                <span className="chat-rail-count">{group.items.length}</span>
              </summary>
              <ul>
                {group.items.map((chat) => (
                  <SessionItem key={chat.id} chat={chat} current={chat.id === session} />
                ))}
              </ul>
            </details>
          ))
        )}
      </div>
    </nav>
  );
}
