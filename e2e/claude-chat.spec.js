import { test, expect, chatSay, openChatStreams } from './fixtures.js';
import { CHAT_SESSION_ID, claudeEntry } from './data.js';

// The Chat screen (`#/chat`, `#/chat?session=<uuid>`), the chat bots and the drawer's Chat link:
// plan scenarios 11 to 16. The server's stream is the mock EventSource of fixtures.js; a spec sends
// what the server would (`hello` first) with `chatSay`. Invented sessions only.
//
// Test ids this spec relies on (a contract, so a refactor never renames them):
//   chat-list, chat-new (New chat), chat-list-item-<uuid>
//   chat-main, chat-title, chat-state (the state pill), chat-log (role=log)
//   chat-message-<item id> (data-kind user|assistant), chat-copy-<item id> (Copy on a message)
//   chat-tail (the reply being written), chat-tool-<tool id> (a <details>, data-status running|done|failed)
//   chat-turn-note (an error or denials note under the turn), chat-disabled-reason
//   chat-cost ("Session cost so far $…", idle only), chat-usage (the token tally, "~1.2M tokens")
//   chat-stop, chat-retry, chat-refresh, chat-send; the composer is the textarea labelled "Message"
//   a code block's button is named "Copy code"
//   bot: bot-bar-bot-chat-<first 8 of the uuid>-chat; drawer: sessions-row-<key>, sessions-open-<key>,
//   sessions-chat-<ticket>:<phase> (the "Chat" link of a ticket row); a chat's key is <uuid>:chat

const SESSION = '8c1d4e7f-3a2b-4c5d-9e6f-0a1b2c3d4e5f';
const USER = { id: 'u1', kind: 'user', text: 'Summarise the build setup' };
const ANSWER = { id: 'a1', kind: 'assistant', text: 'Two steps: install, then build.' };
const hello = (overrides = {}) => ({
  session: SESSION,
  kind: 'chat',
  title: 'Summarise the build setup',
  state: 'idle',
  live: false,
  items: [],
  truncated: false,
  turn: null,
  ...overrides,
});
const turn = (overrides = {}) => ({
  outcome: 'completed',
  reason: null,
  error: null,
  denials: [],
  costUsd: 0.01,
  ...overrides,
});
const composer = (page) => page.getByLabel('Message');
const callsTo = ({ data }, path) => data.claude.calls.filter((call) => call.path === path);
const hour = 60 * 60 * 1000;
const chatEntry = (id, state, ageMs, title) => ({
  id,
  title,
  state,
  createdAt: new Date(Date.now() - ageMs - hour).toISOString(),
  lastActiveAt: new Date(Date.now() - ageMs).toISOString(),
  goTo:
    state === 'working'
      ? null
      : { kind: 'resume', command: `cd ~/pathwise && claude --resume ${id}` },
});

test('scenario 11: a first message starts a chat, replies stream in and render Markdown with a copyable code block', async ({
  page,
  dashboard,
}) => {
  await page.goto('/#/home');
  expect(await openChatStreams(page), 'no chat stream off the Chat screen').toEqual([]);
  await page.getByTestId('tab-chat').click();
  await expect(page.getByTestId('panel-chat')).toBeVisible();
  expect(await openChatStreams(page), 'a new, unsent chat has no stream').toEqual([]);

  await composer(page).fill('Summarise the build');
  await composer(page).press('Shift+Enter');
  await composer(page).pressSequentially('in one paragraph');
  await composer(page).press('Enter');

  // One send, carrying the whole message and no session; the hash follows the new chat.
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${CHAT_SESSION_ID}$`));
  const sends = callsTo(dashboard, '/api/claude/chat/send');
  expect(sends).toHaveLength(1);
  expect(sends[0].body).toEqual({ message: 'Summarise the build\nin one paragraph' });

  const user = { id: 'u1', kind: 'user', text: 'Summarise the build\nin one paragraph' };
  await chatSay(
    page,
    CHAT_SESSION_ID,
    'hello',
    hello({ session: CHAT_SESSION_ID, state: 'working', live: true, items: [user] }),
  );
  await expect(page.getByTestId('chat-message-u1')).toContainText('Summarise the build');
  await expect(page.getByTestId('chat-message-u1')).toContainText('in one paragraph');

  // Deltas grow one reply, which the finished item replaces.
  await chatSay(page, CHAT_SESSION_ID, 'delta', { text: 'Run ' });
  await chatSay(page, CHAT_SESSION_ID, 'delta', { text: 'the build' });
  await expect(page.getByTestId('chat-tail')).toHaveText('Run the build');
  await chatSay(page, CHAT_SESSION_ID, 'item', {
    item: {
      id: 'a1',
      kind: 'assistant',
      text: 'Run **the build**:\n\n```sh\nnpm run build\n```\n',
    },
  });
  await chatSay(page, CHAT_SESSION_ID, 'state', { state: 'idle', turn: turn() });
  await expect(page.getByTestId('chat-tail')).toHaveCount(0);
  const reply = page.getByTestId('chat-message-a1');
  await expect(reply.locator('strong')).toHaveText('the build');
  await expect(reply.locator('pre')).toContainText('npm run build');

  await reply.getByRole('button', { name: 'Copy code' }).click();
  expect(await page.evaluate(() => window.__dashboardMock.clipboard.writes.at(-1))).toBe(
    'npm run build',
  );
  expect(await openChatStreams(page)).toEqual([CHAT_SESSION_ID]);

  // The stream belongs to the Chat screen: leaving it lets go of it.
  await page.getByTestId('tab-home').click();
  await expect.poll(() => openChatStreams(page)).toEqual([]);
});

test('scenario 12: a tool call is one collapsible chip, running then done, or failed', async ({
  page,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ state: 'working', live: true, items: [USER] }));
  const tool = {
    id: 'toolu_1',
    kind: 'tool',
    name: 'Read',
    input: '{"file_path":"/work/package.json"}',
    result: null,
    truncated: false,
  };
  await chatSay(page, SESSION, 'item', { item: tool });
  const chip = page.getByTestId('chat-tool-toolu_1');
  await expect(chip).toContainText('Read');
  await expect(chip).toHaveAttribute('data-status', 'running');
  await expect(chip).toHaveJSProperty('open', false);

  await chatSay(page, SESSION, 'item', {
    item: { ...tool, result: { text: 'name: dev-dashboard', isError: false } },
  });
  const turnSteps = page.getByTestId(`chat-steps-${USER.id}`);
  await expect(turnSteps).toHaveJSProperty('open', false);
  await turnSteps.locator('> summary').click();
  await expect(chip).toHaveAttribute('data-status', 'done');
  await expect(page.locator('details[data-testid^="chat-tool-"]')).toHaveCount(1);
  await expect(chip).toHaveJSProperty('open', false);

  await chip.locator('summary').click();
  await expect(chip).toHaveJSProperty('open', true);
  await expect(chip).toContainText('/work/package.json');
  await expect(chip).toContainText('name: dev-dashboard');

  await chatSay(page, SESSION, 'item', {
    item: { ...tool, id: 'toolu_2', result: { text: 'no such file', isError: true } },
  });
  await expect(page.getByTestId('chat-tool-toolu_2')).toHaveAttribute('data-status', 'failed');
});

test('scenario 13: a live turn takes a message mid-turn and shows Stop, which sends one stop', async ({
  page,
  dashboard,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ state: 'working', live: true, items: [USER] }));
  await expect(page.getByTestId('chat-state')).toContainText(/working/i);
  await expect(composer(page)).toBeEnabled();
  await composer(page).fill('also check the tests');
  await composer(page).press('Enter');
  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/send')).toHaveLength(1);
  expect(callsTo(dashboard, '/api/claude/chat/send')[0].body).toEqual({
    message: 'also check the tests',
    session: SESSION,
  });
  await page.getByTestId('chat-stop').click();
  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/stop')).toHaveLength(1);
  expect(callsTo(dashboard, '/api/claude/chat/stop')[0].body).toEqual({ session: SESSION });

  await chatSay(page, SESSION, 'state', { state: 'idle', turn: turn({ outcome: 'stopped' }) });
  await expect(page.getByTestId('chat-stop')).toHaveCount(0);
  await expect(composer(page)).toBeEnabled();
});

test('scenario 13: a failed turn shows its error and Retry sends the last message again', async ({
  page,
  dashboard,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ state: 'working', live: true, items: [USER] }));
  await chatSay(page, SESSION, 'state', {
    state: 'idle',
    turn: turn({ outcome: 'failed', reason: 'api_error', error: 'Credit balance is too low' }),
  });
  await expect(page.getByTestId('chat-turn-note')).toContainText('Credit balance is too low');
  await page.getByTestId('chat-retry').click();
  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/send')).toHaveLength(1);
  expect(callsTo(dashboard, '/api/claude/chat/send')[0].body).toEqual({
    message: USER.text,
    session: SESSION,
  });
});

test('scenario 13: permission denials are named in a note and a message can be copied', async ({
  page,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({ items: [USER, ANSWER], turn: turn({ denials: ['Write'] }) }),
  );
  await expect(page.getByTestId('chat-turn-note')).toContainText('Write');
  await page.getByTestId('chat-copy-a1').click();
  expect(await page.evaluate(() => window.__dashboardMock.clipboard.writes.at(-1))).toBe(
    ANSWER.text,
  );
});

test('scenario 14: a session running elsewhere is read-only, and Refresh opens the stream again', async ({
  page,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({ kind: 'session', state: 'working', live: false, items: [USER, ANSWER] }),
  );
  await expect(page.getByTestId('chat-message-a1')).toBeVisible();
  await expect(composer(page)).toBeDisabled();
  await expect(page.getByTestId('chat-disabled-reason')).toContainText(/running outside the chat/i);
  await expect(page.getByTestId('chat-stop')).toHaveCount(0);

  const streamsOpened = () =>
    page.evaluate(
      (id) => window.__dashboardMock.chats.filter((it) => it.session === id).length,
      SESSION,
    );
  expect(await streamsOpened()).toBe(1);
  await page.getByTestId('chat-refresh').click();
  await expect.poll(streamsOpened).toBe(2);
  expect(await openChatStreams(page)).toEqual([SESSION]);

  await chatSay(
    page,
    SESSION,
    'hello',
    hello({ kind: 'session', state: 'idle', items: [USER, ANSWER] }),
  );
  await expect(composer(page)).toBeEnabled();
});

test('scenario 15: a chat has a bot and a drawer row outside the sprint filter, and opens in Chat', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const recent = '3f2b8c1a-5d4e-4f60-9a7b-1c2d3e4f5a6b';
  const stale = '9a8b7c6d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
  // One finished ticket session in no active sprint (a live one would still get a bot), so the
  // sprint is asked about something, and two chats.
  dashboard.data.claude.tickets['BOT-1'] = claudeEntry('done', 'implemented', {
    phase: 'implement-plan',
  });
  dashboard.data.claude.activeSprint.keys = [];
  dashboard.data.claude.chats = [
    chatEntry(recent, 'done', 2 * hour, 'Plan the release notes'),
    chatEntry(stale, 'done', 25 * hour, 'An old chat'),
  ];
  await page.goto('/#/services');
  const bot = page.getByTestId('bot-bar-bot-chat-3f2b8c1a-chat');
  await expect(bot).toBeVisible();
  await expect(page.getByTestId('bot-bar-bot-chat-9a8b7c6d-chat')).toHaveCount(0);
  await expect(page.getByTestId('bot-bar-bot-BOT-1-implement')).toHaveCount(0);

  // The chat never reaches Jira.
  await expect
    .poll(() =>
      dashboard.requests.some(({ path }) => path.startsWith('/api/active-sprint-tickets')),
    )
    .toBe(true);
  for (const { path } of dashboard.requests.filter(({ path }) =>
    path.startsWith('/api/active-sprint-tickets'),
  ))
    expect(decodeURIComponent(path)).not.toMatch(/chat-|3f2b8c1a|9a8b7c6d/);

  await page.getByTestId('sessions-tab').click();
  await expect(page.getByTestId(`sessions-row-${recent}:chat`)).toContainText(
    'Plan the release notes',
  );
  await expect(page.getByTestId(`sessions-row-${stale}:chat`)).toHaveCount(0);

  // The row and the bot both go to the chat, and neither opens a dialog.
  await page.getByTestId(`sessions-open-${recent}:chat`).click();
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${recent}$`));
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.getByTestId('tab-services').click();
  await expect(page).toHaveURL(/#\/services$/);
  await bot.click();
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${recent}$`));
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('scenario 16: a ticket session opens in Chat from the drawer, and the link survives a reload', async ({
  page,
  dashboard,
}) => {
  dashboard.data.claude.tickets['BOT-1'] = claudeEntry('working', 'running', {
    phase: 'implement-plan',
  });
  dashboard.data.claude.tickets['BOT-2'] = claudeEntry('none', null, {
    review: { state: 'done', reason: 'finished' },
  });
  dashboard.data.claude.activeSprint.keys = ['BOT-1', 'BOT-2'];
  dashboard.data.claude.sessionIds = { 'BOT-1': { implement: SESSION } };
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();

  // Only the row with a session id has a Chat link, and Open still opens the dialog.
  await expect(page.getByTestId('sessions-chat-BOT-1:implement')).toHaveAttribute(
    'href',
    `#/chat?session=${SESSION}`,
  );
  await expect(page.getByTestId('sessions-chat-BOT-2:review')).toHaveCount(0);
  await expect(page.getByTestId('sessions-chat-off-BOT-2:review')).toBeVisible();
  await page.getByTestId('sessions-open-BOT-1:implement').click();
  await expect(page.getByTestId('claude-dialog')).toBeVisible();
  await page.getByTestId('claude-dialog-close').click();

  const history = [USER, ANSWER];
  const opened = hello({ kind: 'session', title: 'BOT-1 implement plan', items: history });
  await page.getByTestId('sessions-chat-BOT-1:implement').click();
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${SESSION}$`));
  await chatSay(page, SESSION, 'hello', opened);
  await expect(page.getByTestId('chat-title')).toHaveText('BOT-1 implement plan');
  await expect(page.getByTestId('chat-message-a1')).toContainText(ANSWER.text);

  await page.reload();
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${SESSION}$`));
  await chatSay(page, SESSION, 'hello', opened);
  await expect(page.getByTestId('chat-title')).toHaveText('BOT-1 implement plan');
  await expect(page.getByTestId('chat-message-a1')).toContainText(ANSWER.text);
});

