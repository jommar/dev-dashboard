import { test, expect, seedVelocitySnapshot } from './fixtures.js';
import { homeVelocityData } from './data.js';

const preferenceKey = 'dev-dashboard.home-velocity';
const snapshotKey = 'dev-dashboard.home-velocity.snapshot';
const alexA = `person:${'a'.repeat(64)}`;
const alexB = `person:${'b'.repeat(64)}`;
const team = (page) => page.getByTestId('home-velocity-team');
const person = (page) => page.getByTestId('home-velocity-person');
const sprint = (page) => page.getByTestId('home-velocity-sprint');
const chart = (page) => page.getByTestId('home-velocity-chart');
const refresh = (page) => page.getByTestId('home-refresh');

async function chooseFilter(page, testId, values) {
  const list = Array.isArray(values) ? values : values ? [values] : [];
  await page.getByTestId(testId).click();
  await page.getByTestId(`${testId}-all`).click();
  if (!list.length) return;
  await page.getByTestId(testId).click();
  for (const value of list) {
    await page.locator(`[data-testid="${testId}-option"][data-value="${value}"]`).click();
  }
  await page.keyboard.press('Escape');
}

async function readOptions(page, testId, includeAll = true) {
  await page.getByTestId(testId).click();
  const texts = [];
  if (includeAll) texts.push(await page.getByTestId(`${testId}-all`).textContent());
  texts.push(...(await page.getByTestId(`${testId}-option`).allTextContents()));
  await page.keyboard.press('Escape');
  return texts;
}

async function readChoices(page, testId) {
  await page.getByTestId(testId).click();
  const all = { value: '', label: await page.getByTestId(`${testId}-all`).textContent() };
  const opts = await page
    .getByTestId(`${testId}-option`)
    .evaluateAll((els) => els.map((el) => ({ value: el.dataset.value, label: el.textContent })));
  await page.keyboard.press('Escape');
  return [all, ...opts];
}
const reads = (dashboard) =>
  dashboard.requests.filter(({ path }) => path === '/api/team-velocity').length;
const stored = (page, key = snapshotKey) => page.evaluate((key) => localStorage.getItem(key), key);
const record = (snapshot) => JSON.stringify({ version: 2, snapshot });
const noCache = (page) => page.getByTestId('home-velocity-no-snapshot');

async function setStored(page, key, value) {
  await page.evaluate(
    ({ key, value }) => {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    },
    { key, value },
  );
}

async function denySnapshotWrites(page) {
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    window.__restoreVelocityWrites = () => {
      Storage.prototype.setItem = setItem;
    };
    Storage.prototype.setItem = function (key, value) {
      if (key === 'dev-dashboard.home-velocity.snapshot')
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      return setItem.call(this, key, value);
    };
  });
}

test('first visit offers Generate with no implicit velocity request @regression', async ({
  page,
  dashboard,
}) => {
  await page.goto('/#/home');
  await expect(page.getByTestId('home-title')).toHaveText('Velocity');
  await expect(team(page)).toHaveAttribute('data-values', 'Nexus');
  await expect(team(page)).toHaveAccessibleName('Team');
  await expect(person(page)).toHaveAccessibleName('Person');
  await expect(person(page)).toHaveAttribute('data-values', '');
  await expect(noCache(page)).toHaveText(
    'No saved velocity snapshot. Generate velocity to load team sprint history.',
  );
  await expect(refresh(page)).toHaveText('Generate velocity');
  await expect(page.getByTestId('home-velocity-loading')).toHaveCount(0);
  await expect(chart(page)).toHaveCount(0);
  expect(reads(dashboard)).toBe(0);
  await refresh(page).click();
  await expect(chart(page)).toContainText('Nexus Sprint 2');
  await expect(chart(page)).not.toContainText('Mobile Sprint 11');
  await expect(refresh(page)).toHaveText('Refresh');
  await expect(page.getByTestId('home-meta')).toContainText('Generated');
  expect(reads(dashboard)).toBe(1);
  expect(JSON.parse(await stored(page))).toEqual({
    version: 2,
    snapshot: dashboard.data.teamVelocity,
  });
  expect(await stored(page, preferenceKey)).toBeNull();
  for (const id of [
    'home-actions-block',
    'home-services-block',
    'home-kpi-row',
    'home-sprint-block',
    'home-next',
  ]) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  expect(
    dashboard.requests.filter(({ path }) => /^\/api\/(prs|my-tickets)(\?|$)/.test(path)),
  ).toEqual([]);
});

test('persists selected team and original generated snapshot without revalidation @regression', async ({
  page,
  dashboard,
}) => {
  await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
  await page.addInitScript(
    ({ key }) => {
      if (!localStorage.getItem(key))
        localStorage.setItem(key, JSON.stringify({ version: 1, team: 'Mobile' }));
    },
    { key: preferenceKey },
  );
  await page.goto('/#/home');
  await expect(team(page)).toHaveAttribute('data-values', 'Mobile');
  await expect(chart(page)).toContainText('Mobile Sprint 11');
  const generated = await page.getByTestId('home-meta').textContent();
  expect(generated).toContain('Generated');
  expect(generated).toContain('2026');
  const saved = await stored(page);
  await page.reload();
  await expect(team(page)).toHaveAttribute('data-values', 'Mobile');
  await expect(chart(page)).toContainText('Mobile Sprint 11');
  await page.getByTestId('tab-services').click();
  await page.getByTestId('tab-home').click();
  await chooseFilter(page, 'home-velocity-team', 'Nexus');
  await expect(chart(page)).toContainText('Nexus Sprint 2');
  await chooseFilter(page, 'home-velocity-team', 'Mobile');
  await expect(chart(page)).toContainText('Mobile Sprint 11');
  await expect(chart(page)).not.toContainText('Nexus Sprint');
  await expect(page.getByTestId('home-meta')).toHaveText(generated);
  expect(reads(dashboard)).toBe(0);
  expect(await stored(page)).toBe(saved);
  expect(JSON.parse(await stored(page, preferenceKey))).toEqual({ version: 1, team: 'Mobile' });
  dashboard.data.teamVelocity.updatedAt = '2026-11-10T01:02:03Z';
  await refresh(page).click();
  await expect(refresh(page)).toBeEnabled();
  expect(reads(dashboard)).toBe(1);
  expect(JSON.parse(await stored(page))).toEqual({
    version: 2,
    snapshot: dashboard.data.teamVelocity,
  });
  await expect(team(page)).toHaveAttribute('data-values', 'Mobile');
  await expect(chart(page)).toContainText('Mobile Sprint 11');
});

