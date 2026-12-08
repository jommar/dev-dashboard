import { useCallback, useEffect, useReducer, useState } from 'react';
import { openChatStream, respondChatPermission, sendChat, stopChat } from '../lib/api.js';
import { chatReducer, createChatStream } from '../../ui/chat-stream.js';

const isBrowserOnline = () =>
  typeof navigator === 'undefined' ? true : navigator.onLine !== false;

// One chat's live view: `{ view, error, connectionState, online, send, stop, refresh,
// respondPermission }`.
// The stream is open only while `active` and a `session` is given, so leaving the Chat screen lets
// go of it. `view` is null until the server's hello (see chatReducer in ui/chat-stream.js); the
// caller keys the component holding this hook by session, so another chat never starts from this
// one's view. Deltas and thoughts arrive in bursts, so they are gathered per `parentId` (or `''`
// for top-level) and applied once per animation frame; any other event applies at once, after the
// chunks before it. `error` is a sentence while the stream is down, cleared by the next hello.
// `connectionState` tracks live stream health (`'healthy' | 'reconnecting' | 'offline'`). `send`,
// `stop`, and `respondPermission` resolve with the API result; `refresh` opens the stream again,
// which starts over with a hello.
export function useChatSession({ active, session }) {
  const [view, dispatch] = useReducer(chatReducer, null);
  const [error, setError] = useState('');
  const [streamState, setStreamState] = useState('healthy');
  const [online, setOnline] = useState(isBrowserOnline);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (!active || !session) return undefined;
    let disposed = false;
    const waitingDeltas = new Map();
    const waitingThoughts = new Map();
    let frame = 0;
    const flush = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (waitingThoughts.size) {
        for (const [parentId, text] of waitingThoughts) {
          if (!text) continue;
          dispatch({ type: 'thought', data: parentId ? { text, parentId } : { text } });
        }
        waitingThoughts.clear();
      }
      if (waitingDeltas.size) {
        for (const [parentId, text] of waitingDeltas) {
          if (!text) continue;
          dispatch({ type: 'delta', data: parentId ? { text, parentId } : { text } });
        }
        waitingDeltas.clear();
      }
    };
    const stream = createChatStream({
      open: () => {
        const source = openChatStream(session);
        source.addEventListener('open', () => {
          if (!disposed) setStreamState('healthy');
        });
        source.addEventListener('error', () => {
          if (disposed) return;
          const closed = source.readyState === EventSource.CLOSED;
          setError(
            closed
              ? 'The chat stream could not be opened. Too many chats may be open, or the session is gone.'
              : 'Reconnecting to the chat stream…',
          );
          setStreamState(closed ? 'offline' : 'reconnecting');
        });
        return source;
      },
    });
    stream.listen((event) => {
      setStreamState('healthy');
      if (event.type === 'delta' || event.type === 'thought') {
        const text = typeof event.data?.text === 'string' ? event.data.text : '';
        if (!text) return;
        const bucket = event.type === 'thought' ? waitingThoughts : waitingDeltas;
        const key = event.data?.parentId || '';
        bucket.set(key, (bucket.get(key) ?? '') + text);
        frame ||= requestAnimationFrame(flush);
        return;
      }
      flush();
      if (event.type === 'hello') setError('');
      dispatch(event);
    });
    return () => {
      disposed = true;
      stream.close();
      cancelAnimationFrame(frame);
    };
  }, [active, session, attempt]);

  const send = useCallback(
    (message, options) => sendChat(message, session ?? undefined, options),
    [session],
  );
  const stop = useCallback(() => stopChat(session), [session]);
  const respondPermission = useCallback(
    ({ requestId, optionId, outcome }) =>
      respondChatPermission({ session, requestId, optionId, outcome }),
    [session],
  );
  const refresh = useCallback(() => {
    setStreamState((prev) => (prev === 'offline' ? 'reconnecting' : prev));
    setAttempt((count) => count + 1);
  }, []);
  const connectionState = !online ? 'offline' : active && session ? streamState : 'healthy';
  return { view, error, connectionState, online, send, stop, respondPermission, refresh };
}
