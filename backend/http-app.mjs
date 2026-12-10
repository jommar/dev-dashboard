import { hasBuiltUi, serveBuiltUi, serveUi } from './static.mjs';
import { parseLines } from './log-lines.mjs';
import { DEFAULT_TAIL_LINES } from './config.mjs';
import { fetchOpenPRs, PR_DISCOVERY_UNAVAILABLE, PR_DISCOVERY_INCOMPLETE } from './github.mjs';
import { fetchActiveSprintKeys, fetchMyTickets, fetchTicketMetadata } from './jira.mjs';
import { fetchUatPromoteCandidates } from './uat-promote.mjs';
import { SPRINT_ID, fetchSprintList, fetchSprintTickets } from './sprint-board.mjs';
import { enrichOpenPRs } from './review.mjs';
import { fetchPrDashboard } from './prs.mjs';
import { fetchTicketPrs } from './ticket-prs.mjs';
import { fetchReviewTickets } from './review-tickets.mjs';
import { fetchSpecReviews, fetchTicketSpecs, parseSpecReviewLimit } from './spec-reviews.mjs';
import { fetchHomeVelocity } from './home-velocity.mjs';
import { getOriginDiff } from './diff.mjs';
import { listWorktrees, matchWorktrees } from './checkouts.mjs';
import { isTicketKey } from './claude-ticket-state.mjs';
import { fetchRelease } from './releases.mjs';
import { fetchReleaseScripts } from './release-scripts.mjs';
import { parseReleaseQuery } from './release-model.mjs';
import { slackIntegration } from './slack.mjs';
import { parseSlackLink } from './slack-link.mjs';
import { withAttachedSessions } from './slack-model.mjs';
import { createSlackWatchStore, isSessionId } from './slack-watch-store.mjs';
import { buildSessions, defaultHarness, harnessMeta } from './harness/index.mjs';
import { createClaudeLauncher, failed } from './claude-launcher.mjs';
import { createClaudeChat } from './claude-chat.mjs';
import { createAcpClient, isAcpSessionId } from './acp-client.mjs';
import { createAcpWorkflow } from './acp-workflow.mjs';
import { createAcpDialog } from './acp-dialog.mjs';
import { createUsageReader } from './claude-usage.mjs';
import { createClaudeArtifacts } from './claude-artifacts.mjs';
import { PROMPT_NAMES, createPromptStore } from './claude-prompts.mjs';
import { createSlackWatcher } from './slack-watcher.mjs';
import { createBrowserDevtools } from './browser-devtools.mjs';
import { createBrowserScreencast } from './browser-screencast.mjs';
import { createDevtoolsStreams } from './devtools-stream.mjs';
import {
  upstreamHealth as defaultUpstreamHealth,
  upstreamOf,
  upstreamSentence,
} from './upstream.mjs';
import { defaultLog, logLine, scrubMessage } from './log.mjs';

const MAX_LINKS_PER_REQUEST = 50;
// The `Sec-Fetch-Site` values of a request that another site's page made. A client that sends none
// (curl, older browsers) is not one.
const CROSS_SITE = ['cross-site', 'same-site'];
const MAX_USAGE_SESSIONS = 8;
const MAX_RELEASE_SCRIPT_PRS = 200;
const REPO_NAME = /^[A-Za-z0-9_.-]+$/;

function isOrgRepo(repo, org) {
  if (typeof repo !== 'string' || typeof org !== 'string' || !org) return false;
  const parts = repo.split('/');
  if (parts.length !== 2) return false;
  const [owner, name] = parts;
  return (
    owner.toLowerCase() === org.toLowerCase() &&
    REPO_NAME.test(name) &&
    name !== '.' &&
    name !== '..'
  );
}

function parseReleaseScriptsBody(body, snapshot) {
  if (!body || !Array.isArray(body.prs) || body.prs.length > MAX_RELEASE_SCRIPT_PRS) {
    throw httpError('INVALID_RELEASE_SCRIPTS', 'Invalid release scripts request.', 400);
  }
  const org = snapshot?.github?.org;
  return body.prs.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      !isTicketKey(item.ticket) ||
      !isOrgRepo(item.repo, org) ||
      !Number.isSafeInteger(item.number) ||
      item.number < 1 ||
      (item.state !== undefined && item.state !== null && typeof item.state !== 'string') ||
      (item.updatedAt !== undefined &&
        item.updatedAt !== null &&
        typeof item.updatedAt !== 'string')
    ) {
      throw httpError('INVALID_RELEASE_SCRIPTS', 'Invalid release scripts request.', 400);
    }
    return {
      ticket: item.ticket,
      repo: item.repo,
      number: item.number,
      state: item.state ?? null,
      updatedAt: item.updatedAt ?? null,
    };
  });
}

function json(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes <= 65536) chunks.push(chunk);
  }
  if (bytes > 65536)
    throw Object.assign(new Error('Request too large.'), { code: 'BODY_TOO_LARGE', status: 413 });
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw Object.assign(new Error('Malformed JSON.'), { code: 'INVALID_JSON', status: 400 });
  }
}

// One query-string value of a request, or null when it is absent.
function queryParam(req, name) {
  return new URL(req.url, 'http://localhost').searchParams.get(name);
}

// Server-sent events on `res`, as a stream sink: `send(event, payload)` is false when the client is
// not keeping up. The headers go out with the first message, so a refused stream is still a JSON error.
function eventStreamSink(res) {
  return {
    send: (event, payload) => {
      if (!res.headersSent)
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
        });
      return res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    },
    end: () => res.end(),
  };
}

function httpError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

function parseLinkInput(input) {
  const parsed = parseSlackLink(input);
  if (parsed.reason) throw httpError('INVALID_LINK', 'Invalid Slack link.', 400);
  return parsed;
}

