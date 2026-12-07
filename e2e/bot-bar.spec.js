import { test, expect } from './fixtures.js';
import { claudeEntry, settingsData, ticketBoardData } from './data.js';
import { roamFor, walkStretch } from '../ui/bot-bar.js';

// The bot bar: one mascot per Claude session (investigate, implement, review, groom, e2e, reviewRequest) of a ticket
// in the active Jira sprint, on every screen, polling /api/claude/tickets itself and asking /api/active-sprint-tickets
// which of its tickets are in an active sprint. Invented tickets only.
//   BOT-1  implement session working      -> "BOT-1 implement: working"
//   BOT-2  review session waiting         -> "BOT-2 review: idle"
//   BOT-3  review session done            -> "BOT-3 review: done"
//   BOT-4  implement session failed       -> "BOT-4 implement: failed"
//   BOT-5  nothing ever started (investigate none, groom none, review none): no bot
//   BOT-6  implement session unknown: no bot
//   BOT-7  review done and BOT-8 implement done, but in no active sprint: no bot
//          (a live session of such a ticket would get a bot: see `isLive` in `inActiveSprint`)
//   The active sprint holds BOT-1 to BOT-6.
const SESSIONS = {
  'BOT-1': claudeEntry('working', 'running', { phase: 'implement-plan' }),
  'BOT-2': claudeEntry('none', null, {
    review: { state: 'waiting', reason: 'blocked' },
  }),
  'BOT-3': claudeEntry('none', null, {
    review: { state: 'done', reason: 'finished' },
  }),
  'BOT-4': claudeEntry('failed', 'ended_without_flag', { phase: 'implement-plan' }),
  'BOT-5': claudeEntry('none', null),
  'BOT-6': claudeEntry('unknown', 'listing_unavailable', { phase: 'implement-plan' }),
  'BOT-7': claudeEntry('none', null, { review: { state: 'done', reason: 'finished' } }),
  'BOT-8': claudeEntry('done', 'implemented', { phase: 'implement-plan' }),
};
const IN_SPRINT = ['BOT-1', 'BOT-2', 'BOT-3', 'BOT-4', 'BOT-5', 'BOT-6'];
const SPRINT_POLL_MS = 5 * 60 * 1000;
// The sessions and the active sprint the mocked dashboard reports.
const seed = ({ data }, { sessions = SESSIONS, sprint = IN_SPRINT } = {}) => {
  Object.assign(data.claude.tickets, sessions);
  data.claude.activeSprint.keys = [...sprint];
};
const NAMES = [
  'BOT-1 implement: working',
  'BOT-2 review: idle',
  'BOT-3 review: done',
  'BOT-4 implement: failed',
];
const bots = (page) => page.getByTestId('bot-bar').getByRole('button', { name: /^BOT-\d+ / });

test('the bot bar shows one bot per implement or review session on every screen', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  await page.goto('/#/home');
  const names = async () =>
    (await bots(page).evaluateAll((all) => all.map((el) => el.getAttribute('aria-label')))).sort();
  await expect.poll(names).toEqual([...NAMES].sort());
  for (const route of ['services', 'prs', 'my-tickets']) {
    await page.goto(`/#/${route}`);
    await expect.poll(names).toEqual([...NAMES].sort());
  }
  // An overlay: it never scrolls the page sideways and takes no room.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  const bar = await page.getByTestId('bot-bar').boundingBox();
  expect(bar.y + bar.height).toBeCloseTo(900, 0);
  // Its reads say who asked, so the boards' own reads stay countable.
  expect(
    dashboard.requests.some(({ path }) => path === '/api/claude/tickets?surface=bot-bar'),
  ).toBe(true);
});

test('a bot opens the Claude dialog of its session, and a finished one can be dismissed', async ({
  page,
  dashboard,
}) => {
  // Still poses: a walking bot is a moving target, which Playwright will not click.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  seed(dashboard);
  await page.goto('/#/services');
  await expect(bots(page)).toHaveCount(4);
  await page.getByRole('button', { name: 'BOT-2 review: idle' }).click();
  await expect(page.getByTestId('prs-claude-dialog')).toBeVisible();
  await expect(page.getByTestId('prs-claude-dialog-title')).toContainText('BOT-2');
  await page.getByTestId('prs-claude-dialog-close').click();
  await page.getByRole('button', { name: 'BOT-1 implement: working' }).click();
  await expect(page.getByTestId('claude-dialog')).toBeVisible();
  await page.getByTestId('claude-dialog-close').click();
  // A working bot has no dismiss control; a done and a failed one do.
  await expect(page.getByTestId('bot-bar-dismiss-BOT-1-implement')).toHaveCount(0);
  await page.getByRole('button', { name: 'Dismiss BOT-3 review: done' }).click();
  await expect(bots(page)).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'BOT-3 review: done' })).toHaveCount(0);
});

test('an e2e bot opens the Claude dialog on the E2E row, and a finished one can be dismissed', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  seed(dashboard, {
    sessions: {
      'BOT-9': claudeEntry('none', null, { e2e: { state: 'working', reason: 'running' } }),
      'BOT-10': claudeEntry('none', null, { e2e: { state: 'done', reason: 'finished' } }),
    },
    sprint: ['BOT-9', 'BOT-10'],
  });
  await page.goto('/#/services');
  await expect(bots(page)).toHaveCount(2);
  await expect(page.getByTestId('bot-bar-bot-BOT-9-e2e')).toHaveAccessibleName(
    'BOT-9 e2e: working',
  );
  await page.getByTestId('bot-bar-bot-BOT-9-e2e').click();
  const dialog = page.getByTestId('claude-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('claude-dialog-title')).toContainText('BOT-9');
  // The E2E row is where this session lives: its own session is running, so it is held.
  await expect(dialog.getByTestId('claude-action-e2e')).toBeDisabled();
  await page.getByTestId('claude-dialog-close').click();
  // A working bot has no dismiss control; a done one does.
  await expect(page.getByTestId('bot-bar-dismiss-BOT-9-e2e')).toHaveCount(0);
  await page.getByTestId('bot-bar-dismiss-BOT-10-e2e').click();
  await expect(bots(page)).toHaveCount(1);
  await expect(page.getByTestId('bot-bar-bot-BOT-10-e2e')).toHaveCount(0);
});

test('investigate and groom sessions get a bot too, and the bot opens the Claude dialog', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  seed(dashboard, {
    sessions: {
      'BOT-11': claudeEntry('working', 'running'),
      'BOT-12': claudeEntry('none', null, { groom: { state: 'working', reason: 'running' } }),
    },
    sprint: ['BOT-11', 'BOT-12'],
  });
  await page.goto('/#/services');
  await expect(bots(page)).toHaveCount(2);
  await expect(page.getByTestId('bot-bar-bot-BOT-11-investigate')).toHaveAccessibleName(
    'BOT-11 investigate: working',
  );
  await expect(page.getByTestId('bot-bar-bot-BOT-12-groom')).toHaveAccessibleName(
    'BOT-12 groom: working',
  );
  await page.getByTestId('bot-bar-bot-BOT-11-investigate').click();
  await expect(page.getByTestId('claude-dialog')).toBeVisible();
  await expect(page.getByTestId('claude-dialog-title')).toContainText('BOT-11');
});

