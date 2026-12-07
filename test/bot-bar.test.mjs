import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BOT_PHASES,
  BOT_STATE_WORDS,
  DONE_TTL_MS,
  FADE_MS,
  NO_MEMORY,
  CALLOUT_AUTO_HIDE_MS,
  DONE_ZONE_SHARE,
  ZONES,
  ZONES_MIN_WIDTH_PX,
  walkStretch,
  zoneBounds,
  zoneOf,
  zoneSpots,
  CALLOUT_EXIT_MS,
  CALLOUT_PENDING_MS,
  CALLOUT_TEXT,
  IDLE_CYCLE_FACTOR,
  MAX_CALLOUTS,
  STROLL_CYCLE_FACTOR,
  addCallouts,
  attendCallout,
  botKey,
  botPose,
  liveCallouts,
  nextCalloutChange,
  rememberStates,
  sessionStates,
  settleChanges,
  stateChanges,
  botsFromTickets,
  dismissBot,
  hashOf,
  heldDoneBots,
  inActiveSprint,
  isQuiet,
  laneStyle,
  liveBots,
  nextSprint,
  normalizeTicketKey,
  nextBotChange,
  pickMascot,
  pickPoster,
  QUIET_WORKING_MS,
  rememberBots,
  restingSpots,
  sessionGroups,
  SESSION_GROUPS,
  filterSessionGroups,
  walks,
  roamFor,
} from '../ui/bot-bar.js';
// The chat helpers by namespace: a missing one fails its own test, not the import of the whole file.
import * as bar from '../ui/bot-bar.js';

const FIVE = ['dux', 'wick', 'glim', 'pinch', 'pinch-crab'];
const SIX = [...FIVE, 'moss'];
const keys = (count) => Array.from({ length: count }, (_, i) => `TAP-${1000 + i}:review`);

// The shape of one GET /api/claude/tickets entry, only the parts the bar reads.
const entry = (phase, state, { review, groom, e2e, reviewRequest } = {}) => ({
  phase,
  state,
  reason: 'r',
  review: review ?? { state: 'none', reason: null },
  groom: groom ?? { state: 'none', reason: null },
  ...(e2e && { e2e }),
  ...(reviewRequest && { reviewRequest }),
});

test('pickMascot is stable, always one of the ids and uses every id', () => {
  const picks = keys(1000).map((key) => pickMascot(key, FIVE));
  assert.deepEqual(
    picks,
    keys(1000).map((key) => pickMascot(key, FIVE)),
  );
  assert.ok(picks.every((id) => FIVE.includes(id)));
  const counts = Object.fromEntries(FIVE.map((id) => [id, picks.filter((p) => p === id).length]));
  for (const id of FIVE) assert.ok(counts[id] > 100, `${id} is used (${counts[id]} of 1000)`);
  assert.equal(pickMascot('TAP-1:review', ['only']), 'only');
  assert.equal(pickMascot('TAP-1:review', []), null);
});

test('pickMascot does not depend on the order of the ids', () => {
  for (const key of keys(200))
    assert.equal(pickMascot(key, FIVE), pickMascot(key, [...FIVE].reverse()));
});

test('adding a mascot moves about a sixth of the sessions, all of them to the new one', () => {
  const all = keys(1000);
  const before = all.map((key) => pickMascot(key, FIVE));
  const after = all.map((key) => pickMascot(key, SIX));
  const moved = all.filter((_, i) => before[i] !== after[i]);
  assert.ok(moved.length > 0, 'the new mascot is used');
  assert.ok(moved.length <= 1000 / 6 + 60, `${moved.length} of 1000 moved`);
  for (const key of moved) assert.equal(pickMascot(key, SIX), 'moss');
  assert.ok(after.every((id, i) => id === 'moss' || id === before[i]));
});

test('removing a mascot moves only the sessions that had it', () => {
  const without = FIVE.filter((id) => id !== 'glim');
  for (const key of keys(500)) {
    const was = pickMascot(key, FIVE);
    if (was !== 'glim') assert.equal(pickMascot(key, without), was);
    else assert.notEqual(pickMascot(key, without), 'glim');
  }
});

const POSTERS_FIVE = ['paper', 'glow', 'pixel', 'craft', 'wild'];
const POSTERS_SIX = [...POSTERS_FIVE, 'neon'];

test('pickPoster is stable, always one of the ids and uses every id', () => {
  const picks = keys(1000).map((key) => pickPoster(key, POSTERS_FIVE));
  assert.deepEqual(
    picks,
    keys(1000).map((key) => pickPoster(key, POSTERS_FIVE)),
  );
  assert.ok(picks.every((id) => POSTERS_FIVE.includes(id)));
  for (const id of POSTERS_FIVE)
    assert.ok(picks.filter((p) => p === id).length > 100, `${id} is used`);
  assert.equal(pickPoster('TAP-1:review', ['only']), 'only');
  assert.equal(pickPoster('TAP-1:review', []), null);
});

test('pickPoster does not depend on the order of the ids', () => {
  for (const key of keys(200))
    assert.equal(pickPoster(key, POSTERS_FIVE), pickPoster(key, [...POSTERS_FIVE].reverse()));
});

test('adding a poster moves about a sixth of the sessions, all of them to the new one', () => {
  const all = keys(1000);
  const before = all.map((key) => pickPoster(key, POSTERS_FIVE));
  const after = all.map((key) => pickPoster(key, POSTERS_SIX));
  const moved = all.filter((_, i) => before[i] !== after[i]);
  assert.ok(moved.length > 0, 'the new poster is used');
  assert.ok(moved.length <= 1000 / 6 + 60, `${moved.length} of 1000 moved`);
  for (const key of moved) assert.equal(pickPoster(key, POSTERS_SIX), 'neon');
  assert.ok(after.every((id, i) => id === 'neon' || id === before[i]));
});

test('removing a poster moves only the sessions that had it', () => {
  const without = POSTERS_FIVE.filter((id) => id !== 'pixel');
  for (const key of keys(500)) {
    const was = pickPoster(key, POSTERS_FIVE);
    if (was !== 'pixel') assert.equal(pickPoster(key, without), was);
    else assert.notEqual(pickPoster(key, without), 'pixel');
  }
});

test('the poster a session carries is independent of its mascot', () => {
  // Were the picks tied, each mascot would always come with the same poster: a chi-square test of the
  // 5 x 5 table of pairs (16 degrees of freedom; 39.3 is the 99.9% mark).
  const mascots = ['dux', 'wick', 'glim', 'pinch', 'pinch-crab'];
  const all = keys(5000);
  const count = new Map();
  for (const key of all) {
    const pair = `${pickMascot(key, mascots)}/${pickPoster(key, POSTERS_FIVE)}`;
    count.set(pair, (count.get(pair) ?? 0) + 1);
  }
  assert.equal(count.size, 25, 'every mascot is seen with every poster');
  const total = (side, id) =>
    [...count].filter(([pair]) => pair.split('/')[side] === id).reduce((n, [, c]) => n + c, 0);
  let chi = 0;
  for (const m of mascots)
    for (const p of POSTERS_FIVE) {
      const expected = (total(0, m) * total(1, p)) / all.length;
      chi += ((count.get(`${m}/${p}`) ?? 0) - expected) ** 2 / expected;
    }
  assert.ok(chi < 39.3, `the picks look independent (chi-square ${chi.toFixed(1)})`);
});

test('roamFor is deterministic and keeps every walk inside the bar', () => {
  for (const key of keys(300)) {
    const roam = roamFor(key);
    assert.deepEqual(roam, roamFor(key));
    assert.ok(roam.range >= 25 && roam.range <= 70);
    assert.ok(roam.from >= 0 && roam.from + roam.range <= 100);
    assert.ok(roam.seconds >= 14 && roam.seconds <= 28);
    assert.ok(roam.phase >= 0 && roam.phase < 1);
    assert.ok(roam.rest >= 0 && roam.rest <= 100);
    assert.ok(roam.facing === 'left' || roam.facing === 'right');
  }
  const starts = new Set(keys(50).map((key) => roamFor(key).from));
  assert.ok(starts.size > 20, 'bots do not all start at one place');
  assert.notDeepEqual(roamFor('TAP-1:review'), roamFor('TAP-1:implement'));
});

test('hashOf is a fixed 32-bit function, so a session keeps its look across machines', () => {
  assert.equal(hashOf(''), 0x811c9dc5);
  assert.equal(hashOf('a'), 0xe40c292c);
  assert.notEqual(hashOf('a', 'x'), hashOf('a', 'y'));
});

test('restingSpots keep done and failed bots apart and never reorder them', () => {
  const bots = keys(8).map((key) => ({ key }));
  const spots = restingSpots(bots);
  const placed = [...spots.values()].sort((a, b) => a - b);
  assert.equal(placed.length, 8);
  for (let i = 1; i < placed.length; i += 1) assert.ok(placed[i] - placed[i - 1] >= 11.9);
  assert.ok(placed[0] >= 0 && placed.at(-1) <= 100);
  assert.deepEqual(restingSpots(bots), spots);
  // Too many for the gap: still inside the bar, still apart.
  const crowd = restingSpots(keys(30).map((key) => ({ key })));
  const row = [...crowd.values()].sort((a, b) => a - b);
  assert.ok(row[0] >= 0 && row.at(-1) <= 100 && new Set(row).size === 30);
  // A lone bot keeps its own place.
  assert.equal(
    restingSpots([{ key: 'TAP-1:review' }]).get('TAP-1:review'),
    roamFor('TAP-1:review').rest,
  );
});

