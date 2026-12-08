// ChatTranscript.jsx — the conversation of the Chat screen: messages, collapsible tool chips,
// inline collapsible subagent trees, and the reply being written. A message and a chip are memoized
// on their item, and the reducer keeps every item it did not change, so a streamed delta
// re-renders only the live tail. The assistant's text is Markdown (MarkdownView, with a Copy button
// on each code block); the user's is plain text.
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MarkdownView } from './MarkdownView.jsx';
import { Button } from './Primitives.jsx';
import { useHarness } from '../lib/harness-context.js';
import { buildChatTree, elapsedLabel } from '../../ui/chat-stream.js';
import { copyText } from '../../ui/dom.js';

// How long "Copied" shows on a copy button.
const COPIED_MS = 2000;
// How close to the end the reader must be for the log to keep following new output.
const FOLLOW_SLACK_PX = 24;
// How often a running subagent's time is redrawn.
const ELAPSED_TICK_MS = 1000;

// `label` is the visible word; `name` is the longer accessible name that starts with it, left off while
// the word says "Copied" or "Copy failed" so a screen reader hears the outcome.
function CopyButton({ text, label, name, testId }) {
  const [outcome, setOutcome] = useState(null);
  useEffect(() => {
    if (!outcome) return undefined;
    const timer = setTimeout(() => setOutcome(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [outcome]);
  return (
    <Button
      className="subtle chat-copy"
      data-testid={testId}
      aria-label={outcome ? undefined : name}
      onClick={async () => setOutcome((await copyText(text)) ? 'Copied' : 'Copy failed')}
    >
      {outcome ?? label}
    </Button>
  );
}

// The text of a fenced block, from the Markdown tree: react-markdown ends it with a newline.
const codeText = (node) =>
  (node?.children ?? [])
    .flatMap((code) => code.children ?? [])
    .map(({ value }) => value ?? '')
    .join('')
    .replace(/\n$/, '');

function CodeBlock({ node, children }) {
  return (
    <div className="chat-code">
      <CopyButton text={codeText(node)} label="Copy code" />
      <pre>{children}</pre>
    </div>
  );
}
const MARKDOWN_COMPONENTS = { pre: CodeBlock };

const ChatMessage = memo(function ChatMessage({ item }) {
  const { name } = useHarness();
  const mine = item.kind === 'user';
  return (
    <article className="chat-message" data-kind={item.kind} data-testid={`chat-message-${item.id}`}>
      <header className="chat-message-head">
        <span className="chat-who">{mine ? 'You' : name}</span>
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

// A tool call is closed by default: its name and status in the summary, its input and result inside.
// The status is a word, never colour alone.
const ChatToolChip = memo(function ChatToolChip({ item }) {
  const status = !item.result ? 'running' : item.result.isError ? 'failed' : 'done';
  const subtitle = item.title && item.title !== item.name ? item.title : '';
  return (
    <details className="chat-tool" data-status={status} data-testid={`chat-tool-${item.id}`}>
      <summary>
        <span className="chat-tool-name">{item.name}</span>
        {subtitle && <span className="chat-tool-subtitle">{subtitle}</span>}
        <span className="chat-tool-status">{status}</span>
      </summary>
      <div className="chat-tool-body">
        <span className="chat-tool-label">Input</span>
        <pre>{item.input}</pre>
        {item.result && (
          <>
            <span className="chat-tool-label">{item.result.isError ? 'Error' : 'Result'}</span>
            <pre>{item.result.text}</pre>
          </>
        )}
        {item.truncated && <p className="chat-tool-cut">Shortened for display.</p>}
      </div>
    </details>
  );
});

function ChatTail({ text, parentId }) {
  const { name } = useHarness();
  return (
    <div
      className="chat-message"
      data-kind="assistant"
      data-subagent={parentId ? 'true' : undefined}
    >
      <span className="chat-who">{parentId ? 'Subagent' : name}</span>
      <p className="chat-plain" data-testid={parentId ? `chat-tail-${parentId}` : 'chat-tail'}>
        {text}
      </p>
    </div>
  );
}

// How long a subagent has run: a fixed time once `endedAt` is known, otherwise counting up every second
// (only this span re-renders). Nothing when the item has no start time (older history).
function SubagentElapsed({ startedAt, endedAt }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt || endedAt) return undefined;
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, [startedAt, endedAt]);
  const label = startedAt ? elapsedLabel(startedAt, endedAt, now) : '';
  if (!label) return null;
  return (
    <span className="chat-subagent-elapsed" data-testid="chat-subagent-elapsed">
      {label}
    </span>
  );
}

function SubagentBranch({ node, label, task, status }) {
  // Starts collapsed so a long subagent does not bury the conversation; the summary keeps its step
  // count, time and status in view, and the user's toggle survives streaming updates.
  const [expanded, setExpanded] = useState(false);
  const count = node.children.length;
  const countLabel =
    count > 0
      ? `${count} ${count === 1 ? 'step' : 'steps'}${node.tail ? ' · live' : ''}`
      : 'streaming';

  return (
    <details
      className="chat-subagent-tree"
      data-testid={`chat-subagent-tree-${node.item.id}`}
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="chat-subagent-summary">
        <span className="chat-subagent-label">{label}</span>
        {task && <span className="chat-subagent-task">{task}</span>}
        <span className="chat-subagent-count">{countLabel}</span>
        <SubagentElapsed startedAt={node.item.startedAt} endedAt={node.item.endedAt} />
        <span className="chat-subagent-status" data-status={status}>
          {status}
        </span>
      </summary>
      <div className="chat-subagent-children">
        {node.children.map((child) => (
          <TranscriptNode key={child.item.id} node={child} />
        ))}
        {node.tail && <ChatTail text={node.tail} parentId={node.item.id} />}
      </div>
    </details>
  );
}

function TranscriptNode({ node }) {
  const { item, children, tail } = node;
  if (item.kind === 'subagent') {
    const status = item.status || (tail ? 'running' : 'done');
    return (
      <SubagentBranch
        node={node}
        label={item.name || 'Subagent'}
        task={item.task && item.task !== item.id ? item.task : ''}
        status={status}
      />
    );
  }
  if (item.kind === 'tool') {
    if (children.length === 0 && !tail) {
      return <ChatToolChip item={item} />;
    }
    const status = !item.result ? 'running' : item.result.isError ? 'failed' : 'done';
    return (
      <div className="chat-tree-node" data-testid={`chat-tree-node-${item.id}`}>
        <ChatToolChip item={item} />
        <SubagentBranch node={node} label="Subagent" task="" status={status} />
      </div>
    );
  }
  return <ChatMessage item={item} />;
}

// The scrolling log. It follows new output only while the reader is at the bottom, so scrolling up
// to read is never undone, except when a message of the reader's own arrives. It is announced by the screen's one status line, not as it streams
// (`aria-live="off"`), and it takes focus so the keyboard can scroll it.
export function ChatLog({ items, tail, subagentTails = {} }) {
  const log = useRef(null);
  const following = useRef(true);
  const lastSent = useRef(null);
  const tree = useMemo(() => buildChatTree(items, subagentTails), [items, subagentTails]);
  useLayoutEffect(() => {
    // Sending a message is asking to see the answer, wherever the reader had scrolled to.
    const sent = items.findLast(({ kind }) => kind === 'user')?.id;
    if (sent !== lastSent.current) following.current = true;
    lastSent.current = sent;
    if (following.current) log.current.scrollTop = log.current.scrollHeight;
  }, [items, tail, subagentTails]);
  return (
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
        following.current = scrollHeight - scrollTop - clientHeight <= FOLLOW_SLACK_PX;
      }}
    >
      {tree.map((node) => (
        <TranscriptNode key={node.item.id} node={node} />
      ))}
      {tail && <ChatTail text={tail} />}
    </div>
  );
}
