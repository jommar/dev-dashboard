// claude-launcher.mjs — starts an investigate-and-plan or implement-plan Claude session for a
// ticket, records what it started, collects the answers the planning session asked for, sends them
// back to that session once every question has one, and lists where every ticket stands.
//
// A ticket's state is two files under `<stateDir>/<KEY>/`: `status.json`, shared with the session
// (the two phase flags, `done` and the questions), and `launch.json`, written only here (which
// session belongs to which phase, and what was last sent to it). The session writes `status.json`
// only while it works and this module only while no session works; every write is a temp file,
// fsync and rename, under one lock per ticket.
//
// Launch prompts, answers, the approval and re-review messages use editable templates.
// Only validated keys, slugs, built paths, question ids, PR numbers and registry ports are interpolated,
// never ticket text.

import fsDefault from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DASHBOARD_DIR } from './config.mjs';
import { resolveAcpAgent } from './acp-agents.mjs';
import { newestEntries, writeFileAtomic } from './credentials.mjs';
import { defaultHarness, harnessIdOf, harnessStamp } from './harness/index.mjs';
import { settleSession } from './harness/session-entry.mjs';
import { defaultClaudeLog, logClaudeFailure } from './claude-log.mjs';
import {
  createPromptStore,
  fillTemplate,
  harnessValues,
  PROMPT_NAMES,
  PROMPT_TEMPLATES,
  STATUS_FILE_PROMPTS,
} from './claude-prompts.mjs';
import { createClaudeArtifacts } from './claude-artifacts.mjs';
import { BROWSER_ID, PORT_FIRST, PORT_LAST } from './browser-devtools.mjs';
import {
  ANSWER_MAX_LENGTH,
  E2E,
  GROOM,
  IMPLEMENT,
  INVESTIGATE,
  PHASES,
  REVIEW,
  REVIEW_REQUEST,
  SPEC_REVIEW,
  answerHash,
  answersToSend,
  approveBlock,
  continueBlock,
  currentRecord,
  deriveEntry,
  implementBlock,
  implementStatus,
  isQuestionId,
  isShortId,
  isTicketKey,
  phaseRecords,
  phaseSessions,
  questionPhase,
  readE2e,
  readGroom,
  readLaunch,
  readQuestions,
  readReview,
  readReviewRequest,
  readSpecReview,
  resolveSession,
  rereviewBlock,
  reviewBlock,
  runningBlock,
  sessionName,
  sessionRunning,
  sideActionState,
} from './claude-ticket-state.mjs';

// The built-in prompt texts and the prompts folder belong to the prompt store.
export { CLAUDE_PROMPTS_DIR, PROMPT_TEMPLATES } from './claude-prompts.mjs';

export const CLAUDE_STATE_DIR = path.join(DASHBOARD_DIR, 'claude');

const ANSWER_LIMIT = 20;
// After a stop the session is polled until its entry has no pid: the CLI's stop returns before the
// process is gone, and a resume in that gap starts a copy of the session instead of continuing it.
export const FINISH_POLL_MS = 1_000;
export const FINISH_POLL_LIMIT = 30;
// One gap of that poll; it never keeps the process alive.
export const pause = (timers) =>
  new Promise((resolve) => {
    timers.setTimeout(resolve, FINISH_POLL_MS).unref?.();
  });
// What the dashboard reads of session-writable state: a bigger file is unreadable, and only this
// many ticket folders are listed.
// How long the answer of a transcript scan for a session the listing lacks (found or not) is kept
// before the transcript folders are read for it again.
const ORPHAN_RETRY_MS = 5 * 60_000;
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_TICKETS = 500;
const PLAN_FILE = '02-plan.md';
const RESET_STATUS = {
  [INVESTIGATE]: false,
  [IMPLEMENT]: false,
  done: false,
  approved: false,
  questions: [],
};

const PROMPT_NAME = {
  [INVESTIGATE]: 'investigate',
  [IMPLEMENT]: 'implement',
  [GROOM]: 'groom',
  [REVIEW]: 'review',
  [SPEC_REVIEW]: 'spec-review',
  [E2E]: 'e2e',
  [REVIEW_REQUEST]: 'request-review',
};

// The message each workflow phase gets when the user answers a question it asked.
const ANSWER_PROMPT = { [INVESTIGATE]: 'answers', [IMPLEMENT]: 'answers-implement' };

// The phases whose prompt has no status file, so `{STATUS_FILE}` stays as written in it.
const NO_STATUS_FILE = [GROOM, REVIEW_REQUEST];

// The launch record a side action refuses its own relaunch on.
const OWN_SESSION_RECORD = {
  [GROOM]: readGroom,
  [SPEC_REVIEW]: readSpecReview,
  [E2E]: readE2e,
  [REVIEW_REQUEST]: readReviewRequest,
};

// The built-in E2E text, with the same validated key/registry-port values the launcher supplies.
export const e2ePrompt = (key, port) =>
  fillTemplate(PROMPT_TEMPLATES.e2e, {
    ...harnessValues(defaultHarness()),
    KEY: key,
    SLUG: key.toLowerCase(),
    PORT: port,
  });

const sendFailed = (reason) => ({ status: 'failed', reason });
// The failures of `settleSession` this module logs, and the step each is logged under; a stop that
// failed is logged by the sessions module.
const SETTLE_LOG_STEPS = {
  listing_unavailable: 'listing',
  session_not_found: 'listing',
  live_at_resume: 'wait',
};
// Why a send that did not go through failed: how a resume that did not deliver is reported. A resume
// that listed no such session routed nothing, so it fails too.
function resumeFailure({ status, reason }) {
  if (status === 'delivered') return reason === 'not_listed' ? 'session_not_found' : null;
  return status === 'waiting' ? 'live_at_resume' : 'resume_failed';
}

export const invalid = (code, message) => Object.assign(new Error(message), { code, status: 400 });
export const refused = (reason) =>
  Object.assign(new Error('Claude action refused.'), {
    code: 'CLAUDE_REFUSED',
    status: 409,
    errors: [reason],
  });
// `detail` is the agent's own words for the failure, shown in the app and never logged.
export const failed = (reason, detail = null) =>
  Object.assign(new Error('Claude action failed.'), {
    code: 'CLAUDE_FAILED',
    status: 502,
    errors: [reason],
    ...(typeof detail === 'string' && detail && { detail }),
  });

