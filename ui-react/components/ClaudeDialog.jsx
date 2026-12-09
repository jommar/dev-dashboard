// ClaudeDialog.jsx — the one Claude menu for My Tickets, opened by a card's icon. A native modal
// <dialog> rather than a popup in the card: cards and columns clip overflow, and a card that
// remounts would lose its state. The panel mounts it only while a ticket is open (keyed by the
// ticket), so its drafts, errors and copy status begin empty each time.
// The header holds the key and summary and the state as a pill (a mark and a word). The body opens
// with the workflow as three steps in order, Investigate and plan, Approve plan, Implement plan
// (ClaudeSteps.jsx says where each stands): each step is its state word, its one button and, when it
// has a session, a "Go to session" chip. Only the step to act on now has the primary button; a plan
// that exists and is approved makes Investigate and plan a quiet re-run, and Approve becomes a done
// step ("Approved 7:39 AM") rather than a disabled button. Why a step is off is one line under the
// strip (a reason that two steps share is said once). A send's outcome is a short inline message
// beside its action that can be dismissed and clears once the ticket stops working. Groom ticket, E2E
// check and Request code review sit apart as one row of independent actions, each with its own
// session chip (the E2E button opens E2eCheckDialog over this one), and what each does and left
// follows the row. When the
// planning session asked questions they follow as cards, with the progress, the bar and Resend
// answers (sends the saved answers again, even unchanged) above them. The footer stays in view
// beside the body's scroll: Prompts (on the left), the progress and the last save's result, Save
// answers (linked to the questions form by its id) and Close. Prompts swaps the body for the prompt
// editor, still in this one dialog: the footer then holds Back (the same button, so it keeps focus)
// and Close, and everything this component holds (answer drafts, copy status, the last send result)
// is there when Back returns.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button, DashboardTooltip } from './Primitives.jsx';
import { QuestionOptions } from './QuestionOptions.jsx';
import { ClaudePromptsEditor } from './ClaudePromptsEditor.jsx';
import { ClaudeAcpPrompt } from './ClaudeAcpPrompt.jsx';
import {
  ACP_PRESETS,
  acpOverrideOptions,
  getAcpPreference,
  labelForAcpAgent,
  matchAcpPresetByCommand,
  setAcpPreference,
} from '../lib/acp-preference.js';
import { CopyPromptButton } from './CopyPromptButton.jsx';
import { UseInServices } from './UseInServices.jsx';
import { LazyDialog } from './ScreenSlot.jsx';
import { lazyScreen } from '../lib/lazy-screen.js';
import { useHarness } from '../lib/harness-context.js';
import {
  BUTTON_CLASS,
  DismissButton,
  SessionChip,
  StatePill,
  StatusMark,
  VerdictChip,
  workflowSteps,
} from './ClaudeSteps.jsx';
import { copyText } from '../../ui/dom.js';
import { chatHref } from '../../ui/chat-stream.js';
import { answerForOther, parseOptions } from '../../ui/question-options.js';
import { say } from '../../ui/harness.js';
import { useClaudeUsage } from '../hooks/useClaudeUsage.js';
import { tokensLabel } from '../../ui/format-tokens.js';

// Two on-demand dialogs load when first opened (the viewer drags in the markdown renderer, the E2E
// check the DevTools viewer), so neither is in the first-paint bundle. LazyDialog shows nothing while
// a chunk loads (the dialog opens once it arrives) and a modal with Reload if it cannot.
const ArtifactViewer = lazyScreen(() => import('./ArtifactViewer.jsx'), 'ArtifactViewer');
const E2eCheckDialog = lazyScreen(() => import('./E2eCheckDialog.jsx'), 'E2eCheckDialog');

const INVESTIGATE = 'investigate-and-plan';
const IMPLEMENT = 'implement-plan';
const GROOM = 'groom';
const E2E = 'e2e-ticket-check';
const REVIEW_REQUEST = 'request-review';
const BROWSER_GONE_TEXT = 'That browser is no longer running. Launch a new one.';
// The refusals that say the e2e check's browser is gone, so the dialog starts over from step 1.
const BROWSER_GONE = ['browser_not_found', 'browser_not_running'];

// Why an action is blocked or failed, as one sentence. The server sends the reason; the wording is
// the dashboard's, and it serves both the hint beside a disabled item and the line after a failure.
const REASON_TEXT = {
  untrusted_workspace:
    '{name} does not trust ~/pathwise yet. Run {command} there once and accept the trust prompt.',
  timed_out: '{name} took too long to start. Check Go to session before launching again.',
  spawn_failed: 'Could not start {name}. Is the {command} command installed?',
  listing_unavailable: '{name} status is unavailable.',
  session_running: '{A} {name} session is already running for this ticket.',
  browser_not_found: BROWSER_GONE_TEXT,
  browser_not_running: BROWSER_GONE_TEXT,
  investigate_running: 'Investigate and plan is still running.',
  implement_running: 'Implement plan is running.',
  session_not_found: 'The {name} session could not be found.',
  live_at_resume: 'The {name} session is still running.',
  resume_failed: 'The {name} session could not be resumed.',
  answers_not_sent:
    'All questions are answered, but they have not been sent to the session. Press Save answers to send them.',
  not_failed: 'Continue is only for a session that ended without finishing.',
  plan_not_done: '{name} has not marked the plan done. Check the session before implementing.',
  not_approved: 'Approve the plan first.',
  already_approved: 'The plan is approved.',
  implement_started: 'Implement plan has started.',
  not_planned: 'Run Investigate and plan first.',
  plan_missing: 'The plan file was not found.',
  questions_unanswered: 'Answer the open questions first.',
  status_unreadable: "The ticket's status file cannot be read.",
  prompt_unreadable:
    "A custom prompt file could not be used. Fix or remove it in the dashboard's prompts folder.",
  harness_unsupported: 'This action is not available with {label}.',
};