test('the bar is absent when no session qualifies, and a session appears on the next poll', async ({
  page,
  dashboard,
}) => {
  await page.clock.install();
  seed(dashboard, { sessions: { 'BOT-5': SESSIONS['BOT-5'], 'BOT-6': SESSIONS['BOT-6'] } });
  await page.goto('/#/home');
  await expect
    .poll(() => dashboard.requests.some(({ path }) => path.includes('surface=bot-bar')))
    .toBe(true);
  await expect(page.getByTestId('bot-bar')).toHaveCount(0);
  dashboard.data.claude.tickets['BOT-1'] = SESSIONS['BOT-1'];
  await page.clock.runFor(16_000);
  await expect(bots(page)).toHaveCount(1);
});

test('only tickets in the active sprint get a bot, whatever their session', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(4);
  // BOT-7 (review done) and BOT-8 (implement done) qualify by phase and state, but their ticket
  // is in no active sprint: no bot, though the bar asked about them.
  for (const key of ['BOT-7', 'BOT-8'])
    await expect(
      page.getByTestId('bot-bar').getByRole('button', { name: new RegExp(key) }),
    ).toHaveCount(0);
  expect(dashboard.data.claude.activeSprint.asks.at(-1)).toEqual([
    'BOT-1',
    'BOT-2',
    'BOT-3',
    'BOT-4',
    'BOT-7',
    'BOT-8',
  ]);
});

test('until the sprint is known only live sessions get a bot, and a finished one waits for it', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await page.route('**/api/active-sprint-tickets*', async (route) => {
    await gate;
    await route.fallback();
  });
  await page.goto('/#/home');
  await expect
    .poll(() =>
      dashboard.requests.some(({ path }) => path.startsWith('/api/claude/tickets?surface=bot-bar')),
    )
    .toBe(true);
  await page.waitForTimeout(500);
  // BOT-1 (working) and BOT-2 (idle) are live, so never hidden; done and failed wait for the sprint.
  await expect(bots(page)).toHaveCount(2);
  release();
  await expect(bots(page)).toHaveCount(4);
});

test('the bar follows the sprint: a finished ticket joining or leaving it brings or removes its bot, a live one stays', async ({
  page,
  dashboard,
}) => {
  await page.clock.install();
  seed(dashboard, { sprint: ['BOT-1'] });
  await page.goto('/#/home');
  // BOT-1 is in the sprint and BOT-2 (idle) is live, so both show; BOT-3 and BOT-4 are finished.
  await expect(bots(page)).toHaveCount(2);
  dashboard.data.claude.activeSprint.keys = ['BOT-1', 'BOT-2', 'BOT-3'];
  await page.clock.runFor(SPRINT_POLL_MS + 1_000);
  await expect(bots(page)).toHaveCount(3);
  dashboard.data.claude.activeSprint.keys = [];
  await page.clock.runFor(SPRINT_POLL_MS + 1_000);
  // Only the live ones stay once nothing is in the sprint.
  await expect(bots(page)).toHaveCount(2);
});

test('a ticket the bar has not placed yet is asked about at once, not after five minutes', async ({
  page,
  dashboard,
}) => {
  await page.clock.install();
  seed(dashboard, { sessions: { 'BOT-1': SESSIONS['BOT-1'] } });
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(1);
  dashboard.data.claude.tickets['BOT-2'] = SESSIONS['BOT-2'];
  await page.clock.runFor(16_000);
  await expect(bots(page)).toHaveCount(2);
});

test('when Jira cannot say, a finished session with no known sprint gets no bot and the last good set is kept', async ({
  page,
  dashboard,
}) => {
  await page.clock.install();
  const sprint = dashboard.data.claude.activeSprint;
  seed(dashboard);
  sprint.available = false;
  await page.goto('/#/home');
  await expect.poll(() => sprint.asks.length).toBeGreaterThan(0);
  // Only the live sessions (BOT-1 working, BOT-2 idle) show while the sprint is unknown.
  await expect(bots(page)).toHaveCount(2);
  sprint.available = true;
  await page.clock.runFor(SPRINT_POLL_MS + 1_000);
  await expect(bots(page)).toHaveCount(4);
  // Jira goes away again, and the sprint changes meanwhile: the last good set stays.
  sprint.available = false;
  sprint.keys = [];
  await page.clock.runFor(SPRINT_POLL_MS + 1_000);
  await expect(bots(page)).toHaveCount(4);
  // A finished session's new ticket cannot be placed while Jira is away: no bot for it.
  dashboard.data.claude.tickets['BOT-9'] = claudeEntry('done', 'implemented', {
    phase: 'implement-plan',
  });
  await page.clock.runFor(16_000);
  await expect(bots(page)).toHaveCount(4);
  await expect(page.getByRole('button', { name: /BOT-9/ })).toHaveCount(0);
});

test('a done bot fades and leaves after ten minutes', async ({ page, dashboard }) => {
  await page.clock.install();
  seed(dashboard, { sessions: { 'BOT-3': SESSIONS['BOT-3'] } });
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(1);
  await page.clock.runFor(10 * 60 * 1000 - 21_000);
  await expect(page.locator('.bot-bar-lane[data-fading="true"]')).toHaveCount(0);
  await page.clock.runFor(2_000);
  await expect(page.locator('.bot-bar-lane[data-fading="true"]')).toHaveCount(1);
  await page.clock.runFor(20_000);
  await expect(page.getByTestId('bot-bar')).toHaveCount(0);
});

test('setup-only mode has no bot bar', async ({ page, dashboard }) => {
  Object.assign(dashboard.data, settingsData('fresh'));
  seed(dashboard);
  await page.goto('/#/settings');
  await expect(page.getByTestId('main-nav')).toBeVisible();
  await expect(page.getByTestId('bot-bar')).toHaveCount(0);
});

test('working bots walk, resting bots stand still, and reduced motion stops every walk', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  await page.goto('/#/home');
  const working = page.getByTestId('bot-bar-bot-BOT-1-implement');
  const failed = page.getByTestId('bot-bar-bot-BOT-4-implement');
  await expect(working).toBeVisible();
  const x = async (locator) => (await locator.boundingBox()).x;
  const before = { working: await x(working), failed: await x(failed) };
  await expect.poll(() => x(working)).not.toBe(before.working);
  expect(await x(failed)).toBe(before.failed);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const still = await x(working);
  await page.waitForTimeout(400);
  expect(await x(working)).toBe(still);
  // Every still pose is inside the viewport, and no two bots stand on top of each other.
  const boxes = await bots(page).evaluateAll((all) =>
    all.map((el) => el.getBoundingClientRect()).sort((a, b) => a.x - b.x),
  );
  for (const [i, box] of boxes.entries()) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(1440);
    if (i) expect(box.x - boxes[i - 1].right).toBeGreaterThanOrEqual(-1);
  }
});

// The done stroll's own keyframes (bot-bar.css): rests at 0-8 %, 30-38 % (halfway), 60-68 % (far end)
// and 90-100 % (home); walks between. Animations are held at a fraction of their cycle by script, so
// the checks do not depend on real time.
const strollAt = (page, key, fraction) =>
  page.evaluate(
    ({ key, fraction }) => {
      const lane = document
        .querySelector(`[data-testid="bot-bar-bot-${key}"]`)
        .closest('.bot-bar-lane');
      const face = lane.querySelector('.bot-bar-face');
      const hold = (element, name) => {
        const animation = element.getAnimations().find((a) => a.animationName === name);
        animation.pause();
        const { duration } = animation.effect.getComputedTiming();
        // Drop the (negative) delay so the current time is the place in the cycle itself; a
        // negative current time would be clamped to zero.
        animation.effect.updateTiming({ delay: 0 });
        animation.currentTime = duration * fraction;
      };
      hold(lane, 'bot-bar-stroll');
      hold(face, 'bot-bar-stroll-turn');
      const bot = lane.querySelector('.bot-bar-bot').getBoundingClientRect();
      const dismiss = lane.querySelector('.bot-bar-dismiss').getBoundingClientRect();
      return {
        x: bot.x,
        gap: dismiss.x - bot.x,
        flipped: getComputedStyle(face).transform.startsWith('matrix(-1'),
      };
    },
    { key, fraction },
  );