test('every kind of session gets a bot, in draw order, when it has a state to show', () => {
  assert.deepEqual(BOT_PHASES, [
    'investigate',
    'implement',
    'review',
    'groom',
    'e2e',
    'reviewRequest',
  ]);
  const tickets = {
    'TAP-1': entry('investigate-and-plan', 'working'),
    'TAP-2': entry('implement-plan', 'working', {
      review: { state: 'done', reason: 'finished' },
      groom: { state: 'working', reason: 'running' },
      e2e: { state: 'working', reason: 'running' },
      reviewRequest: { state: 'waiting', reason: 'asked' },
    }),
    'TAP-3': entry('implement-plan', 'none'),
    'TAP-4': entry(null, 'none', { groom: { state: 'done', reason: 'finished' } }),
    'TAP-5': entry('investigate-and-plan', 'unknown'),
  };
  assert.deepEqual(
    botsFromTickets(tickets).map(({ key, state }) => [key, state]),
    [
      ['TAP-1:investigate', 'working'],
      ['TAP-2:implement', 'working'],
      ['TAP-2:review', 'done'],
      ['TAP-2:groom', 'working'],
      ['TAP-2:e2e', 'working'],
      ['TAP-2:reviewRequest', 'waiting'],
      ['TAP-4:groom', 'done'],
    ],
  );
});

test('e2e: a working, waiting, done or failed e2e session is a bot after the review one; none and unknown are not', () => {
  const tickets = Object.fromEntries(
    ['working', 'waiting', 'done', 'failed', 'none', 'unknown'].map((state, i) => [
      `TAP-${i + 1}`,
      entry(null, 'none', { e2e: { state, reason: 'x' } }),
    ]),
  );
  assert.deepEqual(
    botsFromTickets({ tickets }).map(({ key, ticket, phase, state }) => [
      key,
      ticket,
      phase,
      state,
    ]),
    [
      ['TAP-1:e2e', 'TAP-1', 'e2e', 'working'],
      ['TAP-2:e2e', 'TAP-2', 'e2e', 'waiting'],
      ['TAP-3:e2e', 'TAP-3', 'e2e', 'done'],
      ['TAP-4:e2e', 'TAP-4', 'e2e', 'failed'],
    ],
  );
  // A ticket with an entry that has no e2e record at all gets none.
  assert.deepEqual(botsFromTickets({ 'TAP-9': entry(null, 'none') }), []);
  // Drawn after the ticket's implement and review bots.
  assert.deepEqual(
    botsFromTickets({
      'TAP-1': entry('implement-plan', 'working', {
        review: { state: 'done', reason: 'finished' },
        e2e: { state: 'done', reason: 'finished' },
      }),
    }).map(({ phase }) => phase),
    ['implement', 'review', 'e2e'],
  );
});

test('e2e: a finished e2e outside the active sprint gets no bot, a working one does', () => {
  const bots = botsFromTickets({
    'TAP-1': entry(null, 'none', { e2e: { state: 'failed', reason: 'x' } }),
    'TAP-2': entry(null, 'none', { e2e: { state: 'done', reason: 'finished' } }),
  });
  assert.deepEqual(
    inActiveSprint(bots, new Set(['TAP-2'])).map(({ key }) => key),
    ['TAP-2:e2e'],
  );
  assert.deepEqual(inActiveSprint(bots, new Set(['TAP-99'])), []);
  const live = botsFromTickets({
    'TAP-1': entry(null, 'none', { e2e: { state: 'working', reason: 'running' } }),
  });
  assert.equal(inActiveSprint(live, new Set(['TAP-99'])).length, 1, 'working is always kept');
});

test('e2e: working to done is a state change that raises one callout', () => {
  const at = (state) =>
    sessionStates({ 'TAP-1': entry(null, 'none', { e2e: { state, reason: 'x' } }) });
  assert.equal(at('working').get('TAP-1:e2e'), 'working');
  const changes = stateChanges(at('working'), at('done'));
  assert.deepEqual(
    changes.map(({ key, ticket, phase, from, to }) => [key, ticket, phase, from, to]),
    [['TAP-1:e2e', 'TAP-1', 'e2e', 'working', 'done']],
  );
  const callouts = addCallouts([], changes, 1000);
  assert.deepEqual(
    callouts.map(({ key, state }) => [key, state]),
    [['TAP-1:e2e', 'done']],
  );
});

test('a bot shows working, waiting, done or failed; none and unknown are left out', () => {
  const reviews = Object.fromEntries(
    ['working', 'waiting', 'done', 'failed', 'none', 'unknown', 'stopped', undefined].map(
      (state, i) => [`TAP-${i + 1}`, entry(null, 'none', { review: { state, reason: 'x' } })],
    ),
  );
  assert.deepEqual(
    botsFromTickets({ tickets: reviews }).map(({ state }) => state),
    ['working', 'waiting', 'done', 'failed'],
  );
});

test('bots come in a stable order whatever the order of the response', () => {
  const a = {
    'TAP-20': entry('implement-plan', 'done'),
    'TAP-3': entry('implement-plan', 'working', { review: { state: 'failed', reason: 'x' } }),
  };
  const b = { 'TAP-3': a['TAP-3'], 'TAP-20': a['TAP-20'] };
  assert.deepEqual(botsFromTickets(a), botsFromTickets(b));
  assert.deepEqual(
    botsFromTickets(a).map(({ key }) => key),
    ['TAP-20:implement', 'TAP-3:implement', 'TAP-3:review'],
  );
  assert.deepEqual(botsFromTickets(null), []);
  assert.deepEqual(botsFromTickets({ 'TAP-1': null, 'TAP-2': 'x' }), []);
});

test('a done bot leaves after its time to live and fades in the last stretch', () => {
  const bots = botsFromTickets({
    'TAP-1': entry('implement-plan', 'done'),
    'TAP-2': entry('implement-plan', 'working'),
  });
  const t0 = 1_000_000;
  let memory = rememberBots(NO_MEMORY, bots, t0);
  assert.equal(memory.seenDoneAt.get('TAP-1:implement'), t0);
  assert.equal(memory.seenDoneAt.size, 1, 'only a done bot has a clock');
  assert.equal(rememberBots(memory, bots, t0 + 5000), memory, 'the first time seen is kept');
  const at = (ms) => liveBots(bots, memory, t0 + ms).map(({ key, fading }) => [key, fading]);
  assert.deepEqual(at(0), [
    ['TAP-1:implement', false],
    ['TAP-2:implement', false],
  ]);
  assert.deepEqual(at(DONE_TTL_MS - FADE_MS), [
    ['TAP-1:implement', true],
    ['TAP-2:implement', false],
  ]);
  assert.deepEqual(at(DONE_TTL_MS), [['TAP-2:implement', false]]);
  assert.equal(nextBotChange(bots, memory, t0), DONE_TTL_MS - FADE_MS);
  assert.equal(nextBotChange(bots, memory, t0 + DONE_TTL_MS - FADE_MS), FADE_MS);
  assert.equal(nextBotChange(bots, memory, t0 + DONE_TTL_MS), null);
  // A done bot not seen yet counts as just seen; a custom time to live is honoured.
  assert.deepEqual(
    liveBots(bots, NO_MEMORY, t0).map(({ key }) => key),
    ['TAP-1:implement', 'TAP-2:implement'],
  );
  assert.deepEqual(
    liveBots(bots, memory, t0 + 61_000, { ttl: 60_000 }).map(({ key }) => key),
    ['TAP-2:implement'],
  );
  // A re-run forgets the clock; done again, it starts a new one.
  const rerun = botsFromTickets({ 'TAP-1': entry('implement-plan', 'working') });
  memory = rememberBots(memory, rerun, t0 + 10_000);
  assert.equal(memory.seenDoneAt.size, 0);
  memory = rememberBots(memory, bots, t0 + 20_000);
  assert.equal(memory.seenDoneAt.get('TAP-1:implement'), t0 + 20_000);
});

test('a dismissed bot stays away until its state changes', () => {
  const done = botsFromTickets({ 'TAP-1': entry('implement-plan', 'done') });
  const failed = botsFromTickets({ 'TAP-1': entry('implement-plan', 'failed') });
  const working = botsFromTickets({ 'TAP-1': entry('implement-plan', 'working') });
  let memory = dismissBot(rememberBots(NO_MEMORY, done, 0), done[0]);
  assert.deepEqual(liveBots(done, memory, 1), []);
  assert.deepEqual(liveBots(done, rememberBots(memory, done, 5), 6), []);
  memory = rememberBots(memory, failed, 10);
  assert.equal(liveBots(failed, memory, 11).length, 1, 'a new state brings it back');
  memory = dismissBot(memory, failed[0]);
  assert.deepEqual(liveBots(failed, memory, 12), []);
  assert.equal(dismissBot(memory, working[0]), memory, 'a working bot cannot be dismissed');
});

test('finished bots need an active-sprint ticket; live ones (working, waiting) always pass', () => {
  const bots = botsFromTickets({
    'TAP-1': entry('implement-plan', 'done', { review: { state: 'done', reason: 'finished' } }),
    'TAP-2': entry('implement-plan', 'failed'),
    'TAP-3': entry(null, 'none', { review: { state: 'done', reason: 'finished' } }),
  });
  const keysOf = (items) => items.map(({ key }) => key);
  assert.deepEqual(keysOf(inActiveSprint(bots, new Set(['TAP-1', 'TAP-3']))), [
    'TAP-1:implement',
    'TAP-1:review',
    'TAP-3:review',
  ]);
  assert.deepEqual(keysOf(inActiveSprint(bots, ['TAP-2'])), ['TAP-2:implement']);
  assert.deepEqual(inActiveSprint(bots, null), [], 'not loaded yet: no finished bots');
  assert.deepEqual(inActiveSprint(bots, new Set()), [], 'an empty sprint: no finished bots');
  assert.deepEqual(inActiveSprint(bots, new Set(['TAP-99'])), []);
  assert.deepEqual(inActiveSprint([], new Set(['TAP-1'])), []);
  // Keys are compared the way the app does: trimmed, upper case.
  assert.equal(normalizeTicketKey(' tap-12 '), 'TAP-12');
  assert.deepEqual(keysOf(inActiveSprint(bots, [' tap-2'])), ['TAP-2:implement']);
  assert.equal(inActiveSprint(bots, new Set(['TAP-1'])).length, 2, 'both sessions of a ticket');

  const live = botsFromTickets({
    'TAP-7': entry('investigate-and-plan', 'working'),
    'TAP-8': entry('investigate-and-plan', 'waiting'),
  });
  assert.deepEqual(keysOf(inActiveSprint(live, null)), ['TAP-7:investigate', 'TAP-8:investigate']);
  assert.equal(inActiveSprint(live, new Set(['TAP-99'])).length, 2, 'next-sprint work is shown');
});