test('storage edge cases fail closed without fetching and keep unsaved successful data usable @regression', async ({
  page,
  context,
  dashboard,
}) => {
  await page.goto('/#/home');
  const personless = homeVelocityData();
  delete personless.boards[0].people;
  const invalid = homeVelocityData();
  invalid.boards[1].series[0].points = -1;
  for (const raw of [
    null,
    '{broken',
    JSON.stringify({ version: 1, snapshot: homeVelocityData() }),
    record(personless),
    record(invalid),
  ]) {
    await test.step(`invalid cache ${raw?.slice(0, 40)}`, async () => {
      await setStored(page, snapshotKey, raw);
      await setStored(page, preferenceKey, JSON.stringify({ version: 1, team: 'Mobile' }));
      await page.reload();
      await expect(noCache(page)).toBeVisible();
      await expect(team(page)).toHaveAttribute('data-values', 'Mobile');
      await expect(refresh(page)).toHaveText('Generate velocity');
      expect(await stored(page)).toBe(raw);
      expect(reads(dashboard)).toBe(0);
    });
  }
  const cached = homeVelocityData();
  await setStored(page, snapshotKey, record(cached));
  await setStored(page, preferenceKey, JSON.stringify({ version: 1, team: 'Removed Team' }));
  await page.reload();
  await expect(team(page)).toHaveAttribute('data-values', 'Removed Team');
  await expect(page.getByTestId('home-velocity-empty')).toHaveText(
    'No velocity history for Removed Team.',
  );
  await expect(chart(page)).toHaveCount(0);
  const empty = { ...cached, boards: [] };
  await setStored(page, snapshotKey, record(empty));
  await page.reload();
  await expect(page.getByTestId('home-velocity-empty')).toContainText('Removed Team');
  await expect(page.getByTestId('home-meta')).toContainText('Generated');
  await expect(refresh(page)).toHaveText('Refresh');
  expect(reads(dashboard)).toBe(0);

  await setStored(page, snapshotKey, record(cached));
  await setStored(page, preferenceKey, '{bad team');
  await page.reload();
  await expect(team(page)).toHaveAttribute('data-values', 'Nexus');
  await expect(chart(page)).toContainText('Nexus Sprint 2');
  const old = await stored(page);
  const oldMeta = await page.getByTestId('home-meta').textContent();
  // Reject personless manual results without replacing a last-good cache or date.
  dashboard.data.teamVelocity = personless;
  await refresh(page).click();
  await expect(page.getByTestId('home-velocity-stale')).toBeVisible();
  expect(await stored(page)).toBe(old);
  await expect(page.getByTestId('home-meta')).toHaveText(oldMeta);

  dashboard.data.teamVelocity = homeVelocityData();
  dashboard.data.teamVelocity.updatedAt = '2026-11-10T01:02:03Z';
  await denySnapshotWrites(page);
  await refresh(page).click();
  await expect(page.getByTestId('home-velocity-save-warning')).toHaveText(
    'Could not save velocity in this browser; this update may not survive reload.',
  );
  await expect(chart(page)).toContainText('Nexus Sprint 2');
  await expect(page.getByTestId('home-meta')).not.toHaveText(oldMeta);
  expect(await stored(page)).toBe(old);
  const beforeOldReload = reads(dashboard);
  await page.reload();
  await expect(chart(page)).toContainText('Nexus Sprint 2');
  await expect(page.getByTestId('home-meta')).toHaveText(oldMeta);
  expect(reads(dashboard)).toBe(beforeOldReload);
  expect(await stored(page)).toBe(old);
  // A later successful save clears an existing warning without discarding the in-memory data.
  await denySnapshotWrites(page);
  await refresh(page).click();
  await expect(page.getByTestId('home-velocity-save-warning')).toBeVisible();
  await page.evaluate(() => window.__restoreVelocityWrites());
  await refresh(page).click();
  await expect(refresh(page)).toBeEnabled();
  await expect(page.getByTestId('home-velocity-save-warning')).toHaveCount(0);
  expect(JSON.parse(await stored(page)).snapshot.updatedAt).toBe('2026-11-10T01:02:03Z');
  const beforeReload = reads(dashboard);
  await page.reload();
  await expect(chart(page)).toBeVisible();
  expect(reads(dashboard)).toBe(beforeReload);

  await context.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new Error('Storage denied');
    };
    Storage.prototype.setItem = () => {
      throw new Error('Storage denied');
    };
  });
  await page.reload();
  await expect(noCache(page)).toBeVisible();
  expect(reads(dashboard)).toBe(beforeReload);
  await refresh(page).click();
  await expect(chart(page)).toBeVisible();
  await expect(page.getByTestId('home-velocity-save-warning')).toBeVisible();
  await chooseFilter(page, 'home-velocity-team', 'Mobile');
  await expect(chart(page)).toContainText('Mobile Sprint 11');
});

test('loading error retry and stale only follow explicit manual generation @regression', async ({
  page,
  dashboard,
}) => {
  const pending = [];
  await page.route('**/api/team-velocity', (route) => {
    pending.push(route);
  });
  await page.goto('/#/home');
  await expect(noCache(page)).toBeVisible();
  expect(pending).toHaveLength(0);
  await refresh(page).click();
  await expect.poll(() => pending.length).toBe(1);
  await expect(page.getByTestId('home-velocity-loading')).toContainText('Nexus');
  await expect(refresh(page)).toBeDisabled();
  await refresh(page).evaluate((el) => {
    el.click();
    el.click();
  });
  expect(pending).toHaveLength(1);
  await pending[0].fulfill({ status: 502, json: { error: 'Velocity unavailable' } });
  await expect(page.getByTestId('home-velocity-error')).toContainText('Velocity unavailable');
  await expect(refresh(page)).toBeEnabled();
  await expect(refresh(page)).toHaveText('Generate velocity');
  expect(await stored(page)).toBeNull();
  await refresh(page).click();
  await expect.poll(() => pending.length).toBe(2);
  await pending[1].fulfill({ json: dashboard.data.teamVelocity });
  await expect(chart(page)).toContainText('Nexus Sprint 2');
  const old = await stored(page);
  const date = await page.getByTestId('home-meta').textContent();
  await chooseFilter(page, 'home-velocity-person', alexA);
  await refresh(page).click();
  await expect.poll(() => pending.length).toBe(3);
  await expect(chart(page)).toContainText('Nexus Sprint 2');
  expect(await stored(page)).toBe(old);
  await expect(person(page)).toBeEnabled();
  await chooseFilter(page, 'home-velocity-person', alexB);
  await expect(page.getByTestId('home-velocity-total')).toHaveText(['0', '1.25', '0', '3']);
  await chooseFilter(page, 'home-velocity-team', 'Mobile');
  await expect(person(page)).toHaveAttribute('data-values', '');
  await expect(chart(page)).toContainText('Mobile Sprint 11');
  await expect(chart(page)).not.toContainText('Nexus Sprint');
  await pending[2].fulfill({ status: 502, json: { error: 'Refresh unavailable' } });
  await expect(page.getByTestId('home-velocity-stale')).toContainText(
    /stale|last (successful|update)/i,
  );
  await expect(page.getByTestId('home-meta')).toHaveText(date);
  expect(await stored(page)).toBe(old);
  await expect(chart(page)).toContainText('Mobile Sprint 11');
  expect(JSON.parse(await stored(page, preferenceKey)).team).toBe('Mobile');
});