// -- review round 1 -----------------------------------------------------------------------------

const OTHER = '3f2b8c1a-5d4e-4f60-9a7b-1c2d3e4f5a6b';

test('switching chats or pressing New chat never leaves the previous conversation on screen', async ({
  page,
  dashboard,
}) => {
  dashboard.data.claude.chats = [
    chatEntry(SESSION, 'done', hour, 'First chat'),
    chatEntry(OTHER, 'done', 2 * hour, 'Second chat'),
  ];
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({ items: [USER, ANSWER], turn: turn({ outcome: 'failed', error: 'Boom' }) }),
  );
  await expect(page.getByTestId('chat-message-a1')).toBeVisible();
  await expect(page.getByTestId('chat-retry')).toBeVisible();

  // To another chat: nothing of the first shows while the second loads, and the composer waits.
  await page.getByTestId(`chat-list-item-${OTHER}`).click();
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${OTHER}$`));
  await expect(page.getByTestId('chat-message-a1')).toHaveCount(0);
  await expect(page.getByTestId('chat-retry')).toHaveCount(0);
  await expect(page.getByTestId('chat-turn-note')).toHaveCount(0);
  await expect(composer(page)).toBeDisabled();

  // To a new chat: the empty page, not the second chat.
  await chatSay(page, OTHER, 'hello', hello({ session: OTHER, title: 'Second chat' }));
  await expect(page.getByTestId('chat-title')).toHaveText('Second chat');
  await page.getByTestId('chat-new').click();
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(page.getByTestId('chat-title')).toHaveText('New chat');
  await expect(page.getByTestId('chat-empty')).toBeVisible();
  await expect(page.locator('[data-testid^="chat-message-"]')).toHaveCount(0);
  await expect(page.getByTestId('chat-state')).toHaveCount(0);
  await expect(composer(page)).toBeEnabled();
});

test('a refused send or stop says why in a sentence, not the envelope code', async ({
  page,
  dashboard,
}) => {
  await page.route('**/api/claude/chat/send', (route) =>
    route.fulfill({
      status: 409,
      json: { code: 'CLAUDE_REFUSED', error: 'CLAUDE REFUSED', errors: ['chat_busy'] },
    }),
  );
  await page.route('**/api/claude/chat/stop', (route) =>
    route.fulfill({
      status: 409,
      json: { code: 'CLAUDE_REFUSED', error: 'CLAUDE REFUSED', errors: ['no_turn'] },
    }),
  );
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ items: [USER] }));
  await composer(page).fill('again');
  await composer(page).press('Enter');
  await expect(page.getByTestId('chat-send-error')).toHaveText(
    'A turn is already running in this chat.',
  );
  expect(dashboard.data.claude.calls).toEqual([]);
  await expect(composer(page)).toHaveValue('again');

  await chatSay(page, SESSION, 'state', { state: 'working' });
  await page.getByTestId('chat-stop').click();
  await expect(page.getByTestId('chat-send-error')).toHaveText('There is no turn to stop.');
});

test('two submits in one tick send once', async ({ page, dashboard }) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ items: [USER] }));
  await composer(page).fill('once');
  await page.evaluate(() => {
    const form = document.querySelector('.chat-composer');
    form.requestSubmit();
    form.requestSubmit();
  });
  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/send')).toHaveLength(1);
  await page.waitForTimeout(200);
  expect(callsTo(dashboard, '/api/claude/chat/send')).toHaveLength(1);
});

test('a stopped turn says so and keeps the part of the reply already written', async ({ page }) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ state: 'working', live: true, items: [USER] }));
  await chatSay(page, SESSION, 'delta', { text: 'One is the loneliest, two' });
  await expect(page.getByTestId('chat-tail')).toHaveText('One is the loneliest, two');
  await chatSay(page, SESSION, 'state', { state: 'idle', turn: turn({ outcome: 'stopped' }) });
  await expect(page.getByTestId('chat-tail')).toHaveCount(0);
  await expect(page.getByText('One is the loneliest, two')).toBeVisible();
  await expect(page.getByTestId('chat-state')).toHaveText('Stopped');
  await expect(page.getByTestId('chat-turn-note')).toContainText(/stopped/i);
  await expect(page.getByTestId('chat-retry')).toBeVisible();
});

test('the chat list and the bot follow a turn to its end without waiting for a poll', async ({
  page,
  dashboard,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  dashboard.data.claude.chats = [chatEntry(SESSION, 'working', 1000, 'Busy chat')];
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ state: 'working', live: true, items: [USER] }));
  const item = page.getByTestId(`chat-list-item-${SESSION}`);
  const bot = page.getByTestId('bot-bar-bot-chat-8c1d4e7f-chat');
  await expect(item).toContainText('working');
  await expect(bot).toHaveAttribute('data-state', 'working');

  dashboard.data.claude.chats = [chatEntry(SESSION, 'done', 0, 'Busy chat')];
  await chatSay(page, SESSION, 'state', { state: 'idle', turn: turn() });
  await expect(item).toContainText('done');
  await expect(bot).toHaveAttribute('data-state', 'done');
});

test('a chat row in the drawer reads as a chat, and opening a chat closes the drawer', async ({
  page,
  dashboard,
}) => {
  dashboard.data.claude.chats = [chatEntry(SESSION, 'done', hour, 'Plan the release notes')];
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  const row = page.getByTestId(`sessions-row-${SESSION}:chat`);
  // The phase is an icon (its words are in the tooltip and the button's name); the state is text.
  await expect(row).toContainText('done');
  await expect(row).not.toContainText('Chat');
  await expect(page.getByTestId(`sessions-phase-${SESSION}:chat`)).toBeVisible();
  await expect(page.getByTestId(`sessions-open-${SESSION}:chat`)).toHaveAccessibleName(
    'Open Plan the release notes Chat session',
  );
  await expect(row).not.toContainText('status unavailable');
  await page.getByTestId(`sessions-open-${SESSION}:chat`).click();
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${SESSION}$`));
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();

  dashboard.data.claude.tickets['BOT-1'] = claudeEntry('working', 'running', {
    phase: 'implement-plan',
  });
  dashboard.data.claude.activeSprint.keys = ['BOT-1'];
  dashboard.data.claude.sessionIds = { 'BOT-1': { implement: OTHER } };
  await page.goto('/#/services');
  await page.reload();
  await page.getByTestId('sessions-tab').click();
  await page.getByTestId('sessions-chat-BOT-1:implement').click();
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${OTHER}$`));
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
});

test('a message copy button and a code copy button are told apart, and the field names why it waits', async ({
  page,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({
      state: 'working',
      live: true,
      items: [USER, { id: 'a1', kind: 'assistant', text: '```sh\nnpm run build\n```\n' }],
    }),
  );
  const reply = page.getByTestId('chat-message-a1');
  await expect(reply.getByRole('button', { name: 'Copy reply' })).toHaveText('Copy');
  await expect(reply.getByRole('button', { name: 'Copy code' })).toHaveText('Copy code');
  await expect(page.getByTestId('chat-message-u1').getByRole('button')).toHaveAccessibleName(
    'Copy your text',
  );
  await expect(composer(page)).toHaveAccessibleDescription(/Claude is replying/);

  await reply.getByRole('button', { name: 'Copy code' }).click();
  await expect(reply.getByRole('button', { name: 'Copied' })).toBeVisible();
});

test('a broken stream names the likely causes', async ({ page }) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await expect.poll(() => openChatStreams(page)).toEqual([SESSION]);
  await page.evaluate((id) => {
    const source = window.__dashboardMock.chats.find((it) => it.session === id);
    source.readyState = 2;
    source.dispatchEvent(new Event('error'));
  }, SESSION);
  await expect(page.getByTestId('chat-stream-error')).toContainText(/too many chats/i);
});

async function longChat(page, count) {
  const items = Array.from({ length: count }, (_, i) =>
    i % 2 === 0
      ? { id: `u${i}`, kind: 'user', text: `Question ${i}` }
      : { id: `a${i}`, kind: 'assistant', text: `Answer ${i}, with some words to fill the line.` },
  );
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ items }));
  await expect(page.getByTestId(`chat-message-a${count - 1}`)).toBeVisible();
}

for (const width of [1200, 390]) {
  test(`a long chat scrolls inside its log, never the page, at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await longChat(page, 60);
    expect(
      await page.evaluate(() => document.scrollingElement.scrollHeight <= innerHeight),
      'the page does not scroll',
    ).toBe(true);
    const log = page.getByTestId('chat-log');
    expect(await log.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    // It opens at the newest message, and the composer is on screen.
    expect(await log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2)).toBe(
      true,
    );
    await expect(composer(page)).toBeInViewport();
    if (width < 760) {
      const listBox = await page.getByTestId('chat-list').boundingBox();
      const mainBox = await page.getByTestId('chat-main').boundingBox();
      expect(
        listBox.y + listBox.height,
        'the list stacks above the conversation',
      ).toBeLessThanOrEqual(mainBox.y + 1);
    }
  });
}

test('a bot never covers the composer at 390px', async ({ page, dashboard }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 800 });
  dashboard.data.claude.chats = [chatEntry(SESSION, 'working', 1000, 'Busy chat')];
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ state: 'working', live: true, items: [USER] }));
  const poster = page.getByTestId('bot-bar-poster-chat-8c1d4e7f-chat');
  await expect(poster).toBeVisible();
  const posterBox = await poster.boundingBox();
  const stopBox = await page.getByTestId('chat-stop').boundingBox();
  const reasonBox = await page.getByTestId('chat-disabled-reason').boundingBox();
  expect(Math.max(stopBox.y + stopBox.height, reasonBox.y + reasonBox.height)).toBeLessThanOrEqual(
    posterBox.y,
  );
});