test('a good sprint answer replaces the keys and statuses; a failed one keeps the last good set', () => {
  const good = nextSprint(null, {
    ok: true,
    available: true,
    keys: ['tap-1', 'TAP-2'],
    statuses: { 'TAP-1': 'Code Review', 'tap-2': 'Deployed' },
  });
  assert.deepEqual([...good.keys].sort(), ['TAP-1', 'TAP-2']);
  assert.deepEqual(Object.fromEntries(good.statuses), {
    'TAP-1': 'Code Review',
    'TAP-2': 'Deployed',
  });
  assert.equal(
    nextSprint(good, {
      ok: true,
      available: true,
      keys: ['TAP-2', 'TAP-1'],
      statuses: { 'TAP-2': 'Deployed', 'TAP-1': 'Code Review' },
    }),
    good,
    'the same answer keeps the same object',
  );
  assert.deepEqual(
    [...nextSprint(good, { ok: true, available: true, keys: [], statuses: {} }).keys],
    [],
  );
  const moved = nextSprint(good, {
    ok: true,
    available: true,
    keys: ['TAP-1', 'TAP-2'],
    statuses: { 'TAP-1': 'Code Review', 'TAP-2': 'Ready for Deployment' },
  });
  assert.equal(moved.statuses.get('TAP-2'), 'Ready for Deployment');
  assert.deepEqual([...moved.keys].sort(), ['TAP-1', 'TAP-2']);
  // A status Jira did not report is left out, not guessed.
  assert.deepEqual(
    Object.fromEntries(nextSprint(good, { ok: true, available: true, keys: ['TAP-1'] }).statuses),
    {},
  );
  for (const bad of [
    { ok: false, status: 0, keys: [] },
    { ok: true, available: false, reason: 'jira_unavailable', keys: [], statuses: {} },
    { ok: true, available: true },
    { ok: true, available: true, keys: 'TAP-1' },
    undefined,
  ])
    assert.equal(nextSprint(good, bad), good);
  assert.equal(nextSprint(null, { ok: true, available: false, keys: [] }), null);
});

test('a done implement bot is held while its ticket is open in Jira', () => {
  const bots = botsFromTickets({
    'TAP-1': entry('implement-plan', 'done'),
    'TAP-2': entry('implement-plan', 'working', { review: { state: 'done', reason: 'finished' } }),
    'TAP-3': entry('implement-plan', 'done'),
    'TAP-4': entry('implement-plan', 'working'),
  });
  const status = (items) => [...heldDoneBots(bots, new Map(items))].sort();
  // Working tickets hold their done implement bot.
  assert.deepEqual(status([['TAP-1', 'Ready For Testing']]), ['TAP-1:implement']);
  assert.deepEqual(status([['TAP-1', 'In Progress']]), ['TAP-1:implement']);
  assert.deepEqual(status([['TAP-1', 'Blocked']]), ['TAP-1:implement'], 'blocked is not done');
  // A done-kind status ('Deployed', 'Ready for Deployment', 'Hardening in UAT', ...) lets it go.
  assert.deepEqual(status([['TAP-1', 'Deployed']]), []);
  assert.deepEqual(status([['TAP-1', 'Ready for Deployment']]), []);
  assert.deepEqual(status([['TAP-1', 'Hardening in UAT']]), []);
  // Only the implement session holds: the done review of TAP-2 does not.
  assert.deepEqual(status([['TAP-2', 'Ready For Testing']]), []);
  // A status Jira could not give, or does not recognise, falls back to the time to live.
  assert.deepEqual(status([]), []);
  assert.deepEqual(status([['TAP-1', 'Something New']]), []);
  // The ticket is matched the way the app compares keys: trimmed, upper case.
  const lower = botsFromTickets({ ' tap-1 ': entry('implement-plan', 'done') });
  assert.deepEqual(
    [...heldDoneBots(lower, new Map([['TAP-1', 'In Progress']]))],
    [' tap-1 :implement'],
  );
});

test('a held bot stays past its time to live and schedules no fade', () => {
  const bots = botsFromTickets({ 'TAP-1': entry('implement-plan', 'done') });
  const memory = rememberBots(NO_MEMORY, bots, 0);
  const held = heldDoneBots(bots, new Map([['TAP-1', 'Ready For Testing']]));
  assert.deepEqual(liveBots(bots, memory, DONE_TTL_MS * 10, { held }), [
    {
      key: 'TAP-1:implement',
      ticket: 'TAP-1',
      phase: 'implement',
      state: 'done',
      reason: 'r',
      fading: false,
    },
  ]);
  assert.equal(nextBotChange(bots, memory, 0, { held }), null, 'no fade to wake up for');
  // Once the ticket is done-kind the bot ages out as before.
  const released = heldDoneBots(bots, new Map([['TAP-1', 'Deployed']]));
  assert.deepEqual(liveBots(bots, memory, DONE_TTL_MS, { held: released }), []);
  assert.equal(nextBotChange(bots, memory, 0, { held: released }), DONE_TTL_MS - FADE_MS);
});

const states = (entries) => new Map(Object.entries(entries));

test('session states cover every session, including the states that get no bot', () => {
  const map = sessionStates({
    'TAP-1': entry('implement-plan', 'working', { review: { state: 'none', reason: null } }),
    'TAP-2': entry('investigate-and-plan', 'done', { review: { state: 'done', reason: 'x' } }),
    'TAP-3': entry('implement-plan', 'unknown'),
  });
  assert.deepEqual(Object.fromEntries(map), {
    'TAP-1:implement': 'working',
    'TAP-1:review': 'none',
    'TAP-1:groom': 'none',
    'TAP-2:investigate': 'done',
    'TAP-2:review': 'done',
    'TAP-2:groom': 'none',
    'TAP-3:implement': 'unknown',
    'TAP-3:review': 'none',
    'TAP-3:groom': 'none',
  });
  assert.equal(sessionStates(null).size, 0);
});

test('stateChanges: nothing on first load, nothing unchanged, a change when the state moves', () => {
  const next = states({ 'TAP-1:review': 'done', 'TAP-2:implement': 'working' });
  assert.deepEqual(stateChanges(null, next), [], 'first load is a baseline, not news');
  assert.deepEqual(stateChanges(next, next), []);
  const changes = stateChanges(
    states({ 'TAP-1:review': 'working', 'TAP-2:implement': 'working', 'TAP-3:review': 'done' }),
    states({ 'TAP-3:review': 'failed', 'TAP-2:implement': 'waiting', 'TAP-1:review': 'done' }),
  );
  assert.deepEqual(
    changes.map(({ key, ticket, phase, from, to }) => [key, ticket, phase, from, to]),
    [
      ['TAP-1:review', 'TAP-1', 'review', 'working', 'done'],
      ['TAP-2:implement', 'TAP-2', 'implement', 'working', 'waiting'],
      ['TAP-3:review', 'TAP-3', 'review', 'done', 'failed'],
    ],
    'in key order, whatever the order of the map',
  );
});

test('stateChanges: a session with no state is news only when it starts working', () => {
  const previous = states({ 'TAP-1:review': 'none', 'TAP-2:review': 'unknown' });
  const next = states({
    'TAP-1:review': 'working',
    'TAP-2:review': 'done',
    'TAP-3:review': 'working', // a session that was not there at all
    'TAP-4:review': 'done', // a new session already done: not news
    'TAP-5:review': 'none',
  });
  assert.deepEqual(
    stateChanges(previous, next).map(({ key }) => key),
    ['TAP-1:review', 'TAP-3:review'],
  );
  // Going to no state (none, unknown) is not a callout.
  assert.deepEqual(
    stateChanges(states({ 'TAP-1:review': 'working' }), states({ 'TAP-1:review': 'unknown' })),
    [],
  );
});

test('a listing glitch (unknown) keeps the known state, so its end is not a change', () => {
  const before = states({ 'TAP-1:review': 'working' });
  const glitch = rememberStates(before, states({ 'TAP-1:review': 'unknown' }));
  assert.equal(glitch.get('TAP-1:review'), 'working');
  assert.deepEqual(stateChanges(glitch, states({ 'TAP-1:review': 'working' })), []);
  assert.equal(
    rememberStates(null, states({ 'TAP-1:review': 'unknown' })).get('TAP-1:review'),
    'unknown',
  );
});

test('a bot hidden by a dismissal or its time to live is no change when it shows again', () => {
  // The baseline is the raw session state, so what the bar hides never moves it.
  const raw = states({ 'TAP-1:review': 'done' });
  assert.deepEqual(stateChanges(raw, rememberStates(raw, raw)), []);
});

test('a change waits for its bot to be shown, then shows; a stale or lost one is dropped', () => {
  const t0 = 1000;
  const change = (key, to) => ({
    key,
    ticket: key.split(':')[0],
    phase: 'review',
    from: 'working',
    to,
    at: t0,
  });
  const shown = [{ key: 'TAP-1:review', state: 'done' }];
  const pending = [
    change('TAP-1:review', 'done'),
    change('TAP-2:review', 'done'),
    change('TAP-3:review', 'failed'),
  ];
  const settled = settleChanges(
    pending,
    [...shown, { key: 'TAP-3:review', state: 'working' }],
    t0 + 100,
  );
  assert.deepEqual(
    settled.ready.map(({ key }) => key),
    ['TAP-1:review'],
  );
  assert.deepEqual(
    settled.waiting.map(({ key }) => key),
    ['TAP-2:review'],
    'not shown yet: waits',
  );
  assert.equal(
    settleChanges(settled.waiting, shown, t0 + CALLOUT_PENDING_MS).waiting.length,
    0,
    'gives up',
  );
});