test('honest values expose exact estimates status memberships and uncertainty @regression', async ({
  page,
  dashboard,
}) => {
  dashboard.data.teamVelocity.coverage.possibleTruncation = true;
  await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
  await page.goto('/#/home');
  await expect(chart(page)).toBeVisible();
  await expect(chart(page).locator('details')).toHaveCount(0);
  for (const value of [
    'Sprint 1',
    'Sprint 2',
    'Sprint 3',
    'active',
    '4.75',
    'Completed',
    'In progress',
    'Not started',
    'Avg / sprint',
  ]) {
    await expect(chart(page)).toContainText(value);
  }
  await expect(page.getByTestId('home-velocity-methodology')).toContainText(
    /current.*(status|estimates)/i,
  );
  await expect(page.getByTestId('home-velocity-methodology')).toContainText(/sprint names/i);
  await expect(page.getByTestId('home-velocity-methodology')).toContainText(
    /not.*(snapshot|sprint.close)/i,
  );
  await expect(page.getByTestId('home-velocity-coverage')).toContainText(
    /(unverified|not verified|unknown)/i,
  );
  await expect(page.getByTestId('home-velocity-coverage')).toContainText(/(limit|5000|5,000)/i);
  for (const index of [0, 2]) {
    await expect(page.getByTestId('home-velocity-total').nth(index)).toHaveText('0');
    expect(
      await page
        .getByTestId('home-velocity-stack')
        .nth(index)
        .evaluate((el) => el.getBoundingClientRect().height),
    ).toBe(0);
  }
  await expect(page.getByTestId('home-velocity-axis')).toContainText('0');
  expect(reads(dashboard)).toBe(0);
  dashboard.data.teamVelocity.coverage.possibleTruncation = false;
  await refresh(page).click();
  await expect(refresh(page)).toBeEnabled();
  await expect(page.getByTestId('home-velocity-coverage')).toContainText(
    /(unverified|not verified|unknown)/i,
  );
});

test('responsive keyboard access keeps overflow internal and full data reachable @regression', async ({
  page,
  dashboard,
}) => {
  test.slow();
  const longName = 'A very long team identity that must remain available to keyboard users';
  const series = Array.from({ length: 8 }, (_, index) => ({
    ...dashboard.data.teamVelocity.boards[1].series[1],
    sprint: {
      id: index + 20,
      name: `${longName} Sprint ${index + 20}`,
      state: 'closed',
      endDate: null,
    },
  }));
  dashboard.data.teamVelocity.boards.push({
    name: longName,
    series,
    people: [
      {
        id: `name:${'d'.repeat(64)}`,
        displayName: 'A very long person display name for responsive controls',
        series: structuredClone(series),
      },
    ],
  });
  dashboard.data.teamVelocity.boards.sort((a, b) => a.name.localeCompare(b.name));
  await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
  await page.goto('/#/home');
  await expect(chart(page)).toBeVisible();
  for (const [width, height] of [
    [320, 700],
    [390, 844],
    [760, 900],
    [1440, 900],
    [1440, 600],
  ]) {
    await test.step(`${width}x${height}`, async () => {
      await page.setViewportSize({ width, height });
      await chooseFilter(page, 'home-velocity-team', longName);
      await expect(team(page)).toHaveAttribute('data-values', longName);
      await expect(team(page)).toBeFocused();
      expect(
        await team(page).evaluate((el) => {
          const style = getComputedStyle(el);
          return style.outlineStyle !== 'none' || style.boxShadow !== 'none';
        }),
      ).toBe(true);
      await expect(chart(page)).toContainText('Sprint 27');
      await chooseFilter(page, 'home-velocity-person', `name:${'d'.repeat(64)}`);
      await expect(person(page)).toHaveAttribute('data-values', `name:${'d'.repeat(64)}`);
      await expect(person(page)).toBeFocused();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      const scroll = page.getByTestId('home-velocity-scroll');
      await scroll.focus();
      await scroll.press('End');
      await expect(scroll).toBeFocused();
      expect((await scroll.boundingBox()).width).toBeLessThanOrEqual(width);
      await page.getByTestId('home-velocity-methodology').scrollIntoViewIfNeeded();
      await expect(page.getByTestId('home-velocity-methodology')).toBeInViewport();
      await page.screenshot({
        path: `.orchestrator/home-velocity/scratch/screenshots/manual-home-${width}x${height}.png`,
      });
      await chooseFilter(page, 'home-velocity-team', 'Mobile');
      await expect(chart(page)).toContainText('Mobile Sprint 11');
      await expect(person(page)).toHaveAttribute('data-values', '');
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    });
  }
  expect(reads(dashboard)).toBe(0);
});