test('a done bot strolls with rests at each end and halfway, turning at the ends; a failed bot stands', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  await page.goto('/#/home');
  await expect(page.getByTestId('bot-bar-bot-BOT-3-review')).toBeVisible();
  const at = (fraction) => strollAt(page, 'BOT-3-review', fraction);
  const home = await at(0.04);
  const out = await at(0.2);
  const halfA = await at(0.31);
  const halfB = await at(0.37);
  const far = await at(0.64);
  const back = await at(0.8);
  const homeAgain = await at(0.95);
  expect(out.x).toBeGreaterThan(home.x + 5);
  expect(halfA.x).toBeCloseTo(halfB.x, 0);
  expect(halfA.x).toBeGreaterThan(out.x - 1);
  expect(far.x).toBeGreaterThan(halfB.x + 5);
  expect(back.x).toBeLessThan(far.x - 5);
  expect(homeAgain.x).toBeCloseTo(home.x, 0);
  expect([home.flipped, out.flipped, far.flipped, back.flipped, homeAgain.flipped]).toEqual([
    false,
    false,
    true,
    true,
    false,
  ]);
  // The dismiss button stays on its bot all the way.
  for (const spot of [out, halfA, far, back]) expect(spot.gap).toBeCloseTo(home.gap, 0);
  // A done bot's stroll is the stretch of the done zone that its key says, nowhere else.
  const stretch = walkStretch(roamFor('BOT-3:review'), 'done', 1440);
  expect(Math.abs(home.x - stretch.min)).toBeLessThan(1.5);
  expect(Math.abs(far.x - stretch.max)).toBeLessThan(1.5);
  // A failed bot has no walk at all.
  const failed = page.getByTestId('bot-bar-bot-BOT-4-implement');
  expect(await failed.evaluate((el) => el.closest('.bot-bar-lane').getAnimations().length)).toBe(0);
  const standing = (await failed.boundingBox()).x;
  await page.waitForTimeout(300);
  expect((await failed.boundingBox()).x).toBe(standing);
});

test('a strolling done bot is paused by the pointer and walks on when it leaves', async ({
  page,
  dashboard,
}) => {
  seed(dashboard, { sessions: { 'BOT-3': SESSIONS['BOT-3'] } });
  await page.goto('/#/home');
  const bot = page.getByTestId('bot-bar-bot-BOT-3-review');
  await expect(bot).toBeVisible();
  const state = () =>
    bot.evaluate(
      (el) =>
        el
          .closest('.bot-bar-lane')
          .getAnimations()
          .find((a) => a.animationName === 'bot-bar-stroll').playState,
    );
  expect(await state()).toBe('running');
  const box = await bot.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(state).toBe('paused');
  await page.mouse.move(5, 5);
  await expect.poll(state).toBe('running');
  // Keyboard focus pauses it too.
  await bot.focus();
  await expect.poll(state).toBe('paused');
});

// Hover detail and callouts.
const WORKING_IMPLEMENT = claudeEntry('working', 'running', { phase: 'implement-plan' });
const DONE_IMPLEMENT = claudeEntry('done', 'implemented', { phase: 'implement-plan' });
const review = (state, reason) => claudeEntry('none', null, { review: { state, reason } });
const POLL = 16_000;
const callout = (page, key) => page.getByTestId(`bot-bar-callout-${key}`);
const live = (page) => page.getByTestId('bot-bar-live').locator('> *');

test('the hover detail is the app popup, on pointer and on keyboard focus, never a native title', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  await page.goto('/#/home');
  const bar = page.getByTestId('bot-bar');
  await expect(bots(page)).toHaveCount(4);
  // Nothing in the bar carries a native tooltip: no title attribute, no SVG <title>, no data-tooltip.
  await expect(bar.locator('[title]')).toHaveCount(0);
  await expect(bar.locator('svg title')).toHaveCount(0);
  await expect(bar.locator('[data-tooltip]')).toHaveCount(0);
  // A bot that is walking: the pointer finds it, it stops, and the popup names it.
  const walker = page.getByTestId('bot-bar-bot-BOT-1-implement');
  const box = await walker.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.getByRole('tooltip')).toHaveText('BOT-1 implement: working');
  await page.mouse.move(5, 5);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  // Keyboard focus shows it too (and the name of the button stays its own label).
  await page.keyboard.press('Tab');
  await walker.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(walker).toBeFocused();
  await expect(page.getByRole('tooltip')).toHaveText('BOT-1 implement: working');
  await expect(walker).toHaveAccessibleName('BOT-1 implement: working');
  await expect(walker).not.toHaveAttribute('title', /.*/);
});

test('a callout says what just happened, never on first load, and goes by itself when it is working or done', async ({
  page,
  dashboard,
}) => {
  await page.clock.install();
  seed(dashboard, { sessions: { 'BOT-1': WORKING_IMPLEMENT } });
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(1);
  await expect(page.locator('[data-testid^="bot-bar-callout-"]')).toHaveCount(0);
  await expect(live(page)).toHaveCount(0);
  dashboard.data.claude.tickets['BOT-1'] = DONE_IMPLEMENT;
  await page.clock.runFor(POLL);
  const bubble = callout(page, 'BOT-1-implement');
  await expect(bubble).toHaveText('BOT-1 · Done ✓');
  await expect(bubble).toHaveAttribute('aria-hidden', 'true');
  // It rides with the lane, outside the mirrored face, and never takes the pointer.
  expect(await bubble.evaluate((el) => Boolean(el.closest('.bot-bar-face')))).toBe(false);
  expect(await bubble.evaluate((el) => el.closest('.bot-bar-lane') !== null)).toBe(true);
  expect(await bubble.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none');
  // One message per change in the one polite status region.
  await expect(page.getByTestId('bot-bar-live')).toHaveAttribute('aria-live', 'polite');
  await expect(live(page)).toHaveText(['BOT-1 implement: done']);
  // It stays inside the viewport and over its bot.
  const bubbleBox = await bubble.boundingBox();
  expect(bubbleBox.x).toBeGreaterThanOrEqual(0);
  expect(bubbleBox.x + bubbleBox.width).toBeLessThanOrEqual(1440);
  await page.clock.runFor(6_000 + 400);
  await expect(bubble).toHaveCount(0);
  // The announcement is not repeated when nothing changes.
  await page.clock.runFor(POLL);
  await expect(live(page)).toHaveCount(1);
});

test('a waiting or failed callout stays until the bot is attended to; the live region has one message per change', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  seed(dashboard, {
    sessions: { 'BOT-1': WORKING_IMPLEMENT, 'BOT-2': review('working', 'running') },
  });
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(2);
  dashboard.data.claude.tickets['BOT-2'] = review('waiting', 'blocked');
  dashboard.data.claude.tickets['BOT-1'] = claudeEntry('failed', 'ended_without_flag', {
    phase: 'implement-plan',
  });
  await page.clock.runFor(POLL);
  await expect(callout(page, 'BOT-2-review')).toHaveText('BOT-2 · Needs you');
  await expect(callout(page, 'BOT-1-implement')).toHaveText('BOT-1 · Failed');
  await expect(live(page)).toHaveText(['BOT-1 implement: failed', 'BOT-2 review: idle']);
  // Reduced motion: the bubble still shows, and only fades.
  expect(
    await callout(page, 'BOT-2-review')
      .locator('.bot-bar-callout-bubble')
      .evaluate((el) => getComputedStyle(el).animationName),
  ).toBe('bot-bar-callout-fade-in');
  await page.clock.runFor(120_000);
  await expect(callout(page, 'BOT-2-review')).toBeVisible();
  await expect(callout(page, 'BOT-1-implement')).toBeVisible();
  // Hovering one bot sends its bubble away; the other stays.
  await page.getByTestId('bot-bar-bot-BOT-2-review').hover();
  await page.clock.runFor(500);
  await expect(callout(page, 'BOT-2-review')).toHaveCount(0);
  await expect(callout(page, 'BOT-1-implement')).toBeVisible();
  // Another change of the same bot replaces its bubble: one per bot.
  dashboard.data.claude.tickets['BOT-1'] = DONE_IMPLEMENT;
  await page.clock.runFor(POLL);
  await expect(callout(page, 'BOT-1-implement')).toHaveText('BOT-1 · Done ✓');
  await expect(page.locator('[data-testid^="bot-bar-callout-BOT-1"]')).toHaveCount(1);
  await expect(live(page)).toHaveText(['BOT-1 implement: done']);
});