test('sending while scrolled up follows the new message again', async ({ page }) => {
  await longChat(page, 60);
  await page.getByTestId('chat-log').evaluate(async (el) => {
    el.scrollTop = 0;
    // The scroll event is delivered with the next frame.
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  await expect(page.getByTestId('chat-message-u99')).toHaveCount(0);
  await chatSay(page, SESSION, 'item', { item: { id: 'u99', kind: 'user', text: 'My next one' } });
  await expect(page.getByTestId('chat-message-u99')).toBeInViewport();
});

// -- review round 2: where the keyboard focus goes ------------------------------------------------

test('the composer keeps the keyboard focus through the first send of a new chat', async ({
  page,
}) => {
  await page.goto('/#/chat');
  await composer(page).focus();
  await composer(page).fill('Start here');
  await composer(page).press('Enter');
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${CHAT_SESSION_ID}$`));
  await expect(composer(page)).toBeFocused();
  await chatSay(
    page,
    CHAT_SESSION_ID,
    'hello',
    hello({ session: CHAT_SESSION_ID, state: 'working', live: true, items: [USER] }),
  );
  await expect(composer(page)).toBeFocused();

  // A plain open does not take the focus.
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ items: [USER] }));
  await expect(composer(page)).not.toBeFocused();
});

test('closing the drawer on a chat hands the focus back to the Sessions tab', async ({
  page,
  dashboard,
}) => {
  dashboard.data.claude.chats = [chatEntry(SESSION, 'done', hour, 'Plan the release notes')];
  dashboard.data.claude.tickets['BOT-1'] = claudeEntry('working', 'running', {
    phase: 'implement-plan',
  });
  dashboard.data.claude.activeSprint.keys = ['BOT-1'];
  dashboard.data.claude.sessionIds = { 'BOT-1': { implement: OTHER } };
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  await page.getByTestId(`sessions-open-${SESSION}:chat`).click();
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
  await expect(page.getByTestId('sessions-tab')).toBeFocused();

  await page.getByTestId('sessions-tab').click();
  await page.getByTestId('sessions-chat-BOT-1:implement').click();
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
  await expect(page.getByTestId('sessions-tab')).toBeFocused();
});

test('the drawer has a New chat link, with sessions listed or not', async ({ page, dashboard }) => {
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  await expect(page.getByTestId('sessions-empty')).toBeVisible();
  const empty = page.getByTestId('sessions-new-chat');
  await expect(empty).toBeVisible();
  await expect(empty).toHaveAccessibleName('New chat');
  await expect(empty).not.toHaveAttribute('title', /.+/);

  dashboard.data.claude.chats = [chatEntry(SESSION, 'done', hour, 'Plan the release notes')];
  await page.reload();
  await page.getByTestId('sessions-tab').click();
  await expect(page.getByTestId(`sessions-row-${SESSION}:chat`)).toBeVisible();
  await expect(page.getByTestId('sessions-new-chat')).toBeVisible();
});

test('New chat in the drawer opens a fresh conversation from another screen and closes the drawer', async ({
  page,
}) => {
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  await page.getByTestId('sessions-new-chat').click();
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(page.getByTestId('panel-chat')).toBeVisible();
  await expect(page.getByTestId('chat-title')).toHaveText('New chat');
  await expect(page.getByTestId('chat-empty')).toBeVisible();
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
  // The drawer-close convention: the focus goes back to the tab that opened it.
  await expect(page.getByTestId('sessions-tab')).toBeFocused();
});

test('New chat in the drawer while reading a chat gives an empty conversation, and the next send is a new session', async ({
  page,
  dashboard,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({ items: [USER, ANSWER], turn: turn({ outcome: 'failed', error: 'Boom' }) }),
  );
  await expect(page.getByTestId('chat-message-u1')).toBeVisible();
  await expect(page.getByTestId('chat-retry')).toBeVisible();

  await page.getByTestId('sessions-tab').click();
  await page.getByTestId('sessions-new-chat').click();
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
  await expect(page.getByTestId('chat-title')).toHaveText('New chat');
  await expect(page.getByTestId('chat-empty')).toBeVisible();
  await expect(page.getByTestId('chat-message-u1')).toHaveCount(0);
  await expect(page.getByTestId('chat-message-a1')).toHaveCount(0);
  await expect(page.getByTestId('chat-retry')).toHaveCount(0);
  await expect(page.getByTestId('chat-turn-note')).toHaveCount(0);

  await composer(page).fill('A different question');
  await composer(page).press('Enter');
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${CHAT_SESSION_ID}$`));
  const sends = callsTo(dashboard, '/api/claude/chat/send');
  expect(sends).toHaveLength(1);
  expect(sends[0].body).toEqual({ message: 'A different question' });
});

test('New chat in the drawer on a fresh Chat screen closes the drawer and breaks nothing', async ({
  page,
  dashboard,
}) => {
  await page.goto('/#/chat');
  await page.getByTestId('sessions-tab').click();
  await page.getByTestId('sessions-new-chat').click();
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
  await expect(page.getByTestId('chat-empty')).toBeVisible();
  await composer(page).fill('Still works');
  await composer(page).press('Enter');
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${CHAT_SESSION_ID}$`));
  expect(callsTo(dashboard, '/api/claude/chat/send')).toHaveLength(1);
});

test('New chat in the drawer works from the keyboard', async ({ page }) => {
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  await page.getByTestId('sessions-new-chat').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
  await expect(page.getByTestId('sessions-tab')).toBeFocused();
});

// The composer places its controls in a docked footer bar below the textarea, clear of the bot bar.
const BOT_TICKETS = {
  'BOT-1': claudeEntry('working', 'running', { phase: 'implement-plan' }),
  'BOT-2': claudeEntry('failed', 'ended_without_flag', { phase: 'implement-plan' }),
  'BOT-3': claudeEntry('none', null, { review: { state: 'done', reason: 'finished' } }),
  'BOT-4': claudeEntry('none', null, { review: { state: 'waiting', reason: 'blocked' } }),
};
const overlaps = (a, b) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
// True when the topmost element at the centre of `locator` is the control itself.
const isOnTop = (locator) =>
  locator.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return el === hit || el.contains(hit);
  });

for (const width of [1200, 390]) {
  test(`the composer footer bar sits below the textarea, clear of the bots, with tab order and slash menu at ${width}px`, async ({
    page,
    dashboard,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width, height: 800 });
    Object.assign(dashboard.data.claude.tickets, BOT_TICKETS);
    dashboard.data.claude.activeSprint.keys = Object.keys(BOT_TICKETS);
    dashboard.data.claude.chats = [chatEntry(SESSION, 'working', 1000, 'Busy chat')];
    await page.goto(`/#/chat?session=${SESSION}`);
    await chatSay(
      page,
      SESSION,
      'hello',
      hello({
        state: 'working',
        live: true,
        items: [USER],
        commands: [{ name: 'plan', description: 'Draft a plan' }],
      }),
    );
    // 390px: the one zone keeps four of the five bots and stacks the other in a +N pill.
    const bots = page.locator(
      '[data-testid^="bot-bar-bot-"], [data-testid^="bot-bar-poster-"], [data-testid^="bot-bar-more-"]',
    );
    await expect(bots).toHaveCount(width === 390 ? 9 : 10);

    const footerBar = page.locator('.chat-composer-bar');
    const check = async (control) => {
      const box = await control.boundingBox();
      // A disabled button takes no pointer events, so only an enabled one can be hit.
      const enabled = await control.isEnabled();
      const fieldBox = await composer(page).boundingBox();
      const barBox = await footerBar.boundingBox();
      expect(barBox.y, 'footer bar sits below the textarea').toBeGreaterThanOrEqual(
        fieldBox.y + fieldBox.height - 1,
      );
      expect(overlaps(box, fieldBox), 'control does not overlap the textarea').toBe(false);
      expect(box.x, 'control starts inside footer bar').toBeGreaterThanOrEqual(barBox.x - 1);
      expect(box.x + box.width, 'control ends inside footer bar').toBeLessThanOrEqual(
        barBox.x + barBox.width + 1,
      );
      expect(box.y, 'control top inside footer bar').toBeGreaterThanOrEqual(barBox.y - 1);
      expect(box.y + box.height, 'control bottom inside footer bar').toBeLessThanOrEqual(
        barBox.y + barBox.height + 1,
      );
      if (enabled) expect(await isOnTop(control), 'nothing lies over it').toBe(true);
      for (const bot of await bots.all()) {
        const botBox = await bot.boundingBox();
        expect(overlaps(box, botBox), 'no bot or poster over control').toBe(false);
        expect(overlaps(barBox, botBox), 'no bot or poster over footer bar').toBe(false);
      }
    };

    // Working: Send and Stop sit in the docked footer bar alongside a mid-turn steering indicator.
    await check(page.getByTestId('chat-send'));
    await check(page.getByTestId('chat-stop'));
    await expect(page.getByTestId('chat-disabled-reason')).toContainText(/joins this turn/i);
    await expect(footerBar).toContainText(/steer|mid-turn/i);
    await composer(page).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('chat-stop'), 'Tab from the field reaches Stop').toBeFocused();

    // Idle: slash autocomplete opens above the composer, and Send stays in the footer bar next in tab order.
    await chatSay(page, SESSION, 'state', { state: 'idle', turn: turn() });
    await composer(page).fill('/');
    await expect(page.getByTestId('chat-slash-menu')).toBeVisible();
    await composer(page).press('Escape');
    await expect(page.getByTestId('chat-slash-menu')).toHaveCount(0);

    await composer(page).fill('a long line of words '.repeat(30));
    await check(page.getByTestId('chat-send'));
    await composer(page).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('chat-send'), 'Tab from the field reaches Send').toBeFocused();
    expect(
      await page.evaluate(() => document.scrollingElement.scrollHeight <= innerHeight),
      'the page does not scroll',
    ).toBe(true);
    await expect(composer(page)).toBeInViewport();
  });
}

// A ticket row's Chat link is an icon: no visible text, the same accessible name, "Chat" in the app's
// own tooltip on hover and on focus, and the time, Chat and copy columns line up across rows.
const iconRows = ({ data }) => {
  const attach = { kind: 'attach', command: 'claude attach demo' };
  data.claude.tickets['BOT-1'] = claudeEntry('working', 'running', {
    phase: 'implement-plan',
    goTo: { investigate: null, implement: attach, groom: null },
  });
  data.claude.tickets['BOT-2'] = claudeEntry('none', null, {
    review: { state: 'done', reason: 'finished' },
  });
  data.claude.activeSprint.keys = ['BOT-1', 'BOT-2'];
  data.claude.sessionIds = { 'BOT-1': { implement: SESSION } };
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  data.claude.lastActive = { 'BOT-1': { implement: ago(2) }, 'BOT-2': { review: ago(90) } };
  data.claude.chats = [chatEntry(OTHER, 'done', hour, 'Plan the release notes')];
};