// The note under the workflow strip for a groom that is not ready (keys are the closed enum;
// a ready or unknown value has no note).
const GROOM_WARNING = Object.freeze({
  NEEDS_INFO: 'Groom found open decisions.',
  BLOCKED: 'Groom found this ticket blocked.',
});

// What a save says about routing the answers to the session, by the server's `send` outcome.
const SKIPPED_TEXT = {
  unchanged: 'Saved. The answers had not changed, so nothing was sent.',
  not_planned: 'Saved. The plan is not ready yet, so nothing was sent.',
  implement_started: 'Saved. Implement plan has started, so nothing was sent.',
};

function approveText({ send }, reasonText, harness) {
  if (send?.status === 'sent') return say('Approval sent. {name} is checking the plan.', harness);
  const why = reasonText[send?.reason]?.replace(/\.$/, '') ?? 'the session could not be reached';
  return `Approval not sent: ${why}. Press Approve plan to retry.`;
}

function continueText({ send }, reasonText, harness) {
  if (send?.status === 'sent') {
    return say('Continue sent. {name} is picking up where it stopped.', harness);
  }
  const why = reasonText[send?.reason]?.replace(/\.$/, '') ?? 'the session could not be reached';
  return `Continue not sent: ${why}. Press Continue to retry.`;
}

function sendText({ send, ticket }, reasonText, harness) {
  if (send?.status === 'sent') return say('Answers sent. {name} is updating the plan.', harness);
  if (send?.status === 'failed') {
    const why = reasonText[send.reason].replace(/\.$/, '');
    return `Answers saved, but they could not be sent: ${why}. Save again to retry.`;
  }
  if (send?.reason === 'incomplete') {
    const open = ticket.unanswered;
    return `Saved. ${open} question${open === 1 ? ' still needs' : 's still need'} an answer; nothing was sent.`;
  }
  return SKIPPED_TEXT[send?.reason];
}

// A ticket the server lists nothing for has not been started.
const NOT_STARTED = {
  questions: [],
  goTo: { investigate: null, implement: null, groom: null },
  groom: { state: 'none', reason: null },
  blocks: {
    investigate: null,
    implement: 'not_planned',
    answer: 'no_questions',
    resend: 'no_questions',
    approve: 'not_planned',
    groom: null,
  },
};

// A path that may wrap, but only after a slash: a break inside a name reads as two names.
const breakAtSlashes = (path) =>
  path.split('/').flatMap((part, index) => (index ? ['/', <wbr key={index} />, part] : [part]));

const failureText = ({ errors, error }, reasonText, harness) =>
  reasonText[errors?.[0]] ?? error ?? say('The {name} request failed.', harness);

const STEP_LABEL = {
  investigate: 'Investigate and plan',
  approve: 'Approve plan',
  implement: 'Implement plan',
};
// The shorter name a reason line leads with.
const STEP_SHORT = { investigate: 'Investigate', approve: 'Approve', implement: 'Implement' };
const QUESTION_PHASE_LABEL = {
  [INVESTIGATE]: STEP_LABEL.investigate,
  [IMPLEMENT]: STEP_LABEL.implement,
};
const HINT_TESTID = {
  investigate: 'claude-action-hint-investigate',
  approve: 'claude-approve-hint',
  implement: 'claude-action-hint-implement',
};

// The reason an independent action is off is shown under the row; what each action does is its
// tooltip (hover or keyboard focus), and stays in the page as screen-reader text, linked to its button.
const INDEPENDENT_HINTS = [
  { side: 'groom', testId: 'claude-action-hint-groom' },
  { side: 'e2e', testId: 'claude-action-hint-e2e' },
  { side: 'reviewRequest', testId: 'claude-action-hint-review-request' },
];
const INDEPENDENT_NOTES = {
  groom: {
    testId: 'claude-groom-note',
    text: 'Groom ticket works on any ticket, on its own. Needs no plan and changes nothing in Jira until you say so.',
  },
  e2e: {
    testId: undefined,
    text: 'E2E check opens a new browser for you to sign in to, then runs the check on this ticket without you.',
  },
  reviewRequest: {
    testId: 'claude-review-request-note',
    text: 'Request code review commits the work, checks the acceptance criteria against local data, opens the pull request, moves the ticket in Jira and asks developers for review in Slack.',
  },
};