test('at most three callouts show at once, and a session that starts working gets one', async ({
  page,
  dashboard,
}) => {
  await page.clock.install();
  // Wide enough that the failed zone keeps all five bots (zoneCapacity): at 1440px it keeps two, so
  // three bubbles are unreachable there (the next test is that case).
  await page.setViewportSize({ width: 2560, height: 900 });
  const keys = ['BOT-1', 'BOT-2', 'BOT-3', 'BOT-4', 'BOT-5'];
  const sessions = Object.fromEntries(keys.map((key) => [key, WORKING_IMPLEMENT]));
  seed(dashboard, { sessions, sprint: [...keys, 'BOT-9'] });
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(5);
  for (const key of keys)
    dashboard.data.claude.tickets[key] = claudeEntry('failed', 'ended_without_flag', {
      phase: 'implement-plan',
    });
  await page.clock.runFor(POLL);
  await expect(page.locator('[data-testid^="bot-bar-callout-"]')).toHaveCount(3);
  // The oldest go: the last three by key stay.
  await expect(callout(page, 'BOT-1-implement')).toHaveCount(0);
  await expect(callout(page, 'BOT-5-implement')).toBeVisible();
  // A session that was not running and now is (BOT-9 had no entry) says so.
  dashboard.data.claude.tickets['BOT-9'] = WORKING_IMPLEMENT;
  await page.clock.runFor(POLL);
  await expect(callout(page, 'BOT-9-implement')).toHaveText('BOT-9 · Working on it…');
  await expect(page.locator('[data-testid^="bot-bar-callout-"]')).toHaveCount(3);
});

test('a bot stacked in the +N pill takes no callout slot', async ({ page, dashboard }) => {
  await page.clock.install();
  const keys = ['BOT-1', 'BOT-2', 'BOT-3', 'BOT-4', 'BOT-5'];
  const sessions = Object.fromEntries(keys.map((key) => [key, WORKING_IMPLEMENT]));
  seed(dashboard, { sessions, sprint: [...keys, 'BOT-9'] });
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(5);
  for (const key of keys)
    dashboard.data.claude.tickets[key] = claudeEntry('failed', 'ended_without_flag', {
      phase: 'implement-plan',
    });
  await page.clock.runFor(POLL);
  // 1440px: the failed zone keeps two bots, the callout-carrying ones, and stacks three in the pill.
  await expect(bots(page)).toHaveCount(2);
  await expect(page.getByTestId('bot-bar-more-failed')).toHaveText('+3');
  await expect(page.locator('[data-testid^="bot-bar-callout-"]')).toHaveCount(2);
  const shownIds = async () =>
    (await bots(page).evaluateAll((all) => all.map((el) => el.dataset.testid))).sort();
  const before = await shownIds();
  for (const id of before)
    await expect(page.getByTestId(id.replace('-bot-', '-callout-'))).toBeVisible();
  // The stacked bots hold no slot: a session that starts working still gets its bubble, three in all.
  dashboard.data.claude.tickets['BOT-9'] = WORKING_IMPLEMENT;
  await page.clock.runFor(POLL);
  await expect(callout(page, 'BOT-9-implement')).toHaveText('BOT-9 · Working on it…');
  await expect(page.locator('[data-testid^="bot-bar-callout-"]')).toHaveCount(3);
  // ...and the two failed bots on the bar are still the same two, bubbles and all.
  await expect(bots(page)).toHaveCount(3);
  expect((await shownIds()).filter((id) => id.includes('implement'))).toEqual(
    expect.arrayContaining(before),
  );
});

// The zones (1440px wide): done on the left 20 % (0-288), working and idle in the centre 60 %
// (288-1152), failed on the right 20 % (1152-1440). A bot never leaves its own.
const ZONES_PX = { left: [0, 288], center: [288, 1152], right: [1152, 1440] };
const heldBox = (page, key, name, fraction) =>
  page.evaluate(
    ({ key, name, fraction }) => {
      const lane = document
        .querySelector(`[data-testid="bot-bar-bot-${key}"]`)
        .closest('.bot-bar-lane');
      const animation = lane.getAnimations().find((a) => a.animationName === name);
      animation.pause();
      const { duration } = animation.effect.getComputedTiming();
      // Drop the (negative) delay so the current time is the place in the cycle itself.
      animation.effect.updateTiming({ delay: 0 });
      animation.currentTime = duration * fraction;
      const box = lane.querySelector('.bot-bar-bot').getBoundingClientRect();
      return { left: box.left, right: box.right };
    },
    { key, name, fraction },
  );
const inZone = ({ left, right }, zone) => {
  expect(left).toBeGreaterThanOrEqual(ZONES_PX[zone][0] - 1);
  expect(right).toBeLessThanOrEqual(ZONES_PX[zone][1] + 1);
};
const FRACTIONS = [0, 0.1, 0.2, 0.3, 0.37, 0.5, 0.64, 0.8, 0.95];

test('every state stays in its own zone: done left, working and idle centre, failed right', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(4);
  for (const fraction of FRACTIONS) {
    inZone(await heldBox(page, 'BOT-3-review', 'bot-bar-stroll', fraction), 'left');
    inZone(await heldBox(page, 'BOT-1-implement', 'bot-bar-patrol', fraction), 'center');
    inZone(await heldBox(page, 'BOT-2-review', 'bot-bar-wander', fraction), 'center');
  }
  // The ends of each walk are what the pure helper says.
  for (const [key, state, name] of [
    ['BOT-1:implement', 'working', 'bot-bar-patrol'],
    ['BOT-2:review', 'waiting', 'bot-bar-wander'],
  ]) {
    const stretch = walkStretch(roamFor(key), state, 1440);
    const [ticket, phase] = key.split(':');
    const far = await heldBox(page, `${ticket}-${phase}`, name, 0.5);
    expect(Math.abs(far.left - stretch.max)).toBeLessThan(1.5);
  }
  // The failed bot stands inside the right zone and does not move.
  const failed = page.getByTestId('bot-bar-bot-BOT-4-implement');
  const standing = await failed.boundingBox();
  inZone({ left: standing.x, right: standing.x + standing.width }, 'right');
  await page.waitForTimeout(300);
  expect((await failed.boundingBox()).x).toBe(standing.x);
});