test('callouts: one per bot, at most three (the oldest go), working and done hide by themselves', () => {
  const change = (key, to) => ({ key, ticket: key.split(':')[0], phase: 'review', to });
  const now = 10_000;
  let list = addCallouts(
    [],
    [change('TAP-1:review', 'done'), change('TAP-2:review', 'waiting')],
    now,
  );
  assert.deepEqual(
    list.map(({ key, state, hideAt }) => [key, state, hideAt]),
    [
      ['TAP-1:review', 'done', now + CALLOUT_AUTO_HIDE_MS],
      ['TAP-2:review', 'waiting', null],
    ],
  );
  list = addCallouts(list, [change('TAP-1:review', 'failed')], now + 1);
  assert.deepEqual(
    list.map(({ key, state }) => [key, state]),
    [
      ['TAP-2:review', 'waiting'],
      ['TAP-1:review', 'failed'],
    ],
    "a newer callout replaces its own bot's",
  );
  list = addCallouts(
    list,
    [change('TAP-3:review', 'done'), change('TAP-4:review', 'done')],
    now + 2,
  );
  assert.equal(list.length, MAX_CALLOUTS);
  assert.deepEqual(
    list.map(({ key }) => key),
    ['TAP-1:review', 'TAP-3:review', 'TAP-4:review'],
  );
  assert.equal(CALLOUT_TEXT.done, 'Done ✓');
});

test('callouts leave by time or when attended, waiting and failed only then', () => {
  const change = (key, to) => ({ key, ticket: 'TAP-1', phase: 'review', to });
  const t0 = 5000;
  const list = addCallouts(
    [],
    [change('TAP-1:review', 'done'), change('TAP-2:review', 'failed')],
    t0,
  );
  const at = (ms) => liveCallouts(list, t0 + ms).map(({ key, leaving }) => [key, leaving]);
  assert.deepEqual(at(0), [
    ['TAP-1:review', false],
    ['TAP-2:review', false],
  ]);
  assert.deepEqual(at(CALLOUT_AUTO_HIDE_MS), [
    ['TAP-1:review', true],
    ['TAP-2:review', false],
  ]);
  assert.deepEqual(at(CALLOUT_AUTO_HIDE_MS + CALLOUT_EXIT_MS), [['TAP-2:review', false]]);
  assert.deepEqual(at(10 * 60 * 1000), [['TAP-2:review', false]], 'a failed one stays');
  assert.equal(nextCalloutChange(list, t0), CALLOUT_AUTO_HIDE_MS);
  const attended = attendCallout(list, 'TAP-2:review', t0 + 1000);
  assert.deepEqual(
    liveCallouts(attended, t0 + 1000).map(({ key, leaving }) => [key, leaving]),
    [
      ['TAP-1:review', false],
      ['TAP-2:review', true],
    ],
  );
  assert.equal(liveCallouts(attended, t0 + 1000 + CALLOUT_EXIT_MS).length, 1);
  assert.equal(attendCallout(list, 'TAP-1:review', t0), list, 'a timed one is left alone');
  assert.equal(
    nextCalloutChange(addCallouts([], [change('TAP-2:review', 'failed')], t0), t0),
    null,
  );
});

test('the bar is mounted once in the shell, behind setup, with its own tickets poll and overlay rules', () => {
  const read = (file) => readFileSync(new URL(`../ui-react/${file}`, import.meta.url), 'utf8');
  assert.match(read('components/AppShell.jsx'), /\{ready && <BotBar \/>\}/);
  assert.match(
    read('components/BotBar.jsx'),
    /useClaudeTickets\(\{ active: true, source: 'bot-bar', whileHidden: notify.active \}\)/,
  );
  assert.match(read('components/BotBar.jsx'), /inActiveSprint\(sessions, sprint\?\.keys\)/);
  assert.match(read('components/BotBar.jsx'), /heldDoneBots\(bots, sprint\?\.statuses\)/);
  assert.match(read('hooks/useActiveSprintKeys.js'), /getActiveSprintTickets/);
  assert.match(read('hooks/useActiveSprintKeys.js'), /nextSprint\(/);
  // Hover detail is the app's popup (DashboardTooltip), never a native title or the old data-tooltip.
  const bar = read('components/BotBar.jsx');
  assert.doesNotMatch(bar, /<(?:button|div|span|svg)\b[^>]*\stitle=|data-tooltip|describeChild/);
  assert.match(bar, /<DashboardTooltip/);
  assert.match(bar, /role="status" aria-live="polite"/);
  assert.match(read('styles.css'), /@import '\.\/styles\/bot-bar\.css'/);
  const css = read('styles/bot-bar.css');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, 'colours come from tokens');
  assert.match(css, /\.bot-bar\s*\{[^}]*position:\s*fixed/);
  assert.match(css, /\.bot-bar\s*\{[^}]*pointer-events:\s*none/);
  assert.match(css, /safe-area-inset-bottom/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.doesNotMatch(css, /(?<![\w-])columns:\s*\d/);
  for (const [, name] of css.matchAll(/@keyframes\s+([\w-]+)/g))
    assert.match(name, /^bot-bar-/, `${name} is namespaced`);
  for (const [, value] of css.matchAll(/transition(?:-duration|-property)?\s*:\s*([^;}]+)/g)) {
    for (const [, amount, unit] of value.matchAll(/(\d*\.?\d+)\s*(ms|s)\b/g))
      assert.ok((unit === 's' ? amount * 1000 : Number(amount)) <= 200, `${value.trim()} <= 200ms`);
    assert.doesNotMatch(value, /\ball\b/);
  }
  const selectors = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g)]
    .map(([, selector]) => selector.trim())
    .filter((selector) => !selector.startsWith('@') && !/^(?:from|to|\d)/.test(selector))
    .flatMap((selector) => selector.split(/,(?![^(]*\))/));
  for (const selector of selectors)
    assert.match(selector.trim(), /^\.bot-bar\b/, `${selector.trim()} stays bot-bar scoped`);
});

test('working, waiting and done bots walk and are handed right; only failed stands and looks as its key says', () => {
  const roam = (facing) => ({ ...roamFor('TAP-1:review'), facing });
  for (const facing of ['left', 'right']) {
    assert.deepEqual(botPose('working', roam(facing)), { facing: 'right', stepping: true });
    assert.deepEqual(botPose('waiting', roam(facing)), { facing: 'right', stepping: false });
    assert.deepEqual(botPose('done', roam(facing)), { facing: 'right', stepping: false });
    assert.deepEqual(botPose('failed', roam(facing)), { facing, stepping: false });
  }
  assert.deepEqual(['working', 'waiting', 'done', 'failed'].map(walks), [true, true, true, false]);
});

test('the done stroll is the slowest walk, from one named factor next to the idle one', () => {
  assert.ok(STROLL_CYCLE_FACTOR > IDLE_CYCLE_FACTOR && IDLE_CYCLE_FACTOR > 1);
  for (const key of keys(100)) {
    const roam = roamFor(key);
    assert.equal(roam.idleSeconds, Math.round(roam.seconds * IDLE_CYCLE_FACTOR * 10) / 10);
    assert.equal(roam.strollSeconds, Math.round(roam.seconds * STROLL_CYCLE_FACTOR * 10) / 10);
    assert.ok(roam.strollSeconds > roam.idleSeconds && roam.idleSeconds > roam.seconds);
  }
});

test('a lane is styled with the custom properties bot-bar.css reads', () => {
  const roam = roamFor('TAP-1:review');
  assert.deepEqual(laneStyle(roam, 42.5), {
    '--bot-from': roam.from,
    '--bot-range': roam.range,
    '--bot-zone-from': roam.zoneFrom,
    '--bot-zone-range': roam.zoneRange,
    '--bot-zone-left-share': ZONES.left.share,
    '--bot-zone-left-min': ZONES.left.minPx,
    '--bot-zone-right-share': ZONES.right.share,
    '--bot-zone-right-min': ZONES.right.minPx,
    '--bot-dur': roam.seconds,
    '--bot-dur-idle': roam.idleSeconds,
    '--bot-dur-stroll': roam.strollSeconds,
    '--bot-phase': roam.phase,
    '--bot-rest': 42.5,
  });
});

const ZONE_TABLE = [
  // state, zone, where the zone is on a 1440px bar
  ['done', 'left', 0, 432],
  ['working', 'center', 432, 1008],
  ['waiting', 'center', 432, 1008],
  ['failed', 'right', 1008, 1440],
];

test('the zones: numbers, shares, and which state lives in which', () => {
  assert.deepEqual(ZONES, {
    left: { share: 20, minPx: 200, spread: 35 },
    center: { share: 60, minPx: 200, spread: 12 },
    right: { share: 20, minPx: 200, spread: 35 },
  });
  assert.equal(ZONES_MIN_WIDTH_PX, 600);
  assert.equal(DONE_ZONE_SHARE, 20);
  assert.deepEqual(
    ['done', 'working', 'waiting', 'failed'].map((state) => zoneOf(state)),
    ['left', 'center', 'center', 'right'],
  );
  assert.deepEqual(
    ['done', 'working', 'waiting', 'failed'].map((state) => zoneOf(state, true)),
    ['all', 'all', 'all', 'all'],
  );
  assert.deepEqual(zoneBounds('left', 1440), { start: 0, end: 288 });
  assert.deepEqual(zoneBounds('center', 1440), { start: 288, end: 1152 });
  assert.deepEqual(zoneBounds('right', 1440), { start: 1152, end: 1440 });
  // The minimums bite below 1000px, the centre keeps its own 200px at 600px (where zones stop).
  assert.deepEqual(zoneBounds('left', 600), { start: 0, end: 200 });
  assert.deepEqual(zoneBounds('center', 600), { start: 200, end: 400 });
});