function AcpStepBadge({ acpSessions, acpMeta, phase, onClose }) {
  const session = acpSessions?.[phase];
  if (!session) return null;
  const meta = typeof session === 'object' ? session : acpMeta?.[phase];
  const label = meta?.label || meta?.agent;
  const id = typeof session === 'string' ? session : session.sessionId;
  const shortId = id ? id.slice(0, 8) : '';
  if (!label && !shortId) return null;
  const icon = (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path
        d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.5L3.5 14v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
  const content = (
    <>
      {icon}
      <span className="claude-step-acp-text">
        {label}
        {label && shortId ? ' · ' : ''}
        {shortId && <span className="claude-step-acp-id">{shortId}</span>}
      </span>
    </>
  );
  if (id) {
    return (
      <DashboardTooltip title="Open live ACP chat">
        <a
          className="claude-step-acp"
          href={chatHref(id)}
          onClick={onClose}
          data-testid={`claude-step-acp-${phase}`}
        >
          {content}
        </a>
      </DashboardTooltip>
    );
  }
  return (
    <span className="claude-step-acp" data-testid={`claude-step-acp-${phase}`}>
      {content}
    </span>
  );
}

// One button of the independent row, with its session chip once the action has a session. The note
// is the button's tooltip; a span carries it so a disabled button still shows it on hover.
function IndependentAction({
  label,
  testId,
  phase,
  note,
  noteId,
  disabled,
  hasSession,
  acpSessions,
  acpMeta,
  onRun,
  onGoTo,
  onClose,
  ticketKey,
  promptName,
  copyTestId,
  onPromptCopied,
  onPromptCopyFailed,
  onPromptError,
}) {
  return (
    <div className="claude-independent-cell">
      <span className="claude-independent-primary">
        <DashboardTooltip title={note} describeChild>
          <span className="claude-independent-tip">
            <Button
              className="subtle claude-groom-run"
              data-testid={testId}
              aria-describedby={noteId}
              disabled={disabled}
              onClick={onRun}
            >
              {label}
            </Button>
          </span>
        </DashboardTooltip>
        {promptName && (
          <CopyPromptButton
            variant="icon"
            ticketKey={ticketKey}
            name={promptName}
            testId={copyTestId}
            label={`Copy ${label.toLowerCase()} prompt`}
            onCopied={onPromptCopied}
            onCopyFailed={onPromptCopyFailed}
            onError={onPromptError}
          />
        )}
      </span>
      {(hasSession || acpSessions?.[phase]) && (
        <span className="claude-independent-meta">
          {hasSession && <SessionChip phase={phase} onGoTo={onGoTo} />}
          <AcpStepBadge
            acpSessions={acpSessions}
            acpMeta={acpMeta}
            phase={phase}
            onClose={onClose}
          />
        </span>
      )}
    </div>
  );
}

export function ClaudeDialog({
  ticketKey,
  summary,
  entry: listed,
  onClose,
  launch,
  answer,
  approve,
  continueSession,
  sessionIds,
}) {
  const harness = useHarness();
  const reasonText = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(REASON_TEXT).map(([code, text]) => [code, say(text, harness)]),
      ),
    [harness],
  );
  const entry = listed ?? NOT_STARTED;
  const { blocks, questions, goTo } = entry;
  // The tokens this ticket's sessions have used, asked for once when the dialog opens (it is mounted
  // only while open) and carrying every phase's session id; nothing while there is no session.
  const { total: usageTotal } = useClaudeUsage({
    sessions: [...new Set(Object.values(sessionIds ?? {}))],
    active: true,
  });
  const dialogRef = useRef(null);
  // The panel passes fresh callbacks on every render; a ref keeps the Esc listener from being
  // torn down and rebuilt on each poll.
  const close = useRef(onClose);
  close.current = onClose;
  const closeButton = useRef(null);
  // Whether the press that ended in a click began on the backdrop: a drag that starts in an answer
  // field and is released over the backdrop clicks the <dialog> too, and must not close it.
  const pressedBackdrop = useRef(false);
  const titleId = useId();
  const formId = useId();
  const hintId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [drafts, setDrafts] = useState({});
  const [sendResult, setSendResult] = useState('');
  const [approveResult, setApproveResult] = useState('');
  const [continueResult, setContinueResult] = useState('');
  const [copy, setCopy] = useState(null);
  const [editingPrompts, setEditingPrompts] = useState(false);
  const [acpPresets, setAcpPresets] = useState(ACP_PRESETS);
  const [acpAgentState, setAcpAgentState] = useState(() => getAcpPreference());
  const [acpPrompt, setAcpPrompt] = useState('');
  const [acpSessionId, setAcpSessionId] = useState('');
  const [acpMessages, setAcpMessages] = useState([]);
  const [acpStopReason, setAcpStopReason] = useState('');
  const [acpError, setAcpError] = useState('');
  const [acpSending, setAcpSending] = useState(false);
  // The Markdown viewer opened over this dialog: `{ name }` is the file to open first (or null).
  const [viewing, setViewing] = useState(null);
  // The e2e check's two-step dialog, opened over this one.
  const [checking, setChecking] = useState(false);
  const closeChecking = useCallback(() => setChecking(false), []);
  const closeViewer = useCallback(() => setViewing(null), []);

  // Open once, trap focus (the browser does that for a modal) and give focus back to the ticket's
  // icon, which the key fully determines (a click does not focus a button in every browser).
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    // Esc closes through the parent state, the same path as the Close button.
    const cancel = (event) => {
      event.preventDefault();
      close.current();
    };
    dialog.addEventListener('cancel', cancel);
    const controller = new AbortController();
    fetch('/api/claude/acp/agents', { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (controller.signal.aborted || !Array.isArray(data?.agents) || !data.agents.length) {
          return;
        }
        setAcpPresets(
          data.agents.map((item) => ({
            id: item.id,
            label: item.label,
            defaultCommand: item.defaultCommand,
          })),
        );
      })
      .catch(() => {
        /* Keep built-in preset defaults if hydration is aborted or unavailable. */
      });
    return () => {
      controller.abort('unmount');
      dialog.removeEventListener('cancel', cancel);
      if (dialog.open) dialog.close();
      document
        .querySelector(`[data-testid="claude-icon-${CSS.escape(ticketKey)}"]`)
        ?.focus({ preventScroll: true });
    };
  }, [ticketKey]);

  // A control that has just been disabled (the item that was clicked, while it runs and once the
  // session works) must not keep keyboard focus: it moves to Close.
  useEffect(() => {
    const focused = document.activeElement;
    if (!focused || focused === document.body || focused.disabled) closeButton.current?.focus();
  }, [
    busy,
    blocks.investigate,
    blocks.implement,
    blocks.answer,
    blocks.approve,
    blocks.groom,
    blocks.e2e,
    blocks.reviewRequest,
    blocks.continue,
  ]);

  // A send's message is about the session that was working on it: once the ticket stops working it
  // is out of date ("Approval sent. Claude is checking the plan." under a plan that is ready), so it
  // goes. It can also be dismissed, and the next action replaces it.
  const lastState = useRef(entry.state);
  useEffect(() => {
    if (lastState.current === 'working' && entry.state !== 'working') {
      setSendResult('');
      setApproveResult('');
      setContinueResult('');
    }
    lastState.current = entry.state;
  }, [entry.state]);

  const run = async (action) => {
    setBusy(true);
    setError('');
    const result = await action();
    setBusy(false);
    if (!result.ok) setError(failureText(result, reasonText, harness));
    return result;
  };

  const acpOpts = acpOverrideOptions(acpAgentState);
  const handleAcpAgentSelect = (event) => {
    const nextAgent = event.target.value;
    let nextCommand = acpAgentState.command;
    if (nextAgent !== 'custom') {
      const preset = acpPresets.find((item) => item.id === nextAgent);
      if (preset) nextCommand = preset.defaultCommand;
    }
    const next = {
      agent: nextAgent,
      command: nextCommand,
      label: labelForAcpAgent(nextAgent, acpPresets),
    };
    setAcpAgentState(next);
    setAcpSessionId('');
    setAcpStopReason('');
    setAcpError('');
    setAcpPreference(next);
  };
  const handleAcpCommandInput = (event) => {
    const nextCommand = event.target.value;
    const matched = matchAcpPresetByCommand(nextCommand, acpPresets);
    const nextAgent = matched ? matched.id : 'custom';
    const next = {
      agent: nextAgent,
      command: nextCommand,
      label: labelForAcpAgent(nextAgent, acpPresets),
    };
    setAcpAgentState(next);
    setAcpSessionId('');
    setAcpStopReason('');
    setAcpError('');
    setAcpPreference(next);
  };

  // Only what differs from the saved answer is sent.
  const changed = Object.fromEntries(
    questions
      .filter(({ id, answer: saved }) => Object.hasOwn(drafts, id) && drafts[id] !== (saved ?? ''))
      .map(({ id }) => [id, drafts[id]]),
  );
  const dirty = Object.keys(changed).length > 0;
  // With nothing changed, Save still asks the server to try sending (the retry of an unsent set).
  const save = async (event) => {
    event.preventDefault();
    setSendResult('');
    const result = await run(() => answer(ticketKey, dirty ? changed : [], acpOpts));
    if (!result.ok) return;
    setSendResult(sendText(result, reasonText, harness));
    // The saved drafts are dropped; whatever was typed while the request ran is kept.
    setDrafts((current) =>
      Object.fromEntries(Object.entries(current).filter(([id, text]) => changed[id] !== text)),
    );
  };

  // Sends the saved answers again, whether or not they changed; unsaved edits stay as drafts.
  const resend = async () => {
    setSendResult('');
    const result = await run(() => answer(ticketKey, [], { resend: true, ...acpOpts }));
    if (result.ok) setSendResult(sendText(result, reasonText, harness));
  };

  const approvePlan = async () => {
    setApproveResult('');
    const result = await run(() => approve(ticketKey, acpOpts));
    if (result.ok) setApproveResult(approveText(result, reasonText, harness));
  };

  // Messages the failed workflow session to carry on; the card follows the next poll.
  const continueRun = async () => {
    setContinueResult('');
    const result = await run(() => continueSession(ticketKey, acpOpts));
    if (result.ok) setContinueResult(continueText(result, reasonText, harness));
  };

  // The e2e dialog's Start: a refusal comes back as the sentence to show, whether to start over and
  // whether the browser is no longer the dialog's to stop (after a timeout a session may exist).
  const startE2e = async (browserId, e2eAcpOpts = acpOpts) => {
    const result = await launch(ticketKey, E2E, { browserId, ...e2eAcpOpts });
    if (result.ok) return result;
    return {
      ok: false,
      gone: BROWSER_GONE.includes(result.errors?.[0]),
      handedOver: result.errors?.[0] === 'timed_out',
      message: failureText(result, reasonText, harness),
    };
  };

  const copyCommand = async (side) => {
    const command = goTo[side].command;
    setCopy({ side, command, copied: await copyText(command) });
  };
  const clearPromptError = () => setError('');
  const handlePromptCopyFailed = () => setError("Couldn't copy the prompt to the clipboard.");
  const handlePromptError = (result) => setError(failureText(result, reasonText, harness));
  // One status at a time, for the item last used: copying the other session's command replaces it.
  // A status for a command the poll has since replaced is not shown.
  const copied = copy?.command === goTo[copy?.side]?.command ? copy : null;

  const steps = workflowSteps(entry);
  const runs = {
    investigate: () => run(() => launch(ticketKey, INVESTIGATE, acpOpts)),
    approve: approvePlan,
    implement: () => run(() => launch(ticketKey, IMPLEMENT, acpOpts)),
  };
  const blockOf = {
    investigate: blocks.investigate,
    approve: entry.flags?.approved ? null : blocks.approve,
    implement: blocks.implement,
  };

  // Why each off step is off, one line each under the strip. A reason two steps share is said once
  // (the later one stays for assistive tech), and while a session works or the status is unavailable
  // the pill and the steps already say so, so the lines are for assistive tech only.
  const held = entry.state === 'working' || entry.state === 'unknown';
  const reasons = [];
  for (const { phase } of steps) {
    const text = reasonText[blockOf[phase]];
    if (!text) continue;
    const lead = reasons.find((reason) => reason.text === text);
    if (lead) lead.names.push(STEP_SHORT[phase]);
    reasons.push({ phase, text, names: [STEP_SHORT[phase]], quiet: held || Boolean(lead) });
  }
  const describedBy = (phase) => (reasonText[blockOf[phase]] ? `${hintId}-${phase}` : undefined);

  // The Resend hint is for what the lines under the strip do not already say.
  const resendText = reasonText[blocks.resend];
  const resendShown =
    dirty ||
    (Boolean(resendText) &&
      !held &&
      !reasons.some((reason) => !reason.quiet && reason.text === resendText));
  const answered = questions.filter(({ answer: saved }) => saved?.trim()).length;
  const liveText = Boolean(approveResult) || Boolean(continueResult) || Boolean(copied);

  return (
    <>
      <dialog
        ref={dialogRef}
        className="claude-dialog"
        aria-labelledby={titleId}
        data-testid="claude-dialog"
        onPointerDown={(event) => {
          pressedBackdrop.current = event.target === dialogRef.current;
        }}
        onClick={(event) => {
          // A backdrop click targets the <dialog> itself; everything inside it is a child.
          if (event.target === dialogRef.current && pressedBackdrop.current) close.current();
        }}
      >
        <header className="claude-dialog-head">
          <h3 className="claude-dialog-title" id={titleId} data-testid="claude-dialog-title">
            <span className="claude-dialog-key">{ticketKey}</span> {summary}
          </h3>
          {usageTotal?.total > 0 && (
            <span className="claude-dialog-usage" data-testid="claude-usage-total">
              {tokensLabel(usageTotal)}
            </span>
          )}
          <StatePill entry={listed} data-testid="claude-dialog-state" />
        </header>

        <div className="claude-dialog-body">
          {editingPrompts ? (
            <ClaudePromptsEditor ticketKey={ticketKey} />
          ) : (
            <>
              <div className="claude-acp-bar" data-testid="claude-acp-bar">
                <div className="claude-acp-controls">
                  <label className="claude-acp-field">
                    ACP Agent
                    <select
                      className="claude-acp-select"
                      data-testid="claude-acp-agent"
                      aria-label="ACP agent"
                      value={acpAgentState.agent}
                      disabled={acpSending || busy}
                      onChange={handleAcpAgentSelect}
                    >
                      {acpPresets.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {preset.label}
                        </option>
                      ))}
                      <option value="custom">Custom command</option>
                    </select>
                  </label>
                  <label className="claude-acp-field">
                    ACP Command
                    <input
                      type="text"
                      className="claude-acp-command"
                      data-testid="claude-acp-command"
                      aria-label="ACP command"
                      value={acpAgentState.command}
                      disabled={acpSending || busy}
                      autoComplete="off"
                      data-lpignore="true"
                      data-1p-ignore="true"
                      data-bwignore="true"
                      onChange={handleAcpCommandInput}
                    />
                  </label>
                </div>
              </div>

              <ol className="claude-steps" aria-label="Workflow">
                {steps.map((step) => (
                  <li
                    key={step.phase}
                    className="claude-step"
                    data-step={step.phase}
                    data-status={step.status}
                    aria-current={step.current ? 'step' : undefined}
                  >
                    <p className="claude-step-state">
                      <StatusMark status={step.status} />
                      <span
                        data-testid={
                          step.phase === 'approve' && entry.flags?.approved
                            ? 'claude-approved-note'
                            : `claude-step-state-${step.phase}`
                        }
                      >
                        {step.caption}
                      </span>
                    </p>
                    {/* Approving is done once approved: the step says so instead of a dead button. */}
                    {!(step.phase === 'approve' && entry.flags?.approved) && (
                      <Button
                        className={BUTTON_CLASS[step.variant]}
                        data-testid={
                          step.phase === 'approve'
                            ? 'claude-approve'
                            : `claude-action-${step.phase}`
                        }
                        disabled={busy || Boolean(blockOf[step.phase])}
                        aria-describedby={describedBy(step.phase)}
                        onClick={runs[step.phase]}
                      >
                        {STEP_LABEL[step.phase]}
                      </Button>
                    )}
                    <div className="claude-step-links">
                      {goTo[step.phase] && (
                        <SessionChip phase={step.phase} onGoTo={() => copyCommand(step.phase)} />
                      )}
                      <AcpStepBadge
                        acpSessions={entry.acpSessions}
                        acpMeta={entry.acp}
                        phase={step.phase}
                        onClose={onClose}
                      />
                      <CopyPromptButton
                        ticketKey={ticketKey}
                        name={step.phase}
                        testId={`claude-copy-prompt-${step.phase}`}
                        label={`Copy ${STEP_LABEL[step.phase].toLowerCase()} prompt`}
                        onCopied={clearPromptError}
                        onCopyFailed={handlePromptCopyFailed}
                        onError={handlePromptError}
                      />
                    </div>
                    {/* Approving the plan unlocks this, so where the plan is stays in view. */}
                    {step.phase === 'implement' && entry.reason === 'plan_ready' && (
                      <span className="claude-step-note" data-testid="claude-plan-hint">
                        {breakAtSlashes(
                          `~/pathwise/.orchestrator/${ticketKey.toLowerCase()}/02-plan.md`,
                        )}
                      </span>
                    )}
                    {step.phase === 'implement' && entry.reason === 'plan_ready' && (
                      <button
                        type="button"
                        className="artifact-link"
                        data-testid="claude-view-plan"
                        onClick={() => setViewing({ name: '02-plan.md' })}
                      >
                        View plan
                      </button>
                    )}
                  </li>
                ))}
              </ol>

              <ul className="claude-reasons">
                {reasons.map(({ phase, text, names, quiet }) => (
                  <li key={phase} className={quiet ? 'sr-only' : undefined}>
                    <span className="claude-reason-step">{names.join(' · ')}</span>
                    <span id={`${hintId}-${phase}`} data-testid={HINT_TESTID[phase]}>
                      {text}
                    </span>
                  </li>
                ))}
              </ul>

              {/* A finished implement run's worktree can be run from the Services tab. */}
              {entry.phase === IMPLEMENT && entry.state === 'done' && (
                <UseInServices ticketKey={ticketKey} />
              )}

              {/* A failed workflow session: message it to finish, rather than start over. The key is
                there only for a failed one. */}
              {Object.hasOwn(blocks, 'continue') && (
                <div className="claude-continue">
                  <Button
                    className="subtle claude-groom-run"
                    data-testid="claude-action-continue"
                    disabled={busy || Boolean(blocks.continue)}
                    aria-describedby={`${hintId}-continue`}
                    onClick={continueRun}
                  >
                    Continue
                  </Button>
                  <CopyPromptButton
                    ticketKey={ticketKey}
                    name="continue"
                    testId="claude-copy-prompt-continue"
                    label="Copy continue prompt"
                    onCopied={clearPromptError}
                    onCopyFailed={handlePromptCopyFailed}
                    onError={handlePromptError}
                  />
                  <span
                    id={`${hintId}-continue`}
                    className="claude-action-hint"
                    data-testid="claude-action-hint-continue"
                  >
                    {reasonText[blocks.continue] ??
                      'Asks the same session to finish what is missing. Your answers are kept.'}
                  </span>
                </div>
              )}

              {/* A groom that is not ready, before any plan exists: a note, never a gate. */}
              {!entry.flags?.[INVESTIGATE] &&
                Object.hasOwn(GROOM_WARNING, entry.groom?.verdict) && (
                  <p className="claude-note" data-testid="claude-groom-warning">
                    {`${GROOM_WARNING[entry.groom.verdict]} You can still start Investigate and plan.`}
                  </p>
                )}

              {/* The live regions are always rendered, so a screen reader hears their text change
                rather than appear; with no text they take no room. */}
              <div className={`claude-live${liveText ? ' has-text' : ''}`}>
                <div className="claude-flash">
                  <p
                    className="claude-note claude-send-result"
                    role="status"
                    data-testid="claude-approve-result"
                  >
                    {approveResult}
                  </p>
                  {approveResult && <DismissButton onClick={() => setApproveResult('')} />}
                </div>
                <div className="claude-flash">
                  <p
                    className="claude-note claude-send-result"
                    role="status"
                    data-testid="claude-continue-result"
                  >
                    {continueResult}
                  </p>
                  {continueResult && <DismissButton onClick={() => setContinueResult('')} />}
                </div>
                <div className="claude-goto" role="status">
                  {copied?.copied && (
                    <span data-testid={`claude-goto-copied-${copied.side}`}>Copied</span>
                  )}
                  {copied?.copied === false && "Couldn't copy — copy the command manually"}
                </div>
                {copied?.copied === false && (
                  <input
                    className="claude-goto-fallback"
                    data-testid={`claude-goto-fallback-${copied.side}`}
                    readOnly
                    value={copied.command}
                    aria-label="Session command"
                    onFocus={(event) => event.currentTarget.select()}
                  />
                )}
              </div>

              {error && (
                <p className="claude-error" role="alert" data-testid="claude-error">
                  {error}
                </p>
              )}

              {/* The independent actions are not steps: each works on any ticket, on its own. One row of
                  buttons (each with its session chip), then what each does and what it left. */}
              <section className="claude-groom" aria-labelledby={`${hintId}-groom`}>
                <span className="claude-groom-title" id={`${hintId}-groom`}>
                  Independent
                </span>
                <div className="claude-groom-main">
                  <IndependentAction
                    label="Groom ticket"
                    note={INDEPENDENT_NOTES.groom.text}
                    noteId={`${hintId}-note-groom`}
                    testId="claude-action-groom"
                    phase="groom"
                    disabled={busy || Boolean(blocks.groom)}
                    hasSession={Boolean(goTo.groom)}
                    acpSessions={entry.acpSessions}
                    acpMeta={entry.acp}
                    onRun={() => run(() => launch(ticketKey, GROOM, acpOpts))}
                    onGoTo={() => copyCommand('groom')}
                    onClose={onClose}
                    ticketKey={ticketKey}
                    promptName={GROOM}
                    copyTestId="claude-copy-prompt-groom"
                    onPromptCopied={clearPromptError}
                    onPromptCopyFailed={handlePromptCopyFailed}
                    onPromptError={handlePromptError}
                  />
                  <IndependentAction
                    label="E2E check"
                    note={INDEPENDENT_NOTES.e2e.text}
                    noteId={`${hintId}-note-e2e`}
                    testId="claude-action-e2e"
                    phase="e2e"
                    disabled={busy || Boolean(blocks.e2e)}
                    hasSession={Boolean(goTo.e2e)}
                    acpSessions={entry.acpSessions}
                    acpMeta={entry.acp}
                    onRun={() => setChecking(true)}
                    onGoTo={() => copyCommand('e2e')}
                    onClose={onClose}
                  />
                  <IndependentAction
                    label="Request code review"
                    note={INDEPENDENT_NOTES.reviewRequest.text}
                    noteId={`${hintId}-note-reviewRequest`}
                    testId="claude-action-review-request"
                    phase="reviewRequest"
                    disabled={busy || Boolean(blocks.reviewRequest)}
                    hasSession={Boolean(goTo.reviewRequest)}
                    acpSessions={entry.acpSessions}
                    acpMeta={entry.acp}
                    onRun={() => run(() => launch(ticketKey, REVIEW_REQUEST, acpOpts))}
                    onGoTo={() => copyCommand('reviewRequest')}
                    onClose={onClose}
                    ticketKey={ticketKey}
                    promptName={REVIEW_REQUEST}
                    copyTestId="claude-copy-prompt-review-request"
                    onPromptCopied={clearPromptError}
                    onPromptCopyFailed={handlePromptCopyFailed}
                    onPromptError={handlePromptError}
                  />
                </div>
                {INDEPENDENT_HINTS.map(({ side, testId }) =>
                  reasonText[blocks[side]] ? (
                    <span key={side} className="claude-action-hint" data-testid={testId}>
                      {reasonText[blocks[side]]}
                    </span>
                  ) : null,
                )}
                {Object.entries(INDEPENDENT_NOTES).map(([side, { testId, text }]) => (
                  <span
                    key={side}
                    id={`${hintId}-note-${side}`}
                    className="sr-only"
                    data-testid={testId}
                  >
                    {text}
                  </span>
                ))}
                {/* Where each result is, once its session has finished. */}
                {entry.groom?.state === 'done' && (
                  <span className="claude-action-hint" data-testid="claude-groom-path">
                    {`~/pathwise/.orchestrator/${ticketKey.toLowerCase()}/groom.md`}
                  </span>
                )}
                {entry.groom?.state === 'done' && (
                  <button
                    type="button"
                    className="artifact-link"
                    data-testid="claude-view-groom"
                    onClick={() => setViewing({ name: 'groom.md' })}
                  >
                    View groom notes
                  </button>
                )}
                {entry.groom?.state === 'done' && (
                  <VerdictChip side="groom" label="Readiness" verdict={entry.groom.verdict} />
                )}
                {entry.e2e?.state === 'done' && (
                  <button
                    type="button"
                    className="artifact-link"
                    data-testid="claude-view-e2e"
                    onClick={() => setViewing({ name: 'e2e.md' })}
                  >
                    View e2e result
                  </button>
                )}
                {entry.e2e?.state === 'done' && (
                  <VerdictChip side="e2e" label="Verdict" verdict={entry.e2e.verdict} />
                )}
              </section>

              <ClaudeAcpPrompt
                ticketKey={ticketKey}
                agent={acpAgentState.agent}
                command={acpAgentState.command}
                presets={acpPresets}
                prompt={acpPrompt}
                onPromptChange={setAcpPrompt}
                sessionId={acpSessionId}
                onSessionIdChange={setAcpSessionId}
                messages={acpMessages}
                onMessagesChange={setAcpMessages}
                stopReason={acpStopReason}
                onStopReasonChange={setAcpStopReason}
                error={acpError}
                onErrorChange={setAcpError}
                onSendingChange={setAcpSending}
              />

              {entry.reason === 'answers_not_sent' && (
                <p className="claude-note" data-testid="claude-answers-hint">
                  {reasonText.answers_not_sent}
                </p>
              )}

              {questions.length > 0 && (
                <form
                  id={formId}
                  className="claude-questions"
                  data-testid="claude-questions"
                  onSubmit={save}
                >
                  <div className="claude-questions-head">
                    <h4 className="claude-section-title">Questions</h4>
                    <span className="claude-progress-count" aria-hidden="true">
                      {answered}/{questions.length}
                    </span>
                    <span className="claude-progress" aria-hidden="true">
                      <span style={{ width: `${(answered / questions.length) * 100}%` }} />
                    </span>
                    {/* The saved answers again, even unchanged, for a send that never arrived. */}
                    <Button
                      type="button"
                      className="subtle claude-resend"
                      data-testid="claude-questions-resend"
                      disabled={busy || Boolean(blocks.resend) || dirty}
                      aria-describedby={`${hintId}-resend`}
                      onClick={resend}
                    >
                      Resend answers
                    </Button>
                  </div>
                  <p
                    id={`${hintId}-resend`}
                    className={`claude-note${resendShown ? '' : ' sr-only'}`}
                    data-testid="claude-resend-hint"
                  >
                    {dirty
                      ? 'Save your changes first.'
                      : (reasonText[blocks.resend] ??
                        'Sends the saved answers to the session again, even if unchanged.')}
                  </p>
                  <p className="claude-note">
                    Save as you go. Nothing is sent to the session until every question has an
                    answer.
                  </p>
                  <ol className="claude-question-list">
                    {questions.map(({ id, question, answer: saved, phase }, index) => {
                      // Lettered options in the text show as choices; the answer is still the box.
                      const parsed = parseOptions(question);
                      const value = Object.hasOwn(drafts, id) ? drafts[id] : (saved ?? '');
                      const setAnswer = (text) =>
                        setDrafts((current) => ({ ...current, [id]: text }));
                      return (
                        <li key={id} className="claude-question">
                          {/* The number, the phase and the tick sit outside the label, so its name is the question. */}
                          <div className="claude-question-head">
                            <span className="claude-question-number" aria-hidden="true">
                              {index + 1}
                            </span>
                            <label htmlFor={`${formId}-${id}`} id={`${formId}-${id}-text`}>
                              {parsed ? parsed.stem : question}
                            </label>
                            <span
                              className="claude-question-phase"
                              data-testid={`claude-question-phase-${id}`}
                            >
                              {QUESTION_PHASE_LABEL[phase ?? INVESTIGATE]}
                            </span>
                            {saved?.trim() && (
                              <span
                                className="claude-question-answered"
                                role="img"
                                aria-label="Answered"
                                data-testid={`claude-question-answered-${id}`}
                              >
                                <svg
                                  width="14"
                                  height="14"
                                  viewBox="0 0 16 16"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="1.8"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  aria-hidden="true"
                                  focusable="false"
                                >
                                  <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
                                </svg>
                              </span>
                            )}
                          </div>
                          {parsed && (
                            <QuestionOptions
                              name={`${formId}-${id}-option`}
                              labelledBy={`${formId}-${id}-text`}
                              options={parsed.options}
                              value={value}
                              disabled={Boolean(blocks.answer)}
                              onPick={setAnswer}
                              onOther={() => {
                                setAnswer(answerForOther(value, parsed.options));
                                document.getElementById(`${formId}-${id}`)?.focus();
                              }}
                            />
                          )}
                          <textarea
                            id={`${formId}-${id}`}
                            className="claude-question-input"
                            data-testid={`claude-question-${id}`}
                            rows={2}
                            maxLength={2000}
                            placeholder={parsed ? 'Or write your own answer' : undefined}
                            autoComplete="off"
                            data-lpignore="true"
                            data-1p-ignore="true"
                            data-bwignore="true"
                            value={value}
                            disabled={Boolean(blocks.answer)}
                            onChange={(event) => setAnswer(event.target.value)}
                          />
                        </li>
                      );
                    })}
                  </ol>
                </form>
              )}
            </>
          )}
        </div>

        <footer className="claude-dialog-foot">
          {/* One button for both views, so the keyboard focus it holds survives the swap. */}
          <div className="claude-dialog-foot-start">
            <Button
              className="subtle"
              data-testid={editingPrompts ? 'claude-prompts-back' : 'claude-prompts-open'}
              onClick={() => setEditingPrompts(!editingPrompts)}
            >
              {editingPrompts ? 'Back' : 'Prompts'}
            </Button>
            {!editingPrompts && (
              <Button
                className="subtle"
                aria-haspopup="dialog"
                data-testid="claude-files-open"
                onClick={() => setViewing({ name: null })}
              >
                Files
              </Button>
            )}
          </div>
          {!editingPrompts && questions.length > 0 && (
            <>
              <div className="claude-dialog-foot-status">
                <p className="claude-note" data-testid="claude-questions-progress">
                  {`${answered} of ${questions.length} answered`}
                </p>
                {/* Always rendered, so a screen reader hears its text change rather than appear. */}
                <div className="claude-flash">
                  <p
                    className="claude-note claude-send-result"
                    role="status"
                    data-testid="claude-send-result"
                  >
                    {sendResult}
                  </p>
                  {sendResult && <DismissButton onClick={() => setSendResult('')} />}
                </div>
              </div>
              <Button
                type="submit"
                form={formId}
                className="primary"
                data-testid="claude-questions-save"
                disabled={busy || Boolean(blocks.answer) || !(dirty || entry.unsent)}
              >
                Save answers
              </Button>
            </>
          )}
          <Button
            ref={closeButton}
            data-testid="claude-dialog-close"
            onClick={() => close.current()}
          >
            Close
          </Button>
        </footer>
      </dialog>
      {checking && (
        <LazyDialog label="The E2E check" onClose={closeChecking}>
          <E2eCheckDialog ticketKey={ticketKey} start={startE2e} onClose={closeChecking} />
        </LazyDialog>
      )}
      {viewing && (
        <LazyDialog label="The artifact viewer" onClose={closeViewer}>
          <ArtifactViewer ticketKey={ticketKey} initialName={viewing.name} onClose={closeViewer} />
        </LazyDialog>
      )}
    </>
  );
}