test('manual snapshot lifecycle never fetches on old invalid or absent cache @regression', async ({
  page,
  dashboard,
}) => {
  const old = homeVelocityData();
  old.updatedAt = '2001-01-02T03:04:05Z';
  const mobile = old.boards[0];
  mobile.series = Array.from({ length: 8 }, (_, index) => ({
    ...structuredClone(mobile.series[0]),
    sprint: { ...mobile.series[0].sprint, id: index + 11, name: `Mobile Sprint ${index + 11}` },
  }));
  mobile.people[0].series = structuredClone(mobile.series);
  await page.clock.install();
  await page.goto('/#/home');
  for (const raw of [null, '{invalid', record(old)]) {
    await test.step(`lifecycle ${raw?.slice(0, 35)}`, async () => {
      await setStored(page, snapshotKey, raw);
      await page.reload();
      if (raw === record(old)) await expect(chart(page)).toBeVisible();
      else await expect(noCache(page)).toBeVisible();
      const meta = await page.getByTestId('home-meta').textContent();
      await page.clock.fastForward(91_000);
      await page.getByTestId('tab-services').click();
      await page.getByTestId('tab-home').click();
      await page.evaluate(() => {
        for (const hidden of [true, false]) {
          Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
          document.dispatchEvent(new Event('visibilitychange'));
        }
        window.dispatchEvent(new Event('focus'));
      });
      await page.clock.fastForward(4 * 24 * 60 * 60 * 1000);
      await expect(page.getByTestId('home-meta')).toHaveText(meta);
      expect(reads(dashboard)).toBe(0);
      expect(await stored(page)).toBe(raw);
      await expect(page.getByTestId('home-next')).toHaveCount(0);
    });
  }
  await chooseFilter(page, 'home-velocity-team', 'Mobile');
  await page.setViewportSize({ width: 390, height: 844 });
  const scroll = page.getByTestId('home-velocity-scroll');
  await scroll.evaluate((el) => {
    el.scrollLeft = 100;
  });
  const before = await scroll.evaluate((el) => el.scrollLeft);
  expect(before).toBeGreaterThan(0);
  await team(page).focus();
  const pending = [];
  await page.route('**/api/team-velocity', (route) => {
    pending.push(route);
  });
  await refresh(page).evaluate((el) => {
    el.click();
    el.click();
  });
  await expect.poll(() => pending.length).toBe(1);
  await page.clock.fastForward(180_000);
  expect(pending).toHaveLength(1);
  await expect(team(page)).toHaveAttribute('data-values', 'Mobile');
  await expect(team(page)).toBeFocused();
  expect(await scroll.evaluate((el) => el.scrollLeft)).toBe(before);
  await pending[0].fulfill({ json: old });
  await expect(refresh(page)).toBeEnabled();
  await expect(team(page)).toHaveAttribute('data-values', 'Mobile');
  await expect(team(page)).toBeFocused();
  expect(await scroll.evaluate((el) => el.scrollLeft)).toBe(before);
});

test('person velocity stays local with point-sorted same-window comparison and resets @regression', async ({
  page,
  dashboard,
}) => {
  await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
  await page.goto('/#/home');
  await expect(person(page)).toHaveAccessibleName('Person');
  await expect(person(page)).toHaveAttribute('data-values', '');
  await expect(person(page)).toContainText('Everyone');
  const comparison = page.getByTestId('home-velocity-people');
  const rows = comparison.getByTestId('home-velocity-person-row');
  await expect(rows).toHaveCount(4);
  const labels = await rows.allTextContents();
  expect(labels[0]).toContain('Alex Example');
  expect(labels[1]).toContain('Alex Example');
  expect(labels[2]).toContain('Unassigned');
  expect(labels[3]).toContain('Unknown assignee');
  await expect(comparison).toContainText('Total points · 4 displayed sprints');
  await expect(rows.locator('strong')).toHaveText(['5.5', '4.25', '3', '0']);
  const personTotal = (await rows.locator('strong').allTextContents()).reduce(
    (total, value) => total + Number(value),
    0,
  );
  const chartTotal = (await page.getByTestId('home-velocity-total').allTextContents()).reduce(
    (total, value) => total + Number(value),
    0,
  );
  expect(personTotal).toBe(chartTotal);
  const expectedPeople = dashboard.data.teamVelocity.boards.find(
    ({ name }) => name === 'Nexus',
  ).people;
  const maximum = Math.max(
    ...expectedPeople.map(({ series }) => series.reduce((total, entry) => total + entry.points, 0)),
  );
  for (const [index, expectedPerson] of expectedPeople.entries()) {
    const meter = rows.nth(index).getByTestId('home-velocity-person-meter');
    await expect(meter).toBeVisible();
    for (const status of ['done', 'inProgress', 'notStarted']) {
      const points = expectedPerson.series.reduce(
        (total, entry) => total + entry.byStatus[status],
        0,
      );
      const segment = meter.locator(`[data-status="${status}"]`);
      const proportion = await segment.evaluate(
        (el) => el.getBoundingClientRect().width / el.parentElement.getBoundingClientRect().width,
      );
      expect(proportion).toBeCloseTo(points / maximum, 2);
      const color = await chart(page)
        .locator(`.home-velocity-swatch[data-status="${status}"]`)
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      await expect(segment).toHaveCSS('background-color', color);
    }
  }
  await expect(rows.nth(1)).toHaveAccessibleName(/0 completed, 4\.25 in progress, 0 not started/);
  await rows.nth(0).click();
  await expect(rows.nth(0)).toBeFocused();
  await expect(person(page)).toHaveAttribute('data-values', alexA);
  await expect(chart(page)).toContainText('Alex Example');
  await expect(page.getByTestId('home-velocity-total')).toHaveText(['0', '2.5', '0', '3']);
  await chooseFilter(page, 'home-velocity-person', alexB);
  await expect(page.getByTestId('home-velocity-total')).toHaveText(['0', '1.25', '0', '3']);
  expect(reads(dashboard)).toBe(0);
  await expect(page.getByTestId('home-velocity-methodology')).toContainText(/current assignee/i);
  await expect(page.getByTestId('home-velocity-methodology')).toContainText(
    /(historical|ownership)/i,
  );
  await expect(page.getByTestId('home-velocity-methodology')).toContainText(
    /(name.*(fallback|merge|rename)|fallback.*name)/i,
  );
  await expect(comparison).toContainText(/carried.*(sprint|membership)/i);
  await chooseFilter(page, 'home-velocity-team', 'Mobile');
  await expect(person(page)).toHaveAttribute('data-values', '');
  await expect(chart(page)).toContainText('Mobile Sprint 11');
  await chooseFilter(page, 'home-velocity-team', 'Nexus');
  await expect(person(page)).toHaveAttribute('data-values', '');
  await chooseFilter(page, 'home-velocity-person', alexA);
  await page.reload();
  await expect(person(page)).toHaveAttribute('data-values', '');
  expect(reads(dashboard)).toBe(0);
  await chooseFilter(page, 'home-velocity-person', alexA);
  await refresh(page).click();
  await expect(refresh(page)).toBeEnabled();
  await expect(person(page)).toHaveAttribute('data-values', alexA);
  // The latest generation transfers the departed person's memberships to the remaining account.
  const nexus = dashboard.data.teamVelocity.boards.find(({ name }) => name === 'Nexus');
  const departed = nexus.people.shift();
  for (const [index, entry] of nexus.people[0].series.entries()) {
    const old = departed.series[index];
    entry.points += old.points;
    entry.count += old.count;
    entry.unestimated += old.unestimated;
    for (const status of ['done', 'inProgress', 'notStarted'])
      entry.byStatus[status] += old.byStatus[status];
  }
  await refresh(page).click();
  await expect(refresh(page)).toBeEnabled();
  await expect(person(page)).toHaveAttribute('data-values', '');
  expect(reads(dashboard)).toBe(2);
  expect(
    JSON.parse(await stored(page))
      .snapshot.boards.find(({ name }) => name === 'Nexus')
      .people.map(({ id }) => id),
  ).not.toContain(alexA);
});