test('every state walks and stands inside its own zone, deterministically; a state change moves it', () => {
  for (const width of [600, 700, 1024, 1440, 2560]) {
    const edge = 88;
    for (const key of keys(200)) {
      const roam = roamFor(key);
      for (const [state, zone] of ZONE_TABLE.map(([s, z]) => [s, z])) {
        const walk = walkStretch(roam, state, width, { edge });
        const bounds = zoneBounds(zone, width);
        const start = bounds.start === 0 ? edge : bounds.start;
        const end = bounds.end === width ? width - edge : bounds.end;
        assert.ok(walk.min >= start - 1e-9, `${state} at ${width}: starts inside its zone`);
        assert.ok(walk.max + 56 <= end + 1e-9, `${state} at ${width}: ends inside its zone`);
        assert.deepEqual(walk, walkStretch(roamFor(key), state, width, { edge }), 'deterministic');
      }
      // The same session in two states is in two zones: a state change moves it, whole.
      const done = walkStretch(roam, 'done', width, { edge });
      const working = walkStretch(roam, 'working', width, { edge });
      const failed = walkStretch(roam, 'failed', width, { edge });
      assert.ok(done.max + 56 <= working.zone.start + 1e-9, 'done lies left of working');
      assert.ok(working.max + 56 <= failed.zone.start + 1e-9, 'working lies left of failed');
    }
  }
  // Working and idle share the centre but walk their own stretches, by key.
  const stretches = new Set(keys(50).map((key) => walkStretch(roamFor(key), 'working', 1440).min));
  assert.ok(stretches.size > 20, 'working bots do not collapse on one spot');
});

test('under 600px the zones collapse: every state has the whole width between the edge margins', () => {
  for (const width of [320, 480, 599]) {
    for (const key of keys(100)) {
      const roam = roamFor(key);
      for (const state of ['done', 'working', 'waiting', 'failed']) {
        const walk = walkStretch(roam, state, width, { edge: 40 });
        assert.deepEqual(walk.zone, { start: 0, end: width });
        assert.ok(walk.min >= 40 - 1e-9 && walk.max + 56 <= width - 40 + 1e-9);
        assert.equal(walk.room, width - 80 - 56);
      }
    }
  }
});

test('resting places are spread inside each zone, apart from the others zones', () => {
  const bots = [
    ...keys(6).map((key) => ({ key: `${key}:d`, state: 'done' })),
    ...keys(5).map((key) => ({ key: `${key}:w`, state: 'working' })),
    ...keys(3).map((key) => ({ key: `${key}:i`, state: 'waiting' })),
    ...keys(4).map((key) => ({ key: `${key}:f`, state: 'failed' })),
  ];
  const spots = zoneSpots(bots);
  assert.equal(spots.size, bots.length);
  assert.ok([...spots.values()].every((at) => at >= 0 && at <= 100));
  for (const zone of ['left', 'center', 'right']) {
    const row = bots
      .filter(({ state }) => zoneOf(state) === zone)
      .map(({ key }) => spots.get(key))
      .sort((a, b) => a - b);
    for (let i = 1; i < row.length; i += 1)
      assert.ok(row[i] > row[i - 1], `${zone}: no shared spot`);
  }
  // Working and idle bots spread together in the centre.
  const centre = bots.filter(({ state }) => state === 'working' || state === 'waiting');
  const row = centre.map(({ key }) => spots.get(key)).sort((a, b) => a - b);
  for (let i = 1; i < row.length; i += 1)
    assert.ok(row[i] - row[i - 1] >= Math.min(ZONES.center.spread, 100 / (row.length - 1)) - 0.2);
  // Narrow: one zone for everyone.
  const narrow = zoneSpots(bots, true);
  const all = [...narrow.values()].sort((a, b) => a - b);
  assert.equal(new Set(all).size, bots.length);
});

// -- the session list -------------------------------------------------------------------------------

test('sessionGroups groups bots by what they need, in a fixed order, and drops empty groups', () => {
  const bot = (ticket, phase, state) => ({ key: botKey(ticket, phase), ticket, phase, state });
  const bots = [
    bot('TAP-1', 'implement', 'done'),
    bot('TAP-2', 'review', 'working'),
    bot('TAP-3', 'implement', 'waiting'),
    bot('TAP-4', 'groom', 'done'),
  ];
  const groups = sessionGroups(bots, { tickets: {} });
  assert.deepEqual(
    groups.map(({ state, rows }) => [state, rows.map(({ key }) => key)]),
    [
      ['waiting', ['TAP-3:implement']],
      ['working', ['TAP-2:review']],
      ['done', ['TAP-1:implement', 'TAP-4:groom']],
    ],
  );
  assert.ok(groups.every(({ title }) => typeof title === 'string' && title));
  assert.deepEqual(
    SESSION_GROUPS.map(({ state }) => state),
    ['waiting', 'working', 'failed', 'done'],
  );
  assert.deepEqual(sessionGroups([], {}), []);
});

test('sessionGroups attaches the join command of the entry for that phase, and none for review', () => {
  const resume = { kind: 'resume', command: 'cd ~/pathwise && claude --resume abc' };
  const attach = { kind: 'attach', command: 'claude attach ab12cd34' };
  const response = {
    tickets: {
      'TAP-1': {
        goTo: { investigate: null, implement: attach, groom: resume },
        review: { state: 'done' },
      },
    },
  };
  const bot = (phase, state) => ({ key: botKey('TAP-1', phase), ticket: 'TAP-1', phase, state });
  const rows = sessionGroups(
    [bot('implement', 'working'), bot('groom', 'done'), bot('review', 'done'), bot('e2e', 'done')],
    response,
  ).flatMap(({ rows: found }) => found);
  const goTo = Object.fromEntries(rows.map(({ phase, goTo: join }) => [phase, join]));
  assert.deepEqual(goTo.implement, attach);
  assert.deepEqual(goTo.groom, resume);
  assert.equal(goTo.review, null);
  assert.equal(goTo.e2e, null);
});

test('sessionGroups puts the most recently active session first in each group, rows with no time last', () => {
  const bot = (ticket, phase, state) => ({ key: botKey(ticket, phase), ticket, phase, state });
  const bots = [
    bot('TAP-1', 'implement', 'working'),
    bot('TAP-2', 'implement', 'working'),
    bot('TAP-3', 'implement', 'working'),
    bot('TAP-4', 'implement', 'working'),
    bot('TAP-5', 'implement', 'working'),
    bot('TAP-6', 'implement', 'done'),
    bot('TAP-7', 'review', 'done'),
  ];
  const lastActive = {
    'TAP-1': { implement: '2026-11-12T10:00:00.000Z' },
    'TAP-2': { implement: '2026-11-12T11:00:00.000Z' },
    // No time for TAP-3, and a value that is not a time for TAP-4: both rank last, in `bots` order.
    'TAP-4': { implement: 'soon' },
    'TAP-5': { implement: '2026-11-12T11:00:00.000Z' },
    'TAP-7': { review: '2026-11-12T09:00:00.000Z' },
  };
  const order = sessionGroups(bots, { tickets: {} }, lastActive).map(({ state, rows }) => [
    state,
    rows.map(({ key }) => key),
  ]);
  assert.deepEqual(order, [
    // TAP-2 and TAP-5 tie, so TAP-2 (earlier in `bots`) stays ahead of TAP-5.
    [
      'working',
      [
        'TAP-2:implement',
        'TAP-5:implement',
        'TAP-1:implement',
        'TAP-3:implement',
        'TAP-4:implement',
      ],
    ],
    ['done', ['TAP-7:review', 'TAP-6:implement']],
  ]);
});

test('sessionGroups gives each row the last-activity time of its phase, null when none or not a time', () => {
  const bot = (ticket, phase, state) => ({ key: botKey(ticket, phase), ticket, phase, state });
  const lastActive = {
    'TAP-1': { implement: '2026-11-12T10:00:00.000Z', review: 'not a time' },
    'TAP-2': { review: '2026-11-12T09:00:00.000Z' },
  };
  const bots = [
    bot('TAP-1', 'implement', 'working'),
    bot('TAP-1', 'review', 'waiting'),
    bot('TAP-1', 'groom', 'done'),
    bot('TAP-2', 'review', 'waiting'),
  ];
  const timeOf = (groups) =>
    Object.fromEntries(
      groups.flatMap(({ rows }) => rows).map(({ key, lastActiveAt }) => [key, lastActiveAt]),
    );
  assert.deepEqual(timeOf(sessionGroups(bots, { tickets: {} }, lastActive)), {
    'TAP-1:implement': '2026-11-12T10:00:00.000Z',
    'TAP-1:review': null,
    'TAP-1:groom': null,
    'TAP-2:review': '2026-11-12T09:00:00.000Z',
  });
  // Without the third argument every row has no time, and the rows are otherwise the same.
  assert.ok(
    Object.values(timeOf(sessionGroups(bots, { tickets: {} }))).every((time) => time === null),
  );
});

test('the bar hands the drawer the last-activity times with the tickets, and the hook returns them', () => {
  const read = (file) => readFileSync(new URL(`../ui-react/${file}`, import.meta.url), 'utf8');
  assert.match(
    read('components/BotBar.jsx'),
    /sessionGroups\(bots, claude\.byTicket, claude\.lastActive\)/,
  );
  assert.match(read('hooks/useClaudeTickets.js'), /result\.lastActive \?\? NO_ACTIVITY/);
  // The hook's returned object carries `lastActive`, however Prettier wraps it.
  assert.match(read('hooks/useClaudeTickets.js'), /return \{[^}]*\blastActive\b[^}]*\}/);
});