function requireSessionId(sessionId) {
  if (!isSessionId(sessionId)) throw httpError('INVALID_SESSION', 'Invalid session id.', 400);
}

function reviewSprint(sprint) {
  if (!sprint) return null;
  const { id, name, state, startDate, endDate } = sprint;
  return { id, name, state, startDate, endDate };
}

const VIEWER_REVIEWS = new Set(['approved', 'commented', 'none']);

function reviewPr(pr) {
  const { repo, number, title, url, owner, draft, updatedAt } = pr;
  const { complete, state, approvers, changesRequesters, reviewDecision, viewerReview } = pr.review;
  return {
    repo,
    number,
    title,
    url,
    owner,
    draft,
    updatedAt,
    review: {
      complete,
      state,
      approvers,
      changesRequesters,
      reviewDecision,
      viewerReview: VIEWER_REVIEWS.has(viewerReview) ? viewerReview : 'none',
    },
  };
}

function reviewQueueResponse(data) {
  const { available, complete, repos, reasons } = data.prCoverage;
  const safeReasons = reasons.filter((reason) =>
    [PR_DISCOVERY_UNAVAILABLE, PR_DISCOVERY_INCOMPLETE].includes(reason),
  );
  return {
    total: data.total,
    tickets: data.tickets.map((ticket) => {
      const { key, summary, assignee, status, statusCategory, priority, updated, created } = ticket;
      return {
        key,
        summary,
        assignee,
        status,
        statusCategory,
        priority,
        updated,
        created,
        sprint: reviewSprint(ticket.sprint),
        sprints: ticket.sprints.map(reviewSprint),
        prs: ticket.prs.map(reviewPr),
      };
    }),
    prCoverage: {
      available,
      complete,
      repos,
      reasons: complete
        ? []
        : safeReasons.length
          ? safeReasons
          : [available ? PR_DISCOVERY_INCOMPLETE : PR_DISCOVERY_UNAVAILABLE],
    },
    updatedAt: new Date().toISOString(),
  };
}

// The Spec review feed with the fields the lane reads, and nothing else the feed holds.
function specReviewResponse(data) {
  return {
    available: data.available,
    total: data.total,
    hasMore: data.hasMore,
    ...(!data.available && data.reason === 'search_limit' ? { reason: 'search_limit' } : {}),
    specs: data.specs.map(
      ({
        number,
        title,
        url,
        author,
        draft,
        keys,
        ageDays,
        reviewsByOthers,
        review,
        reviewRequested,
      }) => ({
        number,
        title,
        url,
        author,
        draft,
        keys,
        ageDays,
        reviewsByOthers,
        review,
        reviewRequested,
      }),
    ),
    updatedAt: data.updatedAt,
  };
}

// The routes whose failures never log a message: what was said in a chat or a Slack watch can end up in
// the text of the error that refused it.
const SILENT_MESSAGE_ROUTES = ['/api/claude/chat', '/api/slack/', '/api/claude/acp'];

// One `[http]` line for a server failure (status 500 or more). A 4xx is the caller's mistake and its
// message may quote the query or a header, so it logs nothing. Route is the pathname alone (never the
// query), and the message is its scrubbed first line, left out on the chat and Slack routes and on a
// SyntaxError (which quotes the text it failed to parse). A rate-limit cool-down answer is not logged
// again: the health record already says why. A request body, header or token never reaches the line.
function logFailure(log, req, error, status, code) {
  try {
    if (status < 500 || error?.coolDown === true) return;
    const route = new URL(req.url, 'http://localhost').pathname;
    const quiet =
      error?.name === 'SyntaxError' ||
      SILENT_MESSAGE_ROUTES.some((prefix) => route.startsWith(prefix));
    logLine(log, 'http', {
      method: req.method,
      route,
      status,
      code,
      name: typeof error?.name === 'string' ? error.name : undefined,
      errCode: typeof error?.code === 'string' ? error.code : undefined,
      message: quiet ? undefined : scrubMessage(error?.message),
    });
  } catch {
    // A line that cannot be built is not worth a failed reply.
  }
}