test('a ticket row Chat link is an icon with a tooltip, and the row columns line up', async ({
  page,
  dashboard,
}) => {
  iconRows(dashboard);
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  const link = page.getByTestId('sessions-chat-BOT-1:implement');
  await expect(link).toHaveAttribute('href', `#/chat?session=${SESSION}`);
  expect((await link.innerText()).trim(), 'no visible text').toBe('');
  await expect(link.locator('svg[aria-hidden="true"]')).toHaveCount(1);
  await expect(link.locator('title')).toHaveCount(0);
  await expect(link).not.toHaveAttribute('title', /.+/);
  await expect(
    page.getByRole('link', { name: 'Chat with BOT-1 Implement plan session' }),
  ).toHaveCount(1);
  await expect(link).toHaveAccessibleName('Chat with BOT-1 Implement plan session');

  // The tooltip says "Chat" on hover and on keyboard focus.
  await link.hover();
  await expect(page.getByRole('tooltip')).toHaveText('Chat');
  await page.getByTestId('sessions-search').hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.getByTestId('sessions-open-BOT-1:implement').focus();
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await expect(page.getByRole('tooltip')).toHaveText('Chat');

  // Compact, and no smaller than the copy button beside it.
  const box = await link.boundingBox();
  const copy = await page.getByTestId('sessions-copy-BOT-1:implement').boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(copy.height);
  expect(box.width).toBeLessThan(40);

  // Rows without a Chat link or without a copy button keep the columns: time, Chat, copy.
  const right = async (id) => {
    const b = await page.getByTestId(id).boundingBox();
    return Math.round(b.x + b.width);
  };
  expect(await right('sessions-when-BOT-2:review')).toBe(
    await right('sessions-when-BOT-1:implement'),
  );
  expect(await right(`sessions-copy-${OTHER}:chat`)).toBe(
    await right('sessions-copy-BOT-1:implement'),
  );
  await expect(page.getByTestId('sessions-copy-BOT-2:review')).toHaveCount(0);
  // A chat row has a live Chat icon too (it used to have none), never a placeholder.
  await expect(page.getByTestId(`sessions-chat-${OTHER}:chat`)).toHaveCount(1);
  // The slots are still there, as placeholders: Copy for the review row.
  await expect(page.getByTestId('sessions-copy-off-BOT-2:review')).toBeVisible();
  await expect(page.getByTestId(`sessions-chat-off-${OTHER}:chat`)).toHaveCount(0);

  // Enter follows the link and closes the drawer.
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${SESSION}$`));
  await expect(page.getByTestId('sessions-drawer')).toBeHidden();
});

// A row's copy button is an icon too: no visible text, the same accessible name, its label in the app's
// tooltip on hover and focus, and the outcome (Copied, Copy failed) in the tooltip, the glyph and the name.
test('a row copy button is an icon with a tooltip, and says whether the copy worked', async ({
  page,
  dashboard,
}) => {
  iconRows(dashboard);
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  const copy = page.getByTestId('sessions-copy-BOT-1:implement');
  const name = 'Copy command to continue BOT-1 Implement plan session';
  expect((await copy.innerText()).trim(), 'no visible text').toBe('');
  await expect(copy.locator('svg[aria-hidden="true"]')).toHaveCount(1);
  await expect(copy.locator('title')).toHaveCount(0);
  await expect(copy).not.toHaveAttribute('title', /.+/);
  await expect(copy).toHaveAccessibleName(name);
  await expect(page.getByTestId(`sessions-copy-${OTHER}:chat`)).toHaveAccessibleName(
    'Copy command to continue Plan the release notes Chat session',
  );
  // As compact as the Chat icon beside it.
  const chat = await page.getByTestId('sessions-chat-BOT-1:implement').boundingBox();
  const box = await copy.boundingBox();
  expect(box.width).toBeLessThan(40);
  expect(box.height).toBe(chat.height);

  // The label is a live-session's "Copy attach" or a finished one's "Copy resume", on hover and focus.
  await copy.hover();
  await expect(page.getByRole('tooltip')).toHaveText('Copy attach');
  await page.getByTestId('sessions-search').hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.getByTestId(`sessions-copy-${OTHER}:chat`).hover();
  await expect(page.getByRole('tooltip')).toHaveText('Copy resume');
  await page.getByTestId('sessions-search').hover();
  await page.getByTestId('sessions-chat-BOT-1:implement').focus();
  await page.keyboard.press('Tab');
  await expect(copy).toBeFocused();
  await expect(page.getByRole('tooltip')).toHaveText('Copy attach');

  // A copy puts the command on the clipboard and says Copied, then goes back to its label.
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => window.__dashboardMock.clipboard.writes.at(-1))).toBe(
    'claude attach demo',
  );
  await expect(copy).toHaveAccessibleName('Copied');
  await expect(copy).toHaveAttribute('data-outcome', 'copied');
  await expect(page.getByRole('tooltip')).toHaveText('Copied');
  await expect(copy).toHaveAccessibleName(name);
  await expect(copy).not.toHaveAttribute('data-outcome');
  await expect(page.getByRole('tooltip')).toHaveText('Copy attach');

  // A refused copy says so, instead of staying silent.
  await page.evaluate(() => {
    window.__dashboardMock.clipboard.error = 'denied';
  });
  await page.keyboard.press('Enter');
  await expect(copy).toHaveAccessibleName('Copy failed');
  await expect(copy).toHaveAttribute('data-outcome', 'failed');
  await expect(page.getByRole('tooltip')).toHaveText('Copy failed');
  await expect(copy).toHaveAccessibleName(name);
});

// A working ticket row that has gone quiet (five minutes without a write) has a Stop line, for a session
// the CLI still labels working: two presses (the first asks, the second stops), one stop request, and a
// refusal is worded instead of left silent. A recent working row, a finished one and a chat have none.
test('a quiet working drawer row has a two-press Stop that sends one stop; a refusal is worded', async ({
  page,
  dashboard,
}) => {
  const { data } = dashboard;
  data.claude.tickets['BOT-1'] = claudeEntry('working', 'running', { phase: 'implement-plan' });
  data.claude.tickets['BOT-2'] = claudeEntry('none', null, {
    review: { state: 'done', reason: 'finished' },
  });
  data.claude.tickets['BOT-3'] = claudeEntry('working', 'running', { phase: 'implement-plan' });
  data.claude.activeSprint.keys = ['BOT-1', 'BOT-2', 'BOT-3'];
  data.claude.sessionIds = {
    'BOT-1': { implement: SESSION },
    'BOT-2': { review: OTHER },
    'BOT-3': { implement: '5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a' },
  };
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  data.claude.lastActive = {
    'BOT-1': { implement: ago(14) },
    'BOT-2': { review: ago(90) },
    'BOT-3': { implement: ago(1) },
  };
  data.claude.chats = [
    { ...chatEntry(CHAT_SESSION_ID, 'working', 1000, 'Busy chat'), lastActiveAt: ago(30) },
  ];
  await page.goto('/#/services');
  await page.getByTestId('sessions-tab').click();
  await page.mouse.move(0, 0);

  for (const key of ['BOT-2:review', 'BOT-3:implement', `${CHAT_SESSION_ID}:chat`])
    await expect(page.getByTestId(`sessions-stop-${key}`)).toHaveCount(0);

  const stop = page.getByTestId('sessions-stop-BOT-1:implement');
  await expect(stop).toHaveAccessibleName('Stop session: BOT-1 Implement plan session');
  await expect(stop).toHaveText('Stop session');
  await stop.click();
  await expect(stop).toHaveText('Press again to stop');
  await expect(stop).toHaveAttribute('data-step', 'confirm');
  expect(callsTo(dashboard, '/api/claude/stop'), 'one press stops nothing').toHaveLength(0);

  await stop.click();
  await expect.poll(() => callsTo(dashboard, '/api/claude/stop')).toHaveLength(1);
  expect(callsTo(dashboard, '/api/claude/stop')[0].body).toEqual({ session: SESSION });
  await expect(stop).toHaveText('Stopped');
  await expect(stop).toHaveAttribute('aria-disabled', 'true');

  // A refused stop says why in words, and the button is ready to try again.
  await page.route('**/api/claude/stop', (route) =>
    route.fulfill({
      status: 409,
      json: { code: 'CLAUDE_REFUSED', error: 'CLAUDE REFUSED', errors: ['session_running'] },
    }),
  );
  await page.reload();
  await page.getByTestId('sessions-tab').click();
  await page.mouse.move(0, 0);
  await stop.click();
  await stop.click();
  await expect(page.getByTestId('sessions-stop-BOT-1:implement-note')).toHaveText(
    'It is mid-turn, so it was not stopped.',
  );
  await expect(stop).toHaveText('Stop session');
});

// Every row always has both icon slots, Chat and Copy: live when the action exists, otherwise a dimmed,
// focusable, aria-disabled placeholder that says why in the app's tooltip and in its name.
for (const width of [1200, 390]) {
  test(`every drawer row has both icon slots, live or a placeholder with a reason, at ${width}px`, async ({
    page,
    dashboard,
  }) => {
    const { data } = dashboard;
    const attach = { kind: 'attach', command: 'claude attach demo' };
    data.claude.tickets['BOT-1'] = claudeEntry('working', 'running', {
      phase: 'implement-plan',
      goTo: { investigate: null, implement: attach, groom: null },
    });
    // A review row with a session and no resume command, an implement row with neither, and a review
    // row with a resume command but no session: every phase can have a command.
    const resume = { kind: 'resume', command: 'cd ~/pathwise && claude --resume demo' };
    data.claude.tickets['BOT-2'] = claudeEntry('none', null, {
      review: { state: 'done', reason: 'finished' },
    });
    data.claude.tickets['BOT-3'] = claudeEntry('done', 'implemented', { phase: 'implement-plan' });
    data.claude.tickets['BOT-4'] = claudeEntry('none', null, {
      review: { state: 'done', reason: 'finished' },
      goTo: { investigate: null, implement: null, groom: null, review: resume },
    });
    data.claude.activeSprint.keys = ['BOT-1', 'BOT-2', 'BOT-3', 'BOT-4'];
    data.claude.sessionIds = { 'BOT-1': { implement: SESSION }, 'BOT-2': { review: OTHER } };
    const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
    data.claude.lastActive = {
      'BOT-1': { implement: ago(2) },
      'BOT-2': { review: ago(90) },
      'BOT-3': { implement: ago(200) },
      'BOT-4': { review: ago(300) },
    };
    const working = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
    data.claude.chats = [
      chatEntry(working, 'working', 1000, 'Busy chat'),
      chatEntry(CHAT_SESSION_ID, 'done', hour, 'Plan the release notes'),
    ];
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/#/services');
    await page.getByTestId('sessions-tab').click();
    // The click leaves the mouse where the tab was, which is over a row once the drawer opens.
    await page.mouse.move(0, 0);
    const tip = page.getByRole('tooltip');
    const chatOff = (key) => page.getByTestId(`sessions-chat-off-${key}`);
    const copyOff = (key) => page.getByTestId(`sessions-copy-off-${key}`);

    // Live icons are as before, and the rows that lack the action have a placeholder instead.
    await expect(page.getByTestId('sessions-chat-BOT-1:implement')).toHaveAttribute('href');
    await expect(page.getByTestId('sessions-copy-BOT-1:implement')).toBeVisible();
    await expect(chatOff('BOT-1:implement')).toHaveCount(0);
    await expect(copyOff('BOT-1:implement')).toHaveCount(0);
    await expect(page.getByTestId('sessions-chat-BOT-2:review')).toHaveAttribute(
      'href',
      `#/chat?session=${OTHER}`,
    );
    await expect(page.getByTestId('sessions-chat-off-BOT-2:review')).toHaveCount(0);
    await expect(page.getByTestId('sessions-copy-BOT-2:review')).toHaveCount(0);
    // A review row with a command has a live Copy, as every other phase does.
    await expect(page.getByTestId('sessions-copy-BOT-4:review')).toBeVisible();
    await expect(page.getByTestId('sessions-copy-off-BOT-4:review')).toHaveCount(0);
    await expect(page.getByTestId('sessions-chat-BOT-3:implement')).toHaveCount(0);
    await expect(page.getByTestId('sessions-copy-BOT-3:implement')).toHaveCount(0);
    // Chat rows have a live Chat icon (a session id is always known) and keep Copy.
    await expect(page.getByTestId(`sessions-chat-off-${working}:chat`)).toHaveCount(0);
    await expect(page.getByTestId(`sessions-chat-${working}:chat`)).toBeVisible();
    await expect(page.getByTestId(`sessions-copy-${CHAT_SESSION_ID}:chat`)).toBeVisible();

    const cases = [
      [
        chatOff('BOT-3:implement'),
        'Chat with BOT-3 Implement plan session',
        'No session to chat with',
      ],
      [
        copyOff('BOT-3:implement'),
        'Copy command to continue BOT-3 Implement plan session',
        'No resume command available',
      ],
      [
        copyOff('BOT-2:review'),
        'Copy command to continue BOT-2 Code review session',
        'No resume command available',
      ],
      [chatOff('BOT-4:review'), 'Chat with BOT-4 Code review session', 'No session to chat with'],
      [
        copyOff(`${working}:chat`),
        'Copy command to continue Busy chat Chat session',
        'Working: no resume command yet',
      ],
    ];
    const hash = await page.evaluate(() => location.hash);
    for (const [slot, name, reason] of cases) {
      await expect(slot).toHaveAccessibleName(`${name}, unavailable: ${reason}`);
      await expect(slot).toHaveAttribute('aria-disabled', 'true');
      await expect(slot).toHaveAttribute('tabindex', '0');
      expect(await slot.evaluate((el) => el.tagName), 'not a link or a button element').toBe(
        'SPAN',
      );
      expect(((await slot.innerText()) ?? '').trim(), 'no visible text').toBe('');
      await expect(slot.locator('svg[aria-hidden="true"]')).toHaveCount(1);
      await expect(slot).not.toHaveAttribute('title', /.+/);
      await expect(slot.locator('a, button')).toHaveCount(0);
      // The reason shows on hover and on keyboard focus.
      await slot.hover();
      await expect(tip).toHaveText(reason);
      await page.getByTestId('sessions-search').hover();
      await expect(tip).toHaveCount(0);
      // A key press first, so the focus counts as the keyboard's and the tooltip follows it.
      await page.keyboard.press('Shift');
      await slot.focus();
      await expect(slot).toBeFocused();
      await expect(tip).toHaveText(reason);
      // Nothing happens on click, Enter or Space.
      await slot.click({ force: true });
      await page.keyboard.press('Enter');
      await page.keyboard.press('Space');
      await expect(slot).toBeVisible();
      await slot.blur();
      await expect(tip).toHaveCount(0);
    }
    expect(await page.evaluate(() => location.hash), 'nothing navigated').toBe(hash);
    expect(await page.evaluate(() => window.__dashboardMock.clipboard.writes)).toEqual([]);
    await expect(page.getByTestId('sessions-drawer')).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(0);

    // Tab order: the row's Open button, then its Chat slot, then its Copy slot.
    await page.getByTestId('sessions-open-BOT-3:implement').focus();
    await page.keyboard.press('Tab');
    await expect(chatOff('BOT-3:implement')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(copyOff('BOT-3:implement')).toBeFocused();

    // The three trailing columns sit at the same place in every ticket row, live or not.
    const slot = (key, kind) =>
      page.locator(
        `[data-testid="sessions-${kind}-${key}"], [data-testid="sessions-${kind}-off-${key}"]`,
      );
    const left = async (locator) => Math.round((await locator.boundingBox()).x);
    for (const kind of ['chat', 'copy']) {
      const xs = [];
      for (const key of ['BOT-1:implement', 'BOT-2:review', 'BOT-3:implement', 'BOT-4:review'])
        xs.push(await left(slot(key, kind)));
      expect(new Set(xs).size, `${kind} slots share a column: ${xs}`).toBe(1);
    }
    const copies = [];
    for (const key of ['BOT-1:implement', `${working}:chat`, `${CHAT_SESSION_ID}:chat`])
      copies.push(await left(slot(key, 'copy')));
    expect(new Set(copies).size, `copy slots of chat rows share it too: ${copies}`).toBe(1);
    const times = [];
    for (const key of ['BOT-1:implement', 'BOT-2:review', 'BOT-3:implement', 'BOT-4:review']) {
      const box = await page.getByTestId(`sessions-when-${key}`).boundingBox();
      times.push(Math.round(box.x + box.width));
    }
    expect(new Set(times), 'times end in one column').toHaveProperty('size', 1);
  });
}