test('isQuiet: a working session with no write for five minutes or more is quiet; other states, no time and a future time never are', () => {
  const now = Date.parse('2026-11-12T12:00:00.000Z');
  const ago = (ms) => new Date(now - ms).toISOString();
  const row = (state, lastActiveAt) => ({ state, lastActiveAt });
  assert.equal(QUIET_WORKING_MS, 5 * 60 * 1000);
  assert.equal(isQuiet(row('working', ago(QUIET_WORKING_MS - 1)), now), false, 'just under');
  assert.equal(isQuiet(row('working', ago(QUIET_WORKING_MS)), now), true, 'at the threshold');
  assert.equal(isQuiet(row('working', ago(60_000)), now), false, 'written a minute ago');
  assert.equal(isQuiet(row('working', ago(-60_000)), now), false, 'a time ahead of the clock');
  for (const state of ['waiting', 'done', 'failed'])
    assert.equal(
      isQuiet(row(state, ago(QUIET_WORKING_MS * 2)), now),
      false,
      `${state} is not quiet`,
    );
  assert.equal(isQuiet(row('working', null), now), false, 'no time');
});

test('filterSessionGroups is one AND search over a row and its group title, dropping empty groups', () => {
  const row = (ticket, phase, state, text) => ({
    key: `${ticket}:${phase}`,
    ticket,
    phase,
    state,
    text,
  });
  const groups = [
    {
      state: 'waiting',
      title: 'Needs you',
      rows: [row('TAP-1', 'review', 'waiting', 'Code review idle · blocked, needs you')],
    },
    {
      state: 'done',
      title: 'Done',
      rows: [
        row('TAP-1', 'implement', 'done', 'Implement plan done · implemented Copy resume'),
        row('TAP-2', 'groom', 'done', 'Groom ticket done · finished'),
      ],
    },
  ];
  const keysOf = (found) => found.flatMap(({ rows }) => rows.map(({ key }) => key));
  const textOf = ({ ticket, text }) => `${ticket} ${text}`;
  // Blank (or only spaces) keeps everything, and the very same groups.
  assert.equal(filterSessionGroups(groups, '', textOf), groups);
  assert.equal(filterSessionGroups(groups, '  ', textOf), groups);
  // Case-insensitive; every term must match somewhere on the row.
  assert.deepEqual(keysOf(filterSessionGroups(groups, 'tap-1', textOf)), [
    'TAP-1:review',
    'TAP-1:implement',
  ]);
  assert.deepEqual(keysOf(filterSessionGroups(groups, 'TAP-1 DONE', textOf)), ['TAP-1:implement']);
  assert.deepEqual(keysOf(filterSessionGroups(groups, 'resume', textOf)), ['TAP-1:implement']);
  // The group's title is on screen too, so it matches every row under it.
  assert.deepEqual(keysOf(filterSessionGroups(groups, 'needs you', textOf)), ['TAP-1:review']);
  // A group with no match is dropped; no match at all leaves nothing.
  assert.deepEqual(
    filterSessionGroups(groups, 'groom', textOf).map(({ state }) => state),
    ['done'],
  );
  assert.deepEqual(filterSessionGroups(groups, 'nothing here', textOf), []);
});

// -- chats: standalone Claude chats and ticket sessions with a session id (plan scenario 15) ---------