test('a bot that changes state jumps into its new zone on the next poll', async ({
  page,
  dashboard,
}) => {
  await page.clock.install();
  seed(dashboard, { sessions: { 'BOT-1': WORKING_IMPLEMENT } });
  await page.goto('/#/home');
  const bot = page.getByTestId('bot-bar-bot-BOT-1-implement');
  await expect(bot).toHaveAttribute('data-state', 'working');
  inZone(await heldBox(page, 'BOT-1-implement', 'bot-bar-patrol', 0.5), 'center');
  const change = async (entry, state, name, zone) => {
    dashboard.data.claude.tickets['BOT-1'] = entry;
    await page.clock.runFor(POLL);
    await expect(bot).toHaveAttribute('data-state', state);
    for (const fraction of [0, 0.5, 0.95])
      inZone(await heldBox(page, 'BOT-1-implement', name, fraction), zone);
  };
  await change(DONE_IMPLEMENT, 'done', 'bot-bar-stroll', 'left');
  dashboard.data.claude.tickets['BOT-1'] = claudeEntry('failed', 'ended_without_flag', {
    phase: 'implement-plan',
  });
  await page.clock.runFor(POLL);
  await expect(bot).toHaveAttribute('data-state', 'failed');
  const failed = await bot.boundingBox();
  inZone({ left: failed.x, right: failed.x + failed.width }, 'right');
  await change(WORKING_IMPLEMENT, 'working', 'bot-bar-patrol', 'center');
});

test('with reduced motion every bot stands still inside its own zone', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  seed(dashboard, {
    sessions: {
      ...SESSIONS,
      'BOT-9': review('waiting', 'blocked'),
      'BOT-10': review('done', 'finished'),
    },
    sprint: [...IN_SPRINT, 'BOT-9', 'BOT-10'],
  });
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(6);
  const at = async (key) => {
    const box = await page.getByTestId(`bot-bar-bot-${key}`).boundingBox();
    return { left: box.x, right: box.x + box.width };
  };
  const before = {};
  for (const [key, zone] of [
    ['BOT-3-review', 'left'],
    ['BOT-10-review', 'left'],
    ['BOT-1-implement', 'center'],
    ['BOT-2-review', 'center'],
    ['BOT-9-review', 'center'],
    ['BOT-4-implement', 'right'],
  ]) {
    before[key] = await at(key);
    inZone(before[key], zone);
  }
  // Working and idle bots in the centre stand apart, and so do the two done bots.
  const centre = ['BOT-1-implement', 'BOT-2-review', 'BOT-9-review'].map((key) => before[key].left);
  centre.sort((a, b) => a - b);
  for (let i = 1; i < centre.length; i += 1) expect(centre[i] - centre[i - 1]).toBeGreaterThan(40);
  expect(Math.abs(before['BOT-3-review'].left - before['BOT-10-review'].left)).toBeGreaterThan(40);
  await page.waitForTimeout(400);
  for (const key of Object.keys(before)) expect(await at(key)).toEqual(before[key]);
});

test('under 600px wide the zones collapse and every state has the whole width', async ({
  page,
  dashboard,
}) => {
  await page.setViewportSize({ width: 480, height: 800 });
  seed(dashboard);
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(4);
  const edge = 40;
  for (const [key, state, name] of [
    ['BOT-1-implement', 'working', 'bot-bar-patrol'],
    ['BOT-2-review', 'waiting', 'bot-bar-wander'],
    ['BOT-3-review', 'done', 'bot-bar-stroll'],
  ]) {
    const stretch = walkStretch(roamFor(key.replace(/-(?=[a-z]+$)/, ':')), state, 480, { edge });
    const far = await heldBox(page, key, name, name === 'bot-bar-stroll' ? 0.64 : 0.5);
    const home = await heldBox(page, key, name, 0);
    expect(Math.abs(far.left - stretch.max)).toBeLessThan(1.5);
    expect(Math.abs(home.left - stretch.min)).toBeLessThan(1.5);
    expect(home.left).toBeGreaterThanOrEqual(edge - 1);
    expect(far.right).toBeLessThanOrEqual(480 - edge + 1);
  }
  const failed = await page.getByTestId('bot-bar-bot-BOT-4-implement').boundingBox();
  expect(failed.x).toBeGreaterThanOrEqual(edge - 1);
  expect(failed.x + failed.width).toBeLessThanOrEqual(480 - edge + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});

// ---- posters ------------------------------------------------------------------------------------
// Every bot carries a poster with its ticket key above its head (BotPoster.jsx, the registry in
// ui-react/components/posters/index.js, which this runner cannot import: the checks are generic).
const poster = (page, key) => page.getByTestId(`bot-bar-poster-${key}`);
const posters = (page) => page.getByTestId('bot-bar').locator('[data-testid^="bot-bar-poster-"]');
const POSTER_KEYS = [
  ['BOT-1', 'implement', 'working'],
  ['BOT-2', 'review', 'waiting'],
  ['BOT-3', 'review', 'done'],
  ['BOT-4', 'implement', 'failed'],
];

test('every bot carries exactly one poster with its ticket key, the same one after a re-poll', async ({
  page,
  dashboard,
}) => {
  await page.clock.install();
  seed(dashboard);
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(4);
  await expect(posters(page)).toHaveCount(4);
  const read = () =>
    posters(page).evaluateAll((all) =>
      all.map((el) => ({
        id: el.dataset.testid.replace('bot-bar-poster-', ''),
        poster: el.dataset.poster,
        text: [...el.querySelectorAll('svg text')].map((node) => node.textContent),
        svgs: el.querySelectorAll('svg').length,
        lane: el.closest('.bot-bar-lane').querySelectorAll('.bot-bar-poster').length,
      })),
    );
  const before = await read();
  for (const { id, poster: kind, text, svgs, lane } of before) {
    expect(text, id).toEqual([id.replace(/-(implement|review)$/, '')]);
    expect(svgs).toBe(1);
    expect(lane, 'one poster per bot').toBe(1);
    expect(kind).toMatch(/^[a-z0-9]+$/);
  }
  // A poll that finds nothing new changes nothing: same posters, same text.
  await page.clock.runFor(POLL);
  await page.clock.runFor(POLL);
  expect(await read()).toEqual(before);
  // It is decorative: hidden from assistive tech, no native tooltip source anywhere in the bar.
  await expect(posters(page).first()).toHaveAttribute('aria-hidden', 'true');
  await expect(posters(page).first().locator('svg')).toHaveAttribute('focusable', 'false');
  await expect(page.getByTestId('bot-bar').locator('[title]')).toHaveCount(0);
  await expect(page.getByTestId('bot-bar').locator('svg title, svg desc')).toHaveCount(0);
  // No poster adds a name: the bots are still the only buttons.
  await expect(bots(page)).toHaveCount(4);
});

test('a poster is never inside the mirrored face and is not mirrored when the bot faces left', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  await page.goto('/#/home');
  await expect(posters(page)).toHaveCount(4);
  for (const [ticket, phase] of POSTER_KEYS) {
    const node = poster(page, `${ticket}-${phase}`);
    expect(await node.evaluate((el) => el.closest('.bot-bar-face'))).toBeNull();
    expect(await node.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none');
  }
  // Hold the patrol at its far end, where the face is turned to look left: the face is mirrored, the
  // poster and its text are not (their screen transform keeps a positive x scale).
  const held = await page.evaluate(() => {
    const lane = document
      .querySelector('[data-testid="bot-bar-bot-BOT-1-implement"]')
      .closest('.bot-bar-lane');
    const face = lane.querySelector('.bot-bar-face');
    const turn = face.getAnimations().find((a) => a.animationName === 'bot-bar-patrol-turn');
    turn.pause();
    const { duration } = turn.effect.getComputedTiming();
    turn.effect.updateTiming({ delay: 0 });
    turn.currentTime = duration * 0.75;
    const text = lane.querySelector('.bot-bar-poster svg text');
    return {
      face: getComputedStyle(face).transform,
      scale: text.getScreenCTM().a,
      shear: text.getScreenCTM().c,
    };
  });
  expect(held.face.startsWith('matrix(-1')).toBe(true);
  expect(held.scale).toBeGreaterThan(0);
  expect(Math.abs(held.shear)).toBeLessThan(0.2);
});

test('a poster sways only while its bot walks, and not at all with reduced motion', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  await page.goto('/#/home');
  await expect(posters(page)).toHaveCount(4);
  const sway = (key) =>
    poster(page, key).evaluate((el) => {
      const root = el.querySelector('svg');
      const group = root.querySelector('[class$="-sway"]');
      return {
        moving: /--moving(\s|$)/.test(root.getAttribute('class')),
        animation: getComputedStyle(group).animationName,
      };
    });
  // Working, idle and done bots walk; the failed one stands.
  for (const [ticket, phase, state] of POSTER_KEYS) {
    const now = await sway(`${ticket}-${phase}`);
    expect(now.moving, state).toBe(state !== 'failed');
    expect(now.animation === 'none', state).toBe(state === 'failed');
  }
  // A walking bot you point at stands still, and so does its poster.
  const walker = page.getByTestId('bot-bar-bot-BOT-1-implement');
  const box = await walker.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  expect(
    await poster(page, 'BOT-1-implement').evaluate(
      (el) => getComputedStyle(el.querySelector('[class$="-sway"]')).animationPlayState,
    ),
  ).toBe('paused');
  await page.mouse.move(5, 5);
  // Reduced motion: no bot walks and no poster sways, whatever the modifier class says.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [ticket, phase] of POSTER_KEYS)
    expect((await sway(`${ticket}-${phase}`)).animation).toBe('none');
});