test('clicking the selected person resets to Everyone without fetching or changing the snapshot @regression', async ({
  page,
  dashboard,
}) => {
  await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
  await page.goto('/#/home');
  const rows = page.getByTestId('home-velocity-person-row');
  const totals = page.getByTestId('home-velocity-total');
  await expect(chart(page)).toBeVisible();
  const saved = await stored(page);
  const generated = await page.getByTestId('home-meta').textContent();
  for (const window of ['', 'Sprint 2']) {
    await chooseFilter(page, 'home-velocity-sprint', window);
    const everyoneTotals = await totals.allTextContents();
    await rows.nth(0).click();
    await expect(person(page)).toHaveAttribute('data-values', alexA);
    await expect(rows.nth(0)).toHaveAttribute('aria-pressed', 'true');
    await expect(totals).toHaveText(window ? ['2.5'] : ['0', '2.5', '0', '3']);
    await rows.nth(0).click();
    await expect(person(page)).toHaveAttribute('data-values', '');
    await expect(rows.nth(0)).toHaveAttribute('aria-pressed', 'false');
    await expect(chart(page)).toContainText('Nexus · Everyone');
    await expect(totals).toHaveText(everyoneTotals);
    await rows.nth(0).click();
    await rows.nth(1).click();
    await expect(person(page)).toHaveAttribute('data-values', `${alexA},${alexB}`);
    await expect(rows.nth(0)).toHaveAttribute('aria-pressed', 'true');
    await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await expect(totals).toHaveText(window ? ['3.75'] : ['0', '3.75', '0', '6']);
    await chooseFilter(page, 'home-velocity-person', alexA);
    await rows.nth(0).click();
    await expect(person(page)).toHaveAttribute('data-values', '');
    await expect(totals).toHaveText(everyoneTotals);
    await expect(team(page)).toHaveAttribute('data-values', 'Nexus');
    await expect(sprint(page)).toHaveAttribute('data-values', window);
  }
  await expect(page.getByTestId('home-meta')).toHaveText(generated);
  expect(await stored(page)).toBe(saved);
  expect(reads(dashboard)).toBe(0);
});

test('people sort by selected-window points with alphabetical ties without changing saved data @regression', async ({
  page,
  dashboard,
}) => {
  const nexus = dashboard.data.teamVelocity.boards.find(({ name }) => name === 'Nexus');
  nexus.people[0].displayName = 'Zoe Example';
  nexus.people[1].displayName = 'Alex Example';
  const original = structuredClone(dashboard.data.teamVelocity);
  await seedVelocitySnapshot(page, original);
  await page.goto('/#/home');
  const rows = page.getByTestId('home-velocity-person-row');
  const labels = rows.locator('.home-velocity-person-name');
  await expect(labels).toHaveText([
    'Zoe Example',
    'Alex Example',
    'Unassigned (1)',
    'Unknown assignee (1)',
  ]);
  await expect(rows.locator('strong')).toHaveText(['5.5', '4.25', '3', '0']);
  expect(await readOptions(page, 'home-velocity-person')).toEqual([
    'Everyone',
    'Zoe Example',
    'Alex Example',
    'Unassigned (1)',
    'Unknown assignee (1)',
  ]);
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 4');
  await expect(labels).toHaveText([
    'Alex Example',
    'Zoe Example',
    'Unassigned (1)',
    'Unknown assignee (1)',
  ]);
  await expect(rows.locator('strong')).toHaveText(['3', '3', '2', '0']);
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 2');
  await expect(labels).toHaveText([
    'Zoe Example',
    'Alex Example',
    'Unassigned (1)',
    'Unknown assignee (1)',
  ]);
  await expect(rows.locator('strong')).toHaveText(['2.5', '1.25', '1', '0']);
  expect(reads(dashboard)).toBe(0);
  expect(JSON.parse(await stored(page)).snapshot).toEqual(original);
  expect(dashboard.data.teamVelocity).toEqual(original);
});