const NOW = Date.parse('2026-11-13T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const CHAT_A = '3f2b8c1a-5d4e-4f60-9a7b-1c2d3e4f5a6b';
const CHAT_B = '9a8b7c6d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
const CHAT_C = '0d1c2b3a-4f5e-4d6c-8b7a-9f8e7d6c5b4a';
const RESUME = (id) => ({ kind: 'resume', command: `cd ~/pathwise && claude --resume ${id}` });
const ago = (ms) => new Date(NOW - ms).toISOString();
// A standalone chat as GET /api/claude/tickets lists it.
const chat = (id, state, lastActiveMs, title = 'Plan the release notes') => ({
  id,
  title,
  state,
  createdAt: ago(lastActiveMs + HOUR),
  lastActiveAt: ago(lastActiveMs),
  goTo: state === 'working' ? null : RESUME(id),
});

test('scenario 15: a chat recent enough or working is a bot with its own key, title, session and join command', () => {
  assert.equal(bar.CHAT_RECENT_MS, 24 * HOUR);
  const bots = bar.botsFromChats(
    [
      chat(CHAT_A, 'working', 1000, 'Working one'),
      chat(CHAT_B, 'done', 2 * HOUR, 'Done one'),
      chat(CHAT_C, 'failed', 3 * HOUR, 'Failed one'),
    ],
    NOW,
  );
  const byKey = new Map(bots.map((bot) => [bot.key, bot]));
  assert.deepEqual([...byKey.keys()].sort(), [
    `${CHAT_C}:chat`,
    `${CHAT_A}:chat`,
    `${CHAT_B}:chat`,
  ]);
  const working = byKey.get(`${CHAT_A}:chat`);
  assert.equal(working.ticket, 'chat-3f2b8c1a', 'the first eight characters of the id');
  assert.equal(working.phase, 'chat');
  assert.equal(working.state, 'working');
  assert.equal(working.title, 'Working one');
  assert.equal(working.session, CHAT_A);
  assert.equal(working.goTo, null, 'nothing to join while a turn runs');
  assert.equal(working.lastActiveAt, ago(1000));
  assert.equal(byKey.get(`${CHAT_B}:chat`).state, 'done');
  assert.deepEqual(byKey.get(`${CHAT_B}:chat`).goTo, RESUME(CHAT_B));
  assert.equal(byKey.get(`${CHAT_C}:chat`).state, 'failed');
});

test('scenario 15: a chat idle for over 24 hours gives no bot, unless it is working', () => {
  const bots = bar.botsFromChats(
    [
      chat(CHAT_A, 'done', 25 * HOUR),
      chat(CHAT_B, 'failed', 30 * HOUR),
      chat(CHAT_C, 'working', 26 * HOUR),
    ],
    NOW,
  );
  assert.deepEqual(
    bots.map(({ key }) => key),
    [`${CHAT_C}:chat`],
  );
});

test('scenario 15: a ticket bot is given the session id of its phase, and one without keeps none', () => {
  const bots = botsFromTickets({
    'TAP-1': entry('implement-plan', 'working', { review: { state: 'done', reason: 'r' } }),
    'TAP-2': entry('investigate-and-plan', 'waiting'),
  });
  const withIds = bar.withSessions(bots, {
    'TAP-1': { implement: CHAT_A },
    'TAP-9': { groom: CHAT_B },
  });
  const sessionOf = (key) => withIds.find((bot) => bot.key === key).session;
  assert.equal(sessionOf('TAP-1:implement'), CHAT_A);
  assert.ok(!sessionOf('TAP-1:review'), 'no id for that phase');
  assert.ok(!sessionOf('TAP-2:investigate'), 'no id for that ticket');
  assert.deepEqual(
    withIds.map(({ key, state }) => [key, state]),
    bots.map(({ key, state }) => [key, state]),
    'everything else about the bots is as it was',
  );
});

test("scenario 15: a session-list row prefers its bot's own join command and time, and keeps title and session", () => {
  const ticketBots = bar.withSessions(
    botsFromTickets({ 'TAP-1': entry('implement-plan', 'working') }),
    { 'TAP-1': { implement: CHAT_A } },
  );
  const chatBots = bar.botsFromChats(
    [chat(CHAT_B, 'working', 1000, 'Own title'), chat(CHAT_C, 'done', HOUR, 'Finished chat')],
    NOW,
  );
  const response = { tickets: { 'TAP-1': { goTo: { implement: RESUME(CHAT_A) } } } };
  const groups = sessionGroups([...ticketBots, ...chatBots], response, {
    'TAP-1': { implement: ago(5 * 60 * 1000) },
  });
  const rows = Object.fromEntries(
    groups.flatMap(({ rows: found }) => found.map((row) => [row.key, row])),
  );
  const own = rows[`${CHAT_B}:chat`];
  assert.equal(own.title, 'Own title');
  assert.equal(own.goTo, null, 'its own null, not looked up in the tickets');
  assert.equal(own.lastActiveAt, ago(1000));
  assert.deepEqual(rows[`${CHAT_C}:chat`].goTo, RESUME(CHAT_C));
  assert.equal(rows[`${CHAT_C}:chat`].lastActiveAt, ago(HOUR));
  assert.equal(rows['TAP-1:implement'].session, CHAT_A, 'the drawer can link a ticket row to Chat');
  assert.deepEqual(rows['TAP-1:implement'].goTo, RESUME(CHAT_A));
  // Newest activity first within a group, chat rows and ticket rows together.
  const working = groups.find(({ state }) => state === 'working').rows.map(({ key }) => key);
  assert.deepEqual(working, [`${CHAT_B}:chat`, 'TAP-1:implement']);
});

// ---- verdict: the one-line outcome of a finished e2e check or groom session ----

test('verdict: bots', () => {
  const tickets = {
    'TAP-1': entry(null, 'none', { e2e: { state: 'done', reason: 'finished', verdict: 'FAIL' } }),
    'TAP-2': entry(null, 'none', { e2e: { state: 'done', reason: 'finished', verdict: '<b>x' } }),
    'TAP-3': entry(null, 'none', { e2e: { state: 'done', reason: 'finished' } }),
    'TAP-4': entry(null, 'none', {
      groom: { state: 'done', reason: 'finished', verdict: 'NEEDS_INFO' },
    }),
    'TAP-5': entry(null, 'none', {
      e2e: { state: 'done', reason: 'finished', verdict: 'toString' },
    }),
  };
  const bots = botsFromTickets({ tickets });
  const by = Object.fromEntries(bots.map((bot) => [bot.ticket, bot]));
  assert.equal(by['TAP-1'].verdict, 'FAIL');
  assert.equal(by['TAP-4'].verdict, 'NEEDS_INFO');
  for (const ticket of ['TAP-2', 'TAP-3', 'TAP-5'])
    assert.equal('verdict' in by[ticket], false, ticket);
  assert.deepEqual(by['TAP-3'], {
    key: 'TAP-3:e2e',
    ticket: 'TAP-3',
    phase: 'e2e',
    state: 'done',
    reason: 'finished',
  });
  assert.deepEqual(
    { ...by['TAP-1'], verdict: undefined },
    {
      key: 'TAP-1:e2e',
      ticket: 'TAP-1',
      phase: 'e2e',
      state: 'done',
      reason: 'finished',
      verdict: undefined,
    },
  );
});

test('verdict: callout text', () => {
  assert.equal(bar.calloutText('TAP-1', 'done', 'FAIL'), 'TAP-1 · Done ✓ · Fail');
  assert.equal(bar.calloutText('TAP-1', 'done', 'NEEDS_INFO'), 'TAP-1 · Done ✓ · Needs info');
  // No verdict, an invalid one, or a state other than done: today's text.
  assert.equal(bar.calloutText('TAP-1', 'done'), `TAP-1 · ${CALLOUT_TEXT.done}`);
  assert.equal(bar.calloutText('TAP-1', 'done', '<b>x'), `TAP-1 · ${CALLOUT_TEXT.done}`);
  for (const state of ['working', 'waiting', 'failed'])
    assert.equal(bar.calloutText('TAP-1', state, 'FAIL'), `TAP-1 · ${CALLOUT_TEXT[state]}`);

  const change = { key: 'TAP-1:e2e', ticket: 'TAP-1', phase: 'e2e', from: 'working', to: 'done' };
  assert.equal(bar.announcementText(change, { verdict: 'FAIL' }), 'TAP-1 e2e: done, verdict fail');
  assert.equal(
    bar.announcementText({ ...change, phase: 'groom' }, { verdict: 'NEEDS_INFO' }),
    'TAP-1 groom: done, verdict needs info',
  );
  assert.equal(bar.announcementText(change, {}), 'TAP-1 e2e: done');
  assert.equal(bar.announcementText(change, undefined), 'TAP-1 e2e: done');
  assert.equal(bar.announcementText(change, { verdict: 'nope' }), 'TAP-1 e2e: done');
  for (const to of ['working', 'waiting', 'failed'])
    assert.equal(
      bar.announcementText({ ...change, to }, { verdict: 'FAIL' }),
      `TAP-1 e2e: ${BOT_STATE_WORDS[to]}`,
    );
});

// -- the gutter, the zone capacity and the +N pill ---------------------------------------------------

const readUi = (file) => readFileSync(new URL(`../ui-react/${file}`, import.meta.url), 'utf8');
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
// The rules of a sheet as [selector, body] pairs (a rule inside an @media block is a pair of its own).
const rulesOf = (css) =>
  [...stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => [
    selector.trim(),
    body,
  ]);

test('zoneCapacity: a side zone shows as many bots as its width keeps legible', () => {
  assert.equal(typeof bar.zoneCapacity, 'function', 'zoneCapacity is exported');
  assert.equal(bar.POSTER_WIDTH_PX, 84, 'keeps equal to --bot-poster-w');
  assert.equal(bar.NARROW_EDGE_PX, 40);
  for (const [width, capacity] of [
    [1440, 2],
    [1600, 3],
    [1024, 1],
    [600, 1],
  ]) {
    assert.equal(bar.zoneCapacity('left', width), capacity, `left at ${width}`);
    assert.equal(bar.zoneCapacity('right', width), capacity, `right at ${width}`);
  }
  // Under 600px the single zone has the whole width between 40px margins.
  assert.equal(bar.zoneCapacity('all', 390), 4);
  assert.equal(bar.zoneCapacity('all', 480), 5);
  // Never less than one bot, however small the room.
  assert.equal(bar.zoneCapacity('all', 320), 3);
  assert.ok(bar.zoneCapacity('all', 100) >= 1);
});

const BOT = (ticket, phase, state) => ({ key: botKey(ticket, phase), ticket, phase, state });
const keysOf = (bots) => bots.map(({ key }) => key);
const countOf = (value) => (Array.isArray(value) ? value.length : Number(value ?? 0));

test('collapseZones: working and waiting never collapse; the newest done and the first failed stay', () => {
  assert.equal(typeof bar.collapseZones, 'function', 'collapseZones is exported');
  const done = ['T-1', 'T-2', 'T-3', 'T-4', 'T-5'].map((t) => BOT(t, 'implement', 'done'));
  const failed = ['T-c', 'T-a', 'T-b'].map((t) => BOT(t, 'review', 'failed'));
  const working = ['T-w1', 'T-w2'].map((t) => BOT(t, 'investigate', 'working'));
  const waiting = [BOT('T-i1', 'groom', 'waiting')];
  const input = [done[0], failed[0], working[0], done[1], done[2], waiting[0], failed[1]];
  input.push(done[3], working[1], failed[2], done[4]);
  // T-3 was seen done last, T-2 before it, then T-1, T-5, T-4.
  const seenDoneAt = new Map(
    ['T-4', 'T-5', 'T-1', 'T-2', 'T-3'].map((t, i) => [botKey(t, 'implement'), 1000 + i]),
  );
  const { shown, overflow } = bar.collapseZones(input, {
    barWidth: 1440,
    seenDoneAt,
    callouts: [],
  });
  const shownKeys = new Set(keysOf(shown));
  assert.deepEqual(
    [...shownKeys].sort(),
    [
      ...keysOf(working),
      ...keysOf(waiting),
      botKey('T-3', 'implement'),
      botKey('T-2', 'implement'),
      botKey('T-a', 'review'),
      botKey('T-b', 'review'),
    ].sort(),
  );
  assert.equal(countOf(overflow.left), 3, 'three done bots do not fit');
  assert.equal(countOf(overflow.right), 1, 'one failed bot does not fit');
  assert.equal(countOf(overflow.all), 0);
  // The shown bots keep the order they came in.
  assert.deepEqual(
    keysOf(shown),
    keysOf(input).filter((key) => shownKeys.has(key)),
  );
});

test('collapseZones: a bot with a callout is shown before a newer one without', () => {
  const done = ['T-1', 'T-2', 'T-3', 'T-4'].map((t) => BOT(t, 'implement', 'done'));
  const seenDoneAt = new Map(done.map(({ key }, i) => [key, 1000 + i]));
  const withCallout = bar.collapseZones(done, {
    barWidth: 1440,
    seenDoneAt,
    callouts: [{ key: done[0].key }],
  });
  assert.deepEqual(keysOf(withCallout.shown).sort(), [done[0].key, done[3].key].sort());
  assert.equal(countOf(withCallout.overflow.left), 2);
  const failed = ['T-a', 'T-b', 'T-c'].map((t) => BOT(t, 'review', 'failed'));
  const failedCallout = bar.collapseZones(failed, {
    barWidth: 1440,
    seenDoneAt: new Map(),
    callouts: [{ key: failed[2].key }],
  });
  assert.deepEqual(keysOf(failedCallout.shown).sort(), [failed[0].key, failed[2].key].sort());
  assert.equal(countOf(failedCallout.overflow.right), 1);
});

test('collapseZones: when everything fits nothing collapses and shown is the input', () => {
  const input = [
    BOT('T-1', 'implement', 'done'),
    BOT('T-2', 'review', 'failed'),
    BOT('T-3', 'investigate', 'working'),
    BOT('T-4', 'groom', 'waiting'),
  ];
  const { shown, overflow } = bar.collapseZones(input, {
    barWidth: 1440,
    seenDoneAt: new Map(),
    callouts: [],
  });
  assert.deepEqual(shown, input);
  assert.equal(countOf(overflow.left) + countOf(overflow.right) + countOf(overflow.all), 0);
});

test('collapseZones: under 600px one zone holds all, failed before done, working never collapse', () => {
  const done = ['T-1', 'T-2', 'T-3'].map((t) => BOT(t, 'implement', 'done'));
  const failed = ['T-a', 'T-b', 'T-c'].map((t) => BOT(t, 'review', 'failed'));
  const working = [BOT('T-w', 'investigate', 'working')];
  const input = [...done, ...failed, ...working];
  const seenDoneAt = new Map(done.map(({ key }, i) => [key, 1000 + i]));
  // 390px holds four: the working bot, then the three failed ones before any done one.
  const narrow = bar.collapseZones(input, { barWidth: 390, seenDoneAt, callouts: [] });
  assert.deepEqual(keysOf(narrow.shown).sort(), [...keysOf(failed), ...keysOf(working)].sort());
  assert.equal(countOf(narrow.overflow.all), 3);
  assert.equal(countOf(narrow.overflow.left) + countOf(narrow.overflow.right), 0);
  // Working bots take their slots first; a full zone of them leaves nothing for the rest.
  const busy = ['a', 'b', 'c', 'd', 'e'].map((t) => BOT(`T-${t}`, 'investigate', 'working'));
  const crowded = bar.collapseZones([...busy, done[0], failed[0]], {
    barWidth: 390,
    seenDoneAt,
    callouts: [],
  });
  assert.deepEqual(keysOf(crowded.shown), keysOf(busy), 'all five working bots, nothing else');
  assert.equal(countOf(crowded.overflow.all), 2);
});

test('the bar hands everything but the render the full list (full list)', () => {
  const src = readUi('components/BotBar.jsx');
  const has = (pattern, message) => assert.ok(pattern.test(src), message);
  has(/sessionGroups\(bots, claude\.byTicket, claude\.lastActive\)/, 'the drawer reads bots');
  has(/collapseZones\(\s*visible\b/, 'the split is made from the visible list');
  has(/zoneSpots\(\s*shown\b/, 'resting spots come from the shown bots');
  const layers = src.match(
    /const layers = useMemo\(\(\) => \{[\s\S]*?\n {2}\}, \[[^\]]*\]\);/,
  )?.[0];
  assert.ok(layers, 'layers is still a memo');
  assert.ok(/\bshown\b/.test(layers), 'layers read the shown bots');
  assert.ok(!/\bvisible\b/.test(layers), 'layers do not read the full list');
  has(/bots: visible/, 'needs-you alerts read the full visible list');
  has(
    /useBotCallouts\(\s*claude\.byTicket,\s*claude\.loaded,\s*visible,/,
    'callouts and the live region read the full visible list',
  );
  has(/\bshown\.map\(/, 'the strip renders the shown bots');
  assert.ok(!/\bvisible\.map\(/.test(src), 'the strip no longer renders the full list');
});

test('gutter: --bot-bar-gutter is the bar, the poster rise and two gaps, from root tokens', () => {
  const tokens = readUi('styles/tokens.css');
  const root = [...stripComments(tokens).matchAll(/:root\s*\{([^}]*)\}/g)]
    .map((m) => m[1])
    .join('\n');
  const declared = new Map(
    [...root.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
  );
  for (const [name, value] of [
    ['--bot-bar-size', '56px'],
    ['--bot-poster-w', '84px'],
    ['--bot-poster-h', '50px'],
    ['--bot-poster-overlap', '10px'],
  ])
    assert.equal(declared.get(name), value, `${name} is a root token`);
  const gutter = declared.get('--bot-bar-gutter');
  assert.ok(gutter, '--bot-bar-gutter is a root token');
  assert.match(gutter, /env\(safe-area-inset-bottom/);
  const resolve = (text) => {
    let out = text.replace(/env\([^)]*\)/g, '0');
    for (let i = 0; i < 5; i += 1)
      out = out.replace(/var\((--[\w-]+)\)/g, (_, name) => declared.get(name) ?? 'NaN');
    out = out.replace(/calc\(/g, '(').replace(/(\d+(?:\.\d+)?)px/g, '$1');
    assert.match(out, /^[\d\s+\-*/().]+$/, `${text} resolves to arithmetic`);
    return Function(`return (${out})`)();
  };
  const s1 = resolve('var(--s1)');
  assert.equal(resolve(gutter), 56 + bar.POSTER_RISE_PX + 2 * s1);
  assert.equal(bar.POSTER_RISE_PX, resolve('var(--bot-poster-h) - var(--bot-poster-overlap)'));
  // The bar's own sheet reads the root geometry; it no longer declares it.
  const sheet = stripComments(readUi('styles/bot-bar.css'));
  assert.doesNotMatch(sheet, /--bot-bar-size\s*:/);
  assert.doesNotMatch(sheet, /--bot-poster-(?:w|h|overlap)\s*:/);
  // The page keeps the room while the bar is drawn, one rule, and the chat hack is gone.
  assert.match(
    readUi('styles/shell.css'),
    /#root:has\(\.bot-bar\)\s*>\s*\.panels::after\s*\{[^}]*height:\s*var\(--bot-bar-gutter\)/,
  );
  assert.doesNotMatch(readUi('styles/chat.css'), /padding-bottom:\s*104px/);
});

test('pill: the +N pill sheet keeps the bar contracts and sits in the edge margin', () => {
  const css = readUi('styles/bot-bar.css');
  const pills = rulesOf(css).filter(([selector]) => /\.bot-bar-more/.test(selector));
  assert.ok(pills.length > 0, 'bot-bar.css styles .bot-bar-more');
  for (const [selector, body] of pills) {
    assert.match(selector, /^\.bot-bar\b/, `${selector} stays bot-bar scoped`);
    assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b/i, 'colours come from tokens');
    for (const [, value] of body.matchAll(/transition(?:-duration|-property)?\s*:\s*([^;]+)/g)) {
      for (const [, amount, unit] of value.matchAll(/(\d*\.?\d+)\s*(ms|s)\b/g))
        assert.ok((unit === 's' ? amount * 1000 : Number(amount)) <= 200, `${value} <= 200ms`);
      assert.doesNotMatch(value, /\ball\b/);
    }
  }
  const all = pills.map(([, body]) => body).join('\n');
  assert.match(all, /pointer-events:\s*auto/, 'the strip is click-through, the pill is not');
  assert.match(all, /z-index:\s*\d/);
  assert.match(all, /bottom:\s*calc\(var\(--s1\)\s*\+\s*env\(safe-area-inset-bottom/);
  const side = (zone) =>
    pills.find(([selector]) => /\[data-zone=['"]?(\w+)['"]?\]/.exec(selector)?.[1] === zone);
  const edge = (selector, property) =>
    pills.some(
      ([s, body]) => s.includes(selector) && new RegExp(`${property}:\\s*var\\(--s2\\)`).test(body),
    );
  assert.ok(
    edge('done', 'left') || edge('bot-bar-more', 'left'),
    'the done pill sits at left: var(--s2)',
  );
  assert.ok(
    edge('failed', 'right') || edge('bot-bar-more', 'right'),
    'the failed pill sits at right: var(--s2)',
  );
  for (const [zone, token] of [
    ['done', '--green'],
    ['failed', '--red'],
    ['all', '--muted'],
  ]) {
    const rule = side(zone);
    assert.ok(rule, `a rule for the ${zone} pill`);
    assert.match(rule[1], new RegExp(`var\\(${token}\\)`), `${zone} edge is ${token}`);
  }
  const widths = (text) => [...text.matchAll(/max-width:\s*(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(widths(all).length > 0 && widths(all).every((w) => w <= 72), 'at most 72px wide');
  const narrow =
    stripComments(css).match(/@media\s*\(max-width:\s*599px\)\s*\{[\s\S]*?\n\}/)?.[0] ?? '';
  const narrowPill = rulesOf(narrow)
    .filter(([selector]) => /\.bot-bar-more/.test(selector))
    .map(([, body]) => body)
    .join('\n');
  assert.ok(
    widths(narrowPill).some((w) => w <= 32),
    'at most 32px wide under 600px',
  );
  // The pill adds nothing to the keyframes.
  assert.doesNotMatch(css.match(/@keyframes[\s\S]*/)?.[0] ?? '', /bot-bar-more/);
});

test('no readable text under 12px (shell.css)', () => {
  const css = stripComments(readUi('styles/shell.css'));
  const small = [];
  for (const [, value] of css.matchAll(/(?<![\w-])font(?:-size)?\s*:\s*([^;}]+)/g)) {
    const px = value.match(/(?:^|\s)(\d*\.?\d+)px/);
    if (px && Number(px[1]) < 12) small.push(value.trim());
  }
  assert.deepEqual(small, [], 'every font size is 12px or more (var(--fs-xs) is 12px)');
});

test('ACP metadata is preserved sparsely on ticket and chat bots and surfaced by botsFromAcpSessions', () => {
  const codex = { agent: 'codex', label: 'Codex', command: 'codex-acp' };
  const ticketBots = botsFromTickets({
    'TAP-1': { ...entry('implement-plan', 'working'), acp: { implement: codex } },
    'TAP-2': entry('investigate-and-plan', 'working'),
  });
  assert.deepEqual(ticketBots[0].acp, codex);
  assert.equal('acp' in ticketBots[1], false);

  const chatBots = bar.botsFromChats(
    [
      { ...chat(CHAT_A, 'working', 1000, 'ACP chat'), acp: codex },
      chat(CHAT_B, 'done', 2 * HOUR, 'Legacy chat'),
    ],
    NOW,
  );
  assert.deepEqual(chatBots[0].acp, codex);
  assert.equal('acp' in chatBots[1], false);

  const acpBots = bar.botsFromAcpSessions(
    [
      {
        key: 'TAP-9',
        sessionId: 'ses_ticket123',
        agent: 'opencode',
        label: 'OpenCode',
        command: 'opencode acp',
        state: 'working',
        lastActiveAt: ago(1000),
      },
      {
        key: null,
        sessionId: 'ses_free456789',
        agent: 'codex',
        label: 'Codex',
        command: 'codex-acp',
        state: 'done',
        lastActiveAt: ago(HOUR),
      },
      {
        key: null,
        sessionId: 'ses_stale999',
        agent: 'codex',
        label: 'Codex',
        command: 'codex-acp',
        state: 'done',
        lastActiveAt: ago(25 * HOUR),
      },
    ],
    NOW,
  );
  assert.equal(acpBots.length, 2);
  assert.equal(acpBots[0].key, 'TAP-9:acp');
  assert.equal(acpBots[0].ticket, 'TAP-9');
  assert.equal(acpBots[0].phase, 'acp');
  assert.equal(acpBots[0].ticketless, undefined);
  assert.deepEqual(acpBots[0].acp, {
    agent: 'opencode',
    label: 'OpenCode',
    command: 'opencode acp',
  });
  assert.equal(acpBots[1].key, 'ses_free456789:acp');
  assert.equal(acpBots[1].ticket, 'acp-ses_free');
  assert.equal(acpBots[1].ticketless, true);

  const groups = sessionGroups(acpBots, { tickets: {} });
  assert.equal(groups[0].rows[0].acp.label, 'OpenCode');
  assert.equal(groups[0].rows[0].lastActiveAt, ago(1000));
  assert.equal(groups[1].rows[0].ticketless, true);
  assert.equal(groups[1].rows[0].lastActiveAt, ago(HOUR));

  const numericBots = bar.botsFromAcpSessions(
    [
      {
        key: 'TAP-10',
        sessionId: 'ses_epoch_live',
        agent: 'claude',
        label: 'Claude Code',
        command: 'claude-agent-acp',
        state: 'working',
        lastActiveAt: NOW - 2000,
      },
      {
        key: null,
        sessionId: 'ses_epoch_stale',
        agent: 'codex',
        label: 'Codex',
        command: 'codex-acp',
        state: 'done',
        lastActiveAt: NOW - 25 * HOUR,
      },
    ],
    NOW,
  );
  assert.equal(numericBots.length, 1);
  assert.equal(numericBots[0].lastActiveAt, ago(2000));
  const numericGroups = sessionGroups(numericBots, { tickets: {} });
  assert.equal(numericGroups[0].rows[0].lastActiveAt, ago(2000));
  assert.equal(
    sessionGroups([{ ...numericBots[0], lastActiveAt: NOW - 3000 }], { tickets: {} })[0].rows[0]
      .lastActiveAt,
    ago(3000),
  );
});