test('a poster stands over its bot, inside the viewport, and the callout sits above it', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  seed(dashboard, { sessions: { 'BOT-1': WORKING_IMPLEMENT } });
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(1);
  dashboard.data.claude.tickets['BOT-1'] = DONE_IMPLEMENT;
  await page.clock.runFor(POLL);
  const bubble = callout(page, 'BOT-1-implement');
  await expect(bubble).toBeVisible();
  const bot = await page.getByTestId('bot-bar-bot-BOT-1-implement').boundingBox();
  const sign = await poster(page, 'BOT-1-implement').boundingBox();
  const bubbleBox = await bubble.boundingBox();
  // Centred over the bot, its foot on the bot's head (a little overlap), none of it clipped.
  expect(Math.abs(sign.x + sign.width / 2 - (bot.x + bot.width / 2))).toBeLessThan(1);
  expect(sign.y + sign.height).toBeGreaterThan(bot.y);
  expect(sign.y + sign.height).toBeLessThan(bot.y + bot.height / 2);
  expect(sign.y).toBeGreaterThanOrEqual(0);
  expect(sign.x).toBeGreaterThanOrEqual(0);
  expect(sign.x + sign.width).toBeLessThanOrEqual(1440);
  // The bubble clears the poster instead of covering it.
  expect(bubbleBox.y + bubbleBox.height).toBeLessThanOrEqual(sign.y + 1);
  expect(bubbleBox.x).toBeGreaterThanOrEqual(0);
});

test('on a narrow screen every poster is drawn and nothing overflows sideways', async ({
  page,
  dashboard,
}) => {
  await page.setViewportSize({ width: 480, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  seed(dashboard);
  await page.goto('/#/home');
  await expect(posters(page)).toHaveCount(4);
  for (const box of await posters(page).evaluateAll((all) =>
    all.map((el) => el.getBoundingClientRect().toJSON()),
  )) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(480);
    expect(box.top).toBeGreaterThanOrEqual(0);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('the focused bot comes to the front with its poster, and no poster covers an x', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const keys = Array.from({ length: 6 }, (_, i) => `BOT-${40 + i}`);
  seed(dashboard, {
    sessions: Object.fromEntries(keys.map((key) => [key, review('done', 'finished')])),
    sprint: keys,
  });
  await page.goto('/#/home');
  // 1440px: the done zone keeps two bots and stacks the other four in a pill.
  await expect(bots(page)).toHaveCount(2);
  await expect(page.getByTestId('bot-bar-more-done')).toHaveText('+4');
  const shownKeys = [];
  for (const bot of await bots(page).all())
    shownKeys.push((await bot.getAttribute('data-testid')).replace(/^bot-bar-bot-|-review$/g, ''));
  const lane = (key) =>
    page.getByTestId(`bot-bar-poster-${key}-review`).locator('xpath=ancestor::*[@data-state]');
  // A focused bot is raised, and its poster rides in its lane.
  for (const key of shownKeys) {
    await page.getByTestId(`bot-bar-bot-${key}-review`).focus();
    expect(await lane(key).evaluate((el) => getComputedStyle(el).zIndex)).toBe('100');
  }
  // The board of every poster ends above every dismiss button (only a pole foot reaches the bots).
  const xs = await page
    .locator('.bot-bar-dismiss')
    .evaluateAll((all) => all.map((el) => el.getBoundingClientRect().top));
  expect(xs).toHaveLength(2);
  for (const board of await posters(page).evaluateAll((all) =>
    all.map((el) => {
      const box = el.getBoundingClientRect();
      return box.top + (box.height * 32) / 50;
    }),
  ))
    for (const top of xs) expect(board).toBeLessThanOrEqual(top);
});

test('the hover popup stands above the poster instead of covering it', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  seed(dashboard);
  await page.goto('/#/home');
  await expect(posters(page)).toHaveCount(4);
  await page.getByTestId('bot-bar-bot-BOT-4-implement').hover();
  const tip = await page.getByRole('tooltip').boundingBox();
  const sign = await poster(page, 'BOT-4-implement').boundingBox();
  expect(tip.y + tip.height).toBeLessThanOrEqual(sign.y + 1);
});

test('the session list drawer lists every bot-lane session from any screen and opens one', async ({
  page,
  dashboard,
}) => {
  seed(dashboard);
  await page.goto('/#/services');
  const tab = page.getByTestId('sessions-tab');
  await expect(tab).toHaveAttribute('aria-label', /Claude sessions, 4, 1 need you/);
  // Shut, no row is on the page.
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
  await expect(page.getByTestId('sessions-body')).toHaveCount(0);
  await tab.click();
  await expect(page.getByTestId('sessions-drawer')).toBeVisible();
  await expect(page.getByTestId('sessions-close')).toBeFocused();
  // Grouped by what they need: BOT-2 waits, BOT-1 works, BOT-4 failed, BOT-3 is done.
  for (const [state, key] of [
    ['waiting', 'BOT-2:review'],
    ['working', 'BOT-1:implement'],
    ['failed', 'BOT-4:implement'],
    ['done', 'BOT-3:review'],
  ])
    await expect(
      page.getByTestId(`sessions-${state}`).getByTestId(`sessions-row-${key}`),
    ).toBeVisible();
  // It overlays: the page keeps its width.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  // A row opens the same dialog its bot does (a review bot opens the review dialog).
  await page.getByTestId('sessions-open-BOT-2:review').click();
  await expect(page.getByTestId('prs-claude-dialog-title')).toContainText('BOT-2');
  await page.getByTestId('prs-claude-dialog-close').click();
  await page.getByTestId('sessions-open-BOT-1:implement').click();
  await expect(page.getByTestId('claude-dialog')).toBeVisible();
  await page.getByTestId('claude-dialog-close').click();
  // Escape closes the drawer and returns focus to the tab; the list stays on every screen.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
  await expect(tab).toBeFocused();
  await page.goto('/#/prs');
  await expect(tab).toBeVisible();
});

test('a dismissed bot leaves the bar but stays in the session list', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  seed(dashboard);
  await page.goto('/#/services');
  await page.getByRole('button', { name: 'Dismiss BOT-3 review: done' }).click();
  await expect(bots(page)).toHaveCount(3);
  await page.getByTestId('sessions-tab').click();
  await expect(page.getByTestId('sessions-row-BOT-3:review')).toBeVisible();
});

test('the session list has one search over everything a row shows', async ({ page, dashboard }) => {
  seed(dashboard);
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  const search = page.getByTestId('sessions-search');
  const rows = page.locator('[data-testid^="sessions-row-"]');
  await expect(rows).toHaveCount(4);
  // The ticket key, the phase words and the state words are all searchable.
  await search.fill('bot-1');
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('sessions-row-BOT-1:implement')).toBeVisible();
  await search.fill('code review');
  await expect(rows).toHaveCount(2);
  await search.fill('code review done');
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('sessions-row-BOT-3:review')).toBeVisible();
  // Groups with no match go; the group heading is searchable too.
  await expect(page.getByTestId('sessions-waiting')).toHaveCount(0);
  await search.fill('failed');
  await expect(rows).toHaveCount(1);
  await search.fill('zzz');
  await expect(page.getByTestId('sessions-no-match')).toBeVisible();
  // Escape clears the search first, and only then closes the drawer.
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(rows).toHaveCount(4);
  await expect(page.getByTestId('sessions-drawer')).toBeVisible();
});