export function createClaudeLauncher({
  claudeSessions,
  harness = defaultHarness(),
  acpWorkflow = null,
  isExternalHeld = () => false,
  stateDir = CLAUDE_STATE_DIR,
  home = os.homedir(),
  fs = fsDefault,
  now = Date.now,
  timers = { setTimeout, clearTimeout },
  promptsDir,
  log = defaultClaudeLog,
  // The DevTools registry, as `{ list, stop }`: there is deliberately no remove, so a browser's
  // signed-in profile is never deleted from here.
  browsers = { list: async () => [], stop: async () => {} },
}) {
  const launchDirectory = path.join(home, 'pathwise');
  const locks = new Map();
  // Short id -> full session id, for sessions the listing no longer shows but whose transcript is on
  // disk (see `recoverOrphans`), and when each short id was last looked for. Every answer, found or
  // not, is trusted for `ORPHAN_RETRY_MS`, so a poll does not read the transcript folders each time.
  const recovered = new Map();
  const scannedAt = new Map();

  const ticketDir = (key) => path.join(stateDir, key);
  const statusPath = (key) => path.join(ticketDir(key), 'status.json');
  const launchPath = (key) => path.join(ticketDir(key), 'launch.json');
  const planPath = (key) =>
    path.join(launchDirectory, '.orchestrator', key.toLowerCase(), PLAN_FILE);

  // `text` is the file's bytes (null when absent). `value` is its parsed JSON object: undefined
  // when the file is absent, null when it is not a JSON object.
  function readObject(file) {
    let text;
    try {
      if (fs.statSync(file).size > MAX_STATE_BYTES) return { text: null, value: null };
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      return { text: null, value: error.code === 'ENOENT' ? undefined : null };
    }
    try {
      const value = JSON.parse(text);
      const isObject = value && typeof value === 'object' && !Array.isArray(value);
      return { text, value: isObject ? value : null };
    } catch {
      return { text, value: null };
    }
  }

  const writeJson = (file, value) =>
    writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, fs);

  // Puts a file back as `readObject` found it.
  const restore = (file, { text }) =>
    text === null ? fs.rmSync(file, { force: true }) : writeFileAtomic(file, text, fs);

  const planExists = (key) => {
    try {
      return fs.statSync(planPath(key)).isFile();
    } catch {
      return false;
    }
  };

  const promptStore = createPromptStore({ promptsDir, fs });

  // A prompt filled with the values of the request and the active harness's own words.
  const fill = (template, values) =>
    fillTemplate(template, { ...harnessValues(harness), ...values });

  // The template named `name`, read now: the user's file or the built-in text. Null when the file is
  // there but cannot be used: it is never replaced by the built-in text.
  function promptTemplate(name) {
    const { source, text } = promptStore.read(name);
    return source === 'unusable' ? null : text;
  }

  // A review message has no status file either: only the key and its lower-case form.
  const rereviewValues = (key) => ({ KEY: key, SLUG: key.toLowerCase() });

  // A groom or request-review prompt has no status file, so `{STATUS_FILE}` stays as written in it.
  const promptValues = (key, phase) => ({
    KEY: key,
    SLUG: key.toLowerCase(),
    ...(!NO_STATUS_FILE.includes(phase) && { STATUS_FILE: statusPath(key) }),
  });

  function ticketKeys() {
    try {
      const keys = fs
        .readdirSync(stateDir, { withFileTypes: true })
        .filter((dirent) => dirent.isDirectory() && isTicketKey(dirent.name))
        .map((dirent) => dirent.name);
      return newestEntries(stateDir, keys, MAX_TICKETS, fs);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  // An absent status.json reads as an empty one; an unreadable one stays null.
  const statusOf = ({ value }) => (value === undefined ? {} : value);

  const artifacts = createClaudeArtifacts({ home, fs });
  const VERDICT_FILE = { [GROOM]: 'groom.md', [E2E]: 'e2e.md' };
  const SIDE_FIELD = { [GROOM]: 'groom', [E2E]: 'e2e' };

  // A done groom or e2e side's one-line outcome, added to its `{ state, reason }` as `verdict` when
  // its report starts with one (the file is read only then, so a poll costs nothing for the rest).
  function withVerdicts(key, entry) {
    for (const side of [GROOM, E2E]) {
      const field = SIDE_FIELD[side];
      if (entry[field]?.state !== 'done') continue;
      const verdict = artifacts.verdict(key, VERDICT_FILE[side]);
      if (verdict) entry = { ...entry, [field]: { ...entry[field], verdict } };
    }
    return entry;
  }

  // The card's entry, from the files as they are now and a listing.
  function ticketEntry(key, entries) {
    const status = statusOf(readObject(statusPath(key)));
    return withVerdicts(
      key,
      deriveEntry({
        status,
        launch: readObject(launchPath(key)).value ?? null,
        entries,
        now: now(),
        planPresent: status?.[INVESTIGATE] === true && planExists(key),
        recovered,
        held: (id) =>
          claudeSessions.isHeld(id) || Boolean(acpWorkflow?.isHeld(id)) || isExternalHeld(id),
        commands: harness.commands,
        harnessId: harness.id,
      }),
    );
  }

  function allTicketLaunches(keys = ticketKeys()) {
    const launches = new Map();
    for (const key of keys) {
      const value = readObject(launchPath(key)).value;
      if (value) launches.set(key, value);
    }
    return launches;
  }

  function mergeEntries(cliEntries, acpEntries) {
    const combined = !acpEntries.length
      ? cliEntries
      : !cliEntries
        ? acpEntries
        : (() => {
            const acpById = new Map(acpEntries.map((entry) => [entry.sessionId, entry]));
            return [...cliEntries.filter((entry) => !acpById.has(entry.sessionId)), ...acpEntries];
          })();
    if (!combined) return combined;
    return combined.map((entry) =>
      isExternalHeld(entry.sessionId) ? { ...entry, state: 'working', status: 'busy' } : entry,
    );
  }

  const ALL_LAUNCH_PHASES = [
    INVESTIGATE,
    IMPLEMENT,
    GROOM,
    REVIEW,
    SPEC_REVIEW,
    E2E,
    REVIEW_REQUEST,
  ];
  const HEAL_GRACE_MS = 5_000;

  const makeOnFinish = (key, phase, launchedAt) => (finish) =>
    withTicketLock(key, () => {
      const current = readObject(launchPath(key)).value;
      const rec = current?.[phase];
      if (!rec || rec.acpSessionId !== finish.sessionId || rec.launchedAt !== launchedAt) return;
      writeJson(launchPath(key), {
        ...current,
        [phase]: {
          ...rec,
          acpState: finish.state,
          acpStopReason: finish.stopReason ?? null,
          acpFinishedAt: finish.finishedAt,
        },
      });
    });

  // Keeps a ticket's launch.json acpState in sync when a workflow session is resumed from #/chat.
  async function syncAcpSessionState(sessionId, { state, stopReason = null, finishedAt } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    if (!['working', 'done', 'stopped', 'failed'].includes(state)) return false;
    for (const key of ticketKeys()) {
      const launch = readObject(launchPath(key)).value;
      if (!launch) continue;
      const phase = ALL_LAUNCH_PHASES.find((p) => launch[p]?.acpSessionId === sessionId);
      if (!phase) continue;
      return withTicketLock(key, () => {
        const current = readObject(launchPath(key)).value;
        const rec = current?.[phase];
        if (!rec || rec.acpSessionId !== sessionId) return false;
        const next = { ...rec, acpState: state };
        if (state === 'working') {
          delete next.acpStopReason;
          delete next.acpFinishedAt;
        } else {
          next.acpStopReason = stopReason ?? null;
          next.acpFinishedAt = Number.isFinite(finishedAt) ? finishedAt : now();
        }
        writeJson(launchPath(key), { ...current, [phase]: next });
        return true;
      });
    }
    return false;
  }

  // Self-heals launch.json records stuck in 'stopped' or 'failed' when the underlying session
  // transcript progressed well after acpFinishedAt (e.g. resumed via CLI or #/chat before sync).
  async function healStaleAcpLaunches(keys) {
    const candidates = [];
    for (const key of keys) {
      const launch = readObject(launchPath(key)).value;
      if (!launch) continue;
      for (const phase of ALL_LAUNCH_PHASES) {
        const rec = launch[phase];
        const id = rec?.acpSessionId;
        if (
          typeof id === 'string' &&
          id &&
          (rec.acpState === 'stopped' || rec.acpState === 'failed') &&
          Number.isFinite(rec.acpFinishedAt) &&
          !acpWorkflow?.isHeld(id) &&
          !isExternalHeld(id)
        ) {
          candidates.push({ key, phase, sessionId: id, acpFinishedAt: rec.acpFinishedAt });
        }
      }
    }
    if (!candidates.length) return;
    let times;
    try {
      times = await claudeSessions.lastActive(
        candidates.map((c) => ({ sessionId: c.sessionId, cwd: launchDirectory })),
      );
    } catch {
      return;
    }
    for (const c of candidates) {
      const ts = times?.get(c.sessionId);
      if (!Number.isFinite(ts) || ts <= c.acpFinishedAt + HEAL_GRACE_MS) continue;
      await withTicketLock(c.key, () => {
        const current = readObject(launchPath(c.key)).value;
        const rec = current?.[c.phase];
        if (
          !rec ||
          rec.acpSessionId !== c.sessionId ||
          (rec.acpState !== 'stopped' && rec.acpState !== 'failed') ||
          rec.acpFinishedAt !== c.acpFinishedAt
        )
          return;
        writeJson(launchPath(c.key), {
          ...current,
          [c.phase]: {
            ...rec,
            acpState: 'done',
            acpStopReason: 'resumed',
            acpFinishedAt: Math.floor(ts),
          },
        });
      });
    }
  }

  // One launch or answer at a time per ticket, so their reads and writes never interleave.
  function withTicketLock(key, task) {
    const result = (locks.get(key) ?? Promise.resolve()).then(task);
    const settled = result.catch(() => {});
    locks.set(key, settled);
    settled.then(() => {
      if (locks.get(key) === settled) locks.delete(key);
    });
    return result;
  }

  // A decision to write rests on a listing read now; without one the launcher fails closed.
  async function freshListing() {
    let entries = await claudeSessions.entries({ fresh: true });
    if (acpWorkflow) {
      const acpEntries = acpWorkflow.entries(allTicketLaunches());
      entries = entries ? mergeEntries(entries, acpEntries) : acpEntries;
    }
    if (!entries) throw failed('listing_unavailable');
    return entries;
  }

  // Refuses while a phase's session works, naming which one when it is not the phase asked for. An
  // answer asks for no phase and is refused as `session_running` whichever works.
  const requireNoRunningSession = (entries, launched, asked) => {
    const running = readLaunch(launched.value).find((record) =>
      sessionRunning(entries, record, now()),
    );
    if (running) throw refused(runningBlock(running.phase, asked ?? running.phase));
  };

  // The listed session the CLI just started: the one with the id it printed, else the newest with
  // the launch's name since the launch.
  const startedSession = (entries, printedId, record) =>
    (printedId && entries?.find(({ id }) => id === printedId)) ||
    (entries && resolveSession(entries, record)) ||
    null;

  // The port of a running DevTools browser, else the refusal: not in the registry, or not running
  // on a port in the dashboard's range.
  async function e2ePort(browserId) {
    const browser = (await browsers.list()).find(({ id }) => id === browserId);
    if (!browser) throw refused('browser_not_found');
    const { port } = browser;
    if (
      browser.status !== 'running' ||
      !(Number.isInteger(port) && port >= PORT_FIRST && port <= PORT_LAST)
    )
      throw refused('browser_not_running');
    return port;
  }

  // A record written for another harness names a session this one cannot resume: refused before
  // anything is read further, written or sent.
  function requireOwnHarness(launch, phases) {
    if (phases.some((phase) => launch?.[phase] && harnessIdOf(launch[phase]) !== harness.id))
      throw refused('harness_unsupported');
  }

  async function launchLocked(key, phase, pr, browserId, agent, command) {
    // The tool limits of a spec review are the harness's to enforce, so one without them cannot run it.
    if (phase === SPEC_REVIEW && !harness.limits) throw refused('harness_unsupported');
    const entries = await freshListing();
    const isWorkflow = PHASES.includes(phase);
    // Independent actions never read, write or restore workflow status during launch.
    const status = isWorkflow ? readObject(statusPath(key)) : null;
    const launched = readObject(launchPath(key));
    if (OWN_SESSION_RECORD[phase]) {
      // Only a session of its own phase refuses a launch of that phase, and it refuses nothing else.
      const earlier = OWN_SESSION_RECORD[phase](launched.value);
      if (earlier && sessionRunning(entries, earlier, now())) throw refused('session_running');
    } else if (phase === REVIEW) {
      const review = sideActionState(readReview(launched.value), entries, now());
      const reason = reviewBlock(review, entries);
      if (reason) throw refused(reason);
    } else requireNoRunningSession(entries, launched, phase);
    if (phase === IMPLEMENT) {
      const reason = implementBlock(statusOf(status), launched.value, planExists(key));
      if (reason) throw refused(reason);
    }

    const port = phase === E2E ? await e2ePort(browserId) : undefined;

    // A prompt file that cannot be used refuses the launch before anything is written or started.
    const template = promptTemplate(PROMPT_NAME[phase]);
    if (!template) throw refused('prompt_unreadable');
    // Review, spec review and E2E have no workflow status-file access. Only the matching side
    // action gets its validated PR number or registry port; all other placeholders stay literal.
    const values = [REVIEW, SPEC_REVIEW, E2E].includes(phase)
      ? {
          ...rereviewValues(key),
          ...(phase === SPEC_REVIEW && { PR: pr }),
          ...(phase === E2E && { PORT: port }),
        }
      : promptValues(key, phase);

    const resolvedAcp = acpWorkflow ? resolveAcpAgent({ agent, command }, { fs }) : null;
    const name = sessionName(key, phase);
    const record = {
      name,
      launchedAt: now(),
      id: null,
      ...harnessStamp(harness),
      ...(resolvedAcp && {
        acpAgent: resolvedAcp.agent,
        acpLabel: resolvedAcp.label,
        acpCommand: resolvedAcp.displayCommand,
        acpState: 'working',
      }),
      ...(phase === E2E && { browserId }),
    };
    if (phase === IMPLEMENT) {
      // The answers saved for questions the implement session asked stay answered on a relaunch.
      const earlier = readLaunch(launched.value).find((found) => found.phase === IMPLEMENT);
      if (earlier && Object.keys(earlier.answered).length) record.answered = earlier.answered;
    }
    // Investigate resets only the workflow, retaining side records including extension metadata.
    const kept =
      phase === INVESTIGATE
        ? {
            ...(launched.value?.[GROOM] && { [GROOM]: launched.value[GROOM] }),
            ...(launched.value?.[REVIEW] && { [REVIEW]: launched.value[REVIEW] }),
            ...(launched.value?.[SPEC_REVIEW] && { [SPEC_REVIEW]: launched.value[SPEC_REVIEW] }),
            ...(launched.value?.[E2E] && { [E2E]: launched.value[E2E] }),
            ...(launched.value?.[REVIEW_REQUEST] && {
              [REVIEW_REQUEST]: launched.value[REVIEW_REQUEST],
            }),
          }
        : launched.value;
    const nextLaunch = { ...kept, [phase]: record };
    const nextStatus =
      phase === IMPLEMENT ? implementStatus(status.value, launched.value) : RESET_STATUS;
    const rollback = () => {
      restore(launchPath(key), launched);
      if (status) restore(statusPath(key), status);
      // A first launch that failed leaves no folder, so the list never polls the CLI for it.
      try {
        fs.rmdirSync(ticketDir(key));
      } catch {}
    };

    let result;
    try {
      writeJson(launchPath(key), nextLaunch);
      if (isWorkflow) writeJson(statusPath(key), nextStatus);
      if (acpWorkflow) {
        result = await acpWorkflow.launch({
          key,
          phase,
          name,
          prompt: fill(template, values),
          cwd: launchDirectory,
          agent: resolvedAcp.agent,
          command: resolvedAcp.displayCommand,
          ...(isWorkflow && { allowedWritePaths: [statusPath(key)], addDir: stateDir }),
          ...(phase === SPEC_REVIEW && { limits: harness.limits.specReview({ launchDirectory }) }),
          onFinish: makeOnFinish(key, phase, record.launchedAt),
        });
      } else {
        result = await claudeSessions.launch({
          name,
          prompt: fill(template, values),
          cwd: launchDirectory,
          // Independent actions get no access to the workflow state folder.
          ...(isWorkflow && { addDir: stateDir }),
          ...(phase === SPEC_REVIEW && harness.limits.specReview({ launchDirectory })),
        });
      }
    } catch (error) {
      rollback();
      throw error;
    }
    if (result.status !== 'delivered') {
      // After a timeout the session may exist, so the written state stays and the listing decides.
      if (result.reason !== 'timed_out') rollback();
      throw failed(result.reason);
    }

    if (acpWorkflow) {
      const id = result.id ?? null;
      writeJson(launchPath(key), {
        ...nextLaunch,
        [phase]: { ...record, id, acpSessionId: result.sessionId },
      });
      const listing = await freshListing();
      return { ok: true, key, phase, name, id, ticket: ticketEntry(key, listing) };
    }

    const listing = await claudeSessions.entries({ fresh: true });
    const found = startedSession(listing, result.id, record)?.id;
    const id = isShortId(found) ? found : null;
    if (id) writeJson(launchPath(key), { ...nextLaunch, [phase]: { ...record, id } });
    return { ok: true, key, phase, name, id, ticket: ticketEntry(key, listing) };
  }

  function validateAcpOverride(agent, command) {
    if (agent === undefined && command === undefined) return;
    if (!acpWorkflow) throw refused('harness_unsupported');
    resolveAcpAgent({ agent, command }, { fs });
  }

  async function launch({ key, phase, pr, browserId, agent, command }) {
    if (
      !isTicketKey(key) ||
      ![...PHASES, GROOM, REVIEW, SPEC_REVIEW, E2E, REVIEW_REQUEST].includes(phase)
    )
      throw invalid('INVALID_TICKET', 'Invalid ticket or phase.');
    if (phase === SPEC_REVIEW && !(Number.isSafeInteger(pr) && pr > 0))
      throw invalid('INVALID_TICKET', 'Invalid pull request number.');
    if (phase === E2E && !(typeof browserId === 'string' && BROWSER_ID.test(browserId)))
      throw invalid('INVALID_TICKET', 'Invalid browser.');
    validateAcpOverride(agent, command);
    return withTicketLock(key, () => launchLocked(key, phase, pr, browserId, agent, command));
  }

  // Asks the ticket's existing review session to review the linked PRs again. It needs a review
  // session that exists and is idle (`rereviewBlock`), is independent of the workflow, and has no
  // status file, so nothing is written before the resume. The time is recorded on the review record
  // only once the message was delivered.
  async function rereviewLocked(key, { agent, command } = {}) {
    const entries = await freshListing();
    const launched = readObject(launchPath(key));
    requireOwnHarness(launched.value, [REVIEW]);
    const record = readReview(launched.value);
    const reason = rereviewBlock(sideActionState(record, entries, now()), entries);
    if (reason) throw refused(reason);

    const template = promptTemplate('rereview');
    const result = template
      ? await deliverToSession(key, record, fill(template, rereviewValues(key)), {
          phase: REVIEW,
          agent,
          command,
        })
      : sendFailed('prompt_unreadable');
    if (result.status === 'sent') {
      const current = readObject(launchPath(key)).value ?? launched.value;
      writeJson(launchPath(key), {
        ...current,
        [REVIEW]: { ...current[REVIEW], rereview: { at: new Date(now()).toISOString() } },
      });
    }
    const listing =
      result.status === 'sent'
        ? acpWorkflow
          ? await freshListing()
          : await claudeSessions.entries({ fresh: true })
        : entries;
    return { ok: true, key, send: result, ticket: ticketEntry(key, listing) };
  }

  async function rereview({ key, agent, command }) {
    if (!isTicketKey(key)) throw invalid('INVALID_TICKET', 'Invalid ticket.');
    validateAcpOverride(agent, command);
    return withTicketLock(key, () => rereviewLocked(key, { agent, command }));
  }

  // Asks the failed workflow session to carry on, in the same session that still holds its context.
  // `continueBlock` allows only a `failed` session that the fresh listing still shows. Nothing is
  // written before or after the send (no status.json or launch.json), so a failure leaves every
  // file as it was and the effect shows as `working` on the next listing.
  async function continueLocked(key, { agent, command } = {}) {
    const entries = await freshListing();
    const launched = readObject(launchPath(key));
    requireOwnHarness(launched.value, PHASES);
    const record = currentRecord(launched.value);
    const session = record ? resolveSession(entries, record) : null;
    const reason = continueBlock({ state: ticketEntry(key, entries).state, session });
    if (reason) throw refused(reason);

    const template = promptTemplate('continue');
    const result = template
      ? await deliverToSession(key, record, fill(template, promptValues(key)), {
          phase: record.phase,
          agent,
          command,
        })
      : sendFailed('prompt_unreadable');
    const listing =
      result.status === 'sent'
        ? acpWorkflow
          ? await freshListing()
          : await claudeSessions.entries({ fresh: true })
        : entries;
    return { ok: true, key, send: result, ticket: ticketEntry(key, listing) };
  }

  async function continueSession({ key, agent, command }) {
    if (!isTicketKey(key)) throw invalid('INVALID_TICKET', 'Invalid ticket.');
    validateAcpOverride(agent, command);
    return withTicketLock(key, () => continueLocked(key, { agent, command }));
  }

  // The body's [id, text] pairs: a plain object of at most 20 entries, each a question id and a
  // text of at most 2000 characters. An empty list is no pairs: it saves nothing and retries a send.
  function readAnswers(answers) {
    if (Array.isArray(answers) && answers.length === 0) return [];
    const pairs =
      answers && typeof answers === 'object' && !Array.isArray(answers)
        ? Object.entries(answers)
        : null;
    const isAnswer = ([id, text]) =>
      isQuestionId(id) && typeof text === 'string' && text.length <= ANSWER_MAX_LENGTH;
    if (!pairs || pairs.length > ANSWER_LIMIT || !pairs.every(isAnswer))
      throw invalid('INVALID_ANSWER', 'Invalid answers.');
    return pairs;
  }

  // The one way a message reaches a session the dashboard started: answers, a resend, an approval
  // and a re-review all go through here, so none of them has a stop/wait/resume sequence of its own.
  //
  // A live session is stopped first (`stop` refuses one that is not idle), then its entry is polled
  // until it has no pid, every FINISH_POLL_MS for at most FINISH_POLL_LIMIT tries: a resume while the
  // process is still going down forks a copy of the session. A session that is still live at the cap
  // fails as `live_at_resume`, before `beforeResume` has written anything. The listing is read again
  // right before each decision, and `claudeSessions.resume` reads it once more before it spawns.
  //
  // `record` is the session's launch record (the planning one, or the review one). `beforeResume()`
  // is what the caller writes (status.json) once the session is known to be finished, and `onFailure()` puts it back when the resume did not deliver. Returns
  // { status: 'sent' } or { status: 'failed', reason }; the caller records what it sent only on
  // `sent`. Every failure is logged with the ticket and the session's short id; the failures of
  // `stop` and `resume` carry the CLI's output in their own line (see claude-log.mjs).
  async function deliverToSession(
    key,
    record,
    notice,
    { beforeResume = () => {}, onFailure = () => {}, phase, agent, command } = {},
  ) {
    if (acpWorkflow && record?.acpSessionId) {
      if (acpWorkflow.isHeld(record.acpSessionId) || isExternalHeld(record.acpSessionId)) {
        logClaudeFailure(log, {
          step: 'wait',
          reason: 'live_at_resume',
          session: record.id,
          ticket: key,
        });
        return sendFailed('live_at_resume');
      }
      const resolved = resolveAcpAgent(
        {
          agent: agent ?? record.acpAgent ?? undefined,
          command: command ?? record.acpCommand ?? undefined,
        },
        { fs },
      );
      beforeResume();
      const isWorkflow = PHASES.includes(phase);
      const result = await acpWorkflow.resume({
        sessionId: record.acpSessionId,
        notice,
        ticket: key,
        phase,
        cwd: launchDirectory,
        agent: resolved.agent,
        command: resolved.displayCommand,
        ...(isWorkflow && { allowedWritePaths: [statusPath(key)], addDir: stateDir }),
        onFinish: makeOnFinish(key, phase, record.launchedAt),
      });
      if (result.status !== 'delivered') {
        onFailure();
        return sendFailed(result.reason ?? 'resume_failed');
      }
      const currentLaunch = readObject(launchPath(key)).value;
      if (currentLaunch?.[phase]) {
        const nextRec = {
          ...currentLaunch[phase],
          acpAgent: result.agent ?? resolved.agent,
          acpLabel: result.label ?? resolved.label,
          acpCommand: result.command ?? resolved.displayCommand,
          acpState: 'working',
        };
        delete nextRec.acpStopReason;
        delete nextRec.acpFinishedAt;
        writeJson(launchPath(key), { ...currentLaunch, [phase]: nextRec });
      }
      return { status: 'sent' };
    }

    // The session as last listed, for the log line of a failure.
    let seen = null;
    const observe = async () => {
      const listing = await claudeSessions.entries({ fresh: true });
      const session = listing ? resolveSession(listing, record) : null;
      seen = session ?? seen;
      return { listing, session };
    };
    const settled = await settleSession({
      observe,
      // The sessions module logs a stop that fails, with the CLI's output.
      stop: (found) => claudeSessions.stop({ sessionId: found.sessionId, ticket: key }),
      wait: () => pause(timers),
      limit: FINISH_POLL_LIMIT,
    });
    if (settled.status === 'failed') {
      const step = SETTLE_LOG_STEPS[settled.reason];
      if (step)
        logClaudeFailure(log, { step, reason: settled.reason, session: seen?.id, ticket: key });
      return sendFailed(settled.reason);
    }
    const { session } = settled;

    // `done` is reset before the resume, so a session that finishes at once and sets it again is
    // never overwritten afterwards.
    beforeResume();
    const result = await claudeSessions.resume({
      sessionId: session.sessionId,
      notice,
      ticket: key,
    });
    const reason = resumeFailure(result);
    if (!reason) return { status: 'sent' };
    onFailure();
    return sendFailed(reason);
  }

  // Each lane's saved answers go to its own session, and `sent` is stamped only after that resume
  // delivered. Only the planning send mutates status (resets `done`, withdraws a revised approval).
  async function sendAnswers(key, { resend = false, agent, command } = {}) {
    const status = readObject(statusPath(key)).value;
    const launched = readObject(launchPath(key)).value;
    const records = readLaunch(launched);
    const recordOf = (phase) => records.find(({ phase: asked }) => asked === phase) ?? null;
    const planning = {
      phase: INVESTIGATE,
      record: recordOf(INVESTIGATE),
      plan: answersToSend(status, launched, { resend }),
    };
    const implementing = {
      phase: IMPLEMENT,
      record: recordOf(IMPLEMENT),
      plan: answersToSend(status, launched, { phase: IMPLEMENT }),
    };
    // In `PHASES` order, one lane at a time; a lane with nothing pending is left alone. When
    // neither is pending, the planning lane's own reason is what the card explains.
    const lanes = [planning, implementing].filter(({ record, plan }) => record && !plan.skip);
    if (!lanes.length) return { status: 'skipped', reason: planning.plan.skip };

    // The messages are settled first: a message file that cannot be used fails the send before any
    // session is listed, stopped or touched.
    const messages = lanes.map((lane) => ({
      ...lane,
      template: promptTemplate(ANSWER_PROMPT[lane.phase]),
    }));
    if (messages.some(({ template }) => !template)) return sendFailed('prompt_unreadable');

    // Answers that differ from the last planning send revise the plan, so the approval is
    // withdrawn with that send. The reset `done` goes in before the resume, so a session that
    // finishes at once and sets it again is never overwritten afterwards.
    const revised =
      planning.plan.hashes &&
      Object.keys(planning.plan.hashes).some(
        (id) => planning.plan.hashes[id] !== planning.record?.sent?.answers[id],
      );
    const nextStatus = { ...status, done: false, ...(revised && { approved: false }) };

    let failure = null;
    let nextLaunch = launched;
    for (const lane of messages) {
      const isPlanning = lane.phase === INVESTIGATE;
      const change = lane.record.sent ? 'changed answers' : 'answers';
      const notice = fill(lane.template, {
        ...promptValues(key),
        QUESTION_IDS: lane.plan.changed.join(', '),
        CHANGE: resend && isPlanning ? 'answers (sent again)' : change,
      });
      const result = await deliverToSession(key, lane.record, notice, {
        phase: lane.phase,
        agent,
        command,
        ...(isPlanning && { beforeResume: () => writeJson(statusPath(key), nextStatus) }),
      });
      // A failed lane keeps its saved answers (and no `sent`), so the next save retries it.
      if (result.status !== 'sent') {
        failure ??= result;
        continue;
      }
      const currentLaunch = readObject(launchPath(key)).value ?? nextLaunch;
      const sent = { at: new Date(now()).toISOString(), answers: lane.plan.hashes };
      const next = { ...currentLaunch[lane.phase], sent };
      if (isPlanning && revised) delete next.approved;
      nextLaunch = { ...currentLaunch, [lane.phase]: next };
      writeJson(launchPath(key), nextLaunch);
    }
    return failure ?? { status: 'sent' };
  }

  // Tells the planning session the user approved its finished plan. Approving asks for a plan that
  // is ready and marked done, so the gate is `approveBlock`. The approved flag goes into status.json
  // with the reset `done`, just before the resume (the session is not working then, which keeps the
  // file single-writer), and the file is put back as it was if the resume did not deliver.
  async function approveLocked(key, { agent, command } = {}) {
    const entries = await freshListing();
    const launched = readObject(launchPath(key));
    requireOwnHarness(launched.value, PHASES);
    requireNoRunningSession(entries, launched);
    const status = readObject(statusPath(key));
    const reason = approveBlock(statusOf(status), launched.value, planExists(key));
    if (reason) throw refused(reason);

    const record = readLaunch(launched.value).find(({ phase }) => phase === INVESTIGATE);
    const template = promptTemplate('approve');
    const result = template
      ? await deliverToSession(key, record, fill(template, promptValues(key)), {
          phase: INVESTIGATE,
          agent,
          command,
          beforeResume: () =>
            writeJson(statusPath(key), { ...status.value, done: false, approved: true }),
          // Nothing was delivered: the file goes back as it was, never left saying approved.
          onFailure: () => restore(statusPath(key), status),
        })
      : sendFailed('prompt_unreadable');
    if (result.status === 'sent') {
      const current = readObject(launchPath(key)).value ?? launched.value;
      const approved = { at: new Date(now()).toISOString() };
      writeJson(launchPath(key), {
        ...current,
        [INVESTIGATE]: { ...current[INVESTIGATE], approved },
      });
    }
    const listing =
      result.status === 'sent'
        ? acpWorkflow
          ? await freshListing()
          : await claudeSessions.entries({ fresh: true })
        : entries;
    return { ok: true, key, send: result, ticket: ticketEntry(key, listing) };
  }

  async function answerLocked(key, pairs, resend, { agent, command } = {}) {
    const entries = await freshListing();
    const launched = readObject(launchPath(key));
    requireOwnHarness(launched.value, PHASES);
    requireNoRunningSession(entries, launched);
    const { value } = readObject(statusPath(key));
    if (value === undefined) throw invalid('INVALID_ANSWER', 'The ticket has no status file.');
    if (value === null) throw refused('status_unreadable');

    // Only a question that exists changes, and the whole batch is validated before any write. Each
    // id's hash is revoked on every lane first, so a stale hash from a pre-tag save cannot answer it.
    const questions = readQuestions(value);
    const records = readLaunch(launched.value);
    const recorded = (phase) => records.find(({ phase: asked }) => asked === phase)?.answered;
    const texts = new Map(pairs);
    const targets = questions
      .filter((question) => texts.has(question.id))
      .map((question) => ({ question, phase: questionPhase(question, launched.value) }));
    const known = new Set(questions.map(({ id }) => id));
    if (pairs.some(([id]) => !known.has(id)) || targets.some(({ phase }) => !recorded(phase)))
      throw invalid('INVALID_ANSWER', 'Unknown question or no launch record.');
    const answered = new Map(records.map(({ phase, answered: hashes }) => [phase, { ...hashes }]));
    const written = new Set();
    for (const { question, phase } of targets) {
      const text = texts.get(question.id);
      question.answer = text || null;
      // Revoke the id on the other lanes first: union counting would otherwise still honour a hash
      // those records hold, so a cleared or replaced answer would come back with its old text.
      for (const [lane, hashes] of answered) {
        if (lane === phase || !(question.id in hashes)) continue;
        delete hashes[question.id];
        written.add(lane);
      }
      if (text) answered.get(phase)[question.id] = answerHash(question.id, question.question, text);
      else delete answered.get(phase)[question.id];
      written.add(phase);
    }
    // status.json first: if the second write fails the answer stays unrecorded, so unanswered.
    if (pairs.length) {
      writeJson(statusPath(key), value);
      const next = { ...launched.value };
      for (const phase of written)
        next[phase] = { ...launched.value[phase], answered: answered.get(phase) };
      writeJson(launchPath(key), next);
    }
    const send = await sendAnswers(key, { resend, agent, command });
    // A delivered send has the session working again, which the first listing cannot show.
    const listing =
      send.status === 'sent'
        ? acpWorkflow
          ? await freshListing()
          : await claudeSessions.entries({ fresh: true })
        : entries;
    return { ok: true, key, send, ticket: ticketEntry(key, listing) };
  }

  // `resend` asks for the saved answers to go again even when they match the last send.
  async function answer({ key, answers, resend = false, agent, command }) {
    if (!isTicketKey(key)) throw invalid('INVALID_TICKET', 'Invalid ticket.');
    const pairs = readAnswers(answers);
    validateAcpOverride(agent, command);
    return withTicketLock(key, () => answerLocked(key, pairs, resend === true, { agent, command }));
  }

  async function approve({ key, agent, command }) {
    if (!isTicketKey(key)) throw invalid('INVALID_TICKET', 'Invalid ticket.');
    validateAcpOverride(agent, command);
    return withTicketLock(key, () => approveLocked(key, { agent, command }));
  }

  // The launch.json and e2e record of a ticket whose finished e2e session still has its browser to
  // handle, else null. Either marker means it was handled, so it is never tried again.
  function e2eBrowserToStop(key, entries) {
    const launched = readObject(launchPath(key));
    const record = launched.value?.[E2E];
    const pending =
      BROWSER_ID.test(record?.browserId) &&
      record.browserStoppedAt === undefined &&
      record.browserStopFailed === undefined &&
      ['done', 'failed'].includes(ticketEntry(key, entries).e2e.state);
    return pending ? { launched, record } : null;
  }

  // Stops the browser of a finished e2e session once. A browser already stopped or gone needs no
  // stop. A stop that fails is logged and recorded, and the browser stays in the DevTools tab.
  // Under the ticket lock the record is read again, so overlapping lists stop it once and a relaunch
  // in between is never touched.
  const stopE2eBrowser = (key, entries) =>
    withTicketLock(key, async () => {
      const pending = e2eBrowserToStop(key, entries);
      if (!pending) return;
      const { launched, record } = pending;
      let marker;
      try {
        const browser = (await browsers.list()).find(({ id }) => id === record.browserId);
        if (browser?.status === 'running') await browsers.stop(record.browserId);
        marker = { browserStoppedAt: now() };
      } catch (error) {
        logClaudeFailure(log, { step: 'e2e_browser_stop', reason: error.code, ticket: key });
        marker = { browserStopFailed: error.code ?? 'STOP_FAILED' };
      }
      writeJson(launchPath(key), { ...launched.value, [E2E]: { ...record, ...marker } });
    });

  // Each ticket's phase sessions as the listing resolves them: `Map<KEY, { phase: entry or null }>`.
  const phaseSessionsOf = (keys, entries) =>
    new Map(
      keys.map((key) => [
        key,
        phaseSessions(
          readObject(launchPath(key)).value ?? null,
          entries,
          recovered,
          (id) =>
            claudeSessions.isHeld(id) || Boolean(acpWorkflow?.isHeld(id)) || isExternalHeld(id),
        ),
      ]),
    );

  // The full session id of each phase's listed session: `{ KEY: { phase: uuid } }`, sparse, so a
  // ticket with none has no key.
  function sessionIdsOf(sessionsOf) {
    const ids = {};
    for (const [key, phases] of sessionsOf) {
      const found = Object.entries(phases)
        .filter(([, session]) => session)
        .map(([phase, session]) => [phase, session.sessionId]);
      if (found.length) ids[key] = Object.fromEntries(found);
    }
    return ids;
  }

  // The newest transcript time of each phase's session, as ISO strings: `{ KEY: { phase: iso } }`,
  // sparse, so a ticket with no time has no key. With no session at all, no transcript is read.
  async function lastActiveOf(sessionsOf) {
    const sessions = new Map();
    for (const phases of sessionsOf.values())
      for (const session of Object.values(phases))
        if (session) sessions.set(session.sessionId, session);
    if (!sessions.size) return {};
    const allSessions = [...sessions.values()];
    const times = await claudeSessions.lastActive(allSessions);
    if (acpWorkflow) {
      const acpTimes = await acpWorkflow.lastActive(allSessions);
      for (const [id, ts] of acpTimes) {
        const existing = times.get(id);
        if (!Number.isFinite(existing) || ts > existing) times.set(id, ts);
      }
    }
    const lastActive = {};
    for (const [key, phases] of sessionsOf) {
      const iso = {};
      for (const [phase, session] of Object.entries(phases))
        if (session && times.has(session.sessionId))
          iso[phase] = new Date(times.get(session.sessionId)).toISOString();
      if (Object.keys(iso).length) lastActive[key] = iso;
    }
    return lastActive;
  }

  // Whether the answer for a short id is missing or older than the retry window.
  const isStale = (short) => !(now() - (scannedAt.get(short) ?? -Infinity) < ORPHAN_RETRY_MS);

  // Asks the sessions module for the full id of every recorded session the listing does not show,
  // unless it was asked about it within the retry window. Only called with a listing: without one
  // every session would look like one.
  async function recoverOrphans(keys, entries) {
    const missing = new Set();
    for (const key of keys) {
      const launch = readObject(launchPath(key)).value ?? null;
      for (const record of Object.values(phaseRecords(launch)))
        if (
          record?.id &&
          !record.acpSessionId &&
          !resolveSession(entries, record) &&
          isStale(record.id)
        )
          missing.add(record.id);
    }
    if (!missing.size) return;
    const found = await claudeSessions.recoverSessionIds([...missing]);
    const at = now();
    for (const short of missing) {
      scannedAt.set(short, at);
      if (found.has(short)) recovered.set(short, found.get(short));
      else recovered.delete(short);
    }
  }

  // The session name of the launch record whose short id is the first eight characters of
  // `sessionId`, or null when no record has it. The chat uses it to continue a session the listing
  // lost, and as its title.
  function launchedName(sessionId) {
    try {
      const short = sessionId.slice(0, 8);
      for (const key of ticketKeys())
        for (const record of Object.values(phaseRecords(readObject(launchPath(key)).value ?? null)))
          if (record?.acpSessionId === sessionId || record?.id === short) return record.name;
      return null;
    } catch {
      return null;
    }
  }

  // Every ticket folder's entry from one shared listing; no folder, no CLI call. This is the one
  // place a finished e2e session is seen, so its browser is stopped here; that never fails the list.
  async function list() {
    const keys = ticketKeys();
    let entries = keys.length ? await claudeSessions.entries() : [];
    if (entries) await recoverOrphans(keys, entries);
    if (acpWorkflow && keys.length) {
      await healStaleAcpLaunches(keys);
      const acpEntries = acpWorkflow.entries(allTicketLaunches(keys));
      entries = entries ? mergeEntries(entries, acpEntries) : acpEntries;
    }
    const stopping = keys.filter((key) => e2eBrowserToStop(key, entries));
    const settled = await Promise.allSettled(stopping.map((key) => stopE2eBrowser(key, entries)));
    settled.forEach((result, index) => {
      if (result.status === 'rejected')
        logClaudeFailure(log, {
          step: 'e2e_browser_marker',
          reason: result.reason?.code,
          ticket: stopping[index],
        });
    });
    const sessionsOf = entries ? phaseSessionsOf(keys, entries) : null;
    return {
      listing: entries ? 'ok' : 'unavailable',
      updatedAt: now(),
      tickets: Object.fromEntries(keys.map((key) => [key, ticketEntry(key, entries)])),
      lastActive: sessionsOf ? await lastActiveOf(sessionsOf) : {},
      sessionIds: sessionsOf ? sessionIdsOf(sessionsOf) : {},
    };
  }

  // Renders the saved (or built-in) prompt named `name` for ticket `key`, without writing state or
  // starting a session. For `e2e` with a `browserId`, resolves the running browser's port from the
  // DevTools registry; without one, `{PORT}` stays literal.
  async function renderPrompt({ key, name, browserId } = {}) {
    if (!isTicketKey(key)) throw invalid('INVALID_TICKET', 'Invalid ticket.');
    if (!PROMPT_NAMES.includes(name)) throw invalid('INVALID_PROMPT', 'Invalid prompt.');
    if (
      browserId !== undefined &&
      (name !== 'e2e' || typeof browserId !== 'string' || !BROWSER_ID.test(browserId))
    )
      throw invalid('INVALID_TICKET', 'Invalid browser.');
    const template = promptTemplate(name);
    if (!template) throw refused('prompt_unreadable');
    const port = browserId !== undefined ? await e2ePort(browserId) : undefined;
    const values = {
      KEY: key,
      SLUG: key.toLowerCase(),
      ...(STATUS_FILE_PROMPTS.includes(name) && { STATUS_FILE: statusPath(key) }),
      ...(port !== undefined && { PORT: port }),
    };
    return { ok: true, key, name, text: fill(template, values) };
  }

  return {
    list,
    launch,
    answer,
    approve,
    continueSession,
    rereview,
    launchedName,
    renderPrompt,
    syncAcpSessionState,
  };
}