// A row names its phase with an icon and a tooltip (the words are the row button's name and still what
// the search matches), and a standalone chat's row has a live Chat icon like every other row.
const PHASE_ROWS = [
  ['BOT-1:investigate', 'Investigate and plan', 'BOT-1'],
  ['BOT-2:implement', 'Implement plan', 'BOT-2'],
  ['BOT-3:review', 'Code review', 'BOT-3'],
  ['BOT-4:groom', 'Groom ticket', 'BOT-4'],
  ['BOT-5:e2e', 'E2E check', 'BOT-5'],
];
const LONG_TITLE =
  'A very long conversation title that goes on and on well past the width of the drawer row';
for (const width of [1200, 390]) {
  test(`drawer rows show the phase as an icon with a tooltip, and a chat row has a live Chat icon, at ${width}px`, async ({
    page,
    dashboard,
  }) => {
    const { data } = dashboard;
    const resume = { kind: 'resume', command: 'claude --resume demo' };
    data.claude.tickets['BOT-1'] = claudeEntry('working', 'running');
    data.claude.tickets['BOT-2'] = claudeEntry('done', 'implemented', { phase: 'implement-plan' });
    data.claude.tickets['BOT-3'] = claudeEntry('none', null, {
      review: { state: 'done', reason: 'finished' },
    });
    data.claude.tickets['BOT-4'] = claudeEntry('none', null, {
      groom: { state: 'done', reason: 'finished' },
    });
    data.claude.tickets['BOT-5'] = claudeEntry('none', null, {
      e2e: { state: 'done', reason: 'finished' },
    });
    data.claude.activeSprint.keys = PHASE_ROWS.map(([, , key]) => key);
    data.claude.sessionIds = { 'BOT-2': { implement: SESSION } };
    const chatId = '7a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
    data.claude.chats = [
      { ...chatEntry(chatId, 'done', hour, 'Plan the release notes'), goTo: resume },
      { ...chatEntry(CHAT_SESSION_ID, 'done', 2 * hour, LONG_TITLE), goTo: resume },
    ];
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/#/services');
    await page.getByTestId('sessions-tab').click();
    const tip = page.getByRole('tooltip');

    const glyphs = new Set();
    const iconXs = [];
    const titleXs = [];
    const rowKeys = [...PHASE_ROWS.map(([key]) => key), `${chatId}:chat`];
    for (const key of rowKeys) {
      const words = key.endsWith(':chat')
        ? 'Chat'
        : PHASE_ROWS.find(([rowKey]) => rowKey === key)[1];
      const name = key.endsWith(':chat') ? 'Plan the release notes' : key.split(':')[0];
      const row = page.getByTestId(`sessions-row-${key}`);
      const icon = page.getByTestId(`sessions-phase-${key}`);
      // An icon, not the phase words; the row button's name still carries them.
      await expect(row.locator('.sessions-row-detail')).not.toContainText(words);
      await expect(row.locator('.sessions-row-detail')).toContainText(/done|working/);
      // The icon leads the row: right after the state mark, before the key or title, in one column.
      await expect(row.locator('.sessions-row-detail svg')).toHaveCount(0);
      const markBox = await row.locator('.sessions-row-mark').boundingBox();
      const iconBox = await icon.boundingBox();
      const titleBox = await row.locator('.sessions-row-ticket').boundingBox();
      expect(iconBox.x, 'after the state mark').toBeGreaterThanOrEqual(markBox.x + markBox.width);
      expect(iconBox.x - (markBox.x + markBox.width), 'right after it').toBeLessThanOrEqual(12);
      expect(iconBox.x + iconBox.width, 'before the key or title').toBeLessThanOrEqual(titleBox.x);
      iconXs.push(Math.round(iconBox.x));
      titleXs.push(Math.round(titleBox.x));
      if (key.endsWith(':chat'))
        expect(titleBox.width, 'a chat title keeps room').toBeGreaterThanOrEqual(60);
      else
        expect(
          await row
            .locator('.sessions-row-ticket')
            .evaluate((el) => el.scrollWidth <= el.clientWidth),
          'a ticket key is not cut short',
        ).toBe(true);
      await expect(icon.locator('svg[aria-hidden="true"]')).toHaveCount(1);
      await expect(icon).not.toHaveAttribute('title', /.+/);
      await expect(icon.locator('title')).toHaveCount(0);
      glyphs.add(await icon.locator('path').first().getAttribute('d'));
      await expect(page.getByTestId(`sessions-open-${key}`)).toHaveAccessibleName(
        `Open ${name} ${words} session`,
      );
      // No extra tab stop for the icon.
      expect(await icon.evaluate((el) => el.tabIndex)).toBe(-1);
      await icon.hover();
      await expect(tip).toHaveText(words);
      await page.getByTestId('sessions-search').hover();
      await expect(tip).toHaveCount(0);
    }
    expect(glyphs.size, 'one distinct glyph a phase').toBe(6);
    expect(new Set(iconXs).size, `phase icons share one column: ${iconXs}`).toBe(1);
    expect(new Set(titleXs).size, `titles start in one column: ${titleXs}`).toBe(1);

    // The search still matches the phase words that are no longer visible.
    const search = page.getByTestId('sessions-search');
    const rows = page.locator('[data-testid^="sessions-row-"]');
    for (const [word, key] of [
      ['review', 'BOT-3:review'],
      ['implement', 'BOT-2:implement'],
      ['groom', 'BOT-4:groom'],
      ['e2e', 'BOT-5:e2e'],
      ['investigate', 'BOT-1:investigate'],
      ['chat', `${chatId}:chat`],
    ]) {
      await search.fill(word);
      await expect(rows, `search "${word}"`).toHaveCount(word === 'chat' ? 2 : 1);
      await expect(page.getByTestId(`sessions-row-${key}`)).toBeVisible();
    }
    await search.fill('');

    // A chat row has a live Chat icon: same link, name form and tooltip, and it closes the drawer.
    const link = page.getByTestId(`sessions-chat-${chatId}:chat`);
    await expect(link).toHaveAttribute('href', `#/chat?session=${chatId}`);
    await expect(link).toHaveAccessibleName('Chat with Plan the release notes Chat session');
    expect((await link.innerText()).trim()).toBe('');
    await expect(page.getByTestId(`sessions-chat-off-${chatId}:chat`)).toHaveCount(0);
    await link.hover();
    await expect(tip).toHaveText('Chat');
    await page.getByTestId('sessions-search').hover();

    // Columns line up across ticket rows and chat rows, long titles are cut short, nothing overflows.
    const left = async (testId) => Math.round((await page.getByTestId(testId).boundingBox()).x);
    const chatXs = [
      await left(`sessions-chat-${chatId}:chat`),
      await left(`sessions-chat-${CHAT_SESSION_ID}:chat`),
      await left('sessions-chat-BOT-2:implement'),
    ];
    expect(new Set(chatXs).size, `Chat icons share a column: ${chatXs}`).toBe(1);
    const copyXs = [
      await left(`sessions-copy-${chatId}:chat`),
      await left(`sessions-copy-${CHAT_SESSION_ID}:chat`),
      await left('sessions-copy-off-BOT-2:implement'),
    ];
    expect(new Set(copyXs).size, `Copy icons share a column: ${copyXs}`).toBe(1);
    const title = page
      .getByTestId(`sessions-row-${CHAT_SESSION_ID}:chat`)
      .locator('.sessions-row-ticket');
    expect(await title.evaluate((el) => el.scrollWidth > el.clientWidth), 'cut short').toBe(true);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'the page does not overflow',
    ).toBe(true);
    expect(
      await page.getByTestId('sessions-body').evaluate((el) => el.scrollWidth <= el.clientWidth),
      'the list does not overflow',
    ).toBe(true);

    await link.click();
    await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${chatId}$`));
    await expect(page.getByTestId('sessions-drawer')).toBeHidden();
  });
}

// The docked footer bar sits below the textarea so the text column and scrollbar stay unobstructed.
test('the composer keeps the docked footer bar clear of the textarea and scrollbar', async ({
  page,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ items: [USER] }));
  await composer(page).fill('a long line of words '.repeat(60));
  const send = await page.getByTestId('chat-send').boundingBox();
  const bar = await page.locator('.chat-composer-bar').boundingBox();
  const field = await composer(page).boundingBox();
  const room = await composer(page).evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      paddingTop: parseFloat(style.paddingTop),
      paddingLeft: parseFloat(style.paddingLeft),
      textAlign: style.textAlign,
      minHeight: parseFloat(style.minHeight),
      overflows: el.scrollHeight > el.clientHeight,
    };
  });
  expect(room.paddingTop, 'text starts at the top').toBeLessThanOrEqual(16);
  expect(room.paddingLeft, 'text starts at the left').toBeLessThanOrEqual(16);
  expect(['start', 'left']).toContain(room.textAlign);
  expect(room.minHeight, 'textarea keeps a usable minimum height').toBeGreaterThanOrEqual(24);
  expect(room.overflows, 'the draft overflows the box').toBe(true);
  expect(bar.y, 'footer bar sits below the textarea').toBeGreaterThanOrEqual(
    field.y + field.height - 1,
  );
  expect(overlaps(send, field), 'Send never overlaps the textarea or scrollbar').toBe(false);
  expect(send.y, 'Send sits inside the footer bar').toBeGreaterThanOrEqual(bar.y - 1);
  expect(send.y + send.height, 'Send fits inside the footer bar').toBeLessThanOrEqual(
    bar.y + bar.height + 1,
  );
});

// Text starts top left and action controls remain docked in the footer bar across every button combination.
for (const width of [1200, 390]) {
  test(`the composer text starts top left and controls stay in the docked footer bar in every state at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/#/chat?session=${SESSION}`);
    await chatSay(page, SESSION, 'hello', hello({ items: [USER, ANSWER] }));
    const style = await composer(page).evaluate((el) => {
      const css = getComputedStyle(el);
      return {
        top: parseFloat(css.paddingTop),
        left: parseFloat(css.paddingLeft),
        align: css.textAlign,
      };
    });
    expect(style.top, 'text starts at the top').toBeLessThanOrEqual(16);
    expect(style.left, 'text starts at the left').toBeLessThanOrEqual(16);
    expect(['start', 'left']).toContain(style.align);

    const states = [
      { name: 'Send alone', controls: ['chat-send'], enter: async () => {} },
      {
        name: 'Send and Retry',
        controls: ['chat-send', 'chat-retry'],
        enter: async () => {
          await chatSay(page, SESSION, 'state', {
            state: 'idle',
            turn: turn({ outcome: 'failed', error: 'Boom' }),
          });
          await expect(page.getByTestId('chat-retry')).toBeVisible();
        },
      },
      {
        name: 'Send, Retry and Refresh',
        controls: ['chat-send', 'chat-retry', 'chat-refresh'],
        enter: async () => {
          await page.evaluate((id) => {
            const source = window.__dashboardMock.chats.find((it) => it.session === id);
            source.readyState = 2;
            source.dispatchEvent(new Event('error'));
          }, SESSION);
          await expect(page.getByTestId('chat-refresh')).toBeVisible();
        },
      },
    ];
    for (const { name, controls, enter } of states) {
      await enter();
      await composer(page).fill('a long line of words without end '.repeat(12));
      const room = await composer(page).evaluate((el) => {
        const box = el.getBoundingClientRect();
        const bar = document.querySelector('.chat-composer-bar').getBoundingClientRect();
        el.style.height = '1px';
        const small = el.getBoundingClientRect();
        const smallBar = document.querySelector('.chat-composer-bar').getBoundingClientRect();
        el.style.height = '';
        return {
          boxBottom: box.bottom,
          barTop: bar.top,
          smallBottom: small.bottom,
          smallBarTop: smallBar.top,
          column: box.width - parseFloat(getComputedStyle(el).paddingRight) - 12,
        };
      });
      expect(room.barTop, `${name}: footer bar sits below textarea`).toBeGreaterThanOrEqual(
        room.boxBottom - 1,
      );
      expect(
        room.smallBarTop,
        `${name}: footer bar stays below smallest textarea`,
      ).toBeGreaterThanOrEqual(room.smallBottom - 1);
      expect(room.column, `${name}: a text column wide enough to write in`).toBeGreaterThanOrEqual(
        120,
      );
      const barBox = await page.locator('.chat-composer-bar').boundingBox();
      for (const testId of controls) {
        const btnBox = await page.getByTestId(testId).boundingBox();
        expect(btnBox.y, `${name}: ${testId} top inside footer bar`).toBeGreaterThanOrEqual(
          barBox.y - 1,
        );
        expect(
          btnBox.y + btnBox.height,
          `${name}: ${testId} bottom inside footer bar`,
        ).toBeLessThanOrEqual(barBox.y + barBox.height + 1);
      }
    }
  });
}