test('one sprint compares every person on the same local window and shared scales @regression', async ({
  page,
  dashboard,
}) => {
  const original = structuredClone(dashboard.data.teamVelocity);
  const nexus = original.boards.find(({ name }) => name === 'Nexus');
  await seedVelocitySnapshot(page, original);
  await page.goto('/#/home');
  await expect(sprint(page)).toHaveAccessibleName('Sprint');
  await expect(sprint(page)).toHaveAttribute('data-values', '');
  expect(await readOptions(page, 'home-velocity-sprint')).toEqual([
    'All displayed sprints',
    'Sprint 11',
    'Sprint 4',
    'Sprint 3',
    'Sprint 2',
    'Sprint 1',
  ]);
  const saved = await stored(page);
  const rows = page.getByTestId('home-velocity-person-row');
  const comparison = page.getByTestId('home-velocity-people');
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 2');
  await expect(page.getByTestId('home-velocity-total')).toHaveText(['4.75']);
  await expect(comparison).toContainText('Total points · Sprint 2');
  await expect(rows.locator('strong')).toHaveText(['2.5', '1.25', '1', '0']);
  const sum = (await rows.locator('strong').allTextContents()).reduce(
    (total, value) => total + Number(value),
    0,
  );
  expect(sum).toBe(Number(await page.getByTestId('home-velocity-total').textContent()));
  const axis = await page.getByTestId('home-velocity-axis').textContent();
  for (const [index, p] of nexus.people.entries()) {
    const meter = rows.nth(index).getByTestId('home-velocity-person-meter');
    for (const status of ['done', 'inProgress', 'notStarted']) {
      const segment = meter.locator(`[data-status="${status}"]`);
      const proportion = await segment.evaluate(
        (el) => el.getBoundingClientRect().width / el.parentElement.getBoundingClientRect().width,
      );
      expect(proportion).toBeCloseTo(p.series[1].byStatus[status] / 2.5, 2);
      const color = await chart(page)
        .locator(`.home-velocity-swatch[data-status="${status}"]`)
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      await expect(segment).toHaveCSS('background-color', color);
    }
    await rows.nth(index).click();
    await expect(person(page)).toHaveAttribute('data-values', p.id);
    await expect(sprint(page)).toHaveAttribute('data-values', 'Sprint 2');
    await expect(page.getByTestId('home-velocity-total')).toHaveText([String(p.series[1].points)]);
    await expect(page.getByTestId('home-velocity-axis')).toHaveText(axis);
    await expect(rows).toHaveCount(4);
    await expect(rows.locator('strong')).toHaveText(['2.5', '1.25', '1', '0']);
    await rows.nth(index).click();
  }
  await chooseFilter(page, 'home-velocity-person', '');
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 1');
  await expect(page.getByTestId('home-velocity-total')).toHaveText(['0']);
  await expect(rows.locator('strong')).toHaveText(['0']);
  await expect(comparison).toContainText('Total points · Sprint 1');
  expect(await readOptions(page, 'home-velocity-person')).toHaveLength(2);
  await chooseFilter(page, 'home-velocity-sprint', '');
  await expect(comparison).toContainText('Total points · 4 displayed sprints');
  await expect(rows.locator('strong')).toHaveText(['5.5', '4.25', '3', '0']);
  await expect(page.getByTestId('home-velocity-total')).toHaveText(['0', '4.75', '0', '8']);
  expect(await stored(page)).toBe(saved);
  expect(dashboard.data.teamVelocity).toEqual(original);
  expect(reads(dashboard)).toBe(0);
});

test('global sprint cascades team and person locally and retains valid children @regression', async ({
  page,
  dashboard,
}) => {
  test.slow();
  const mobile = dashboard.data.teamVelocity.boards[0];
  for (const series of [mobile.series, ...mobile.people.map((p) => p.series)])
    series[0].sprint.name = 'Mobile Sprint 2';
  const original = structuredClone(dashboard.data.teamVelocity);
  await seedVelocitySnapshot(page, original);
  await page.goto('/#/home');
  await expect(sprint(page)).toBeVisible();
  expect(
    await page
      .locator('#panel-home .home-velocity-select')
      .evaluateAll((els) => els.map((el) => el.dataset.testid)),
  ).toEqual(['home-velocity-sprint', 'home-velocity-team', 'home-velocity-person']);
  expect(await readOptions(page, 'home-velocity-sprint')).toEqual([
    'All displayed sprints',
    'Sprint 4',
    'Sprint 3',
    'Sprint 2',
    'Sprint 1',
  ]);
  const saved = await stored(page);
  await chooseFilter(page, 'home-velocity-person', alexA);
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 2');
  await expect(person(page)).toHaveAttribute('data-values', alexA);
  await expect(sprint(page)).toHaveAttribute('data-values', 'Sprint 2');
  expect(await readOptions(page, 'home-velocity-team', false)).toEqual(['Mobile', 'Nexus']);
  await chooseFilter(page, 'home-velocity-team', 'Mobile');
  await expect(sprint(page)).toHaveAttribute('data-values', 'Sprint 2');
  await expect(person(page)).toHaveAttribute('data-values', '');
  await expect(page.getByTestId('home-velocity-total')).toHaveText(['7']);
  await expect(chart(page)).toContainText('Mobile Sprint 2');
  await chooseFilter(page, 'home-velocity-person', mobile.people[0].id);
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 1');
  await expect(team(page)).toHaveAttribute('data-values', 'Nexus');
  expect(await readOptions(page, 'home-velocity-team', false)).toEqual(['Nexus']);
  await expect(person(page)).toHaveAttribute('data-values', '');
  expect(await readOptions(page, 'home-velocity-person')).toHaveLength(2);
  expect(JSON.parse(await stored(page, preferenceKey)).team).toBe('Nexus');
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 3');
  expect(await readOptions(page, 'home-velocity-person')).toHaveLength(5);
  await expect(page.getByTestId('home-velocity-person-row').locator('strong')).toHaveText([
    '0',
    '0',
    '0',
    '0',
  ]);
  await chooseFilter(page, 'home-velocity-person', 'unknown');
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 2');
  await expect(person(page)).toHaveAttribute('data-values', 'unknown');
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 1');
  await expect(person(page)).toHaveAttribute('data-values', '');
  await chooseFilter(page, 'home-velocity-sprint', '');
  expect(await readOptions(page, 'home-velocity-team', false)).toEqual(['Mobile', 'Nexus']);
  expect(await stored(page)).toBe(saved);
  expect(dashboard.data.teamVelocity).toEqual(original);
  expect(reads(dashboard)).toBe(0);
});