export function createHttpHandler({ settings, manager, integrations = {} }) {
  const slack = integrations.slack || slackIntegration;
  const slackWatchStore = integrations.slackWatchStore || createSlackWatchStore();
  const harness = integrations.harness || defaultHarness();
  const claudeSessions =
    integrations.claudeSessions || buildSessions(harness, { store: slackWatchStore });
  const claudePrompts = integrations.claudePrompts || createPromptStore();
  const claudeArtifacts = integrations.claudeArtifacts || createClaudeArtifacts();
  const browserDevtools = integrations.browserDevtools || createBrowserDevtools();
  const useAcpDefaults =
    !integrations.claudeLauncher && !integrations.claudeSessions && !integrations.harness;
  const acpClient = integrations.acpClient || (useAcpDefaults ? createAcpClient() : null);
  const acpWorkflow =
    integrations.acpWorkflow || (acpClient ? createAcpWorkflow({ acpClient }) : null);
  const acpDialog =
    integrations.acpDialog || createAcpDialog(acpClient ? { acpClient } : undefined);
  let claudeChatRef = null;
  const isChatHeld = (id) => claudeChatRef?.isHeld?.(id) ?? false;
  const claudeLauncher =
    integrations.claudeLauncher ||
    createClaudeLauncher({
      claudeSessions,
      harness,
      browsers: browserDevtools,
      acpWorkflow,
      isExternalHeld: isChatHeld,
    });
  const claudeChat =
    integrations.claudeChat ||
    createClaudeChat({
      claudeSessions,
      harness,
      acpClient,
      acpWorkflow,
      acpDialog,
      launchedName: (id) => claudeLauncher.launchedName?.(id) ?? null,
      onSessionTurnState: (sessionId, update) =>
        claudeLauncher.syncAcpSessionState?.(sessionId, update),
    });
  claudeChatRef = claudeChat;
  const claudeUsage = integrations.claudeUsage || createUsageReader({ harness });
  const upstreamHealth = integrations.upstreamHealth || defaultUpstreamHealth;
  const log = integrations.log || defaultLog;
  const browserScreencast =
    integrations.browserScreencast || createBrowserScreencast({ devtools: browserDevtools });
  const devtoolsStreams =
    integrations.devtoolsStreams || createDevtoolsStreams({ screencast: browserScreencast });
  const slackWatcher =
    integrations.slackWatcher ||
    createSlackWatcher({
      slack,
      store: slackWatchStore,
      settings,
      sessions: claudeSessions,
      acpWorkflow,
      isExternalHeld: isChatHeld,
      claudeHomeReadable: harness.homeReadable,
    });
  const api = {
    fetchOpenPRs,
    fetchMyTickets,
    fetchTicketMetadata,
    fetchActiveSprintKeys,
    fetchUatPromoteCandidates,
    enrichOpenPRs,
    getOriginDiff,
    listWorktrees,
    fetchRelease,
    fetchReleaseScripts,
    fetchTicketPrs,
    fetchReviewTickets,
    fetchSpecReviews,
    fetchTicketSpecs,
    fetchHomeVelocity,
    fetchSprintList,
    fetchSprintTickets,
    ...integrations,
  };
  const clients = new Set();
  const broadcast = () => {
    if (!settings.getSetupStatus().ready) {
      for (const res of clients)
        res.end('event: setup-required\ndata: {"code":"SETUP_REQUIRED"}\n\n');
      clients.clear();
      return;
    }
    const data = `data: ${JSON.stringify(manager.list())}\n\n`;
    for (const res of clients) res.write(data);
  };
  manager.onUpdate = broadcast;
  const unsubscribe = settings.subscribe?.(broadcast);
  settings.bindLifecycle?.({
    run: manager.withSettingsLock ? (operation) => manager.withSettingsLock(operation) : undefined,
    check: manager.checkSettings ? (local) => manager.checkSettings(local) : undefined,
    apply: manager.reconcileSettings
      ? (local) => manager.reconcileSettings(local)
      : (local) => manager.applySettings(local),
  });
  const requireWatchEnabled = () => {
    if (slackWatcher.isDisabled())
      throw httpError('WATCH_DISABLED', 'Slack watching needs the Claude home directory.', 409);
  };
  // The watch store's links, for annotating thread rows. A disabled watcher, or a store that cannot
  // be read, leaves every row unattached: the threads route never fails because of the watch list.
  const attachedLinks = () => {
    try {
      return slackWatcher.isDisabled() ? {} : slackWatchStore.snapshot().links;
    } catch {
      return {};
    }
  };
  const slackWatchRoutes = {
    'GET /api/slack/watch': () => slackWatcher.list(),
    'GET /api/slack/watch/sessions': () => claudeSessions.listSessions(),
    'POST /api/slack/watch/links': async (req) => {
      const { links } = await readJson(req);
      requireWatchEnabled();
      if (!Array.isArray(links) || links.length > MAX_LINKS_PER_REQUEST)
        throw httpError('INVALID_LINK', 'Send at most 50 links.', 400);
      const results = [];
      for (const input of links) {
        const parsed = parseSlackLink(input);
        results.push(
          parsed.reason
            ? { input, ok: false, reason: parsed.reason }
            : { input, ok: true, key: parsed.key, ...(await slackWatchStore.addLink(parsed)) },
        );
      }
      return { results };
    },
    'POST /api/slack/watch/remove': async (req) => {
      const { link } = await readJson(req);
      requireWatchEnabled();
      const { key } = parseLinkInput(link);
      return { ok: true, ...(await slackWatchStore.removeLink(key)) };
    },
    'POST /api/slack/watch/attach': async (req) => {
      const { link, sessionId } = await readJson(req);
      requireWatchEnabled();
      const parsed = parseLinkInput(link);
      requireSessionId(sessionId);
      await slackWatchStore.addLink(parsed);
      const { inbox } = await slackWatchStore.attach(parsed.key, sessionId);
      return { ok: true, key: parsed.key, inbox };
    },
    'POST /api/slack/watch/detach': async (req) => {
      const { link, sessionId } = await readJson(req);
      const { key } = parseLinkInput(link);
      requireSessionId(sessionId);
      await slackWatchStore.detach(key, sessionId);
      return { ok: true };
    },
    'PUT /api/slack/watch/settings': async (req) => {
      const { intervalSeconds, noticeTemplate } = await readJson(req);
      const stored = await settings.saveSlackWatch({ intervalSeconds, noticeTemplate });
      slackWatcher.refreshSchedule();
      return { ok: true, settings: stored };
    },
    'POST /api/slack/watch/pause': async () => ({ ok: true, state: await slackWatcher.pause() }),
    'POST /api/slack/watch/resume': async () => ({ ok: true, state: await slackWatcher.resume() }),
    'POST /api/slack/watch/check': async () => {
      requireWatchEnabled();
      const { state, checked } = await slackWatcher.checkNow();
      if (state === 'paused') throw httpError('WATCH_PAUSED', 'Slack watching is paused.', 409);
      return { ok: true, state, checked };
    },
  };
  // Integration health, from memory only: it makes no upstream call and needs no setup, so the
  // boards can say why they are empty even while Settings is incomplete.
  const healthRoutes = {
    'GET /api/health': () => ({
      generatedAt: new Date().toISOString(),
      integrations: upstreamHealth.snapshot(),
    }),
  };
  const claudeRoutes = {
    // The launcher's reply and, beside it, the standalone chats: one poll for the bar and the Chat screen.
    'GET /api/claude/tickets': async () => {
      const acpSessions = acpDialog.list?.() ?? [];
      return {
        ...(await claudeLauncher.list()),
        chats: await claudeChat.list(),
        ...(acpSessions.length > 0 && { acpSessions }),
      };
    },
    'POST /api/claude/launch': async (req) => {
      const { key, phase, pr, browserId, agent, command } = await readJson(req);
      return claudeLauncher.launch({
        key,
        phase,
        pr,
        browserId,
        ...(agent !== undefined && { agent }),
        ...(command !== undefined && { command }),
      });
    },
    'POST /api/claude/answers': async (req) => {
      const { key, answers, resend, agent, command } = await readJson(req);
      return claudeLauncher.answer({
        key,
        answers,
        resend,
        ...(agent !== undefined && { agent }),
        ...(command !== undefined && { command }),
      });
    },
    'POST /api/claude/approve': async (req) => {
      const { key, agent, command } = await readJson(req);
      return claudeLauncher.approve({
        key,
        ...(agent !== undefined && { agent }),
        ...(command !== undefined && { command }),
      });
    },
    'POST /api/claude/continue': async (req) => {
      const { key, agent, command } = await readJson(req);
      return claudeLauncher.continueSession({
        key,
        ...(agent !== undefined && { agent }),
        ...(command !== undefined && { command }),
      });
    },
    'POST /api/claude/rereview': async (req) => {
      const { key, agent, command } = await readJson(req);
      return claudeLauncher.rereview({
        key,
        ...(agent !== undefined && { agent }),
        ...(command !== undefined && { command }),
      });
    },
    // Token tallies for up to MAX_USAGE_SESSIONS sessions, read on request only: never part of the
    // tickets poll above, which stays stat-only. The reply holds numbers and model ids, no path.
    'GET /api/claude/usage': async (req) => {
      if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
        throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
      const ids = (queryParam(req, 'sessions') ?? '').split(',');
      if (ids.length > MAX_USAGE_SESSIONS)
        throw httpError('INVALID_SESSION', 'Too many sessions.', 400);
      for (const id of ids) {
        const knownAcp =
          isAcpSessionId(id) &&
          Boolean(
            acpWorkflow?.hasSession?.(id) ||
            acpDialog?.hasSession?.(id) ||
            claudeChat.hasAcpSession?.(id),
          );
        if (!isSessionId(id) && !knownAcp) {
          throw httpError('INVALID_SESSION', 'Invalid session id.', 400);
        }
      }
      // One reader call per request, so its byte budget is shared by all the ids.
      const filesById = {};
      for (const id of new Set(ids)) {
        filesById[id] = isSessionId(id) ? await claudeSessions.transcriptFiles(id) : [];
      }
      return { sessions: await claudeUsage.tallyMany(filesById) };
    },
    'GET /api/claude/prompts': () => ({ ok: true, prompts: claudePrompts.list() }),
    'GET /api/claude/prompt': (req) => {
      if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
        throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
      const browserId = queryParam(req, 'browserId');
      return claudeLauncher.renderPrompt({
        key: queryParam(req, 'key'),
        name: queryParam(req, 'name'),
        ...(browserId !== null && { browserId }),
      });
    },
    // The Markdown a ticket's sessions left: the list, and one file by name. Read-only.
    'GET /api/claude/artifacts': (req) => claudeArtifacts.list(queryParam(req, 'key')),
    'GET /api/claude/artifact': (req) =>
      claudeArtifacts.read(queryParam(req, 'key'), queryParam(req, 'name')),
    // The proof reports of a ticket (`~/pathwise/proofs/.proofs-out`), kept apart from the above.
    'GET /api/claude/proofs': (req) => claudeArtifacts.listProofs(queryParam(req, 'key')),
    'GET /api/claude/proof': (req) =>
      claudeArtifacts.readProof(queryParam(req, 'key'), queryParam(req, 'run')),
    // The chat module validates the body, so nothing is read or started for a bad one.
    'POST /api/claude/chat/send': async (req) => {
      const { message, session, agent, command, ticket } = await readJson(req);
      return claudeChat.send({
        message,
        session,
        ...(agent !== undefined && { agent }),
        ...(command !== undefined && { command }),
        ...(ticket !== undefined && { ticket }),
      });
    },
    'POST /api/claude/chat/stop': async (req) => {
      const { session } = await readJson(req);
      return claudeChat.stop({ session });
    },
    'POST /api/claude/chat/permission': async (req) => {
      const { session, requestId, optionId, outcome } = await readJson(req);
      return claudeChat.respondPermission({ session, requestId, optionId, outcome });
    },
    // Ends the process of a listed session the CLI still labels `working` (the Sessions drawer's Stop).
    'POST /api/claude/stop': async (req) => {
      const { session } = await readJson(req);
      return claudeChat.stopSession({ session });
    },
    'GET /api/claude/acp/agents': () => ({ ok: true, ...acpDialog.listAgents() }),
    'POST /api/claude/acp/prompt': async (req, res) => {
      const { key, prompt, agent, command, sessionId } = await readJson(req);
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort('disconnect');
      };
      res.on('close', onClose);
      try {
        return await acpDialog.prompt({
          key,
          prompt,
          agent,
          command,
          sessionId,
          signal: controller.signal,
        });
      } finally {
        res.off('close', onClose);
      }
    },
    'POST /api/claude/acp/cancel': async (req) => {
      const { key, sessionId } = await readJson(req);
      return acpDialog.cancel({ key, sessionId });
    },
  };
  // A prompt store call: its refusal of a bad text passes as it is, anything the disk does is a
  // failed Claude action.
  const promptCall = (operation) => {
    try {
      return { ok: true, prompt: operation() };
    } catch (error) {
      if (error.code === 'INVALID_PROMPT') throw error;
      throw failed('prompt_not_changed');
    }
  };
  // One route pair per known name, so nothing else in a path ever reaches the store.
  const promptRoutes = Object.fromEntries(
    PROMPT_NAMES.flatMap((name) => [
      [
        `PUT /api/claude/prompts/${name}`,
        async (req) => {
          const { text } = await readJson(req);
          return promptCall(() => claudePrompts.write(name, text));
        },
      ],
      [`DELETE /api/claude/prompts/${name}`, () => promptCall(() => claudePrompts.remove(name))],
    ]),
  );
  // The live view of every debug browser a dashboard tab watches, as ONE Server-Sent Events stream:
  // `hello` (the stream's id) first, then `frame`, `status`, `target` and `tabs` messages, each
  // tagged with the browser's `id`. Which browsers it carries is chosen by POST (subscribe,
  // unsubscribe). It is as sensitive as the signed-in sessions it shows, so another site's page may not
  // open one. A frame is dropped, never queued, while the client has not drained the last write.
  const openDevtoolsStream = (res) => {
    const handle = devtoolsStreams.open(eventStreamSink(res));
    res.on('drain', handle.drained);
    res.on('close', handle.close);
  };
  // The conversation of one Claude session: `hello` (the history and the turn in flight) first, then
  // `item`, `delta` and `state` messages. It carries what was said, so another site's page may not
  // open one. The module checks the session id and the stream cap before it sends anything.
  const openChatStream = async (res, session) => {
    let handle = null;
    let closed = false;
    res.on('drain', () => handle?.drained());
    res.on('close', () => {
      closed = true;
      handle?.close();
    });
    handle = await claudeChat.open({ session, sink: eventStreamSink(res) });
    // A client that went away while the history was read.
    if (closed) handle.close();
  };
  const guard = () => {
    if (!settings.getSetupStatus().ready)
      throw Object.assign(new Error('Complete Settings setup.'), {
        code: 'SETUP_REQUIRED',
        status: 409,
      });
  };
  const handler = async function handler(req, res) {
    // Every reply carries these, whichever path sends it: the dashboard may not be framed.
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    try {
      const host = req.headers.host;
      let authority;
      try {
        authority = new URL(`http://${host}`);
        if (
          !host ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(authority.hostname) ||
          authority.host !== host ||
          authority.username ||
          authority.password
        )
          throw new Error();
        if (req.socket?.localPort && Number(authority.port || 80) !== req.socket.localPort)
          throw new Error();
      } catch {
        throw Object.assign(new Error('Invalid Host.'), { code: 'INVALID_HOST', status: 403 });
      }
      if (['PUT', 'POST', 'PATCH', 'DELETE'].includes(req.method)) {
        if (
          (req.headers.origin && req.headers.origin !== authority.origin) ||
          CROSS_SITE.includes(req.headers['sec-fetch-site'])
        ) {
          if (new URL(req.url, authority.origin).pathname === '/api/releases/scripts') {
            json(res, 403, { code: 'INVALID_ORIGIN', error: 'INVALID ORIGIN', errors: [] });
            return;
          }
          throw Object.assign(new Error('Invalid origin.'), {
            code: 'INVALID_ORIGIN',
            status: 403,
          });
        }
        if (
          ['/api/settings', '/api/settings/validate'].includes(
            new URL(req.url, authority.origin).pathname,
          ) ||
          req.headers['content-type']
        ) {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
            throw Object.assign(new Error('JSON required.'), {
              code: 'UNSUPPORTED_CONTENT_TYPE',
              status: 415,
            });
        }
      }
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;
      if (req.method === 'GET' && (pathname === '/' || pathname.startsWith('/assets/'))) {
        const served = serveBuiltUi(res, pathname);
        if (!served && !(pathname === '/' && !hasBuiltUi() && serveUi(res, 'index.html')))
          json(res, 404, { error: 'not found' });
        return;
      }
      if (req.method === 'GET' && pathname.startsWith('/ui/')) {
        if (!serveUi(res, pathname.slice(4))) json(res, 404, { error: 'not found' });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/config') {
        const publicSettings = settings.getPublicSettings();
        json(res, 200, {
          defaultTailLines: DEFAULT_TAIL_LINES,
          jiraBase: publicSettings.jira.baseUrl
            ? `${publicSettings.jira.baseUrl.replace(/\/+$/, '')}/browse/`
            : '',
          usageAppUrl: publicSettings.usageAppUrl || '',
          setup: settings.getSetupStatus(),
          harness: harnessMeta(harness),
        });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/settings') {
        json(res, 200, settings.getPublicSettings());
        return;
      }
      if (req.method === 'PUT' && pathname === '/api/settings') {
        json(res, 200, await settings.save(await readJson(req)));
        return;
      }
      if (req.method === 'POST' && pathname === '/api/settings/validate') {
        const input = await readJson(req);
        json(res, 200, await settings.validate({ expectedRevision: input.expectedRevision }));
        broadcast();
        return;
      }
      // Slack sits outside the setup gate on purpose: connecting, checking or
      // disconnecting it must never depend on GitHub/Jira setup, and every
      // response degrades to "not connected" instead of an error.
      if (req.method === 'GET' && pathname === '/api/slack/status') {
        json(res, 200, await slack.status());
        return;
      }
      if (req.method === 'GET' && pathname === '/api/slack/threads') {
        const continuation = url.searchParams.get('continuation');
        json(
          res,
          200,
          withAttachedSessions(
            await slack.threads(continuation ? { continuation } : undefined),
            attachedLinks(),
          ),
        );
        return;
      }
      // Threads that name the given tickets in any conversation the user can see: up to a few Slack
      // searches per call, so a cross-site page cannot trigger it (answered here, like the feed).
      if (req.method === 'GET' && pathname === '/api/slack/ticket-threads') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site'])) {
          json(res, 403, { code: 'INVALID_ORIGIN', error: 'INVALID ORIGIN', errors: [] });
          return;
        }
        const result = await slack.ticketThreads((url.searchParams.get('keys') || '').split(','));
        // The rows get `attachedSessions` as the thread list's rows do, through the same helper.
        const { started } = withAttachedSessions(
          { available: result.available, started: result.threads },
          attachedLinks(),
        );
        json(res, 200, result.available ? { ...result, threads: started } : result);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/slack/pending') {
        json(res, 200, await slack.pending());
        return;
      }
      if (req.method === 'GET' && pathname === '/api/slack/feed') {
        // The read spends up to ~35 Slack calls, so a cross-site page cannot trigger it (answered here,
        // as the chat stream does, because a thrown INVALID_ORIGIN reads OPERATION_FAILED).
        if (CROSS_SITE.includes(req.headers['sec-fetch-site'])) {
          json(res, 403, { code: 'INVALID_ORIGIN', error: 'INVALID ORIGIN', errors: [] });
          return;
        }
        json(res, 200, await slack.feed());
        return;
      }
      // Opened from a ticket's Slack glyph; a missing `ts` is answered locally
      // rather than by asking Slack to look up nothing.
      if (req.method === 'GET' && pathname === '/api/slack/thread') {
        json(
          res,
          200,
          await slack.thread(url.searchParams.get('ts'), url.searchParams.get('channel')),
        );
        return;
      }
      if (req.method === 'POST' && pathname === '/api/slack/connect') {
        json(res, 200, slack.connect());
        return;
      }
      if (req.method === 'POST' && pathname === '/api/slack/disconnect') {
        json(res, 200, slack.disconnect());
        return;
      }
      // The watch routes need Slack and the host only, never GitHub or Jira setup; the Claude
      // routes need the claude CLI and this directory only.
      const routeKey = `${req.method} ${pathname}`;
      const devtoolsRoutes = {
        'GET /api/devtools/browsers': () =>
          browserDevtools.list().then((browsers) => ({ browsers })),
        'POST /api/devtools/browsers': async (request) => {
          const { label, url, headed } = await readJson(request);
          // headed goes through uncoerced (launch validates it), and only when posted.
          const options = { label, url, ...(headed !== undefined && { headed }) };
          return { ok: true, browser: await browserDevtools.launch(options) };
        },
        'POST /api/devtools/browsers/start': async (request) => {
          const { id } = await readJson(request);
          return { ok: true, browser: await browserDevtools.start(id) };
        },
        'POST /api/devtools/browsers/stop': async (request) => {
          const { id } = await readJson(request);
          return { ok: true, browser: await browserDevtools.stop(id) };
        },
        'POST /api/devtools/browsers/remove': async (request) => {
          const { id } = await readJson(request);
          return { ok: true, ...(await browserDevtools.remove(id)) };
        },
        // Which browsers the live view stream carries, and at what quality (tile or full).
        'POST /api/devtools/stream/subscribe': async (request) => {
          const { stream, id, quality } = await readJson(request);
          await devtoolsStreams.subscribe(stream, id, quality);
          return { ok: true };
        },
        'POST /api/devtools/stream/unsubscribe': async (request) => {
          const { stream, id } = await readJson(request);
          devtoolsStreams.unsubscribe(stream, id);
          return { ok: true };
        },
        // Mouse, wheel and key events for a viewed browser; the module whitelists every field.
        'POST /api/devtools/browsers/input': async (request) => {
          const { id, event, targetId } = await readJson(request);
          await browserScreencast.input(id, event, targetId);
          return { ok: true };
        },
        // Which tab the live view shows: a tab the browser reported, or null to follow the newest.
        'POST /api/devtools/browsers/tab': async (request) => {
          const { id, targetId } = await readJson(request);
          await browserScreencast.selectTab(id, targetId);
          return { ok: true };
        },
      };
      if (req.method === 'GET' && pathname === '/api/devtools/stream') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        openDevtoolsStream(res);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/claude/chat/stream') {
        // Answered here, not thrown: a thrown `INVALID_ORIGIN` reads OPERATION_FAILED on the other
        // routes (it is not in the allow-list), and this stream's clients get the real code.
        if (CROSS_SITE.includes(req.headers['sec-fetch-site'])) {
          json(res, 403, { code: 'INVALID_ORIGIN', error: 'INVALID ORIGIN', errors: [] });
          return;
        }
        await openChatStream(res, url.searchParams.get('session'));
        return;
      }
      const tableRoute =
        devtoolsRoutes[routeKey] ||
        slackWatchRoutes[routeKey] ||
        claudeRoutes[routeKey] ||
        healthRoutes[routeKey] ||
        promptRoutes[routeKey];
      if (tableRoute) {
        const result = await tableRoute(req, res);
        if (!res.writableEnded && !res.destroyed) json(res, 200, result);
        return;
      }
      if (pathname.startsWith('/api/')) {
        await settings.refreshReadiness?.();
        guard();
      }
      const snapshot = settings.getSnapshot();
      const options = { snapshot };
      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify(manager.list())}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/services') {
        json(res, 200, { services: manager.list() });
        return;
      }
      if (req.method === 'GET' && pathname.startsWith('/api/logs/')) {
        const tail = manager.logs(
          decodeURIComponent(pathname.slice(10)),
          parseLines(url.searchParams.get('lines'), DEFAULT_TAIL_LINES),
        );
        if (tail === null) {
          json(res, 404, { error: 'unknown service' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(tail);
        return;
      }
      const control = pathname.match(/^\/api\/services\/([^/]+)\/(start|stop|restart)$/);
      if (req.method === 'POST' && control) {
        const id = decodeURIComponent(control[1]);
        const action = control[2];
        const operation = async () => {
          guard();
          return manager[`${action}Unlocked`]
            ? manager[`${action}Unlocked`](id)
            : manager[action](id);
        };
        const result = await (manager.withSettingsLock
          ? manager.withSettingsLock(operation)
          : operation());
        broadcast();
        json(res, result.ok ? 200 : 400, result);
        return;
      }
      // Which worktree of each service repo belongs to `?key=TAP-n`, read now (never polled) so the
      // Claude dialog's Use in Services can switch through the PUT below. It switches nothing itself,
      // and one repo whose listing fails is `unavailable` without failing the answer.
      if (req.method === 'GET' && pathname === '/api/repos/checkout-matches') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        const keys = url.searchParams.getAll('key');
        if (keys.length !== 1 || !isTicketKey(keys[0]))
          throw httpError('INVALID_TICKET', 'Invalid ticket.', 400);
        const dirs = [...new Set(manager.list().map(({ dir }) => dir))];
        const repos = await Promise.all(
          dirs.map(async (dir) => {
            const group = manager.checkoutGroup(dir);
            try {
              return {
                dir,
                ids: group.ids,
                ...matchWorktrees(keys[0], await api.listWorktrees(group.main)),
              };
            } catch {
              return { dir, ids: group.ids, status: 'unavailable' };
            }
          }),
        );
        json(res, 200, { key: keys[0], repos });
        return;
      }
      const repo = pathname.match(/^\/api\/repos\/([^/]+)\/(worktrees|checkout)$/);
      if (repo && req.method === (repo[2] === 'worktrees' ? 'GET' : 'PUT')) {
        const dir = decodeURIComponent(repo[1]);
        const groupOf = () => {
          const group = manager.checkoutGroup(dir);
          if (!group) throw httpError('UNKNOWN_REPO', 'Unknown repo.', 404);
          return group;
        };
        if (repo[2] === 'worktrees') {
          json(res, 200, { dir, worktrees: await api.listWorktrees(groupOf().main) });
          return;
        }
        groupOf();
        const { path: picked, restart } = await readJson(req);
        if (
          typeof picked !== 'string' ||
          picked === '' ||
          ![undefined, true, false].includes(restart)
        )
          throw httpError('INVALID_CHECKOUT', 'Invalid checkout.', 400);
        try {
          // The listing is read under the lock, so the repo cannot change between check and switch.
          const result = await manager.withSettingsLock(async () => {
            const chosen = (await api.listWorktrees(groupOf().main)).find(
              ({ path }) => path === picked,
            );
            if (!chosen) throw httpError('INVALID_CHECKOUT', 'Not a worktree of this repo.', 400);
            return manager.switchCheckoutUnlocked(dir, chosen.isMain ? null : chosen.path, {
              restart: restart === true,
            });
          });
          json(res, 200, { ok: true, dir, ...result });
        } finally {
          // A stop that timed out can leave members stopped, so the feed follows errors too.
          broadcast();
        }
        return;
      }
      if (req.method === 'GET' && pathname === '/api/my-tickets') {
        const includeDone = ['1', 'true'].includes(url.searchParams.get('includeDone'));
        json(res, 200, {
          ...(await api.fetchMyTickets({ ...options, includeDone })),
          updatedAt: new Date().toISOString(),
        });
        return;
      }
      // Which of `?keys=A-1,B-2` are in a sprint Jira calls active: the bot bar's filter, asked on
      // every screen, so Jira is searched only for keys with no answer from the last few minutes.
      // Never fails the bar: an unavailable Jira is still a 200 with `available: false`.
      if (req.method === 'GET' && pathname === '/api/active-sprint-tickets') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        const keys = (url.searchParams.get('keys') || '').split(',');
        json(res, 200, {
          ...(await api.fetchActiveSprintKeys(keys, options)),
          updatedAt: new Date().toISOString(),
        });
        return;
      }
      // The Sprint tab's whole-team reads. Each is several Jira searches behind a short cache, so
      // another site's page may not trigger one.
      if (req.method === 'GET' && pathname === '/api/sprints') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        json(res, 200, await api.fetchSprintList(options));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/sprint-tickets') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        const sprint = url.searchParams.get('sprint') || '';
        if (!SPRINT_ID.test(sprint)) throw httpError('INVALID_SPRINT', 'Invalid sprint.', 400);
        json(res, 200, await api.fetchSprintTickets(sprint, options));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/team-velocity') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        json(res, 200, await api.fetchHomeVelocity(options));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/review-tickets') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        json(res, 200, reviewQueueResponse(await api.fetchReviewTickets(options)));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/spec-reviews') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        const limits = url.searchParams.getAll('limit');
        const limit = parseSpecReviewLimit(limits.length > 1 ? limits : limits[0]);
        json(res, 200, specReviewResponse(await api.fetchSpecReviews({ ...options, limit })));
        return;
      }
      // Whether each ticket has an ezat-specs PR, for the My Tickets icon. Always a 200: an
      // unavailable result is still something the board can render. A load is up to ten GitHub
      // calls and is never cached, so another site's page may not trigger one.
      if (req.method === 'GET' && pathname === '/api/ticket-specs') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        const { available, byTicket } = await api.fetchTicketSpecs(options);
        json(res, 200, { available, byTicket, updatedAt: new Date().toISOString() });
        return;
      }
      // Never fails the board: an unavailable result is still a 200 the board can render. A load
      // costs many GitHub calls and is never cached, so another site's page may not trigger one.
      if (req.method === 'GET' && pathname === '/api/ticket-prs') {
        if (CROSS_SITE.includes(req.headers['sec-fetch-site']))
          throw httpError('INVALID_ORIGIN', 'Invalid origin.', 403);
        const { available, login, total, truncated, byTicket } = await api.fetchTicketPrs(options);
        json(res, 200, {
          available,
          login,
          total,
          truncated,
          byTicket,
          updatedAt: new Date().toISOString(),
        });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/releases') {
        json(res, 200, {
          ...(await api.fetchRelease({ ...parseReleaseQuery(url.searchParams), snapshot })),
          updatedAt: new Date().toISOString(),
        });
        return;
      }
      if (req.method === 'POST' && pathname === '/api/releases/scripts') {
        const prs = parseReleaseScriptsBody(await readJson(req), snapshot);
        const result = await api.fetchReleaseScripts(prs, options);
        json(res, 200, {
          ...result,
          updatedAt: result?.updatedAt || new Date().toISOString(),
        });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/pr-diff') {
        json(
          res,
          200,
          await api.getOriginDiff(
            { repo: url.searchParams.get('repo'), number: url.searchParams.get('number') },
            undefined,
            options,
          ),
        );
        return;
      }
      if (req.method === 'GET' && pathname === '/api/prs') {
        json(res, 200, await fetchPrDashboard(options, api));
        return;
      }
      json(res, 404, { error: 'not found' });
    } catch (error) {
      const allowed = [
        'SETUP_REQUIRED',
        'REVISION_CONFLICT',
        'SERVICE_IN_USE',
        'INVALID_SETTINGS',
        'VALIDATION_FAILED',
        'VALIDATION_UNAVAILABLE',
        'PERSISTENCE_FAILED',
        'UNKNOWN_REPO',
        'INVALID_CHECKOUT',
        'CHECKOUT_IN_USE',
        'CHECKOUT_UNUSABLE',
        'WORKTREES_UNAVAILABLE',
        'UNSAFE_CREDENTIAL',
        'BODY_TOO_LARGE',
        'INVALID_JSON',
        'INVALID_SPEC_LIMIT',
        'INVALID_SPRINT',
        'INVALID_RELEASE_SCRIPTS',
        'INVALID_LINK',
        'INVALID_SESSION',
        'INVALID_MESSAGE',
        'INVALID_PERMISSION',
        'INVALID_AGENT',
        'ACP_CANCELLED',
        'WATCH_DISABLED',
        'WATCH_PAUSED',
        'INVALID_TICKET',
        'INVALID_ANSWER',
        'INVALID_PROMPT',
        'INVALID_ARTIFACT',
        'ARTIFACT_NOT_FOUND',
        'ARTIFACT_TOO_LARGE',
        'CLAUDE_REFUSED',
        'CLAUDE_FAILED',
        'UNKNOWN_BROWSER',
        'NO_FREE_PORT',
        'BROWSER_NOT_FOUND',
        'LAUNCH_FAILED',
        'INVALID_URL',
        'INVALID_HEADED',
        'BROWSER_NOT_RUNNING',
        'SCREENCAST_NOT_ACTIVE',
        'INVALID_INPUT',
        'INVALID_TAB',
        'UNKNOWN_TAB',
        'TAB_CHANGED',
        'INVALID_STREAM',
        'UNKNOWN_STREAM',
        'INVALID_QUALITY',
        'TOO_MANY_STREAMS',
        'TOO_MANY_SUBSCRIPTIONS',
        'UPSTREAM_FAILED',
      ];
      const upstream = upstreamOf(error);
      const code = upstream
        ? 'UPSTREAM_FAILED'
        : allowed.includes(error.code)
          ? error.code
          : 'OPERATION_FAILED';
      const conflict = ['SETUP_REQUIRED', 'REVISION_CONFLICT', 'SERVICE_IN_USE'].includes(code);
      const status = conflict
        ? 409
        : Number.isInteger(error.status)
          ? error.status
          : Number.isInteger(error.statusHint)
            ? error.statusHint
            : 502;
      logFailure(log, req, error, status, code);
      if (res.writableEnded || res.destroyed) return;
      json(res, status, {
        code,
        error:
          code === 'SETUP_REQUIRED'
            ? 'Complete Settings setup.'
            : code === 'UPSTREAM_FAILED'
              ? upstreamSentence(upstream?.name, upstream?.kind)
              : code.replaceAll('_', ' '),
        errors:
          code === 'UPSTREAM_FAILED'
            ? [upstream?.kind ?? error.errors?.[0]]
            : allowed.includes(error.code)
              ? error.errors || []
              : [],
        ...(code === 'SETUP_REQUIRED' ? { setup: settings.getSetupStatus() } : {}),
        ...(code === 'CLAUDE_FAILED' &&
          typeof error.detail === 'string' && { detail: error.detail }),
      });
    }
  };
  handler.slackWatcher = slackWatcher;
  handler.close = () => {
    slackWatcher.stop();
    claudeChat.close();
    acpWorkflow?.close?.();
    acpDialog.close?.();
    devtoolsStreams.close();
    browserScreencast.close?.();
    unsubscribe?.();
    for (const res of clients) res.end();
    clients.clear();
    manager.onUpdate = null;
  };
  return handler;
}