// Headless Chromium cannot emulate `(hover: none)`, so the touch case verifies base.css enlarges
// `.btn` under that query and that the docked footer bar accommodates those buttons cleanly.
test('the composer footer bar buttons keep the touch button height under hover: none', async ({
  page,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ items: [USER] }));
  const touchButtonHeight = await page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (!(rule instanceof CSSMediaRule) || !rule.conditionText.includes('hover: none'))
          continue;
        for (const inner of rule.cssRules) {
          if (inner.selectorText === '.btn') return inner.style.minHeight;
        }
      }
    }
    return null;
  });
  expect(touchButtonHeight, 'base.css makes buttons taller on touch').toBeTruthy();
  const send = page.getByTestId('chat-send');
  await expect(send).toHaveClass(/\bbtn\b/);
  const sendBox = await send.boundingBox();
  const barBox = await page.locator('.chat-composer-bar').boundingBox();
  expect(barBox.height, 'footer bar fits the button height').toBeGreaterThanOrEqual(sendBox.height);
});

test('session cost: the head shows the last turn cost only while the chat is idle', async ({
  page,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ items: [USER], turn: null }));
  await expect(page.getByTestId('chat-state')).toHaveText('Idle');
  await expect(page.getByTestId('chat-cost')).toHaveCount(0);

  await chatSay(page, SESSION, 'state', { state: 'working' });
  await chatSay(page, SESSION, 'state', { state: 'idle', turn: turn({ costUsd: 0.4213 }) });
  await expect(page.getByTestId('chat-cost')).toHaveText('Session cost so far $0.42');

  await chatSay(page, SESSION, 'state', { state: 'working' });
  await expect(page.getByTestId('chat-cost')).toHaveCount(0);
});

test('chat usage: the head shows the session token tally, asked for per idle view and never polled', async ({
  page,
  dashboard,
}) => {
  dashboard.data.claude.usage.sessions[SESSION] = {
    tokens: { input: 900, output: 200, cacheRead: 100_000, cacheCreation: 1_100_000 },
    models: { 'claude-sonnet-5-5': 3 },
    messages: 3,
    complete: false,
  };
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ items: [USER] }));
  await expect(page.getByTestId('chat-usage')).toHaveText('at least 1.2M tokens');
  expect(dashboard.data.claude.usage.asks).toEqual([[SESSION]]);

  await chatSay(page, SESSION, 'state', { state: 'working' });
  await chatSay(page, SESSION, 'state', { state: 'idle', turn: turn() });
  await expect.poll(() => dashboard.data.claude.usage.asks).toHaveLength(2);
});

test('chat supports selecting non-default ACP agent for new chats, badges, and opaque ACP session IDs in URL', async ({
  page,
  dashboard,
}) => {
  const opaque = 'ses_opencode_99aabb';
  dashboard.data.claude.chats.push({
    ...chatEntry(opaque, 'done', hour, 'OpenCode chat'),
    acp: { agent: 'opencode', label: 'OpenCode', command: 'opencode acp' },
  });
  await page.goto('/#/chat');
  const select = page.getByTestId('chat-acp-agent');
  const command = page.getByTestId('chat-acp-command');
  await expect(select).toHaveValue('claude');
  await expect(command).toHaveValue('claude-agent-acp');

  await select.selectOption('codex');
  await expect(command).toHaveValue('codex-acp');

  await composer(page).fill('Use Codex ACP');
  await composer(page).press('Enter');

  await expect(page).toHaveURL(new RegExp(`#/chat\\?session=${CHAT_SESSION_ID}$`));
  expect(callsTo(dashboard, '/api/claude/chat/send').map((call) => call.body)).toEqual([
    { message: 'Use Codex ACP', agent: 'codex', command: 'codex-acp' },
  ]);
  await expect(page.getByTestId('chat-acp-badge')).toHaveText('Codex');

  // Opaque non-UUID ACP session ID (e.g. OpenCode ses_...) stays on that session without resetting to New chat.
  await page.goto(`/#/chat?session=${opaque}`);
  await expect(page.getByTestId('chat-acp-agent')).toHaveCount(0);
  await expect(page.getByTestId('chat-acp-badge')).toHaveText('OpenCode');
  await chatSay(
    page,
    opaque,
    'hello',
    hello({
      session: opaque,
      title: 'OpenCode chat',
      items: [USER, ANSWER],
      acp: { agent: 'opencode', label: 'OpenCode', command: 'opencode acp' },
    }),
  );
  await expect(page.getByTestId('chat-title')).toHaveText('OpenCode chat');
  await expect(page.getByTestId('chat-message-a1')).toContainText(ANSWER.text);
});

test('interactive permission prompts render pending requests, submit decisions, and clear on resolution or 409', async ({
  page,
  dashboard,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  const perm1 = {
    requestId: 'perm-1',
    status: 'pending',
    toolCall: {
      toolCallId: 'toolu_p1',
      name: 'Bash',
      title: 'Run unit tests',
      kind: 'execute',
      input: '{\n  "command": "npm test"\n}',
      truncated: false,
      locations: [{ path: 'package.json' }],
    },
    options: [
      { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' },
    ],
    createdAt: '2026-12-07T00:00:00.000Z',
  };
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({
      state: 'working',
      live: true,
      items: [USER],
      pendingPermissions: [perm1],
    }),
  );

  const card1 = page.getByTestId('chat-permission-perm-1');
  await expect(card1).toBeVisible();
  await expect(card1).toContainText('Run unit tests');
  await expect(card1).toContainText('Bash');
  await expect(card1).toContainText('execute');
  await expect(card1).toContainText('package.json');
  await expect(card1).toContainText('npm test');
  await expect(page.getByTestId('chat-disabled-reason')).toHaveText(
    'Waiting for your permission decision…',
  );

  // Concurrent permission prompt arrives live over SSE.
  const perm2 = {
    requestId: 'perm-2',
    status: 'pending',
    toolCall: {
      toolCallId: 'toolu_p2',
      name: 'Write',
      title: 'Write config',
      kind: 'edit',
      input: '{}',
      truncated: false,
      locations: [],
    },
    options: [{ optionId: 'allow-2', kind: 'allow_once', name: 'Allow once' }],
    createdAt: '2026-12-07T00:00:01.000Z',
  };
  await chatSay(page, SESSION, 'permission', perm2);
  await expect(page.getByTestId('chat-permission-perm-2')).toBeVisible();

  // Submit decision for perm-1 and verify request payload + SSE resolution clears it.
  await page.getByTestId('chat-permission-perm-1-option-allow-1').click();
  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/permission')).toHaveLength(1);
  expect(callsTo(dashboard, '/api/claude/chat/permission')[0].body).toEqual({
    session: SESSION,
    requestId: 'perm-1',
    optionId: 'allow-1',
  });
  await chatSay(page, SESSION, 'permission', {
    requestId: 'perm-1',
    status: 'resolved',
    optionId: 'allow-1',
  });
  await expect(card1).toHaveCount(0);
  await expect(page.getByTestId('chat-permission-perm-2')).toBeVisible();

  // If the server returns 409 permission_not_found, the stale card clears cleanly.
  dashboard.data.claude.permissionResponse = {
    status: 409,
    json: {
      code: 'CLAUDE_REFUSED',
      error: 'Permission not found',
      errors: ['permission_not_found'],
    },
  };
  await page.getByTestId('chat-permission-perm-2-cancel').click();
  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/permission')).toHaveLength(2);
  expect(callsTo(dashboard, '/api/claude/chat/permission')[1].body).toEqual({
    session: SESSION,
    requestId: 'perm-2',
    outcome: 'cancelled',
  });
  await expect(page.getByTestId('chat-permission-perm-2')).toHaveCount(0);
  await expect(page.getByTestId('chat-disabled-reason')).toHaveText(
    'Claude is replying. What you send now joins this turn.',
  );

  // Idle turn clears any remaining pending permissions.
  const perm3 = { ...perm2, requestId: 'perm-3' };
  await chatSay(page, SESSION, 'permission', perm3);
  await expect(page.getByTestId('chat-permission-perm-3')).toBeVisible();
  await chatSay(page, SESSION, 'state', { state: 'idle', turn: turn() });
  await expect(page.getByTestId('chat-permission-perm-3')).toHaveCount(0);
});

test('slash-command autocomplete filters, supports keyboard and click selection, and submits arguments cleanly', async ({
  page,
  dashboard,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({
      items: [USER],
      commands: [
        { name: 'plan', description: 'Draft a plan' },
        { name: 'review', description: 'Review changes', inputHint: '<target>' },
      ],
    }),
  );

  // Commands update event replaces the list.
  await chatSay(page, SESSION, 'commands', {
    commands: [
      { name: 'commit', description: 'Create a commit' },
      { name: 'review', description: 'Review changes', inputHint: '<target>' },
      { name: 'test-review', description: 'Review test coverage' },
    ],
  });

  await composer(page).focus();
  await composer(page).fill('/');
  const menu = page.getByTestId('chat-slash-menu');
  await expect(menu).toBeVisible();
  await expect(composer(page)).toHaveAttribute('aria-autocomplete', 'list');
  await expect(composer(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('chat-slash-option-review')).toContainText('<target>');

  // Filtering & keyboard navigation: /rev -> matches review (startsWith) then test-review (includes).
  await composer(page).fill('/rev');
  await expect(menu.getByRole('option')).toHaveCount(2);
  await expect(page.getByTestId('chat-slash-option-review')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await composer(page).press('ArrowDown');
  await expect(page.getByTestId('chat-slash-option-test-review')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await composer(page).press('ArrowUp');
  await expect(page.getByTestId('chat-slash-option-review')).toHaveAttribute(
    'aria-selected',
    'true',
  );

  // Escape dismisses without losing focus or clearing input; typing again re-opens.
  await composer(page).press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(composer(page)).not.toHaveAttribute('aria-expanded');
  await composer(page).press('Backspace');
  await expect(menu).toBeVisible();

  // Click selection fills `/review `, closes menu, keeps focus, and allows typing arguments + Enter submit.
  await page.getByTestId('chat-slash-option-review').click();
  await expect(menu).toHaveCount(0);
  await expect(composer(page)).toHaveValue('/review ');
  await expect(composer(page)).toBeFocused();
  await composer(page).pressSequentially('TAP-42');
  await composer(page).press('Enter');

  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/send')).toHaveLength(1);
  expect(callsTo(dashboard, '/api/claude/chat/send')[0].body).toEqual({
    message: '/review TAP-42',
    session: SESSION,
  });

  // Keyboard Tab/Enter selection works too, and 390px viewport keeps composer clear of the bot bar.
  await page.setViewportSize({ width: 390, height: 800 });
  await composer(page).fill('/com');
  await expect(menu).toBeVisible();
  await composer(page).press('Tab');
  await expect(composer(page)).toHaveValue('/commit ');
  await expect(menu).toHaveCount(0);
  await composer(page).press('Enter');
  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/send')).toHaveLength(2);
  expect(callsTo(dashboard, '/api/claude/chat/send')[1].body).toEqual({
    message: '/commit',
    session: SESSION,
  });
});

test('inline collapsible subagent tree renders nested live items, toggles collapse state, and restores on reload', async ({
  page,
}) => {
  const parentTool = {
    id: 'toolu_agent_1',
    kind: 'tool',
    name: 'Agent',
    title: 'Explore codebase',
    input: '{"prompt":"Find auth middleware"}',
    result: null,
    truncated: false,
  };
  const childTool = {
    id: 'toolu_read_1',
    kind: 'tool',
    name: 'Read',
    input: '{"file_path":"src/auth.js"}',
    result: { text: 'export function verify() {}', isError: false },
    truncated: false,
    parentId: 'toolu_agent_1',
  };
  const grandchildTool = {
    id: 'toolu_grep_1',
    kind: 'tool',
    name: 'Grep',
    input: '{"pattern":"verify"}',
    result: null,
    truncated: false,
    parentId: 'toolu_read_1',
  };
  const childAssistant = {
    id: 'sub_a1',
    kind: 'assistant',
    text: 'Found `verify()` in `src/auth.js`.',
    parentId: 'toolu_agent_1',
  };

  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({ state: 'working', live: true, items: [USER, parentTool] }),
  );
  await chatSay(page, SESSION, 'item', { item: childTool });
  await chatSay(page, SESSION, 'item', { item: grandchildTool });
  await chatSay(page, SESSION, 'delta', { text: 'Checking callers…', parentId: 'toolu_agent_1' });

  const treeNode = page.getByTestId('chat-tree-node-toolu_agent_1');
  const subTree = page.getByTestId('chat-subagent-tree-toolu_agent_1');
  await expect(treeNode).toBeVisible();
  // Subagent trees start collapsed; opening one shows its steps.
  await expect(subTree).toHaveJSProperty('open', false);
  await subTree.locator('> summary').click();
  await expect(subTree).toHaveJSProperty('open', true);
  const nested = subTree.getByTestId('chat-subagent-tree-toolu_read_1');
  await expect(nested).toBeVisible();
  await expect(nested).toHaveJSProperty('open', false);
  await nested.locator('> summary').click();
  await expect(subTree.getByTestId('chat-tool-toolu_grep_1')).toBeVisible();
  await expect(subTree.getByTestId('chat-tail-toolu_agent_1')).toHaveText('Checking callers…');

  // User collapses the subagent tree; subsequent SSE updates preserve collapsed state.
  await subTree.locator('> summary').click();
  await expect(subTree).toHaveJSProperty('open', false);

  await chatSay(page, SESSION, 'item', { item: childAssistant });
  await expect(subTree).toHaveJSProperty('open', false);

  // Expanding again reveals the finalized nested assistant item and removes the subagent tail.
  await subTree.locator('> summary').click();
  await expect(subTree).toHaveJSProperty('open', true);
  await expect(subTree.getByTestId('chat-tail-toolu_agent_1')).toHaveCount(0);
  await expect(subTree.getByTestId('chat-message-sub_a1')).toContainText('src/auth.js');

  // Reloading session history restores the collapsible tree, collapsed by default.
  await page.reload();
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({
      state: 'idle',
      items: [
        USER,
        { ...parentTool, result: { text: 'Done', isError: false } },
        childTool,
        grandchildTool,
        childAssistant,
      ],
    }),
  );
  const reloadedTree = page.getByTestId('chat-subagent-tree-toolu_agent_1');
  await expect(reloadedTree).toHaveJSProperty('open', false);
  await reloadedTree.locator('> summary').click();
  const reloadedDone = reloadedTree.getByTestId('chat-subagent-done-toolu_agent_1');
  await expect(reloadedDone).toHaveJSProperty('open', false);
  await reloadedDone.locator('> summary').click();
  await expect(reloadedTree.getByTestId('chat-message-sub_a1')).toBeVisible();
  await expect(reloadedTree.getByTestId('chat-message-sub_a1')).toContainText('src/auth.js');
});

test('three-pane workbench renders turn-grouped stream and collapsible right inspector across viewports', async ({
  page,
  dashboard,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  dashboard.data.claude.chats = [chatEntry(SESSION, 'done', hour, 'Workbench session')];
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({
      title: 'Workbench session',
      items: [
        USER,
        {
          id: 'toolu_wb_1',
          kind: 'tool',
          name: 'Read',
          input: '{"file_path":"package.json"}',
          result: { text: 'ok', isError: false },
          truncated: false,
        },
        ANSWER,
        { id: 'u2', kind: 'user', text: 'Verify the lint script too' },
        { id: 'a2', kind: 'assistant', text: 'Lint runs via `npm run check`.' },
      ],
    }),
  );

  const rail = page.getByTestId('chat-list');
  const main = page.getByTestId('chat-main');
  const inspector = page.getByTestId('chat-inspector');
  await expect(rail).toBeVisible();
  await expect(main).toBeVisible();
  await expect(inspector).toBeVisible();

  const railBox = await rail.boundingBox();
  const mainBox = await main.boundingBox();
  const inspectorBox = await inspector.boundingBox();
  expect(railBox.x, 'sessions rail is left of main stream').toBeLessThan(mainBox.x);
  expect(mainBox.x, 'main stream is left of inspector').toBeLessThan(inspectorBox.x);

  const turns = page.locator('[data-testid^="chat-turn-"]');
  await expect(turns).toHaveCount(2);
  await expect(turns.nth(0)).toContainText(USER.text);
  await expect(turns.nth(0)).toContainText(ANSWER.text);
  await expect(turns.nth(1)).toContainText('Verify the lint script too');
  await expect(turns.nth(1)).toContainText('npm run check');

  const toggle = page.getByTestId('chat-inspector-toggle');
  await toggle.click();
  await expect(inspector).toBeHidden();
  await toggle.click();
  await expect(inspector).toBeVisible();

  await page.setViewportSize({ width: 390, height: 800 });
  await expect(inspector).toBeHidden();
  await expect(rail).toBeVisible();
  await expect(main).toBeVisible();
  expect(
    await page.evaluate(() => document.scrollingElement.scrollHeight <= innerHeight),
    'narrow viewport has zero vertical page overflow',
  ).toBe(true);
});

test('tool metadata and inspector surface kind, duration, locations, I/O drill-down, and unified subagent branch', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const metaTool = {
    id: 'toolu_meta_1',
    kind: 'tool',
    name: 'Edit auth middleware',
    toolName: 'Edit',
    toolKind: 'edit',
    locations: [{ path: 'src/auth.js', line: 42 }],
    input: '{"file_path":"src/auth.js","old_string":"legacy","new_string":"strict"}',
    result: { text: 'Updated src/auth.js:42 successfully', isError: false },
    truncated: false,
    startedAt: '2026-12-08T10:00:00.000Z',
    endedAt: '2026-12-08T10:00:03.200Z',
  };
  const agentTool = {
    id: 'toolu_agent_meta',
    kind: 'tool',
    name: 'Agent',
    title: 'Audit auth callers',
    toolName: 'Agent',
    toolKind: 'other',
    input: '{"prompt":"Find all verify() callers"}',
    result: { text: 'Found 3 callers', isError: false },
    truncated: false,
    startedAt: '2026-12-08T10:00:04.000Z',
    endedAt: '2026-12-08T10:00:09.000Z',
  };
  const childStep = {
    id: 'toolu_child_grep',
    kind: 'tool',
    name: 'Grep',
    toolName: 'Grep',
    toolKind: 'search',
    locations: [{ path: 'src/routes.js', line: 15 }],
    input: '{"pattern":"verify"}',
    result: { text: 'src/routes.js:15', isError: false },
    truncated: false,
    parentId: 'toolu_agent_meta',
  };

  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({ items: [USER, metaTool, agentTool, childStep, ANSWER] }),
  );

  const leafBucket = page.getByTestId('chat-steps-done-toolu_meta_1');
  await expect(leafBucket).toHaveJSProperty('open', false);
  await leafBucket.locator('> summary').click();

  const chip = page.getByTestId('chat-tool-toolu_meta_1');
  await expect(chip).toContainText(/edit/i);
  await expect(chip).toContainText(/3(\.2)?s/);
  await expect(chip).toContainText('src/auth.js');

  await page.getByTestId('chat-tool-inspect-toolu_meta_1').click();
  const inspector = page.getByTestId('chat-inspector');
  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText('Edit auth middleware');
  await expect(inspector).toContainText('src/auth.js');
  await expect(inspector).toContainText('legacy');
  await expect(inspector).toContainText('Updated src/auth.js:42 successfully');

  const treeNode = page.getByTestId('chat-tree-node-toolu_agent_meta');
  await expect(treeNode).toBeVisible();
  const subTree = treeNode.getByTestId('chat-subagent-tree-toolu_agent_meta');
  await expect(subTree).toHaveCount(1);
  await expect(subTree.locator('> summary')).toContainText(/Audit auth callers|Agent/);
  await expect(subTree.locator('> summary')).not.toHaveText(/^Subagent\b/i);
});