test('the session list says when each session was last active, and flags a working one gone quiet', async ({
  page,
  dashboard,
}) => {
  const T0 = Date.parse('2026-11-12T12:00:00.000Z');
  await page.clock.install({ time: T0 });
  seed(dashboard);
  // BOT-1 was last written to nine minutes ago, so it is quiet (working); BOT-3 two hours ago (done,
  // so not quiet). BOT-2 has no time, so its row shows none.
  const ago = (minutes) => new Date(T0 - minutes * 60_000).toISOString();
  dashboard.data.claude.lastActive = {
    'BOT-1': { implement: ago(9) },
    'BOT-3': { review: ago(120) },
  };
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  const quiet = page.getByTestId('sessions-when-BOT-1:implement');
  await expect(quiet).toHaveAttribute('data-quiet', 'true');
  await expect(quiet).toContainText('active 9m ago');
  await expect(page.getByTestId('sessions-when-BOT-3:review')).toContainText('active 2h ago');
  await expect(page.getByTestId('sessions-when-BOT-3:review')).not.toHaveAttribute('data-quiet');
  await expect(page.getByTestId('sessions-when-BOT-2:review')).toHaveCount(0);
  // The row keeps its name; the time is its description, and the quiet word is in it.
  const open = page.getByTestId('sessions-open-BOT-1:implement');
  await expect(open).toHaveAccessibleName('Open BOT-1 Implement plan session');
  await expect(open).toHaveAccessibleDescription('quiet, active 9m ago');
  // The popup on the time gives when it was last active, and the quiet rule.
  await quiet.locator('time').hover();
  await expect(page.getByRole('tooltip')).toContainText('Last active');
  await expect(page.getByRole('tooltip')).toContainText('working but quiet for 5+ min');
  await page.mouse.move(5, 5);
  // The search matches the word quiet, never the time.
  const search = page.getByTestId('sessions-search');
  const rows = page.locator('[data-testid^="sessions-row-"]');
  await search.fill('quiet');
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('sessions-row-BOT-1:implement')).toBeVisible();
  await search.fill('9m');
  await expect(page.getByTestId('sessions-no-match')).toBeVisible();
  await search.fill('');
  await expect(rows).toHaveCount(4);
  // With the drawer open the clock moves the age on, and the quiet flag stays while nothing is written.
  await page.clock.runFor(60_000);
  await expect(quiet).toContainText('active 10m ago');
  await expect(quiet).toHaveAttribute('data-quiet', 'true');
  // A write now comes with the next poll: the row reads just now and is no longer quiet.
  dashboard.data.claude.lastActive['BOT-1'] = {
    implement: new Date(await page.evaluate(() => Date.now())).toISOString(),
  };
  await page.clock.runFor(16_000);
  await expect(quiet).toContainText('active just now');
  await expect(quiet).not.toHaveAttribute('data-quiet');
  // No live region in the drawer, and the bar's own live region stays silent.
  await expect(page.getByTestId('sessions-drawer').locator('[aria-live]')).toHaveCount(0);
  await expect(page.getByTestId('bot-bar-live').locator('> *')).toHaveCount(0);
});

test('verdict: an e2e bubble and its live-region message carry the verdict', async ({
  page,
  dashboard,
}) => {
  await page.clock.install();
  const e2e = (state, extra = {}) =>
    claudeEntry('none', null, { e2e: { state, reason: 'x', ...extra } });
  seed(dashboard, { sessions: { 'BOT-1': e2e('working') }, sprint: ['BOT-1'] });
  await page.goto('/#/home');
  await expect(bots(page)).toHaveCount(1);
  dashboard.data.claude.tickets['BOT-1'] = e2e('done', { verdict: 'FAIL' });
  await page.clock.runFor(POLL);
  await expect(callout(page, 'BOT-1-e2e')).toHaveText('BOT-1 · Done ✓ · Fail');
  await expect(live(page)).toHaveText(['BOT-1 e2e: done, verdict fail']);
});

// ---- the gutter and the +N pill ------------------------------------------------------------------
// The page keeps room for the bar while it is drawn (bot-bar-gutter), and a side zone that holds more
// bots than its width keeps legible stacks the rest in a +N pill that opens the session list.

const BOARD = 'my-tickets-board';
const boardBottom = async (page) => {
  const box = await page.getByTestId(BOARD).boundingBox();
  return box.y + box.height;
};