test('refresh reconciles global sprint and children and reload keeps only team @regression', async ({
  page,
  dashboard,
}) => {
  const mobile = dashboard.data.teamVelocity.boards[0];
  for (const series of [mobile.series, ...mobile.people.map((p) => p.series)])
    series[0].sprint.name = 'Mobile Sprint 2';
  await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
  await page.goto('/#/home');
  await chooseFilter(page, 'home-velocity-team', 'Nexus');
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 2');
  await chooseFilter(page, 'home-velocity-person', alexB);
  await refresh(page).click();
  await expect(refresh(page)).toBeEnabled();
  await expect(sprint(page)).toHaveAttribute('data-values', 'Sprint 2');
  await expect(person(page)).toHaveAttribute('data-values', alexB);
  const nexus = dashboard.data.teamVelocity.boards.find(({ name }) => name === 'Nexus');
  for (const series of [nexus.series, ...nexus.people.map((p) => p.series)])
    series[1].sprint.name = 'Nexus Sprint 22';
  await refresh(page).click();
  await expect(refresh(page)).toBeEnabled();
  await expect(sprint(page)).toHaveAttribute('data-values', 'Sprint 2');
  await expect(team(page)).toHaveAttribute('data-values', 'Mobile');
  await expect(person(page)).toHaveAttribute('data-values', '');
  expect(JSON.parse(await stored(page, preferenceKey)).team).toBe('Mobile');
  expect(await readOptions(page, 'home-velocity-sprint')).toEqual([
    'All displayed sprints',
    'Sprint 22',
    'Sprint 4',
    'Sprint 3',
    'Sprint 2',
    'Sprint 1',
  ]);
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 22');
  await expect(team(page)).toHaveAttribute('data-values', 'Nexus');
  await chooseFilter(page, 'home-velocity-person', alexB);
  await expect(page.getByTestId('home-velocity-total')).toHaveText(['1.25']);
  await expect(page.getByTestId('home-velocity-people')).toContainText('Total points · Sprint 22');
  for (const series of [nexus.series, ...nexus.people.map((p) => p.series)]) series.splice(1, 1);
  await refresh(page).click();
  await expect(refresh(page)).toBeEnabled();
  await expect(sprint(page)).toHaveAttribute('data-values', '');
  await expect(person(page)).toHaveAttribute('data-values', alexB);
  await expect(page.getByTestId('home-velocity-total')).toHaveText(['0', '0', '3']);
  await expect(page.getByTestId('home-velocity-people')).toContainText(
    'Total points · 3 displayed sprints',
  );
  expect(JSON.parse(await stored(page)).snapshot).toEqual(dashboard.data.teamVelocity);
  await chooseFilter(page, 'home-velocity-sprint', 'Sprint 4');
  await page.reload();
  await expect(sprint(page)).toHaveAttribute('data-values', '');
  await expect(person(page)).toHaveAttribute('data-values', '');
  expect(reads(dashboard)).toBe(3);
});

test('exact nonstandard sprint names and refreshed membership counts govern people @regression', async ({
  page,
  dashboard,
}) => {
  const nexus = dashboard.data.teamVelocity.boards[1];
  for (const series of [nexus.series, ...nexus.people.map((p) => p.series)])
    series[0].sprint.name = 'Release Alpha';
  await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
  await page.goto('/#/home');
  await chooseFilter(page, 'home-velocity-sprint', 'Release Alpha');
  expect(await readOptions(page, 'home-velocity-team', false)).toEqual(['Nexus']);
  expect(await readOptions(page, 'home-velocity-person')).toHaveLength(2);
  await chooseFilter(page, 'home-velocity-person', alexA);
  nexus.people[0].series[0].count = 0;
  nexus.people[1].series[0].count = 1;
  await refresh(page).click();
  await expect(refresh(page)).toBeEnabled();
  await expect(sprint(page)).toHaveAttribute('data-values', 'Release Alpha');
  await expect(person(page)).toHaveAttribute('data-values', '');
  const updatedPeople = await readChoices(page, 'home-velocity-person');
  expect(updatedPeople).toHaveLength(2);
  expect(updatedPeople.at(-1).value).toBe(alexB);
  await expect(page.getByTestId('home-velocity-person-row').locator('strong')).toHaveText(['0']);
  await expect(page.getByTestId('home-velocity-people')).toContainText(
    'Total points · Release Alpha',
  );
  expect(reads(dashboard)).toBe(1);
});

test('snapshot arithmetic rejects a manual result without replacing last-good chart cache or date @regression', async ({
  page,
  dashboard,
}) => {
  await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
  await page.goto('/#/home');
  await expect(chart(page)).toBeVisible();
  await chooseFilter(page, 'home-velocity-person', alexA);
  const saved = await stored(page);
  const date = await page.getByTestId('home-meta').textContent();
  const totals = await page.getByTestId('home-velocity-total').allTextContents();
  const valid = structuredClone(dashboard.data.teamVelocity);
  dashboard.data.teamVelocity.updatedAt = '2026-11-10T01:02:03Z';
  dashboard.data.teamVelocity.boards[1].series[1].byStatus.done = 30;
  expect(reads(dashboard)).toBe(0);
  await refresh(page).click();
  await expect(page.getByTestId('home-velocity-stale')).toContainText(/invalid/i);
  await expect(refresh(page)).toBeEnabled();
  await expect(person(page)).toHaveAttribute('data-values', alexA);
  await expect(page.getByTestId('home-velocity-total')).toHaveText(totals);
  await expect(page.getByTestId('home-meta')).toHaveText(date);
  expect(await stored(page)).toBe(saved);
  expect(reads(dashboard)).toBe(1);
  await page.reload();
  await expect(chart(page)).toBeVisible();
  await expect(page.getByTestId('home-meta')).toHaveText(date);
  expect(await stored(page)).toBe(saved);
  expect(reads(dashboard)).toBe(1);
  dashboard.data.teamVelocity = { ...valid, updatedAt: '2026-11-10T01:02:03Z' };
  await refresh(page).click();
  await expect(page.getByTestId('home-meta').locator('time')).toHaveAttribute(
    'datetime',
    '2026-11-10T01:02:03Z',
  );
  await expect(page.getByTestId('home-velocity-stale')).toHaveCount(0);
  expect(JSON.parse(await stored(page)).snapshot).toEqual(dashboard.data.teamVelocity);
  expect(reads(dashboard)).toBe(2);
});