test('thoughts and plan render live reasoning, finalized thought blocks, and plan entry statuses', async ({
  page,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ state: 'working', live: true, items: [USER] }));

  await chatSay(page, SESSION, 'plan', {
    entries: [
      { content: 'Inspect auth middleware', status: 'completed', priority: 'high' },
      { content: 'Patch token validation', status: 'in_progress', priority: 'high' },
      { content: 'Run regression tests', status: 'pending', priority: 'medium' },
    ],
  });

  const plan = page.getByTestId('chat-plan');
  await expect(plan).toBeVisible();
  for (const [label, status] of [
    ['Inspect auth middleware', 'completed'],
    ['Patch token validation', 'in_progress'],
    ['Run regression tests', 'pending'],
  ]) {
    const entry = plan.locator('li, [role="listitem"]', { hasText: label });
    await expect(entry).toBeVisible();
    await expect
      .poll(() =>
        entry.evaluate((el, expected) => {
          const attr =
            el.getAttribute('data-status') ||
            el.querySelector('[data-status]')?.getAttribute('data-status');
          if (attr === expected) return true;
          const text = `${el.textContent} ${el.getAttribute('aria-label') ?? ''}`.toLowerCase();
          return text.includes(expected) || text.includes(expected.replace('_', ' '));
        }, status),
      )
      .toBe(true);
  }

  await chatSay(page, SESSION, 'thought', { text: 'Checking token expiry ' });
  await chatSay(page, SESSION, 'thought', { text: 'before editing.' });
  await expect(page.getByTestId('chat-thought-tail')).toContainText(
    'Checking token expiry before editing.',
  );

  await chatSay(page, SESSION, 'item', {
    item: {
      id: 'th1',
      kind: 'thought',
      text: 'Checking token expiry before editing.',
    },
  });
  await expect(page.getByTestId('chat-thought-tail')).toHaveCount(0);

  const turnSteps = page.getByTestId(`chat-steps-${USER.id}`);
  await expect(turnSteps).toHaveJSProperty('open', false);
  await turnSteps.locator('> summary').click();

  const finalized = page.getByTestId('chat-thought-th1');
  await expect(finalized).toBeVisible();
  if (await finalized.evaluate((el) => el.tagName === 'DETAILS')) {
    await finalized.locator('summary').click();
  }
  await expect(finalized).toContainText('Checking token expiry before editing.');

  await chatSay(page, SESSION, 'state', { state: 'idle', turn: turn() });
  await expect(plan).toBeVisible();
  await expect(finalized).toBeVisible();
});

test('sessions rail groups Active, Tickets, and Standalone chats, flags pending permissions, and filters by query', async ({
  page,
  dashboard,
}) => {
  const workingId = '11111111-2222-4333-8444-555555555555';
  const pendingId = '22222222-3333-4444-8555-666666666666';
  const ticketId = '33333333-4444-4555-8666-777777777777';
  const standaloneId = '44444444-5555-4666-8777-888888888888';

  dashboard.data.claude.tickets['BOT-9'] = claudeEntry('done', 'implemented', {
    phase: 'implement-plan',
  });
  dashboard.data.claude.sessionIds = { 'BOT-9': { implement: ticketId } };
  dashboard.data.claude.lastActive = {
    'BOT-9': { implement: new Date(Date.now() - hour).toISOString() },
  };
  dashboard.data.claude.chats = [
    chatEntry(workingId, 'working', 5_000, 'Refactor streaming parser'),
    {
      ...chatEntry(pendingId, 'working', 10_000, 'Deploy staging hotfix'),
      pendingPermissions: 1,
    },
    chatEntry(standaloneId, 'done', 2 * hour, 'Draft release changelog'),
  ];

  await page.goto('/#/chat');
  const rail = page.getByTestId('chat-list');
  await expect(rail).toBeVisible();
  await expect(rail).toContainText(/Active/i);
  await expect(rail).toContainText(/Tickets/i);
  await expect(rail).toContainText(/Standalone/i);

  await expect(page.getByTestId(`chat-list-item-${workingId}`)).toBeVisible();
  await expect(page.getByTestId(`chat-list-item-${pendingId}`)).toBeVisible();
  await expect(page.getByTestId(`chat-list-item-${ticketId}`)).toBeVisible();
  await expect(page.getByTestId(`chat-list-item-${standaloneId}`)).toBeVisible();
  await expect(page.getByTestId(`chat-list-item-${pendingId}`)).toContainText(
    /approval|permission/i,
  );

  const filter = page.getByTestId('chat-session-filter');
  await filter.fill('changelog');
  await expect(page.getByTestId(`chat-list-item-${standaloneId}`)).toBeVisible();
  await expect(page.getByTestId(`chat-list-item-${workingId}`)).toHaveCount(0);
  await expect(page.getByTestId(`chat-list-item-${pendingId}`)).toHaveCount(0);
  await expect(page.getByTestId(`chat-list-item-${ticketId}`)).toHaveCount(0);

  await filter.fill('BOT-9');
  await expect(page.getByTestId(`chat-list-item-${ticketId}`)).toBeVisible();
  await expect(page.getByTestId(`chat-list-item-${standaloneId}`)).toHaveCount(0);
});