test('the board ends above the bots and their posters', async ({ page, dashboard }) => {
  seed(dashboard);
  ticketBoardData(dashboard.data);
  await page.goto('/#/my-tickets');
  await expect(page.getByTestId(BOARD)).toBeVisible();
  await expect(bots(page)).toHaveCount(4);
  const bar = await page.getByTestId('bot-bar').boundingBox();
  // The posters rise 40px over the strip; the last card must end above them.
  expect(await boardBottom(page)).toBeLessThanOrEqual(bar.y - 40);
  // The room comes out of the board, not out of the page: nothing scrolls.
  expect(
    await page.evaluate(() => document.scrollingElement.scrollHeight <= window.innerHeight),
  ).toBe(true);
});

test('without bots the page keeps no gutter', async ({ page, dashboard }) => {
  seed(dashboard, { sessions: { 'BOT-5': SESSIONS['BOT-5'] }, sprint: ['BOT-5'] });
  ticketBoardData(dashboard.data);
  await page.goto('/#/my-tickets');
  await expect(page.getByTestId(BOARD)).toBeVisible();
  await expect
    .poll(() => dashboard.requests.some(({ path }) => path.includes('surface=bot-bar')))
    .toBe(true);
  await expect(page.getByTestId('bot-bar')).toHaveCount(0);
  const viewport = page.viewportSize();
  expect(viewport.height - (await boardBottom(page))).toBeLessThanOrEqual(64);
});

test('a crowded side zone stacks the rest in a +N pill that opens the session list', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const keys = Array.from({ length: 8 }, (_, i) => `BOT-${20 + i}`);
  const sessions = Object.fromEntries(
    keys.map((key, i) => [key, i < 4 ? review('done', 'finished') : review('failed', 'x')]),
  );
  seed(dashboard, { sessions, sprint: keys });
  await page.goto('/#/home');
  const shown = (state) =>
    page.getByTestId('bot-bar').locator(`[data-testid^="bot-bar-bot-"][data-state="${state}"]`);
  // 1440px: each side zone keeps two bots and says how many it stacked.
  await expect(shown('done')).toHaveCount(2);
  await expect(shown('failed')).toHaveCount(2);
  const done = page.getByTestId('bot-bar-more-done');
  const failed = page.getByTestId('bot-bar-more-failed');
  await expect(done).toHaveText('+2');
  await expect(failed).toHaveText('+2');
  await expect(done).toHaveAccessibleName('2 more done sessions, open the session list');
  await expect(failed).toHaveAccessibleName('2 more failed sessions, open the session list');
  // The pill is no bot: the bot selectors never count it.
  await expect(bots(page)).toHaveCount(4);
  await expect(done).toHaveAttribute('aria-expanded', 'false');
  // It opens the session list, which holds all eight.
  await done.click();
  await expect(done).toHaveAttribute('aria-expanded', 'true');
  const drawer = page.getByTestId('sessions-drawer');
  await expect(drawer).toBeVisible();
  // Pressed again it closes the list, as the tab does.
  await done.click();
  await expect(done).toHaveAttribute('aria-expanded', 'false');
  await expect(drawer).toBeHidden();
  await done.click();
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute('id', (await done.getAttribute('aria-controls')) ?? 'none');
  for (const key of keys)
    await expect(page.getByTestId(`sessions-row-${key}:review`)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  // Dismissing a shown bot brings the next one up: two stay shown and the pill counts one less.
  await page
    .getByRole('button', { name: /^Dismiss BOT-\d+ review: done/ })
    .first()
    .click();
  await expect(shown('done')).toHaveCount(2);
  await expect(done).toHaveText('+1');
  await expect(shown('failed')).toHaveCount(2);
  await expect(failed).toHaveText('+2');
});

test('ACP bots and Sessions drawer show agent attribution, route ticketless ACP to Chat, and allow stopping active ACP turns', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const now = new Date().toISOString();
  seed(dashboard, {
    sessions: {
      'BOT-1': claudeEntry('working', 'running', {
        phase: 'implement-plan',
        acp: { implement: { agent: 'codex', label: 'Codex', command: 'codex-acp' } },
      }),
    },
    sprint: ['BOT-1', 'BOT-2'],
  });
  dashboard.data.claude.acpSessions = [
    {
      key: 'BOT-2',
      sessionId: 'ses_ticket_abc123',
      agent: 'opencode',
      label: 'OpenCode',
      command: 'opencode acp',
      state: 'working',
      lastActiveAt: now,
    },
    {
      key: null,
      sessionId: 'ses_free_998877',
      agent: 'codex',
      label: 'Codex',
      command: 'codex-acp',
      state: 'done',
      lastActiveAt: now,
    },
  ];
  await page.goto('/#/services');

  const implBot = page.getByTestId('bot-bar-bot-BOT-1-implement');
  await expect(implBot).toHaveAttribute('data-agent', 'codex');
  await expect(implBot).toHaveAccessibleName('BOT-1 implement (Codex): working');

  const ticketAcpBot = page.getByTestId('bot-bar-bot-BOT-2-acp');
  await expect(ticketAcpBot).toHaveAttribute('data-phase', 'acp');
  await expect(ticketAcpBot).toHaveAttribute('data-agent', 'opencode');
  await expect(ticketAcpBot).toHaveAccessibleName('BOT-2 acp (OpenCode): working');

  const freeAcpBot = page.getByTestId('bot-bar-bot-acp-ses_free-acp');
  await expect(freeAcpBot).toHaveAttribute('data-phase', 'acp');
  await expect(freeAcpBot).toHaveAttribute('data-agent', 'codex');
  await expect(freeAcpBot).toHaveAccessibleName('acp-ses_free acp (Codex): done');

  // Ticket-scoped ACP bot opens ClaudeDialog for that ticket; ticketless ACP bot opens #/chat.
  await ticketAcpBot.click();
  await expect(page.getByTestId('claude-dialog')).toBeVisible();
  await expect(page.getByTestId('claude-dialog-title')).toContainText('BOT-2');
  await page.getByTestId('claude-dialog-close').click();

  await freeAcpBot.click();
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(page.getByTestId('claude-dialog')).toHaveCount(0);

  // Sessions drawer displays agent badges, searches by agent label, shows ACP copy reason, and stops active ACP turns.
  await page.getByTestId('sessions-tab').click();
  const drawer = page.getByTestId('sessions-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer.getByTestId('sessions-agent-BOT-1:implement')).toHaveText('Codex');
  await expect(drawer.getByTestId('sessions-agent-BOT-2:acp')).toHaveText('OpenCode');
  await expect(drawer.getByTestId('sessions-copy-off-BOT-2:acp')).toHaveAccessibleName(
    /Runs via ACP \(OpenCode\) — open to continue/,
  );
  await expect(drawer.getByTestId('sessions-chat-off-BOT-2:acp')).toBeVisible();

  await drawer.getByTestId('sessions-search').fill('OpenCode');
  await expect(drawer.getByTestId('sessions-row-BOT-2:acp')).toBeVisible();
  await expect(drawer.getByTestId('sessions-row-BOT-1:implement')).toHaveCount(0);

  // Active ACP turn offers two-press Stop even when not quiet.
  const stopBtn = drawer.getByTestId('sessions-stop-BOT-2:acp');
  await expect(stopBtn).toBeVisible();
  await stopBtn.click();
  await stopBtn.click();
  await expect
    .poll(() =>
      dashboard.data.claude.calls
        .filter((call) => call.path === '/api/claude/stop')
        .map((call) => call.body),
    )
    .toEqual([{ session: 'ses_ticket_abc123' }]);
});