test('unambiguous person labels reserve aggregate literal suffixes and special bucket names @regression', async ({
  page,
  dashboard,
}) => {
  test.slow();
  const names = [
    'Alex',
    'Alex',
    'Alex (1)',
    'Everyone',
    'Everyone (1)',
    'Unassigned',
    'Unassigned',
    'Unknown assignee',
    'Unknown assignee',
  ];
  const expectedLabels = [
    'Alex (2)',
    'Alex (3)',
    'Alex (1)',
    'Everyone (2)',
    'Everyone (1)',
    'Unassigned (2)',
    'Unassigned (1)',
    'Unknown assignee (2)',
    'Unknown assignee (1)',
  ];
  const source = dashboard.data.teamVelocity.boards[1];
  const people = names
    .map((displayName, index) => ({
      id:
        index === 5
          ? 'unassigned'
          : index === 7
            ? 'unknown'
            : `person:${String(index).padStart(64, '0')}`,
      displayName,
      series: [
        {
          ...structuredClone(source.series[1]),
          points: index + 1,
          count: 1,
          unestimated: 0,
          byStatus: { done: index + 1, inProgress: 0, notStarted: 0 },
        },
      ],
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));
  const labelsById = new Map(people.map((p) => [p.id, expectedLabels[p.series[0].points - 1]]));
  const rankedPeople = [...people].sort((a, b) => b.series[0].points - a.series[0].points);
  const series = [
    {
      ...structuredClone(source.series[1]),
      points: 45,
      count: 9,
      unestimated: 0,
      byStatus: { done: 45, inProgress: 0, notStarted: 0 },
    },
  ];
  source.people = people;
  source.series = series;
  const original = structuredClone(dashboard.data.teamVelocity);
  await seedVelocitySnapshot(page, original);
  await page.goto('/#/home');
  const expected = [
    { value: '', label: 'Everyone' },
    ...rankedPeople.map((p) => ({ value: p.id, label: labelsById.get(p.id) })),
  ];
  const choices = await readChoices(page, 'home-velocity-person');
  expect(choices).toEqual(expected);
  expect(new Set(choices.map(({ label }) => label)).size).toBe(choices.length);
  const rows = page.getByTestId('home-velocity-person-row');
  await expect(rows).toHaveCount(people.length);
  for (const [index, p] of rankedPeople.entries()) {
    const label = labelsById.get(p.id);
    await expect(rows.nth(index).locator('.home-velocity-person-name')).toHaveText(label);
    await chooseFilter(page, 'home-velocity-person', p.id);
    await expect(person(page)).toBeFocused();
    await expect(page.getByTestId('home-velocity-total')).toHaveText([String(p.series[0].points)]);
    await expect(chart(page).locator('figcaption p')).toHaveText(`Nexus · ${label}`);
    await expect(page.getByTestId('home-velocity-scroll')).toHaveAccessibleName(
      `Nexus, ${label} sprint history; scroll to see more sprints`,
    );
    await chooseFilter(page, 'home-velocity-person', '');
    await expect(page.getByTestId('home-velocity-total')).toHaveText(['45']);
    await rows.nth(index).click();
    await expect(rows.nth(index)).toBeFocused();
    await expect(person(page)).toHaveAttribute('data-values', p.id);
    await expect(chart(page).locator('figcaption p')).toHaveText(`Nexus · ${label}`);
    await expect(page.getByTestId('home-velocity-total')).toHaveText([String(p.series[0].points)]);
    await rows.nth(index).click();
  }
  expect(reads(dashboard)).toBe(0);
  expect(JSON.parse(await stored(page)).snapshot).toEqual(original);
  expect(dashboard.data.teamVelocity).toEqual(original);
  await page.reload();
  await expect(person(page)).toHaveAttribute('data-values', '');
  expect(await readChoices(page, 'home-velocity-person')).toEqual(expected);
  expect(reads(dashboard)).toBe(0);
});

test.describe('explicit sprint inspection', () => {
  test.use({ hasTouch: true });

  test('team average line shows for Everyone and person average line highlights on hover or select @regression', async ({
    page,
    dashboard,
  }) => {
    await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
    await page.goto('/#/home');
    await expect(chart(page)).toBeVisible();
    await expect(chart(page).locator('details')).toHaveCount(0);

    // Nexus has 4 rows in People (2 Alex Example + Unassigned + Unknown assignee), 4 sprints.
    const rows = page.getByTestId('home-velocity-person-row');
    await expect(rows).toHaveCount(4);
    await expect(rows.getByTestId('home-velocity-person-avg')).toHaveText([
      '1.4/sprint',
      '1.1/sprint',
      '0.8/sprint',
      '0/sprint',
    ]);

    // In Everyone view, only the team average line is drawn (12.75 / 4 = 3.2 avg).
    const lines = page.getByTestId('home-velocity-avg-line');
    await expect(lines).toHaveCount(1);
    await expect(lines.first()).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('home-velocity-avg-label')).toHaveText('Nexus · 3.2 avg');

    // Hovering a real person adds their highlighted average line alongside the dimmed team line.
    await rows.nth(0).hover();
    await expect(lines).toHaveCount(2);
    await expect(lines.nth(1)).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('home-velocity-avg-label')).toHaveText(/Alex Example .*1\.4 avg/);

    // Hovering Unassigned does not draw a person line; team average stays active.
    await rows.nth(2).hover();
    await expect(lines).toHaveCount(1);
    await expect(page.getByTestId('home-velocity-avg-label')).toHaveText('Nexus · 3.2 avg');

    // Selecting a person shows only their average line after pointer leaves.
    await rows.nth(1).click();
    await chart(page).locator('h3').hover();
    await expect(lines).toHaveCount(1);
    await expect(lines.first()).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('home-velocity-avg-label')).toHaveText(/Alex Example .*1\.1 avg/);
    await expect(chart(page)).toContainText('1.1 avg / sprint');
    expect(reads(dashboard)).toBe(0);
  });

  test('Sprint, Team, and Person filters all support selecting multiple items @regression', async ({
    page,
    dashboard,
  }) => {
    await seedVelocitySnapshot(page, dashboard.data.teamVelocity);
    await page.goto('/#/home');
    await expect(chart(page)).toBeVisible();

    // Multi-select 2 sprints: Sprint 2 (4.75) + Sprint 4 (8) -> 2 bars, avg 6.4.
    await chooseFilter(page, 'home-velocity-sprint', ['Sprint 2', 'Sprint 4']);
    await expect(sprint(page)).toContainText('2 selected');
    await expect(page.getByTestId('home-velocity-total')).toHaveText(['4.75', '8']);
    await expect(page.getByTestId('home-velocity-avg-label')).toHaveText('Nexus · 6.4 avg');

    // Reset sprints, multi-select 2 people (alexA + alexB): [0, 3.75, 0, 6] -> avg 2.4.
    await chooseFilter(page, 'home-velocity-sprint', []);
    await chooseFilter(page, 'home-velocity-person', [alexA, alexB]);
    await expect(person(page)).toContainText('2 selected');
    await expect(chart(page).locator('figcaption p')).toHaveText('Nexus · 2 people');
    await expect(page.getByTestId('home-velocity-total')).toHaveText(['0', '3.75', '0', '6']);
    await expect(page.getByTestId('home-velocity-avg-label')).toHaveText('2 people · 2.4 avg');

    // Multi-select 2 teams (Nexus + Mobile): combines sprints across both teams.
    await chooseFilter(page, 'home-velocity-team', ['Nexus', 'Mobile']);
    await expect(team(page)).toContainText('2 selected');
    await expect(chart(page).locator('figcaption p')).toHaveText('2 teams · Everyone');
    await expect(page.getByTestId('home-velocity-total')).toHaveText(['0', '4.75', '0', '8', '7']);
    expect(reads(dashboard)).toBe(0);
  });
});