test('turn-note banners carry distinct severity and permission dock displays locations and actions', async ({
  page,
  dashboard,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({
      items: [USER],
      turn: turn({ outcome: 'failed', reason: 'api_error', error: 'Upstream 500' }),
    }),
  );
  const note = page.getByTestId('chat-turn-note');
  await expect(note).toHaveAttribute('data-severity', 'error');
  await expect(note).toContainText('Upstream 500');

  await chatSay(page, SESSION, 'state', {
    state: 'idle',
    turn: turn({ outcome: 'completed', denials: ['Bash'] }),
  });
  await expect(note).toHaveAttribute('data-severity', 'warning');
  await expect(note).toContainText('Bash');

  await chatSay(page, SESSION, 'state', {
    state: 'idle',
    turn: turn({ outcome: 'stopped' }),
  });
  await expect(note).toHaveAttribute('data-severity', 'info');
  await expect(note).toContainText(/stopped/i);

  await chatSay(page, SESSION, 'state', { state: 'working', live: true });
  await chatSay(page, SESSION, 'permission', {
    requestId: 'perm-loc-1',
    status: 'pending',
    toolCall: {
      toolCallId: 'toolu_loc_1',
      name: 'Edit',
      title: 'Update router',
      kind: 'edit',
      input: '{"file_path":"src/router.js"}',
      truncated: false,
      locations: [{ path: 'src/router.js', line: 28 }],
    },
    options: [
      { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' },
    ],
    createdAt: '2026-12-08T10:00:00.000Z',
  });

  const dock = page.getByTestId('chat-permissions');
  const card = page.getByTestId('chat-permission-perm-loc-1');
  await expect(dock).toBeVisible();
  await expect(card).toContainText('Update router');
  await expect(card).toContainText('Edit');
  await expect(card).toContainText('edit');
  await expect(card).toContainText('src/router.js');

  await page.getByTestId('chat-permission-perm-loc-1-option-allow-once').click();
  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/permission')).toHaveLength(1);
  expect(callsTo(dashboard, '/api/claude/chat/permission')[0].body).toEqual({
    session: SESSION,
    requestId: 'perm-loc-1',
    optionId: 'allow-once',
  });

  await chatSay(page, SESSION, 'permission', {
    requestId: 'perm-loc-2',
    status: 'pending',
    toolCall: {
      toolCallId: 'toolu_loc_2',
      name: 'Bash',
      title: 'Run deploy script',
      kind: 'execute',
      input: '{"command":"./deploy.sh"}',
      truncated: false,
      locations: [{ path: 'deploy.sh', line: 1 }],
    },
    options: [{ optionId: 'allow-2', kind: 'allow_once', name: 'Allow once' }],
    createdAt: '2026-12-08T10:00:01.000Z',
  });
  await page.getByTestId('chat-permission-perm-loc-2-cancel').click();
  await expect.poll(() => callsTo(dashboard, '/api/claude/chat/permission')).toHaveLength(2);
  expect(callsTo(dashboard, '/api/claude/chat/permission')[1].body).toEqual({
    session: SESSION,
    requestId: 'perm-loc-2',
    outcome: 'cancelled',
  });
});

test('sessions rail displays running status and live elapsed duration for a running session', async ({
  page,
  dashboard,
}) => {
  const runningId = '55555555-6666-4777-8888-999999999999';
  const doneId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  const runningSince = new Date(Date.now() - 65_000).toISOString();

  dashboard.data.claude.chats = [
    {
      ...chatEntry(runningId, 'working', 65_000, 'Long running migration'),
      runningSince,
    },
    chatEntry(doneId, 'done', 5 * 60_000, 'Finished task'),
  ];

  await page.goto('/#/chat');
  const runningItem = page.getByTestId(`chat-list-item-${runningId}`);
  await expect(runningItem).toBeVisible();
  await expect(runningItem.getByTestId('chat-session-running')).toContainText(/running/i);

  const elapsed = runningItem.getByTestId('chat-session-elapsed');
  await expect(elapsed).toBeVisible();
  await expect(elapsed).toHaveText(/^1m \d+s$/);
  const initialElapsed = await elapsed.textContent();
  await expect.poll(async () => elapsed.textContent(), { timeout: 3000 }).not.toBe(initialElapsed);

  const doneItem = page.getByTestId(`chat-list-item-${doneId}`);
  await expect(doneItem).toBeVisible();
  await expect(doneItem.getByTestId('chat-session-running')).toHaveCount(0);
  await expect(doneItem.getByTestId('chat-session-elapsed')).toHaveCount(0);
});

test('workbench header connection health transitions from healthy to degraded and offline', async ({
  page,
  context,
}) => {
  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(page, SESSION, 'hello', hello({ items: [USER, ANSWER] }));

  const health = page.getByTestId('chat-connection-health');
  await expect(health).toHaveAttribute('data-health', 'healthy');
  await expect(health).toContainText(/connected/i);

  await chatSay(page, SESSION, 'error');
  await expect(health).toHaveAttribute('data-health', 'degraded');
  await expect(health).toContainText(/reconnecting/i);

  await chatSay(page, SESSION, 'hello', hello({ items: [USER, ANSWER] }));
  await expect(health).toHaveAttribute('data-health', 'healthy');
  await expect(health).toContainText(/connected/i);

  await context.setOffline(true);
  try {
    await expect(health).toHaveAttribute('data-health', 'offline');
    await expect(health).toContainText(/offline/i);
    await expect(page.getByTestId('chat-connection-banner')).toBeVisible();
  } finally {
    await context.setOffline(false);
  }

  await expect(health).toHaveAttribute('data-health', 'healthy');
  await expect(health).toContainText(/connected/i);
});

test('background subagent stays running with live elapsed duration while a child tool is still running', async ({
  page,
}) => {
  const parseDurationSeconds = (text) => {
    const trimmed = String(text ?? '').trim();
    const minSec = trimmed.match(/^(\d+)m\s+(\d+)s$/);
    if (minSec) return Number(minSec[1]) * 60 + Number(minSec[2]);
    const secOnly = trimmed.match(/^(\d+)s$/);
    if (secOnly) return Number(secOnly[1]);
    return NaN;
  };

  const now = Date.now();
  const parentTool = {
    id: 'toolu_bg_agent_1',
    kind: 'tool',
    name: 'Agent',
    title: 'Run background audit',
    toolName: 'Agent',
    input: '{"prompt":"Audit background jobs","run_in_background":true}',
    result: { text: 'Async agent launched successfully.', isError: false },
    status: 'done',
    truncated: false,
    startedAt: new Date(now - 30_000).toISOString(),
    endedAt: new Date(now - 23_000).toISOString(),
  };
  const runningChild = {
    id: 'toolu_bg_child_1',
    kind: 'tool',
    name: 'Bash',
    toolName: 'Bash',
    input: '{"command":"npm test"}',
    result: null,
    status: 'running',
    truncated: false,
    startedAt: new Date(now - 22_000).toISOString(),
    parentId: 'toolu_bg_agent_1',
  };

  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({ state: 'working', live: true, items: [USER, parentTool, runningChild] }),
  );

  const treeNode = page.getByTestId('chat-tree-node-toolu_bg_agent_1');
  await expect(treeNode).toBeVisible();
  await expect(page.getByTestId('chat-tool-toolu_bg_agent_1')).toHaveCount(0);

  const subTree = treeNode.getByTestId('chat-subagent-tree-toolu_bg_agent_1');
  await expect(subTree).toHaveAttribute('data-status', 'running');
  const summary = subTree.locator('> summary');
  await expect(summary.locator('[data-status]')).toHaveAttribute('data-status', 'running');
  await expect(summary).not.toContainText(/\bdone\b/i);
  await expect(summary).not.toContainText(/\b7s\b/);

  const elapsed = summary.getByTestId('chat-subagent-elapsed');
  await expect(elapsed).toBeVisible();
  await expect(elapsed).not.toHaveText('7s');
  const elapsedSeconds = parseDurationSeconds(await elapsed.textContent());
  expect(elapsedSeconds, 'subagent elapsed reflects live runtime, not 7s').toBeGreaterThanOrEqual(
    25,
  );
});

test('subagent completed steps stay collapsed after finishing and inspector lists running and finished subagents', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const parentTool = {
    id: 'toolu_agent_done',
    kind: 'tool',
    name: 'Agent',
    title: 'Run backend checks',
    input: '{"prompt":"Verify backend tests and summarize findings"}',
    result: null,
    truncated: false,
  };
  const step1 = {
    id: 'toolu_step_1',
    kind: 'tool',
    name: 'Read',
    input: '{}',
    result: { text: 'ok', isError: false },
    truncated: false,
    parentId: 'toolu_agent_done',
  };
  const step2 = {
    id: 'toolu_step_2',
    kind: 'tool',
    name: 'Grep',
    input: '{}',
    result: { text: 'ok', isError: false },
    truncated: false,
    parentId: 'toolu_agent_done',
  };
  const step3 = {
    id: 'toolu_step_3',
    kind: 'tool',
    name: 'Bash',
    input: '{}',
    result: null,
    truncated: false,
    parentId: 'toolu_agent_done',
  };

  await page.goto(`/#/chat?session=${SESSION}`);
  await chatSay(
    page,
    SESSION,
    'hello',
    hello({ state: 'working', live: true, items: [USER, parentTool, step1, step2, step3] }),
  );

  const inspector = page.getByTestId('chat-inspector');
  await expect(inspector).toBeVisible();
  const runningSection = inspector.getByTestId('chat-inspector-running-subagents');
  await expect(runningSection).toBeVisible();
  await expect(
    runningSection.getByTestId('chat-inspector-subagent-toolu_agent_done'),
  ).toContainText('Run backend checks');
  await expect(
    runningSection.getByTestId('chat-inspector-subagent-toolu_agent_done'),
  ).toContainText('Working');
  await expect(inspector.getByTestId('chat-inspector-subagents')).toHaveCount(0);
  await expect(page.getByTestId('chat-active-subagents-pill')).toHaveText('1 subagent');

  // Clicking the running subagent pill opens the live subagent modal dialog.
  await page.getByTestId('chat-active-subagents-pill').click();
  const subDialog = page.getByTestId('chat-subagent-dialog');
  await expect(subDialog).toBeVisible();
  await expect(subDialog).toContainText('Run backend checks');
  await expect(subDialog).toContainText('2 completed steps');
  await expect(subDialog.getByTestId('chat-subagent-dialog-prompt-toolu_agent_done')).toContainText(
    'Verify backend tests and summarize findings',
  );
  const subDialogBox = await subDialog.boundingBox();
  expect(subDialogBox.height, 'subagent dialog body does not collapse to 0px').toBeGreaterThan(120);
  await subDialog.getByTestId('chat-subagent-dialog-close').click();
  await expect(subDialog).toHaveCount(0);

  const subTree = page.getByTestId('chat-subagent-tree-toolu_agent_done');
  await subTree.locator('> summary').click();
  await expect(subTree).toHaveJSProperty('open', true);

  const doneGroup = subTree.getByTestId('chat-subagent-done-toolu_agent_done');
  await expect(doneGroup).toHaveJSProperty('open', false);
  await expect(doneGroup.locator('> summary')).toHaveText('2 completed steps');
  await expect(subTree.getByTestId('chat-tool-toolu_step_3')).toBeVisible();

  await chatSay(page, SESSION, 'item', {
    item: { ...step3, result: { text: 'passed', isError: false } },
  });
  await chatSay(page, SESSION, 'item', {
    item: { ...parentTool, result: { text: 'Done', isError: false } },
  });
  await chatSay(page, SESSION, 'state', { state: 'idle' });

  await expect(doneGroup).toHaveJSProperty('open', false);
  await expect(doneGroup.locator('> summary')).toHaveText('3 completed steps');
  await expect(subTree.getByTestId('chat-tool-toolu_step_3')).not.toBeVisible();
  await expect(subTree.getByTestId('chat-subagent-reply-toolu_agent_done')).toContainText('Done');

  // Turns with subagents stay open so subagents remain visible inline in chat.
  const turnSteps = page.getByTestId(`chat-steps-${USER.id}`);
  await expect(turnSteps).toHaveJSProperty('open', true);

  await expect(inspector.getByTestId('chat-inspector-running-subagents')).toHaveCount(0);
  await expect(page.getByTestId('chat-active-subagents-pill')).toHaveCount(0);
  const finishedSection = inspector.getByTestId('chat-inspector-subagents');
  await expect(finishedSection).toBeVisible();
  await expect(
    finishedSection.getByTestId('chat-inspector-subagent-toolu_agent_done'),
  ).toContainText('Run backend checks');
  await expect(
    finishedSection.getByTestId('chat-inspector-subagent-toolu_agent_done'),
  ).toContainText('done');

  // Clicking a tool-backed subagent in Inspector opens Subagent details with clickable steps.
  await finishedSection.getByTestId('chat-inspector-subagent-toolu_agent_done').click();
  await expect(inspector).toContainText('Subagent details');
  await expect(inspector.getByTestId('chat-inspector-step-toolu_step_1')).toBeVisible();
  await inspector.getByTestId('chat-inspector-step-toolu_step_1').click();
  await expect(inspector).toContainText('Tool details');

  await doneGroup.locator('> summary').click();
  await expect(doneGroup).toHaveJSProperty('open', true);
  await expect(subTree.getByTestId('chat-tool-toolu_step_1')).toBeVisible();
  await expect(subTree.getByTestId('chat-tool-toolu_step_3')).toBeVisible();
});
