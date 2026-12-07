import { crc32, deflateSync } from 'node:zlib';
import { DEFAULT_DEVTOOLS_URL } from '../ui/devtools-defaults.js';

function releasePr(repo, number, overrides = {}) {
  return {
    repo,
    number,
    title: `Synthetic change ${number}`,
    owner: `pr-owner-${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    state: 'open',
    base: 'ops/development',
    head: `DEMO-${number}/synthetic-change`,
    updatedAt: '2026-10-06T12:00:00Z',
    countsAsMerged: false,
    ...overrides,
  };
}

function mergedReleasePr(repo, number, overrides = {}) {
  return releasePr(repo, number, { state: 'merged', countsAsMerged: true, ...overrides });
}

function releaseTicket(key, summary, mergeState, prs = [], overrides = {}) {
  return {
    key,
    summary,
    status: 'In Progress',
    statusCategory: 'In Progress',
    issueType: 'Story',
    priority: 'Medium',
    assignee: 'Developer One',
    updated: '2026-10-06T12:00:00Z',
    mergeState,
    prsStatus: 'ok',
    prs,
    ...overrides,
  };
}

function releasesData() {
  const mine = [
    releaseTicket('DEMO-476', 'Clarify reimbursement wording', 'no-pr', [], {
      status: 'Blocked',
      statusCategory: 'In Progress',
    }),
    releaseTicket('DEMO-1058', 'Update mileage rate lookup', 'partial', [
      mergedReleasePr('example/web', 535),
      mergedReleasePr('example/api', 2075),
      releasePr('example/worker', 451),
    ]),
    releaseTicket(
      'DEMO-1200',
      'Fix per diem rounding',
      'merged',
      [mergedReleasePr('example/api', 2101)],
      { status: 'Done', statusCategory: 'Done' },
    ),
    releaseTicket(
      'DEMO-1398',
      'Estimator rounding for multi-leg trips with mileage caps and long itineraries',
      'open',
      [
        releasePr('example/api', 2110, {
          head: 'DEMO-1398/estimator-rounding-for-multi-leg-trips-with-mileage-caps',
        }),
        releasePr('example/web', 540),
        releasePr('example/worker', 455),
      ],
    ),
    releaseTicket(
      'DEMO-1700',
      'Hotfix export header',
      'open',
      [
        mergedReleasePr('example/api', 88, {
          base: 'ops/qa',
          head: 'DEMO-1700/hotfix-export-header',
          countsAsMerged: false,
        }),
      ],
      { status: 'Ready for Testing', statusCategory: 'In Progress' },
    ),
    releaseTicket('DEMO-1884', 'Sync approvals feed', 'unavailable', [], {
      prsStatus: 'unavailable',
      prsError: 'timeout',
    }),
  ];
  const colleague = { assignee: 'Colleague Two' };
  const all = [
    ...mine,
    releaseTicket('DEMO-1500', 'Rework approval email', 'open', [releasePr('example/web', 560)], {
      ...colleague,
      status: 'To Do',
      statusCategory: 'To Do',
    }),
    releaseTicket(
      'DEMO-1501',
      'Add audit export',
      'merged',
      [mergedReleasePr('example/api', 2120)],
      { ...colleague, status: 'Done', statusCategory: 'Done' },
    ),
    releaseTicket('DEMO-1502', 'Retire legacy flag', 'no-pr', [], {
      ...colleague,
      status: 'Rejected',
      statusCategory: 'Done',
    }),
  ];
  return {
    defaultVersionId: '18741',
    versions: [
      {
        id: '18741',
        name: 'EZAT | Sprint 19.0 | 10/09/26',
        released: false,
        releaseDate: '2026-10-09',
        family: 'EZAT',
      },
      {
        id: '18790',
        name: 'AS | Sprint 12.0 | 10/16/26',
        released: false,
        releaseDate: '2026-10-16',
        family: 'AS',
      },
      {
        id: '18838',
        name: 'EZAT | Sprint 20.0 | 10/23/26',
        released: false,
        releaseDate: '2026-10-23',
        family: 'EZAT',
      },
      {
        id: '18600',
        name: 'EZAT | Sprint 18.0 | 09/25/26',
        released: true,
        releaseDate: '2026-09-25',
        family: 'EZAT',
      },
      {
        id: '18590',
        name: 'AS | Sprint 11.0 | 09/18/26',
        released: true,
        releaseDate: '2026-09-18',
        family: 'AS',
      },
    ],
    tickets: {
      18741: { mine, all },
      18790: {
        mine: [
          releaseTicket('DEMO-4001', 'Reconcile mileage ledger', 'unavailable', [], {
            prsStatus: 'unavailable',
            prsError: 'instance-mismatch',
          }),
          releaseTicket('DEMO-4002', 'Update payee list', 'unavailable', [], {
            prsStatus: 'unavailable',
            prsError: 'timeout',
          }),
          releaseTicket('DEMO-4003', 'Tune export batch size', 'open', [
            releasePr('example/api', 2300),
          ]),
        ],
        all: [
          releaseTicket('DEMO-4001', 'Reconcile mileage ledger', 'unavailable', [], {
            prsStatus: 'unavailable',
            prsError: 'instance-mismatch',
          }),
          releaseTicket('DEMO-4002', 'Update payee list', 'unavailable', [], {
            prsStatus: 'unavailable',
            prsError: 'timeout',
          }),
          releaseTicket('DEMO-4003', 'Tune export batch size', 'open', [
            releasePr('example/api', 2300),
          ]),
          releaseTicket('DEMO-4004', 'Prune stale drafts', 'no-pr', [], colleague),
        ],
      },
      18838: {
        mine: [
          releaseTicket('DEMO-2001', 'Plan export revamp', 'open', [
            releasePr('example/api', 2200),
          ]),
        ],
        all: [
          releaseTicket('DEMO-2001', 'Plan export revamp', 'open', [
            releasePr('example/api', 2200),
          ]),
          releaseTicket('DEMO-2002', 'Spike storage options', 'no-pr', [], colleague),
        ],
      },
      18600: {
        mine: [
          releaseTicket('DEMO-3001', 'Ship quarterly report', 'merged', [
            mergedReleasePr('example/web', 520),
          ]),
        ],
        all: [
          releaseTicket('DEMO-3001', 'Ship quarterly report', 'merged', [
            mergedReleasePr('example/web', 520),
          ]),
          releaseTicket(
            'DEMO-3002',
            'Archive old exports',
            'merged',
            [mergedReleasePr('example/api', 2050)],
            colleague,
          ),
        ],
      },
      // A release cut off by the server's ticket cap.
      18590: {
        truncated: true,
        mine: [
          releaseTicket('DEMO-5001', 'Cap audit log size', 'open', [
            releasePr('example/api', 2400),
          ]),
          releaseTicket('DEMO-5002', 'Index trip search', 'open', [releasePr('example/web', 570)]),
          releaseTicket('DEMO-5003', 'Drop unused column', 'merged', [
            mergedReleasePr('example/api', 2401),
          ]),
          releaseTicket('DEMO-5004', 'Document retention rules', 'no-pr'),
        ],
        all: [
          releaseTicket('DEMO-5001', 'Cap audit log size', 'open', [
            releasePr('example/api', 2400),
          ]),
          releaseTicket('DEMO-5002', 'Index trip search', 'open', [releasePr('example/web', 570)]),
          releaseTicket('DEMO-5003', 'Drop unused column', 'merged', [
            mergedReleasePr('example/api', 2401),
          ]),
          releaseTicket('DEMO-5004', 'Document retention rules', 'no-pr'),
        ],
      },
    },
  };
}

// The Sprint tab's fake Jira: GET /api/sprints lists `teams`, GET /api/sprint-tickets?sprint=<id>
// serves `tickets[id]` (an id that is listed but has no entry is an empty sprint). Nexus Sprint 17 is
// the default: two assignees and one unassigned ticket across five statuses, and seven To Do tickets
// with no groom record. Keys and names are invented.
export function sprintBoardData() {
  const sprint = (id, name, state, startDate, endDate) => ({
    id,
    name,
    state,
    startDate,
    endDate,
  });
  const nexusActive = sprint(417, 'Nexus Sprint 17', 'active', '2026-11-09', '2026-11-22');
  const nexusFuture = sprint(418, 'Nexus Sprint 18', 'future', '2026-11-23', '2026-12-06');
  const nexusClosed = [
    sprint(416, 'Nexus Sprint 16', 'closed', '2026-10-26', '2026-11-08'),
    sprint(415, 'Nexus Sprint 15', 'closed', '2026-10-12', '2026-10-25'),
    sprint(414, 'Nexus Sprint 14', 'closed', '2026-09-28', '2026-10-11'),
  ];
  const orionActive = sprint(503, 'Orion Sprint 3', 'active', '2026-11-10', '2026-11-23');
  const ticket = (home, key, status, statusCategory, assignee, storyPoints, overrides = {}) => ({
    key,
    id: String(70000 + Number(key.split('-')[1])),
    summary: `Invented sprint item ${key}`,
    status,
    statusCategory,
    issueType: 'Task',
    priority: 'Medium',
    updated: '2026-11-15T10:00:00.000Z',
    created: '2026-11-02T10:00:00.000Z',
    sprints: [home],
    sprint: home,
    storyPoints,
    assignee,
    ...overrides,
  });
  const nexus = (...args) => ticket(nexusActive, ...args);
  const orion = (...args) => ticket(orionActive, ...args);
  return {
    teams: [
      { name: 'Nexus', sprints: [nexusActive, nexusFuture, ...nexusClosed] },
      { name: 'Orion', sprints: [orionActive] },
    ],
    tickets: {
      417: [
        nexus('NXS-101', 'In Progress', 'In Progress', 'Avery Quill', 5, {
          summary: 'Invented import of the route schedule',
          issueType: 'Story',
        }),
        nexus('NXS-102', 'Code Review', 'In Progress', 'Bryn Talbot', 3),
        nexus('NXS-103', 'Blocked', 'In Progress', 'Avery Quill', 2, { issueType: 'Bug' }),
        nexus('NXS-104', 'Done', 'Done', 'Bryn Talbot', 3),
        nexus('NXS-105', 'To Do', 'To Do', null, 2),
        nexus('NXS-106', 'To Do', 'To Do', 'Avery Quill', null),
        nexus('NXS-107', 'To Do', 'To Do', 'Bryn Talbot', 1),
        nexus('NXS-108', 'To Do', 'To Do', 'Avery Quill', 3),
        nexus('NXS-109', 'To Do', 'To Do', 'Bryn Talbot', 2),
        nexus('NXS-110', 'To Do', 'To Do', 'Avery Quill', 1),
        nexus('NXS-111', 'To Do', 'To Do', 'Bryn Talbot', 5),
      ],
      503: [
        orion('ORB-201', 'In Progress', 'In Progress', 'Casey Moor', 3),
        orion('ORB-202', 'To Do', 'To Do', 'Dale Ferris', 2),
      ],
    },
    updatedAt: '2026-11-16T09:00:00.000Z',
  };
}

// GET /api/sprint-tickets as the server answers it: a sprint id that is not a positive integer is
// refused before Jira is asked. `ticketsTruncated` marks every sprint's ticket read as capped.
function sprintTicketsResponse(url, { tickets, updatedAt, ticketsTruncated = false }) {
  const id = url.searchParams.get('sprint') ?? '';
  if (!/^[1-9]\d{0,9}$/.test(id))
    return { status: 400, json: { code: 'INVALID_SPRINT', error: 'Invalid sprint', errors: [] } };
  const list = structuredClone(tickets[id] ?? []);
  return {
    json: {
      sprint: Number(id),
      total: list.length,
      truncated: ticketsTruncated,
      tickets: list,
      updatedAt,
    },
  };
}

// Two finished tickets join Nexus Sprint 17: Rejected and Duplicate, both filed under Done by Jira,
// unassigned and unestimated, so only the Done rule keeps them off the attention list. Invented keys.
export function withFinishedSprintTickets(data) {
  const [base] = data.sprintBoard.tickets[417];
  const finished = (key, status) => ({
    ...base,
    key,
    id: String(70000 + Number(key.split('-')[1])),
    summary: `Invented sprint item ${key}`,
    status,
    statusCategory: 'Done',
    assignee: null,
    storyPoints: null,
  });
  data.sprintBoard.tickets[417].push(
    finished('NXS-112', 'Rejected'),
    finished('NXS-113', 'Duplicate'),
  );
  return data;
}

export function homeVelocityData() {
  const entry = (team, id, points, byStatus, extra = {}) => ({
    sprint: {
      id,
      name: `${team} Sprint ${id}`,
      state: 'closed',
      endDate: `2026-10-${String(id).padStart(2, '0')}T12:00:00Z`,
    },
    points,
    count: 4,
    unestimated: 1,
    byStatus,
    ...extra,
  });
  const snapshot = {
    boards: [
      {
        name: 'Mobile',
        series: [entry('Mobile', 11, 7, { done: 5, inProgress: 2, notStarted: 0 })],
      },
      {
        name: 'Nexus',
        series: [
          entry(
            'Nexus',
            1,
            0,
            { done: 0, inProgress: 0, notStarted: 0 },
            {
              sprint: { id: null, name: 'Nexus Sprint 1', state: 'closed', endDate: null },
              count: 1,
              unestimated: 0,
            },
          ),
          entry('Nexus', 2, 4.75, { done: 2.5, inProgress: 1.25, notStarted: 1 }),
          entry('Nexus', 3, 0, { done: 0, inProgress: 0, notStarted: 0 }, { unestimated: 4 }),
          entry(
            'Nexus',
            4,
            8,
            { done: 3, inProgress: 3, notStarted: 2 },
            {
              sprint: {
                id: 4,
                name: 'Nexus Sprint 4',
                state: 'active',
                endDate: '2026-10-04T12:00:00Z',
              },
            },
          ),
        ],
      },
    ],
    keep: 8,
    coverage: { completeness: 'unknown', possibleTruncation: false, maxIssuesPerQuery: 5000 },
    updatedAt: '2026-11-09T12:34:56Z',
  };
  const [mobile, nexus] = snapshot.boards;
  mobile.people = [
    {
      id: `person:${'c'.repeat(64)}`,
      displayName: 'Bea Mobile',
      series: structuredClone(mobile.series),
    },
  ];
  const personEntry = (teamEntry, points, byStatus, count, unestimated = 0) => ({
    sprint: structuredClone(teamEntry.sprint),
    points,
    byStatus,
    count,
    unestimated,
  });
  nexus.people = [
    {
      id: `person:${'a'.repeat(64)}`,
      displayName: 'Alex Example',
      series: [
        personEntry(nexus.series[0], 0, { done: 0, inProgress: 0, notStarted: 0 }, 1),
        personEntry(nexus.series[1], 2.5, { done: 2.5, inProgress: 0, notStarted: 0 }, 1),
        personEntry(nexus.series[2], 0, { done: 0, inProgress: 0, notStarted: 0 }, 1, 1),
        personEntry(nexus.series[3], 3, { done: 3, inProgress: 0, notStarted: 0 }, 1),
      ],
    },
    {
      id: `person:${'b'.repeat(64)}`,
      displayName: 'Alex Example',
      series: [
        personEntry(nexus.series[0], 0, { done: 0, inProgress: 0, notStarted: 0 }, 0),
        personEntry(nexus.series[1], 1.25, { done: 0, inProgress: 1.25, notStarted: 0 }, 1),
        personEntry(nexus.series[2], 0, { done: 0, inProgress: 0, notStarted: 0 }, 1, 1),
        personEntry(nexus.series[3], 3, { done: 0, inProgress: 3, notStarted: 0 }, 1),
      ],
    },
    {
      id: 'unassigned',
      displayName: 'Unassigned',
      series: [
        personEntry(nexus.series[0], 0, { done: 0, inProgress: 0, notStarted: 0 }, 0),
        personEntry(nexus.series[1], 1, { done: 0, inProgress: 0, notStarted: 1 }, 1),
        personEntry(nexus.series[2], 0, { done: 0, inProgress: 0, notStarted: 0 }, 1, 1),
        personEntry(nexus.series[3], 2, { done: 0, inProgress: 0, notStarted: 2 }, 1),
      ],
    },
    {
      id: 'unknown',
      displayName: 'Unknown assignee',
      series: [
        personEntry(nexus.series[0], 0, { done: 0, inProgress: 0, notStarted: 0 }, 0),
        personEntry(nexus.series[1], 0, { done: 0, inProgress: 0, notStarted: 0 }, 1, 1),
        personEntry(nexus.series[2], 0, { done: 0, inProgress: 0, notStarted: 0 }, 1, 1),
        personEntry(nexus.series[3], 0, { done: 0, inProgress: 0, notStarted: 0 }, 1, 1),
      ],
    },
  ];
  return snapshot;
}

// The debug browsers the DevTools wall shows: three running and one stopped, each on its own
// profile. `calls` records every POST so a spec can assert exactly what the panel sent,
// `subscriptions` is what the live-view stream holds (browser id to quality, as the server would
// keep it) and `streamCalls` the requests that changed it, and `nextLaunch` is the record a launch
// creates, so a spec can name the tile it expects without reading the render.
export function devtoolsData(overrides = {}) {
  return {
    browsers: [
      {
        id: 'b-3f9a2c7d',
        label: 'Browser 3f9a',
        port: 9300,
        pid: 41001,
        profileDir: '/home/example/.config/dev-dashboard/browsers/b-3f9a2c7d/profile',
        url: 'about:blank',
        startedAt: '2026-11-11T09:00:00.000Z',
        status: 'running',
      },
      {
        id: 'b-7c1d4e20',
        label: 'QA login',
        port: 9301,
        pid: null,
        profileDir: '/home/example/.config/dev-dashboard/browsers/b-7c1d4e20/profile',
        url: 'https://example.invalid/login',
        startedAt: '2026-11-11T08:30:00.000Z',
        status: 'stopped',
      },
      {
        id: 'b-a41e90c2',
        label: 'Checkout flow',
        port: 9302,
        pid: 41004,
        profileDir: '/home/example/.config/dev-dashboard/browsers/b-a41e90c2/profile',
        url: 'https://example.invalid/checkout',
        startedAt: '2026-11-11T08:45:00.000Z',
        status: 'running',
      },
      {
        id: 'b-d90b5e13',
        label: 'Reports',
        port: 9303,
        pid: 41005,
        profileDir: '/home/example/.config/dev-dashboard/browsers/b-d90b5e13/profile',
        url: 'https://example.invalid/reports',
        startedAt: '2026-11-11T08:15:00.000Z',
        status: 'running',
      },
    ],
    nextLaunch: { id: 'b-5e0f6a1b', port: 9304 },
    calls: [],
    streamCalls: [],
    subscriptions: {},
    ...overrides,
  };
}

// `count` running browsers, enough to fill the wall past one screen.
export function devtoolsBrowsers(count) {
  return Array.from({ length: count }, (_, at) => {
    const id = `b-w${String(at + 1).padStart(3, '0')}`;
    return {
      id,
      label: `Agent ${at + 1}`,
      port: 9300 + at,
      pid: 42000 + at,
      profileDir: `/home/example/.config/dev-dashboard/browsers/${id}/profile`,
      url: 'about:blank',
      startedAt: `2026-11-11T09:${String(59 - at).padStart(2, '0')}:00.000Z`,
      status: 'running',
    };
  });
}

// Dashboard data whose wall holds `count` running browsers.
export function devtoolsWallData(count) {
  return { ...dashboardData(), devtools: devtoolsData({ browsers: devtoolsBrowsers(count) }) };
}

// A solid-colour PNG, small enough to inline: the viewer paints whatever image bytes a frame
// carries, and a real one has a real shape, which is what the letterbox maths needs.
function solidPng(width, height, [red, green, blue]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0);
    body.copy(framed, 4);
    framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array(width).fill([red, green, blue]).flat()),
  ]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array(height).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// The `tabs` message the stream sends: `current` names the tab shown, and a pinned strip says so.
export function devtoolsTabs(current = 'T1', { mode = 'auto', ids = ['T1', 'T2', 'T3'] } = {}) {
  const tabs = {
    T1: { id: 'T1', title: 'Admin home', url: 'https://example.invalid/admin' },
    T2: { id: 'T2', title: '', url: 'https://reports.example.invalid/q3' },
    T3: { id: 'T3', title: 'Checkout', url: 'https://example.invalid/checkout' },
    T4: { id: 'T4', title: 'Fourth tab', url: 'https://example.invalid/four' },
  };
  return {
    mode,
    tabs: ids.map((id) => ({ ...tabs[id], current: id === current })),
  };
}

// One screencast frame as the stream sends it: by default a 16:9 image of a 1280x720 page. The
// image is 160x90, so a point on it maps to its own position times eight. `size` makes another
// shape, for a frame that is not the shape of the last.
export function devtoolsFrame(colour = [40, 90, 160], [width, height] = [160, 90]) {
  return {
    data: solidPng(width, height, colour).toString('base64'),
    metadata: { deviceWidth: 1280, deviceHeight: 720, offsetTop: 0, pageScaleFactor: 1 },
  };
}

export function dashboardData() {
  const sprint = {
    id: 1,
    name: 'Workspace Sprint',
    state: 'active',
    startDate: '2026-09-01',
    endDate: '2026-09-14',
  };
  const previousSprint = {
    id: 2,
    name: 'Previous Sprint',
    state: 'closed',
    startDate: '2026-08-18',
    endDate: '2026-08-31',
  };
  const services = [
    {
      id: 'api',
      label: 'Workspace API',
      dir: 'workspace-api',
      checkout: '/repos/workspace-api',
      checkoutLabel: null,
      status: 'running',
      port: null,
      exitCode: null,
    },
    {
      id: 'web',
      label: 'Workspace Web',
      dir: 'workspace-web',
      checkout: '/repos/workspace-web',
      checkoutLabel: null,
      status: 'running',
      port: null,
      exitCode: null,
    },
    {
      id: 'worker',
      label: 'Background Worker',
      dir: 'workspace-worker',
      checkout: '/repos/workspace-worker',
      checkoutLabel: null,
      status: 'stopped',
      port: null,
      exitCode: 0,
    },
  ];
  const reviews = {
    state: 'changes_requested',
    approvers: [],
    changesRequesters: ['reviewer'],
    available: true,
  };
  const mine = {
    number: 17,
    repo: 'example/workspace',
    title: 'Improve keyboard navigation and preserve focus across refreshed work lists',
    url: 'https://example.invalid/pull/17',
    owner: 'developer',
    draft: false,
    updatedAt: '2026-09-03T10:00:00Z',
    reviews,
  };
  const other = {
    ...mine,
    number: 18,
    owner: 'colleague',
    title: 'Review the shared dashboard shell',
    url: 'https://example.invalid/pull/18',
    reviews: { ...reviews, state: null, changesRequesters: [] },
  };
  const tickets = [
    {
      key: 'sample-active',
      summary: 'Preserve a readable action queue with long summaries across narrow viewports',
      status: 'In Progress',
      statusCategory: 'In Progress',
      storyPoints: 5,
      sprints: [sprint],
      sprint,
    },
    {
      key: 'sample-queued',
      summary: 'Validate keyboard focus and empty list messaging',
      status: 'To Do',
      statusCategory: 'To Do',
      storyPoints: null,
      sprints: [sprint],
      sprint,
    },
    {
      key: 'sample-done',
      summary: 'Complete the previous workspace baseline',
      status: 'Done',
      statusCategory: 'Done',
      storyPoints: 3,
      sprints: [previousSprint, sprint],
      sprint,
    },
  ].map((ticket) => ({
    ...ticket,
    updated: '2026-09-03T10:00:00Z',
    priority: 'Medium',
    issueType: 'Task',
  }));
  return {
    config: {
      defaultTailLines: 40,
      jiraBase: 'https://example.invalid/browse/',
      setup: {
        ready: true,
        errors: [],
        revision: 1,
        origin: 'saved',
        connection: { state: 'verified' },
      },
    },
    settings: {
      schemaVersion: 1,
      revision: 1,
      origin: 'saved',
      github: {
        api: 'https://api.github.com',
        org: 'ExampleOrg',
        repos: ['workspace'],
        maxResults: 50,
      },
      jira: {
        baseUrl: 'https://example.invalid',
        email: 'qa@example.invalid',
        sprintField: 'customfield_101',
        pointsField: 'customfield_102',
      },
      local: {
        root: '/synthetic/workspace',
        services: services.map(({ id, label, dir, port }) => ({
          id,
          label,
          dir,
          port,
          command: ['npm', 'run', 'dev'],
        })),
      },
      minPrApprover: 2,
      credentials: {
        github: { present: true, source: 'file' },
        jira: { present: true, source: 'file' },
      },
    },
    services,
    prs: {
      login: 'developer',
      total: 2,
      prs: [mine],
      groups: { Unticketed: [mine] },
      ticketStatuses: {},
      approvalThreshold: 1,
      reviewDataAvailable: true,
      approvalDataAvailable: true,
      prsNeedingApprovals: [other],
      approvalGroups: { Unticketed: [other] },
      approvalTicketStatuses: {},
    },
    // The Spec review lane's feed: available and empty by default; a spec overrides it per test.
    specReviews: {
      available: true,
      total: 0,
      specs: [],
      hasMore: false,
      updatedAt: '2026-11-09T10:00:00Z',
    },
    reviewTickets: {
      total: 3,
      tickets: [
        [mine, 'DEMO-1'],
        [other, 'DEMO-2'],
        [null, 'DEMO-3'],
      ].map(([pr, key]) => ({
        key,
        summary: pr ? pr.title : 'Review-ready ticket without an open PR',
        status: 'Ready For Code Review',
        statusCategory: 'In Progress',
        priority: 'Medium',
        updated: '2026-11-09T10:00:00Z',
        created: '2026-11-01T10:00:00Z',
        sprint,
        sprints: [sprint],
        prs: pr
          ? [
              {
                repo: pr.repo,
                number: pr.number,
                title: pr.title,
                url: pr.url,
                owner: pr.owner,
                draft: pr.draft,
                updatedAt: pr.updatedAt,
                review: {
                  complete: true,
                  state: pr.reviews.state || 'awaiting',
                  approvers: pr.reviews.approvers,
                  changesRequesters: pr.reviews.changesRequesters,
                  reviewDecision: null,
                },
              },
            ]
          : [],
      })),
      prCoverage: { available: true, complete: true, repos: ['example/workspace'], reasons: [] },
      updatedAt: '2026-11-09T10:00:00Z',
    },
    tickets: {
      tickets,
      activeSprints: [sprint],
      allSprints: [sprint, previousSprint],
      truncated: false,
    },
    ticketPrs: {
      available: true,
      login: 'me',
      total: 0,
      truncated: false,
      byTicket: {},
      updatedAt: '2026-10-08T09:00:00.000Z',
    },
    ticketSpecs: { available: true, byTicket: {}, updatedAt: '2026-10-08T09:00:00.000Z' },
    logs: Object.fromEntries(
      services.map((service) => [
        service.id,
        Array.from(
          { length: 120 },
          (_, index) => `${service.label} line ${index + 1}: <literal> output`,
        ).join('\n'),
      ]),
    ),
    diff: { diff: '--- a/example.js\n+++ b/example.js\n@@ -1 +1 @@\n-old\n+new\n' },
    releases: releasesData(),
    releaseScripts: {
      available: true,
      truncated: false,
      byTicket: {
        'DEMO-1058': [
          {
            kind: 'migration',
            label: '20260101_mileage.js',
            path: 'setup/knex/migrations/20260101_mileage.js',
            repo: 'example/api',
            prNumber: 2075,
          },
          {
            kind: 'script',
            label: 'backfill.js',
            path: 'setup/scripts/backfill.js',
            repo: 'example/api',
            prNumber: 2075,
          },
        ],
        'DEMO-1200': [
          {
            kind: 'prisma-schema',
            label: 'client.prisma',
            path: 'libs/client/prisma/client/client.prisma',
            repo: 'example/api',
            prNumber: 2101,
          },
        ],
      },
    },
    teamVelocity: homeVelocityData(),
    sprintBoard: sprintBoardData(),
    slack: slackData(),
    claude: claudeData(),
    devtools: devtoolsData(),
  };
}

// Keep the invented roots newer than the rolling creation cutoff while their activity is 1h old.
const boardRootSeconds = Math.floor(Date.now() / 1000) - 7200;
export const BOARD_THREAD_TS = {
  needsReply: `${boardRootSeconds}.000100`,
  quiet: `${boardRootSeconds + 200}.000100`,
};

const BOARD_TEAM = 'T0EXAMPLE1';
const BOARD_CHANNEL = 'C0EXAMPLE1';
const BOARD_FAILING_CHECKS = ['lint', 'unit-tests'];

// Two Slack threads for the Sprint tab, laid over any `dashboardData()`: two TAP tickets join Nexus
// Sprint 17 (Slack threads match TAP and TRIPS keys only), one named by a thread someone else started
// and mentioned the user in that waits on a reply, the other by a quiet thread the user started.
// Neither ticket has any other attention reason. Invented data only.
export const SPRINT_THREAD_TS = {
  owed: `${boardRootSeconds + 2000}.000100`,
  quiet: `${boardRootSeconds + 2100}.000100`,
};
export function withSprintSlackThreads(data) {
  const activityAt = new Date(Date.now() - 3_600_000).toISOString();
  const [base] = data.sprintBoard.tickets[417];
  const host = { id: 'U0EXAMPLE3', name: 'Morgan Example' };
  const me = { id: 'U0EXAMPLE1', name: 'Sam Example' };
  const row = (ts, key, author, needsReply) => ({
    ts,
    url: slackAppThreadLink(BOARD_TEAM, BOARD_CHANNEL, ts),
    watchKey: `${BOARD_CHANNEL}:${ts}`,
    text: `${key}: Invented question about the route schedule`,
    author,
    starter: author,
    replyCount: 2,
    activityAt,
    latestReplyBy: needsReply ? host : me,
    needsReply,
    attachedSessions: 0,
  });
  const owed = row(SPRINT_THREAD_TS.owed, 'TAP-9301', host, true);
  const quiet = row(SPRINT_THREAD_TS.quiet, 'TAP-9302', me, false);
  data.sprintBoard.tickets[417].push(
    { ...base, key: 'TAP-9301', id: '79301', summary: 'Invented sprint item TAP-9301' },
    { ...base, key: 'TAP-9302', id: '79302', summary: 'Invented sprint item TAP-9302' },
  );
  data.slack.threads.started = [quiet];
  data.slack.threads.mentions = [owed];
  data.slack.threadReads = Object.fromEntries(
    [owed, quiet].map((thread) => [
      thread.ts,
      {
        ts: thread.ts,
        url: thread.url,
        watchKey: thread.watchKey,
        channel: { id: BOARD_CHANNEL, name: 'example_channel' },
        replyCount: thread.replyCount,
        truncated: false,
        updatedAt: new Date().toISOString(),
        names: { [host.id]: host.name, [me.id]: me.name },
        messages: [
          {
            ts: thread.ts,
            at: activityAt,
            author: thread.author,
            text: thread.text,
            mrkdwn: thread.text,
          },
        ],
      },
    ]),
  );
  return data;
}

// A review-thread bucket and a PR's `comments` as the backend returns them: `human`, `copilot`
// and `other` hold threads read, unresolved threads and comments in them; `threads` is the total
// GitHub reports and `truncated` says more exist than were read.
const commentBucket = (threads = 0, unresolved = 0, comments = 0) => ({
  threads,
  unresolved,
  comments,
});
const prComments = (overrides = {}) => ({
  human: commentBucket(),
  copilot: commentBucket(),
  other: commentBucket(),
  conversation: 0,
  threads: 0,
  truncated: false,
  ...overrides,
});

// The board's fixture matrix, laid over any `dashboardData()`. It
// replaces the tickets and the ticket-to-PR map and gives two Slack threads. Done tickets stay in
// the list: the mocked /api/my-tickets drops them unless Include Done is on. Pass
// `{ available: false }` for the answer GitHub gives when the PR search failed. Invented data only.
//
//   ticket          status              PRs                                          Slack
//   TAP-9001        In Progress         one, CI failing (lint, unit-tests)           -
//   TAP-9002        Code Review         one, CI passing, approved (green card)       4 replies, needs reply, a session attached
//   TAP-9003        In Progress         one draft, CI pending                        -
//   TAP-9004        To Do               none (sprint: not the current one)           -
//   TAP-9005        Code Review         two: changes requested; ci null (unreadable) 1 reply
//   TAP-9006/9007   In Progress/Blocked the same PR names both (approved: green)     -
//   TAP-9008        Ready For Testing   one, no checks, approved; a ~160 char summary -
//   TAP-9100..9119  To Do               none (twenty tickets in one column)          -
//   TAP-9200        Weird Custom Gate   none (unknown status, category In Progress)  -
//   TAP-9300        Done                none                                         -
//
// Every PR carries `comments`, the field `/api/ticket-prs` returns for it (review threads split
// into human, Copilot and other by who started them, the conversation comment count, the thread
// total and whether the list was cut off), and every Slack thread row carries `attachedSessions`.
// `withFollowUpCases` adds the cases the matrix has no room for.
export function ticketBoardData(data, { available = true } = {}) {
  const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const [current] = data.tickets.activeSprints;
  const next = {
    id: 3,
    name: 'Following Sprint',
    state: 'future',
    startDate: '2026-09-15',
    endDate: '2026-09-28',
  };
  const ticket = (key, status, statusCategory, overrides = {}) => ({
    key,
    summary: `Invented work item ${key}`,
    status,
    statusCategory,
    priority: 'Medium',
    issueType: 'Task',
    storyPoints: null,
    sprints: [current],
    sprint: current,
    updated: hoursAgo(2),
    ...overrides,
  });
  const longSummary =
    'Invented ticket whose summary keeps going well past two lines so the card has to clamp it and still show the whole text in a tooltip for anyone who needs it';
  data.tickets.allSprints = [current, next, ...data.tickets.allSprints.slice(1)];
  data.tickets.tickets = [
    ticket('TAP-9001', 'In Progress', 'In Progress', {
      summary: 'Invented fix for the failing export job',
      priority: 'High',
      storyPoints: 5,
    }),
    ticket('TAP-9002', 'Code Review', 'In Progress', {
      summary: 'Invented review of the retry policy',
      priority: 'Highest',
      storyPoints: 3,
      updated: hoursAgo(5),
    }),
    ticket('TAP-9003', 'In Progress', 'In Progress', { storyPoints: 2, updated: hoursAgo(26) }),
    ticket('TAP-9004', 'To Do', 'To Do', {
      priority: 'Low',
      sprints: [next],
      sprint: next,
    }),
    ticket('TAP-9005', 'Code Review', 'In Progress', { priority: 'High', storyPoints: 8 }),
    ticket('TAP-9006', 'In Progress', 'In Progress', { storyPoints: 1 }),
    ticket('TAP-9007', 'Blocked', 'In Progress', { priority: 'Highest' }),
    ticket('TAP-9008', 'Ready For Testing', 'To Do', {
      summary: longSummary,
      priority: 'Low',
      storyPoints: 13,
    }),
    ...Array.from({ length: 20 }, (_, index) =>
      ticket(`TAP-${9100 + index}`, 'To Do', 'To Do', {
        summary: `Invented queued item number ${index + 1}`,
        priority: 'Low',
      }),
    ),
    ticket('TAP-9200', 'Weird Custom Gate', 'In Progress'),
    ticket('TAP-9300', 'Done', 'Done', { updated: hoursAgo(72) }),
  ];

  const ci = (state, passed, failed, pending, failing = []) => ({
    state,
    passed,
    failed,
    pending,
    failing,
  });
  const review = (state, approvals = 0) => ({ state, approvals });
  const pr = (repo, number, title, overrides = {}) => ({
    repo,
    number,
    title,
    url: `https://github.com/${repo}/pull/${number}`,
    draft: false,
    updatedAt: hoursAgo(1),
    review: review('awaiting'),
    ci: ci('passing', 9, 0, 0),
    comments: prComments(),
    ...overrides,
  });
  const failing = pr('ExampleOrg/example-api', 812, 'TAP-9001 Repair the export retry', {
    review: review('awaiting'),
    ci: ci('failing', 7, 2, 0, BOARD_FAILING_CHECKS),
    comments: prComments({
      human: commentBucket(5, 2, 9),
      copilot: commentBucket(4, 0, 6),
      threads: 9,
    }),
  });
  const passing = pr('ExampleOrg/example-web', 904, 'TAP-9002 Cap the retry count', {
    review: review('approved', 2),
    ci: ci('passing', 9, 0, 0),
    comments: prComments({
      human: commentBucket(3, 1, 5),
      copilot: commentBucket(2, 0, 3),
      threads: 5,
    }),
  });
  const pending = pr('ExampleOrg/example-api', 815, 'TAP-9003 Add the audit trail', {
    draft: true,
    review: review('awaiting'),
    ci: ci('pending', 6, 0, 3),
  });
  const changesRequested = pr('ExampleOrg/example-api', 820, 'TAP-9005 Rework the queue', {
    review: review('changes_requested'),
    ci: ci('passing', 9, 0, 0),
    comments: prComments({
      human: commentBucket(3, 2, 5),
      copilot: commentBucket(2, 2, 4),
      threads: 5,
    }),
  });
  const unreadable = pr('ExampleOrg/example-web', 821, 'TAP-9005 Rework the queue view', {
    review: review('awaiting'),
    ci: null,
    comments: null,
  });
  const shared = pr('ExampleOrg/example-web', 931, 'TAP-9006 TAP-9007 Split the settings form', {
    review: review('approved', 1),
    ci: ci('passing', 4, 0, 0),
    comments: prComments({ conversation: 2 }),
  });
  const noChecks = pr('ExampleOrg/example-api', 840, 'TAP-9008 Document the retention rules', {
    review: review('approved', 2),
    ci: ci('none', 0, 0, 0),
    comments: prComments({
      human: commentBucket(4, 0, 6),
      copilot: commentBucket(2, 0, 3),
      threads: 6,
    }),
  });
  const byTicket = {
    'TAP-9001': [failing],
    'TAP-9002': [passing],
    'TAP-9003': [pending],
    'TAP-9005': [unreadable, changesRequested],
    'TAP-9006': [shared],
    'TAP-9007': [shared],
    'TAP-9008': [noChecks],
  };
  data.ticketPrs = available
    ? {
        available: true,
        login: 'me',
        total: 7,
        truncated: false,
        byTicket,
        updatedAt: new Date().toISOString(),
      }
    : {
        available: false,
        login: null,
        total: 0,
        truncated: false,
        byTicket: {},
        updatedAt: new Date().toISOString(),
      };

  const person = (id, name) => ({ id, name });
  const sam = person('U0EXAMPLE1', 'Sam Example');
  const riley = person('U0EXAMPLE2', 'Riley Sample');
  const threadRow = (ts, key, replyCount, needsReply, attachedSessions = 0) => ({
    ts,
    url: slackAppThreadLink(BOARD_TEAM, BOARD_CHANNEL, ts),
    watchKey: `${BOARD_CHANNEL}:${ts}`,
    text: `${key}: Invented subject for the thread`,
    author: sam,
    starter: sam,
    replyCount,
    activityAt: hoursAgo(1),
    latestReplyBy: riley,
    needsReply,
    attachedSessions,
  });
  const threadRead = (row) => ({
    ts: row.ts,
    url: row.url,
    watchKey: row.watchKey,
    channel: { id: BOARD_CHANNEL, name: 'example_channel' },
    replyCount: row.replyCount,
    truncated: false,
    updatedAt: new Date().toISOString(),
    names: { [sam.id]: sam.name, [riley.id]: riley.name },
    messages: [
      { ts: row.ts, at: hoursAgo(2), author: sam, text: row.text, mrkdwn: row.text },
      {
        ts: `${Number(row.ts.split('.')[0]) + 60}.000300`,
        at: hoursAgo(1),
        author: riley,
        text: 'Invented reply asking for an answer.',
        mrkdwn: 'Invented reply asking for an answer.',
      },
    ],
  });
  const needsReply = threadRow(BOARD_THREAD_TS.needsReply, 'TAP-9002', 4, true, 1);
  const quiet = threadRow(BOARD_THREAD_TS.quiet, 'TAP-9005', 1, false);
  data.slack.threads.started = [needsReply, quiet];
  data.slack.threadReads = {
    [needsReply.ts]: threadRead(needsReply),
    [quiet.ts]: threadRead(quiet),
  };
  return data;
}

// The Slack threads `withFollowUpCases` adds, by what each shows on its chip.
export const FOLLOW_UP_THREAD_TS = {
  attached: `${boardRootSeconds + 1000}.000100`,
  unattached: `${boardRootSeconds + 1100}.000100`,
  pairTwo: `${boardRootSeconds + 1200}.000100`,
  pairOne: `${boardRootSeconds + 1300}.000100`,
  green: `${boardRootSeconds + 1400}.000100`,
};

// The matrix plus the cases it has no room for, each on its own card in a column of its own
// (Ready For Delivery) so the matrix counts stay as they are. Invented data only.
//
//   ticket          PRs                                                                    Slack
//   TAP-9401        human threads only (2 open of 5, 9 comments)                           -
//   TAP-9402        Copilot threads only, all resolved (4 of 4)                            -
//   TAP-9403        both: human 1 of 3 open, Copilot 2 of 2 open                           -
//   TAP-9404        both, all resolved                                                     -
//   TAP-9405        comments with no threads at all                                        -
//   TAP-9406        `comments: null` (unknown)                                             -
//   TAP-9407        one thread started by another bot                                      -
//   TAP-9408        63 threads, 50 read (all human, 3 open): cut off                       -
//   TAP-9409        conversation comments only                                             -
//   TAP-9410        the longest line: long repo, changes requested, DRAFT, both chips      -
//   TAP-9420        two PRs, both approved                                                 -
//   TAP-9421        approved + awaiting                                                    -
//   TAP-9422        approved + changes requested                                           -
//   TAP-9423        approved + `review: null`                                              -
//   TAP-9424        one approved draft                                                     -
//   TAP-9425        twelve approved PRs                                                    -
//   TAP-9426        approved, open and resolved comment chips, another sprint, 3 pt        one attached thread
//   TAP-9427        approved, in Done                                                      -
//   TAP-9430        none                                                                   one attached, one not
//   TAP-9431        none                                                                   two attached (2 and 1 sessions)
export function withFollowUpCases(data) {
  const base = data.tickets.tickets.find((ticket) => ticket.key === 'TAP-9001');
  const [prBase] = data.ticketPrs.byTicket['TAP-9001'];
  const [rowBase] = data.slack.threads.started;
  const next = data.tickets.allSprints.find((sprint) => sprint.name === 'Following Sprint');
  const ticket = (key, overrides = {}) => ({
    ...base,
    key,
    summary: `Invented work item ${key}`,
    status: 'Ready For Delivery',
    statusCategory: 'In Progress',
    priority: 'Medium',
    storyPoints: null,
    ...overrides,
  });
  const api = 'ExampleOrg/example-api';
  const pr = (repo, number, overrides = {}) => ({
    ...prBase,
    repo,
    number,
    title: `Invented change ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    draft: false,
    review: { state: 'awaiting', approvals: 0 },
    ci: { state: 'passing', passed: 9, failed: 0, pending: 0, failing: [] },
    comments: prComments(),
    ...overrides,
  });
  const approved = { state: 'approved', approvals: 2 };
  const row = (ts, key, attachedSessions) => ({
    ...rowBase,
    ts,
    url: slackAppThreadLink(BOARD_TEAM, BOARD_CHANNEL, ts),
    watchKey: `${BOARD_CHANNEL}:${ts}`,
    text: `${key}: Invented subject for the thread`,
    replyCount: 2,
    needsReply: false,
    attachedSessions,
  });

  const cases = [
    [
      ticket('TAP-9401'),
      [pr(api, 401, { comments: prComments({ human: commentBucket(5, 2, 9), threads: 5 }) })],
    ],
    [
      ticket('TAP-9402'),
      [pr(api, 402, { comments: prComments({ copilot: commentBucket(4, 0, 6), threads: 4 }) })],
    ],
    [
      ticket('TAP-9403'),
      [
        pr(api, 403, {
          comments: prComments({
            human: commentBucket(3, 1, 5),
            copilot: commentBucket(2, 2, 4),
            threads: 5,
          }),
        }),
      ],
    ],
    [
      ticket('TAP-9404'),
      [
        pr(api, 404, {
          comments: prComments({
            human: commentBucket(3, 0, 4),
            copilot: commentBucket(2, 0, 3),
            threads: 5,
          }),
        }),
      ],
    ],
    [ticket('TAP-9405'), [pr(api, 405)]],
    [ticket('TAP-9406'), [pr(api, 406, { comments: null })]],
    [
      ticket('TAP-9407'),
      [pr(api, 407, { comments: prComments({ other: commentBucket(1, 1, 2), threads: 1 }) })],
    ],
    [
      ticket('TAP-9408'),
      [
        pr(api, 408, {
          comments: prComments({ human: commentBucket(50, 3, 61), threads: 63, truncated: true }),
        }),
      ],
    ],
    [ticket('TAP-9409'), [pr(api, 409, { comments: prComments({ conversation: 3 }) })]],
    [
      ticket('TAP-9410'),
      [
        pr('ExampleOrg/example-billing', 1234, {
          draft: true,
          review: { state: 'changes_requested', approvals: 0 },
          comments: prComments({
            human: commentBucket(30, 12, 40),
            copilot: commentBucket(20, 3, 25),
            threads: 63,
            truncated: true,
          }),
        }),
      ],
    ],
    [
      ticket('TAP-9420'),
      [pr(api, 420, { review: approved }), pr('ExampleOrg/example-web', 421, { review: approved })],
    ],
    [ticket('TAP-9421'), [pr(api, 422, { review: approved }), pr(api, 423)]],
    [
      ticket('TAP-9422'),
      [
        pr(api, 424, { review: approved }),
        pr(api, 425, { review: { state: 'changes_requested', approvals: 0 } }),
      ],
    ],
    [ticket('TAP-9423'), [pr(api, 426, { review: approved }), pr(api, 427, { review: null })]],
    [ticket('TAP-9424'), [pr(api, 428, { draft: true, review: approved })]],
    [
      ticket('TAP-9425'),
      Array.from({ length: 12 }, (_, index) => pr(api, 430 + index, { review: approved })),
    ],
    [
      ticket('TAP-9426', { sprints: [next], sprint: next, storyPoints: 3, priority: 'High' }),
      [
        pr(api, 442, {
          review: approved,
          comments: prComments({
            human: commentBucket(5, 2, 9),
            copilot: commentBucket(4, 0, 6),
            threads: 9,
          }),
        }),
      ],
    ],
    [
      ticket('TAP-9427', { status: 'Done', statusCategory: 'Done' }),
      [pr(api, 443, { review: approved })],
    ],
    [ticket('TAP-9430'), []],
    [ticket('TAP-9431'), []],
  ];
  for (const [added, prs] of cases) {
    data.tickets.tickets.push(added);
    if (prs.length) data.ticketPrs.byTicket[added.key] = prs;
  }
  data.ticketPrs.total += cases.reduce((sum, [, prs]) => sum + prs.length, 0);
  data.slack.threads.started.push(
    row(FOLLOW_UP_THREAD_TS.attached, 'TAP-9430', 1),
    row(FOLLOW_UP_THREAD_TS.unattached, 'TAP-9430', 0),
    row(FOLLOW_UP_THREAD_TS.pairTwo, 'TAP-9431', 2),
    row(FOLLOW_UP_THREAD_TS.pairOne, 'TAP-9431', 1),
    row(FOLLOW_UP_THREAD_TS.green, 'TAP-9426', 1),
  );
  return data;
}

// The matrix plus one ticket from another Jira project, PRT-901, with an open PR. The server
// files a PR under its key as written when the project is neither TAP nor TRIPS, so the fixture
// keys the PR the same way. Invented data only.
export function withForeignProjectTicket(data) {
  const base = data.tickets.tickets.find((ticket) => ticket.key === 'TAP-9001');
  const [pr] = data.ticketPrs.byTicket['TAP-9001'];
  data.tickets.tickets.push({
    ...base,
    key: 'PRT-901',
    summary: 'Invented work item PRT-901',
    status: 'In Progress',
  });
  data.ticketPrs.byTicket['PRT-901'] = [
    { ...pr, number: 901, url: pr.url.replace(/\/\d+$/, '/901') },
  ];
  return data;
}

// The matrix plus one ticket under the renamed TRIPS project, TRIPS-901. The server folds TRIPS
// onto TAP, so its open PR is filed under TAP-901, and the card has to find it there. Invented data only.
export function withTripsProjectTicket(data) {
  const base = data.tickets.tickets.find((ticket) => ticket.key === 'TAP-9001');
  const [pr] = data.ticketPrs.byTicket['TAP-9001'];
  data.tickets.tickets.push({
    ...base,
    key: 'TRIPS-901',
    summary: 'Invented work item TRIPS-901',
    status: 'In Progress',
  });
  data.ticketPrs.byTicket['TAP-901'] = [
    { ...pr, number: 903, url: pr.url.replace(/\/\d+$/, '/903') },
  ];
  return data;
}

// Mirrors the server's contract for GET /api/releases: an unknown version or scope answers the generic 400.
function releasesResponse(url, { versions, tickets, defaultVersionId }) {
  const rejected = {
    status: 400,
    json: { code: 'OPERATION_FAILED', error: 'OPERATION FAILED', errors: [] },
  };
  const requested = url.searchParams.get('version');
  const scope = url.searchParams.get('scope') ?? 'mine';
  if (!['mine', 'all'].includes(scope)) return rejected;
  const chosen = versions.find(({ id }) => id === (requested ?? defaultVersionId));
  if (!chosen) return rejected;
  const list = tickets[chosen.id]?.[scope] ?? [];
  const truncated = Boolean(tickets[chosen.id]?.truncated);
  return {
    json: {
      versions,
      version: {
        id: chosen.id,
        name: chosen.name,
        released: chosen.released,
        releaseDate: chosen.releaseDate,
      },
      scope,
      total: list.length,
      truncated,
      updatedAt: '2026-10-08T09:00:00.000Z',
      tickets: list,
    },
  };
}

export const WATCH_DEFAULT_TEMPLATE = "There's a new message on {link}";

const WATCH_INTERVAL_BOUNDS = { min: 30, max: 3600 };
const WATCH_TEMPLATE_MAX_LENGTH = 200;
const WATCH_PERMALINK =
  /^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/(C[A-Z0-9]+)\/p(\d{10})(\d{6})$/;
const WATCH_ARCHIVE_MESSAGE_PATH = /^\/archives\/[CDG][A-Z0-9]{8,}\/[^/]+$/;
const WATCH_APP_THREAD =
  /^https:\/\/[a-z0-9-]+\.slack\.com\/client\/[A-Z][A-Z0-9]{8,}\/(C[A-Z0-9]+)\/thread\/\1-(\d{10}\.\d{6})$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function watchPermalink(channelId, threadTs) {
  return `https://example.slack.com/archives/${channelId}/p${threadTs.replace('.', '')}`;
}

// The link the server's thread read hands the dialog: the app form, not the archive permalink a
// person pastes into the watch card, though both name the same thread key.
export function slackAppThreadLink(teamId, channelId, threadTs) {
  return `https://app.slack.com/client/${teamId}/${channelId}/thread/${channelId}-${threadTs}`;
}

export function slackThreadRow({
  text,
  createdAt,
  activityAt,
  teamId,
  channelId,
  author,
  replyCount,
  ...extra
}) {
  const ts = `${Math.floor(createdAt / 1000)}.${String((createdAt % 1000) * 1000).padStart(6, '0')}`;
  return {
    ts,
    url: slackAppThreadLink(teamId, channelId, ts),
    watchKey: `${channelId}:${ts}`,
    text,
    subjectText: text,
    author,
    starter: author,
    replyCount,
    activityAt: typeof activityAt === 'number' ? new Date(activityAt).toISOString() : activityAt,
    needsReply: false,
    attachedSessions: 0,
    ...extra,
  };
}

export function slackThreadRead(thread, { channel, author, replyCount, ...extra }) {
  return {
    ts: thread.ts,
    url: thread.url,
    watchKey: thread.watchKey,
    channel,
    replyCount,
    ...extra,
    messages: [
      {
        ts: thread.ts,
        at: new Date(Number(thread.ts) * 1000).toISOString(),
        author,
        text: thread.text,
        mrkdwn: thread.text,
      },
    ],
  };
}

export function watchSession(sessionId, delivery = null) {
  return { sessionId, delivery };
}

// A delivery as the server sends it: the status, the reason and the time of the last change.
export function watchDelivery(status, reason, at) {
  return { status, reason, at };
}

export function watchLink(channelId, threadTs, overrides = {}) {
  return {
    key: `${channelId}:${threadTs}`,
    link: watchPermalink(channelId, threadTs),
    lastCheckedAt: null,
    lastStatus: null,
    sessions: [],
    ...overrides,
  };
}

export function slackWatchData(overrides = {}) {
  return {
    disabledReason: null,
    settings: {
      intervalSeconds: 180,
      noticeTemplate: WATCH_DEFAULT_TEMPLATE,
      paused: false,
    },
    nextCheckAt: null,
    links: [],
    pickerSource: 'claude',
    pickerSessions: [],
    calls: [],
    ...overrides,
  };
}

function slackData() {
  return {
    status: { connected: true, connecting: false, user: 'developer', team: 'Example Workspace' },
    pending: {
      available: true,
      channel: { id: 'C0EXAMPLE1', name: 'ezat_claudio', mentions: 0, unread: false },
      mentionsTotal: 0,
      updatedAt: '2026-10-31T09:00:00.000Z',
    },
    threads: {
      available: true,
      enriched: true,
      updatedAt: '2026-10-31T09:00:00.000Z',
      started: [],
      mentions: [],
    },
    watch: slackWatchData(),
  };
}

function watchState({ disabledReason, settings }) {
  if (disabledReason) return 'disabled';
  return settings.paused ? 'paused' : 'running';
}

const isSlackHost = ({ hostname, port }) =>
  port === '' && (hostname === 'slack.com' || hostname.endsWith('.slack.com'));

// The reason codes and their order are the server's. Only the top-level message permalink and the
// app thread link are accepted here, so the other forms the server accepts read as
// `not_a_thread_link`.
function watchLinkRejection(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return 'not_a_link';
  }
  if (/\s/.test(link)) return 'extra_text';
  if (url.protocol !== 'https:') return 'not_https';
  if (url.username || url.password) return 'credentials_not_allowed';
  if (!isSlackHost(url)) return 'not_slack_host';
  return WATCH_ARCHIVE_MESSAGE_PATH.test(url.pathname) ? 'invalid_timestamp' : 'not_a_thread_link';
}

function parseWatchLink(text) {
  const link = text.trim();
  const match = WATCH_PERMALINK.exec(link);
  if (match) return { key: `${match[1]}:${match[2]}.${match[3]}`, link };
  const appThread = WATCH_APP_THREAD.exec(link);
  if (appThread) return { key: `${appThread[1]}:${appThread[2]}`, link };
  return { reason: watchLinkRejection(link) };
}

const hasControlCharacter = (text) =>
  [...text].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });

function watchSettingsErrors({ intervalSeconds, noticeTemplate }) {
  const errors = [];
  const { min, max } = WATCH_INTERVAL_BOUNDS;
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < min || intervalSeconds > max)
    errors.push({
      field: 'slackWatch.intervalSeconds',
      code: 'INVALID_FIELD',
      message: `Interval must be whole seconds from ${min} to ${max}.`,
    });
  if (
    typeof noticeTemplate !== 'string' ||
    noticeTemplate.length > WATCH_TEMPLATE_MAX_LENGTH ||
    hasControlCharacter(noticeTemplate)
  )
    errors.push({
      field: 'slackWatch.noticeTemplate',
      code: 'INVALID_TEMPLATE',
      message: `Notice must be one line of at most ${WATCH_TEMPLATE_MAX_LENGTH} characters.`,
    });
  return errors;
}

// The server answers a failure with its code, the code with underscores as spaces, and any field errors.
const watchFailure = (status, code, errors = []) => ({
  status,
  json: { code, error: code.replaceAll('_', ' '), errors },
});

// Mirrors the server's contract for the Slack routes. Mutations change the fixture's own watch
// state and are recorded in `watch.calls`, so a spec can assert exactly what the card sent.
function slackResponse(url, method, { slack }, body) {
  const watch = slack.watch;
  const { pathname } = url;
  if (method === 'GET') {
    if (pathname === '/api/slack/status') return { json: slack.status };
    if (pathname === '/api/slack/threads') return { json: slack.threads };
    if (pathname === '/api/slack/pending') return { json: slack.pending };
    // The ticket search (any conversation): nothing found unless a spec sets `slack.ticketThreads`.
    if (pathname === '/api/slack/ticket-threads')
      return {
        json: slack.ticketThreads ?? {
          available: true,
          threads: [],
          partial: false,
          truncated: false,
          remaining: 0,
        },
      };
    if (pathname === '/api/slack/thread') {
      const thread = slack.threadReads?.[url.searchParams.get('ts')];
      return {
        json: thread ? { available: true, thread: structuredClone(thread) } : { available: false },
      };
    }
    if (pathname === '/api/slack/watch')
      return {
        json: {
          state: watchState(watch),
          reason: watch.disabledReason,
          settings: structuredClone(watch.settings),
          nextCheckAt: watchState(watch) === 'running' ? watch.nextCheckAt : null,
          links: structuredClone(watch.links),
        },
      };
    if (pathname === '/api/slack/watch/sessions') {
      const attached = new Set(
        watch.links.flatMap((entry) => entry.sessions.map((s) => s.sessionId)),
      );
      return {
        json: {
          source: watch.pickerSource,
          sessions: watch.pickerSessions.map((session) => ({
            ...session,
            attached: attached.has(session.sessionId),
          })),
          ...(watch.attachedNames && { attachedNames: structuredClone(watch.attachedNames) }),
        },
      };
    }
    return null;
  }
  if (!pathname.startsWith('/api/slack/watch/')) return null;
  watch.calls.push({ method, path: pathname, body: structuredClone(body) });
  const action = pathname.slice('/api/slack/watch/'.length);
  const disabled = watchFailure(409, 'WATCH_DISABLED');
  if (method === 'PUT' && action === 'settings') {
    const errors = watchSettingsErrors(body ?? {});
    if (errors.length) return watchFailure(422, 'INVALID_SETTINGS', errors);
    watch.settings.intervalSeconds = body.intervalSeconds;
    watch.settings.noticeTemplate = body.noticeTemplate;
    return { json: { ok: true, settings: structuredClone(watch.settings) } };
  }
  if (method !== 'POST') return null;
  if (action === 'pause' || action === 'resume') {
    watch.settings.paused = action === 'pause';
    return { json: { state: watchState(watch) } };
  }
  if (action === 'check') {
    if (watch.disabledReason) return disabled;
    return { json: { ok: true, state: watchState(watch), checked: true } };
  }
  if (action === 'links') {
    if (watch.disabledReason) return disabled;
    const results = body.links.map((input) => {
      const parsed = parseWatchLink(input);
      if (parsed.reason) return { input, ok: false, reason: parsed.reason };
      const added = !watch.links.some((entry) => entry.key === parsed.key);
      if (added) watch.links.push(watchLinkFromParsed(parsed));
      return { input, ok: true, key: parsed.key, added };
    });
    return { json: { results } };
  }
  if (action === 'remove') {
    if (watch.disabledReason) return disabled;
    const parsed = parseWatchLink(body.link);
    if (parsed.reason) return watchFailure(400, 'INVALID_LINK');
    watch.links = watch.links.filter((entry) => entry.key !== parsed.key);
    return { json: { ok: true } };
  }
  if (action === 'attach' || action === 'detach') {
    if (action === 'attach' && watch.disabledReason) return disabled;
    const parsed = parseWatchLink(body.link);
    if (parsed.reason) return watchFailure(400, 'INVALID_LINK');
    if (!SESSION_ID.test(body.sessionId)) return watchFailure(400, 'INVALID_SESSION');
    let entry = watch.links.find(({ key }) => key === parsed.key);
    if (action === 'attach') {
      if (!entry) watch.links.push((entry = watchLinkFromParsed(parsed)));
      if (!entry.sessions.some(({ sessionId }) => sessionId === body.sessionId))
        entry.sessions.push(watchSession(body.sessionId));
      return {
        json: {
          ok: true,
          key: entry.key,
          inbox: `/home/example/.config/dev-dashboard/slack-watch/inbox/${body.sessionId}.log`,
        },
      };
    }
    if (entry)
      entry.sessions = entry.sessions.filter(({ sessionId }) => sessionId !== body.sessionId);
    return { json: { ok: true } };
  }
  return null;
}

function watchLinkFromParsed({ key, link }) {
  const [channelId, threadTs] = key.split(':');
  return { ...watchLink(channelId, threadTs), link };
}

// The Claude launcher's fake API. `claude.tickets` is what GET /api/claude/tickets lists, by ticket
// key; a ticket with no entry is not started, as on the server. A POST is recorded in `claude.calls`
// and changes `tickets` the way the server's answer would, so a spec can assert what the dialog
// sent and what the icon shows afterwards. Invented data only.
const CLAUDE_ATTACH = { kind: 'attach', command: 'claude attach ab12cd34' };
// The id the fake server mints for a new standalone chat (an invented UUID).
export const CHAT_SESSION_ID = '5b0c7e3a-2d41-4c8e-9f16-0a7d3b9e4c21';
// `goTo` on an entry is `{ investigate, implement, groom }`: each side is `{ kind, command }` for
// that session, or null when nothing of it can be joined. Groom is not a phase of the workflow: the
// entry's `groom` is `{ state, reason }` of its own (`none`, `working`, `waiting`, `done`, `failed`
// or `unknown`) and the top-level `state` and `reason` follow the workflow only.
const CLAUDE_NO_SESSIONS = { investigate: null, implement: null, groom: null };
const CLAUDE_NO_GROOM = { state: 'none', reason: null };

// A question as the card receives one: the asking phase is written only when given, so the existing
// fixtures (three arguments) stay untagged and are labelled with the planning fallback.
export function claudeQuestion(id, question, answer = null, phase) {
  return { id, question, answer, ...(phase !== undefined && { phase }) };
}

// An entry's `unanswered` count and `blocks` follow from its state, phase, flags and questions, as
// the server derives them. While a session works, each phase names the other's reason: the phase
// that runs says a session is running, the other says which phase is. Implement needs the plan
// marked done (`flags.done`) and approved (`flags.approved`, which Approve sets and changed answers
// withdraw) once every question has an answer. `unsent` (the answers are complete
// but were never sent to the session) is not derived: a spec sets it on the entry.
function claudeDerived(entry) {
  const unanswered = entry.questions.filter(({ answer }) => !answer?.trim()).length;
  const planned = entry.flags['investigate-and-plan'] === true;
  const implementing = entry.phase === 'implement-plan';
  const held = {
    working: {
      investigate: implementing ? 'implement_running' : 'session_running',
      implement: implementing ? 'session_running' : 'investigate_running',
      answer: 'session_running',
      resend: 'session_running',
      approve: 'session_running',
    },
    unknown: {
      investigate: 'listing_unavailable',
      implement: 'listing_unavailable',
      answer: 'listing_unavailable',
      resend: 'listing_unavailable',
      approve: 'listing_unavailable',
    },
  }[entry.state];
  // A groom session blocks only another groom launch; the workflow never blocks it nor is blocked.
  const groomState = entry.groom?.state ?? 'none';
  const groom =
    groomState === 'working'
      ? 'session_running'
      : groomState === 'unknown' || entry.state === 'unknown'
        ? 'listing_unavailable'
        : null;
  // An e2e check is another side session, and exists on an entry only once it has a record: the
  // server adds `blocks.e2e` and `goTo.e2e` for those alone, so every other entry keeps its shape.
  const e2eBlock =
    entry.e2e?.state === 'working'
      ? 'session_running'
      : entry.e2e?.state === 'unknown'
        ? 'listing_unavailable'
        : null;
  const review = entry.review ?? { state: 'none', reason: null };
  const reviewBlock =
    review.state === 'working'
      ? 'session_running'
      : review.state === 'unknown'
        ? review.reason
        : null;
  // The server's order: open questions, then answers never sent (a stale `done` cannot be trusted),
  // then a plan not marked done.
  // Re-review is the review session's own: a record the listing shows, neither working nor unknown.
  const rereview =
    review.state === 'none'
      ? 'no_review_session'
      : review.state === 'working'
        ? 'session_running'
        : review.state === 'unknown'
          ? review.reason
          : null;
  const approved = entry.flags.approved === true;
  const planReady = unanswered
    ? 'questions_unanswered'
    : entry.unsent
      ? 'answers_not_sent'
      : entry.flags.done
        ? null
        : 'plan_not_done';
  const implement = planReady ?? (approved ? null : 'not_approved');
  // Approve needs the same ready plan and is open once; Resend needs only a planned, fully answered one.
  const approve = planReady ?? (approved ? 'already_approved' : null);
  const resend = !entry.questions.length
    ? 'no_questions'
    : unanswered
      ? 'questions_unanswered'
      : planned
        ? null
        : 'not_planned';
  return {
    ...entry,
    unanswered,
    unsent: Boolean(entry.unsent),
    groom: entry.groom ?? CLAUDE_NO_GROOM,
    review,
    reviewResentAt: entry.reviewResentAt ?? null,
    blocks: {
      ...(held ?? {
        investigate: null,
        implement: planned ? implement : 'not_planned',
        answer: entry.questions.length ? null : 'no_questions',
        resend,
        approve: planned ? approve : 'not_planned',
      }),
      groom,
      ...(entry.e2e && { e2e: e2eBlock }),
      // The server adds `continue` for a failed workflow session only: null while the CLI still
      // lists it, `session_not_found` when it is missing.
      ...(entry.state === 'failed' && {
        continue: entry.reason === 'session_missing' ? 'session_not_found' : null,
      }),
      review: reviewBlock,
      rereview,
    },
  };
}

// One ticket's entry in the shape GET /api/claude/tickets returns. Pass `flags`, `questions`,
// `goTo`, `phase`, `unsent` or `groom` to override the first-launch defaults.
export function claudeEntry(state, reason, overrides = {}) {
  return claudeDerived({
    phase: 'investigate-and-plan',
    state,
    reason,
    flags: { 'investigate-and-plan': false, 'implement-plan': false, done: false, approved: false },
    approvedAt: null,
    questions: [],
    goTo: CLAUDE_NO_SESSIONS,
    ...overrides,
  });
}

// The prompt editor's fake: the three prompt files by name, each an entry as GET /api/claude/prompts
// lists it. `source` is `default` (no file; the built-in text), `custom` (a usable file) or `unusable`
// (a file that cannot be used; the built-in text is shown so a fix can be saved). The texts are
// invented and short; the built-ins hold the placeholders the real ones do, so none of them warns.
const CLAUDE_PROMPT_LABELS = {
  investigate: 'Investigate and plan prompt',
  implement: 'Implement plan prompt',
  answers: 'Answers message',
  approve: 'Approval message',
  rereview: 'Re-review message',
  groom: 'Groom ticket prompt',
};
const CLAUDE_HARNESS_PLACEHOLDERS = ['{SKILL}', '{ASK_TOOL}'];
const CLAUDE_PROMPT_PLACEHOLDERS = [
  '{KEY}',
  '{SLUG}',
  '{STATUS_FILE}',
  ...CLAUDE_HARNESS_PLACEHOLDERS,
];
export const CLAUDE_PROMPT_DEFAULTS = {
  investigate: 'Work out the plan for {KEY} and record progress in {STATUS_FILE}.',
  implement: 'Build the plan for {KEY} in the folder {SLUG} and record progress in {STATUS_FILE}.',
  answers:
    'The answers for {KEY} changed. Changes: {CHANGE}. Questions: {QUESTION_IDS}. Update the plan and write {STATUS_FILE}.',
  approve:
    'The user approved the plan for {KEY}. Check it once more and set done in {STATUS_FILE}.',
  rereview: 'The user asks for a re-review of {KEY}. Review its linked pull requests again.',
  // Grooming has no status file: its built-in text and placeholders never mention one.
  groom: 'Groom ticket {KEY} and write the result under the folder {SLUG} as groom.md.',
};

export function claudePromptEntry(name, source = 'default', text = CLAUDE_PROMPT_DEFAULTS[name]) {
  return {
    name,
    label: CLAUDE_PROMPT_LABELS[name],
    source,
    text: source === 'custom' ? text : CLAUDE_PROMPT_DEFAULTS[name],
    placeholders:
      name === 'answers'
        ? [
            '{KEY}',
            '{SLUG}',
            '{STATUS_FILE}',
            '{QUESTION_IDS}',
            '{CHANGE}',
            ...CLAUDE_HARNESS_PLACEHOLDERS,
          ]
        : name === 'groom' || name === 'rereview'
          ? ['{KEY}', '{SLUG}', ...CLAUDE_HARNESS_PLACEHOLDERS]
          : CLAUDE_PROMPT_PLACEHOLDERS,
  };
}

// What the server answers when it cannot write or remove a prompt file (a folder in its place, a
// prompts folder it cannot write to): a failed Claude action with the reason `prompt_not_changed`,
// for Save and Reset alike. A spec queues it in `prompts.failures`.
export const claudePromptNotChanged = () =>
  claudeFailure(502, 'CLAUDE_FAILED', ['prompt_not_changed']);

// `sends` is a queue of outcomes the next answers saves report as `send`, for a spec that needs a
// failure or a skip the fake would not choose itself. `prompts.failures` is a queue of responses
// the next requests to the prompt routes get instead of the fake's own answer, whatever the method.
function claudeData() {
  return {
    listing: 'ok',
    tickets: {},
    // The last time each session was written to, by ticket key then phase: the `lastActive` GET
    // /api/claude/tickets sends beside the tickets (ISO strings, sparse; a spec sets the ones it needs).
    lastActive: {},
    // The standalone chats and the session ids GET /api/claude/tickets sends beside the tickets:
    // `chats` as the server lists them, `sessionIds` as `{ [key]: { [phase]: uuid } }` (sparse).
    chats: [],
    sessionIds: {},
    acpSessions: [],
    // What GET /api/active-sprint-tickets knows: the tickets Jira puts in an active sprint, each
    // one's Jira status name, and whether Jira can say (`available: false` is an unreachable or
    // unconfigured Jira). `asks` logs each key list.
    activeSprint: { available: true, keys: [], statuses: {}, asks: [] },
    // What GET /api/claude/usage knows: `sessions` is `{ [uuid]: { tokens, models, messages, complete } }`
    // (a session not set reads as an empty, complete tally) and `asks` logs each id list.
    usage: { sessions: {}, asks: [] },
    calls: [],
    sends: [],
    // The Markdown each ticket's sessions left, by ticket key then file name: `{ [key]: { [name]: text } }`.
    artifacts: {},
    // ticket key -> { run id: report text }, what /api/claude/proofs and /proof answer from.
    proofs: {},
    prompts: {
      entries: Object.fromEntries(
        Object.keys(CLAUDE_PROMPT_LABELS).map((name) => [name, claudePromptEntry(name)]),
      ),
      failures: [],
    },
    acp: {
      defaultAgent: 'claude',
      agents: [
        { id: 'claude', label: 'Claude Code', defaultCommand: 'claude-agent-acp', available: true },
        { id: 'codex', label: 'Codex', defaultCommand: 'codex-acp', available: true },
        { id: 'opencode', label: 'OpenCode', defaultCommand: 'opencode acp', available: true },
        { id: 'antigravity', label: 'Antigravity', defaultCommand: 'agy acp', available: true },
      ],
      responses: [],
      cancelResponse: null,
      nextSessionNum: 1,
    },
  };
}

const claudeFailure = (status, code, errors = []) => ({
  status,
  json: { code, error: code.replaceAll('_', ' '), errors },
});

// What the server's send step reports for an entry whose answers were just saved: nothing goes to
// the session until every question has an answer and the plan has been written.
function claudeSend(entry) {
  if (entry.unanswered) return { status: 'skipped', reason: 'incomplete' };
  if (entry.flags['investigate-and-plan'] !== true)
    return { status: 'skipped', reason: 'not_planned' };
  return { status: 'sent' };
}

// Only the paths the specs drive are modelled: a launch of either phase that starts a session, and
// answers that fill in existing questions. Anything else is left unanswered, so the run aborts it
// as unexpected network and the spec's author extends this.
// GET lists the three prompts; PUT saves one as a custom file (trimmed, non-empty, at most 20,000
// characters, as the server checks); DELETE removes the file so the built-in text applies again.
// A PUT or a DELETE is recorded in `claude.calls`.
function claudePromptsResponse(pathname, method, { prompts, calls }, body) {
  const names = Object.keys(CLAUDE_PROMPT_LABELS).join('|');
  const [, name] = pathname.match(new RegExp(`^/api/claude/prompts(?:/(${names}))?$`)) ?? [];
  if (!pathname.startsWith('/api/claude/prompts') || (pathname !== '/api/claude/prompts' && !name))
    return null;
  if (method !== 'GET') calls.push({ method, path: pathname, body: structuredClone(body) });
  const failure = prompts.failures.shift();
  if (failure) return failure;
  if (method === 'GET' && !name)
    return {
      json: {
        ok: true,
        prompts: Object.keys(CLAUDE_PROMPT_LABELS).map((each) =>
          structuredClone(prompts.entries[each]),
        ),
      },
    };
  if (method === 'PUT' && name) {
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 20_000) return claudeFailure(400, 'INVALID_PROMPT');
    prompts.entries[name] = claudePromptEntry(name, 'custom', text);
    return { json: { ok: true, prompt: structuredClone(prompts.entries[name]) } };
  }
  if (method === 'DELETE' && name) {
    prompts.entries[name] = claudePromptEntry(name);
    return { json: { ok: true, prompt: structuredClone(prompts.entries[name]) } };
  }
  return null;
}

const CLAUDE_EXTRA_PROMPT_DEFAULTS = {
  continue: 'Continue working on {KEY} and update {STATUS_FILE}.',
  e2e: 'Run e2e-ticket-check for {KEY} on port {PORT} (e2e-{SLUG}).',
  'request-review': 'Get ticket {KEY} ready for code review in {SLUG}.',
};
const CLAUDE_STATUS_FILE_PROMPTS = new Set([
  'investigate',
  'implement',
  'answers',
  'answers-implement',
  'approve',
  'continue',
]);

function renderClaudePrompt(url, { prompts }, devtools) {
  const failure = prompts.failures.shift();
  if (failure) return failure;
  const key = url.searchParams.get('key') ?? '';
  const name = url.searchParams.get('name') ?? '';
  const browserId = url.searchParams.get('browserId');
  const entry = prompts.entries[name];
  const fallback = CLAUDE_EXTRA_PROMPT_DEFAULTS[name];
  if (!/^[A-Z]{1,10}-\d{1,7}$/.test(key)) return claudeFailure(400, 'INVALID_TICKET');
  if (!entry && !fallback) return claudeFailure(400, 'INVALID_PROMPT');
  if (entry?.source === 'unusable')
    return claudeFailure(409, 'CLAUDE_REFUSED', ['prompt_unreadable']);
  let port;
  if (browserId !== null) {
    if (name !== 'e2e' || !/^b-[0-9a-f]{8}$/.test(browserId))
      return claudeFailure(400, 'INVALID_TICKET');
    const browser = (devtools.browsers ?? []).find(({ id }) => id === browserId);
    if (!browser) return claudeFailure(409, 'CLAUDE_REFUSED', ['browser_not_found']);
    if (browser.status !== 'running')
      return claudeFailure(409, 'CLAUDE_REFUSED', ['browser_not_running']);
    port = browser.port;
  }
  const values = {
    KEY: key,
    SLUG: key.toLowerCase(),
    SKILL: 'skill',
    ASK_TOOL: 'a question tool',
    ...(CLAUDE_STATUS_FILE_PROMPTS.has(name) && {
      STATUS_FILE: `/tmp/claude/${key}/status.json`,
    }),
    ...(port !== undefined && { PORT: String(port) }),
  };
  const template = entry ? entry.text : fallback;
  const text = template.replace(/\{([A-Z_]+)\}/g, (match, token) =>
    Object.hasOwn(values, token) ? values[token] : match,
  );
  return { json: { ok: true, key, name, text } };
}

function claudeResponse(url, method, { claude, devtools }, body) {
  const { pathname } = url;
  if (method === 'GET' && pathname === '/api/claude/prompt')
    return renderClaudePrompt(url, claude, devtools);
  const prompts = claudePromptsResponse(pathname, method, claude, body);
  if (prompts) return prompts;
  if (method === 'GET' && pathname === '/api/claude/artifacts') {
    const key = url.searchParams.get('key');
    const files = Object.entries(claude.artifacts[key] ?? {})
      .sort(([a], [b]) => (a === '02-plan.md' ? -1 : b === '02-plan.md' ? 1 : a.localeCompare(b)))
      .map(([name, text]) => ({
        name,
        size: text.length,
        updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
      }));
    return { json: { ok: true, key, files } };
  }
  if (method === 'GET' && pathname === '/api/claude/artifact') {
    const key = url.searchParams.get('key');
    const name = url.searchParams.get('name');
    const text = claude.artifacts[key]?.[name];
    if (text === undefined) return claudeFailure(404, 'ARTIFACT_NOT_FOUND');
    claude.artifactReads = [...(claude.artifactReads ?? []), `${key}/${name}`];
    return {
      json: {
        ok: true,
        key,
        name,
        size: text.length,
        updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
        text,
      },
    };
  }
  if (method === 'GET' && pathname === '/api/claude/proofs') {
    const key = url.searchParams.get('key');
    // Later in the object is newer: the real route answers newest first.
    const runs = Object.entries(claude.proofs[key] ?? {})
      .reverse()
      .map(([run, text], index) => ({
        run,
        name: 'report.md',
        size: text.length,
        updatedAt: new Date(Date.now() - 3_600_000 * (index + 1)).toISOString(),
      }));
    return { json: { ok: true, key, runs } };
  }
  if (method === 'GET' && pathname === '/api/claude/proof') {
    const key = url.searchParams.get('key');
    const run = url.searchParams.get('run');
    const text = claude.proofs[key]?.[run];
    if (text === undefined) return claudeFailure(404, 'ARTIFACT_NOT_FOUND');
    return {
      json: {
        ok: true,
        key,
        run,
        name: 'report.md',
        size: text.length,
        updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
        text,
      },
    };
  }
  if (method === 'GET' && pathname === '/api/claude/usage') {
    const asked = (url.searchParams.get('sessions') || '').split(',').filter(Boolean);
    claude.usage.asks.push(asked);
    const empty = { tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, models: {} };
    return {
      json: {
        sessions: Object.fromEntries(
          asked.map((id) => [
            id,
            claude.usage.sessions[id] ?? { ...empty, messages: 0, complete: true },
          ]),
        ),
      },
    };
  }
  if (method === 'GET' && pathname === '/api/active-sprint-tickets') {
    const asked = (url.searchParams.get('keys') || '').split(',').filter(Boolean);
    const sprint = claude.activeSprint;
    sprint.asks.push(asked);
    return {
      json: sprint.available
        ? {
            available: true,
            keys: asked.filter((key) => sprint.keys.includes(key)),
            statuses: Object.fromEntries(
              asked
                .filter((key) => key in (sprint.statuses ?? {}))
                .map((key) => [key, sprint.statuses[key]]),
            ),
          }
        : { available: false, reason: 'jira_unavailable', keys: [], statuses: {} },
    };
  }
  if (method === 'GET' && pathname === '/api/claude/acp/agents')
    return {
      json: {
        ok: true,
        defaultAgent: claude.acp?.defaultAgent ?? 'claude',
        agents: structuredClone(claude.acp?.agents ?? []),
      },
    };
  if (method === 'GET' && pathname === '/api/claude/tickets')
    return {
      json: {
        listing: claude.listing,
        updatedAt: '2026-10-08T09:00:00.000Z',
        tickets: structuredClone(claude.tickets),
        lastActive: structuredClone(claude.lastActive),
        chats: structuredClone(claude.chats),
        sessionIds: structuredClone(claude.sessionIds),
        ...(claude.acpSessions?.length && { acpSessions: structuredClone(claude.acpSessions) }),
      },
    };
  if (method !== 'POST') return null;
  claude.calls.push({ method, path: pathname, body: structuredClone(body) });
  // The chat routes: a send without a session starts a standalone chat (the server mints its id, here
  // CHAT_SESSION_ID) and answers once the turn has spawned; a stop answers ok. What the turn then
  // says comes on the chat stream, which a spec drives (see `chatSay` in fixtures.js).
  if (pathname === '/api/claude/chat/send') {
    const session = body?.session ?? CHAT_SESSION_ID;
    const now = new Date().toISOString();
    const agentMeta =
      body?.agent || body?.command
        ? {
            agent: body.agent ?? 'custom',
            label:
              claude.acp?.agents?.find((item) => item.id === body.agent)?.label ??
              (body.agent === 'custom' ? 'Custom command' : body.agent),
            command: body.command ?? '',
          }
        : null;
    const chat = body?.session
      ? null
      : {
          id: session,
          title: String(body?.message ?? '')
            .split('\n')[0]
            .slice(0, 60),
          state: 'working',
          createdAt: now,
          lastActiveAt: now,
          goTo: null,
          ...(agentMeta && { acp: agentMeta }),
        };
    if (chat) claude.chats.push(chat);
    return { json: { ok: true, session, chat } };
  }
  if (pathname === '/api/claude/chat/stop') return { json: { ok: true } };
  if (pathname === '/api/claude/chat/permission') {
    if (claude.permissionResponse) return claude.permissionResponse;
    return { json: { ok: true } };
  }
  if (pathname === '/api/claude/acp/prompt') {
    const queued = claude.acp?.responses?.shift();
    if (queued) return typeof queued === 'function' ? queued(body) : queued;
    const agent = body?.agent ?? 'claude';
    const command = body?.command ?? 'claude-agent-acp';
    const sessionId = body?.sessionId ?? `acp-sess-${claude.acp.nextSessionNum++}`;
    return {
      json: {
        ok: true,
        agent,
        command,
        sessionId,
        resumed: Boolean(body?.sessionId),
        text: `ACP (${agent}): ${body?.prompt ?? ''}`,
        truncated: false,
        stopReason: 'end_turn',
      },
    };
  }
  if (pathname === '/api/claude/acp/cancel') {
    if (claude.acp?.cancelResponse) return claude.acp.cancelResponse;
    return { json: { ok: true } };
  }
  if (pathname === '/api/claude/stop') {
    const acpSession = claude.acpSessions?.find((item) => item.sessionId === body?.session);
    if (acpSession) acpSession.state = 'failed';
    return { json: { ok: true } };
  }
  if (pathname === '/api/claude/launch' && body?.phase === 'pr-review-transact') {
    const current = claude.tickets[body.key] ?? claudeEntry('none', null, { phase: null });
    if (current.blocks.review) return claudeFailure(409, 'CLAUDE_REFUSED', [current.blocks.review]);
    const ticket = claudeDerived({
      ...current,
      review: { state: 'working', reason: 'starting' },
    });
    claude.tickets[body.key] = ticket;
    return {
      json: {
        ok: true,
        key: body.key,
        phase: 'pr-review-transact',
        name: `${body.key}-pr-review-transact`,
        id: 'ab12cd34',
        ticket: structuredClone(ticket),
      },
    };
  }
  if (pathname === '/api/claude/launch' && body?.phase === 'e2e-ticket-check') {
    // The launcher's own refusals, in its order: the listing, its own working session, then the
    // browser the DevTools registry holds under the posted id (a stopped one is refused too).
    const current = claude.tickets[body.key] ?? claudeEntry('none', null);
    const browser = devtools?.browsers.find(({ id }) => id === body.browserId);
    const refusal =
      claude.listing !== 'ok'
        ? 'listing_unavailable'
        : current.e2e?.state === 'working'
          ? 'session_running'
          : !browser
            ? 'browser_not_found'
            : browser.status !== 'running'
              ? 'browser_not_running'
              : null;
    // An unavailable listing is a failure (502) in the launcher, every other reason a refusal (409).
    if (refusal === 'listing_unavailable') return claudeFailure(502, 'CLAUDE_FAILED', [refusal]);
    if (refusal) return claudeFailure(409, 'CLAUDE_REFUSED', [refusal]);
    // Like groom, an e2e check has a session and a record of its own and leaves the workflow alone.
    const ticket = claudeDerived({
      ...current,
      e2e: { state: 'working', reason: 'starting' },
      goTo: { ...current.goTo, e2e: CLAUDE_ATTACH },
    });
    claude.tickets[body.key] = ticket;
    return {
      json: {
        ok: true,
        key: body.key,
        phase: 'e2e-ticket-check',
        name: `${body.key}-e2e-ticket-check`,
        id: 'ab12cd34',
        ticket: structuredClone(ticket),
      },
    };
  }
  if (pathname === '/api/claude/launch' && body?.phase === 'groom') {
    // Grooming has a session and a record of its own and leaves the workflow's entry as it was.
    const current = claude.tickets[body.key] ?? claudeEntry('none', null);
    const ticket = claudeDerived({
      ...current,
      groom: { state: 'working', reason: 'starting' },
      goTo: { ...current.goTo, groom: CLAUDE_ATTACH },
    });
    claude.tickets[body.key] = ticket;
    return {
      json: {
        ok: true,
        key: body.key,
        phase: 'groom',
        name: `${body.key}-groom`,
        id: 'ab12cd34',
        ticket: structuredClone(ticket),
      },
    };
  }
  if (
    pathname === '/api/claude/launch' &&
    ['investigate-and-plan', 'implement-plan'].includes(body?.phase)
  ) {
    // An implement launch keeps the plan's flag and questions; only an investigate launch resets them.
    // Either keeps the groom record and its session.
    const current = claude.tickets[body.key];
    const earlier = body.phase === 'implement-plan' ? current : null;
    const ticket = claudeEntry('working', 'starting', {
      phase: body.phase,
      groom: current?.groom ?? CLAUDE_NO_GROOM,
      review: current?.review ?? { state: 'none', reason: null },
      // The launched phase has a live session; an implement launch keeps the investigate side.
      goTo: {
        investigate:
          body.phase === 'implement-plan' ? (earlier?.goTo?.investigate ?? null) : CLAUDE_ATTACH,
        implement: body.phase === 'implement-plan' ? CLAUDE_ATTACH : null,
        groom: current?.goTo?.groom ?? null,
      },
      ...(earlier && {
        flags: { ...earlier.flags, 'implement-plan': false },
        questions: earlier.questions,
      }),
    });
    claude.tickets[body.key] = ticket;
    return {
      json: {
        ok: true,
        key: body.key,
        phase: body.phase,
        name: body.key,
        id: 'ab12cd34',
        ticket: structuredClone(ticket),
      },
    };
  }
  if (pathname === '/api/claude/answers') {
    const entry = claude.tickets[body?.key];
    if (!entry) return claudeFailure(400, 'INVALID_ANSWER');
    for (const [id, value] of Object.entries(body.answers)) {
      const question = entry.questions.find((candidate) => candidate.id === id);
      if (question) question.answer = value === '' ? null : value;
    }
    const answered = claudeDerived(entry);
    const send = claude.sends.shift() ?? claudeSend(answered);
    // A notice that was sent is acted on at once: the session updates the plan and marks it done.
    // Answers that changed revise the plan, which withdraws the approval; a resend alone does not.
    const revised = Object.keys(body.answers).length > 0;
    const ticket =
      send.status === 'sent'
        ? claudeDerived({
            ...answered,
            state: 'done',
            reason: 'plan_ready',
            flags: {
              ...answered.flags,
              done: true,
              approved: revised ? false : answered.flags.approved === true,
            },
            approvedAt: revised ? null : (answered.approvedAt ?? null),
            unsent: false,
          })
        : answered;
    claude.tickets[body.key] = ticket;
    return { json: { ok: true, key: body.key, ticket: structuredClone(ticket), send } };
  }
  if (pathname === '/api/claude/rereview') {
    const entry = claude.tickets[body?.key];
    if (!entry) return claudeFailure(400, 'INVALID_TICKET');
    if (entry.blocks.rereview) return claudeFailure(409, 'CLAUDE_REFUSED', [entry.blocks.rereview]);
    const send = claude.sends.shift() ?? { status: 'sent' };
    const ticket =
      send.status === 'sent'
        ? claudeDerived({ ...entry, reviewResentAt: '2026-10-08T09:00:00.000Z' })
        : entry;
    claude.tickets[body.key] = ticket;
    return { json: { ok: true, key: body.key, ticket: structuredClone(ticket), send } };
  }
  if (pathname === '/api/claude/continue') {
    const entry = claude.tickets[body?.key];
    if (!entry) return claudeFailure(400, 'INVALID_TICKET');
    if (entry.blocks.continue !== null)
      return claudeFailure(409, 'CLAUDE_REFUSED', [entry.blocks.continue ?? 'not_failed']);
    const send = claude.sends.shift() ?? { status: 'sent' };
    // The resumed session works at once; nothing else on the entry changes.
    const ticket =
      send.status === 'sent'
        ? claudeDerived({ ...entry, state: 'working', reason: 'running' })
        : entry;
    claude.tickets[body.key] = ticket;
    return { json: { ok: true, key: body.key, ticket: structuredClone(ticket), send } };
  }
  if (pathname === '/api/claude/approve') {
    const entry = claude.tickets[body?.key];
    if (!entry) return claudeFailure(400, 'INVALID_TICKET');
    if (entry.blocks.approve) return claudeFailure(409, 'CLAUDE_REFUSED', [entry.blocks.approve]);
    const send = claude.sends.shift() ?? { status: 'sent' };
    // The session re-checks the plan and marks it done again at once.
    const ticket =
      send.status === 'sent'
        ? claudeDerived({
            ...entry,
            flags: { ...entry.flags, approved: true },
            approvedAt: '2026-10-08T09:00:00.000Z',
          })
        : entry;
    claude.tickets[body.key] = ticket;
    return { json: { ok: true, key: body.key, ticket: structuredClone(ticket), send } };
  }
  return null;
}

// Mirrors the server's contract for the DevTools routes. A launch appends `nextLaunch` under the
// posted label and URL, and Stop/Start flip the record's status, so the panel's own re-read is what
// turns a tile. Every POST is recorded in `calls`, in order. Subscribing a browser to the live-view
// stream is refused for one that is unknown or stopped, as the server does, and otherwise held in
// `subscriptions` until it is unsubscribed (or the stream closes: see the mock EventSource).
function devtoolsResponse(url, method, { devtools }, body) {
  const { pathname } = url;
  if (method === 'GET' && pathname === '/api/devtools/browsers')
    return { json: { browsers: structuredClone(devtools.browsers) } };
  if (method !== 'POST') return null;
  // The live-view stream's subscriptions are kept apart from `calls`, which stay the browser actions
  // and the viewer's input, so a spec reading the last of them is not disturbed by a tile scrolling.
  if (
    pathname === '/api/devtools/stream/subscribe' ||
    pathname === '/api/devtools/stream/unsubscribe'
  ) {
    devtools.streamCalls.push({ path: pathname, body: structuredClone(body) });
    const browser = devtools.browsers.find((entry) => entry.id === body?.id);
    if (pathname.endsWith('/unsubscribe')) {
      delete devtools.subscriptions[body?.id];
      return { json: { ok: true } };
    }
    if (!browser)
      return {
        status: 404,
        json: { code: 'UNKNOWN_BROWSER', error: 'UNKNOWN BROWSER', errors: [] },
      };
    if (browser.status !== 'running')
      return {
        status: 409,
        json: { code: 'BROWSER_NOT_RUNNING', error: 'BROWSER NOT RUNNING', errors: [] },
      };
    devtools.subscriptions[body.id] = body.quality;
    return { json: { ok: true } };
  }
  devtools.calls.push({ method, path: pathname, body: structuredClone(body) });
  if (pathname === '/api/devtools/browsers') {
    const { id, port } = devtools.nextLaunch;
    const browser = {
      id,
      label: body?.label?.trim() || `Browser ${id.slice(2, 6)}`,
      port,
      pid: 41002,
      profileDir: `/home/example/.config/dev-dashboard/browsers/${id}/profile`,
      url: body?.url || DEFAULT_DEVTOOLS_URL,
      startedAt: '2026-11-11T09:30:00.000Z',
      status: 'running',
      // As the backend stores it: the field exists only for a browser launched with a window.
      ...(body?.headed === true ? { headed: true } : {}),
    };
    devtools.browsers.push(browser);
    return { json: { ok: true, browser: structuredClone(browser) } };
  }
  if (pathname === '/api/devtools/browsers/start' || pathname === '/api/devtools/browsers/stop') {
    const browser = devtools.browsers.find((entry) => entry.id === body?.id);
    if (!browser)
      return {
        status: 404,
        json: { code: 'UNKNOWN_BROWSER', error: 'UNKNOWN BROWSER', errors: [] },
      };
    const starting = pathname.endsWith('/start');
    browser.status = starting ? 'running' : 'stopped';
    browser.pid = starting ? 41003 : null;
    if (!starting) delete devtools.subscriptions[browser.id]; // a stopped browser's stream ends
    return { json: { ok: true, browser: structuredClone(browser) } };
  }
  // Input and tab choices are only recorded: what the viewer sent is the contract under test, and
  // a spec plays the server's side by emitting the `tabs` and `status` it would answer with.
  if (pathname === '/api/devtools/browsers/input' || pathname === '/api/devtools/browsers/tab')
    return { json: { ok: true } };
  if (pathname === '/api/devtools/browsers/remove') {
    const before = devtools.browsers.length;
    devtools.browsers = devtools.browsers.filter((entry) => entry.id !== body?.id);
    delete devtools.subscriptions[body?.id];
    if (devtools.browsers.length === before)
      return {
        status: 404,
        json: { code: 'UNKNOWN_BROWSER', error: 'UNKNOWN BROWSER', errors: [] },
      };
    return { json: { ok: true, id: body?.id } };
  }
  return null;
}

// GET /api/health when every integration has answered well. A spec sets `data.health` to the whole
// body (see `degradedHealth`) to show a board note.
export const healthyIntegrations = () => ({
  generatedAt: '2026-11-14T10:00:00.000Z',
  integrations: Object.fromEntries(
    ['github', 'jira', 'slack'].map((name) => [
      name,
      { status: 'ok', lastOkAt: '2026-11-14T09:59:00.000Z', lastFailure: null },
    ]),
  ),
});

// The same body with `name` degraded for `kind` (`auth`, `rate_limit`, `upstream`, `timeout`, `network`).
export function degradedHealth(name, kind, retryAfterSec = null) {
  const health = healthyIntegrations();
  health.integrations[name] = {
    status: 'degraded',
    lastOkAt: '2026-11-14T09:00:00.000Z',
    lastFailure: { kind, status: null, at: '2026-11-14T09:59:30.000Z', retryAfterSec },
  };
  return health;
}

export function apiResponse(url, method, data, body) {
  if (
    data.statefulSettings &&
    ['/api/settings', '/api/settings/validate'].includes(url.pathname) &&
    ['PUT', 'POST'].includes(method)
  ) {
    if (body?.expectedRevision !== data.settings.revision)
      return {
        status: 409,
        json: { code: 'REVISION_CONFLICT', error: 'Settings changed elsewhere' },
      };
    if (method === 'PUT') {
      for (const field of ['github', 'jira', 'local', 'minPrApprover'])
        data.settings[field] = structuredClone(body[field]);
    }
    const revision = data.settings.revision + 1;
    data.settings.revision = revision;
    data.config.setup = {
      ...data.config.setup,
      ...(method === 'POST' ? data.nextValidationSetup : {}),
      revision,
    };
    data.settings.setup = structuredClone(data.config.setup);
    delete data.nextValidationSetup;
    return { json: structuredClone(data.settings) };
  }
  if (url.pathname.startsWith('/api/slack/') && data.slack)
    return slackResponse(url, method, data, body);
  if (
    (url.pathname.startsWith('/api/claude/') || url.pathname === '/api/active-sprint-tickets') &&
    data.claude
  )
    return claudeResponse(url, method, data, body);
  if (url.pathname.startsWith('/api/devtools/') && data.devtools)
    return devtoolsResponse(url, method, data, body);
  if (method === 'GET') {
    if (url.pathname === '/api/config') return { json: data.config };
    if (url.pathname === '/api/settings') return { json: data.settings };
    if (url.pathname === '/api/services') return { json: { services: data.services } };
    if (url.pathname === '/api/health') return { json: data.health ?? healthyIntegrations() };
    const worktrees = url.pathname.match(/^\/api\/repos\/([^/]+)\/worktrees$/);
    if (worktrees) {
      const dir = decodeURIComponent(worktrees[1]);
      if (data.worktrees?.[dir]) return { json: data.worktrees[dir] };
      if (data.services?.some((service) => service.dir === dir))
        return {
          json: { dir, worktrees: [{ path: `/repos/${dir}`, label: 'master', isMain: true }] },
        };
    }
    if (url.pathname === '/api/team-velocity') return { json: data.teamVelocity };
    if (url.pathname === '/api/sprints' && data.sprintBoard)
      return {
        json: {
          teams: structuredClone(data.sprintBoard.teams),
          truncated: data.sprintBoard.truncated ?? false,
          updatedAt: data.sprintBoard.updatedAt,
        },
      };
    if (url.pathname === '/api/sprint-tickets' && data.sprintBoard)
      return sprintTicketsResponse(url, data.sprintBoard);
    if (url.pathname === '/api/prs') return { json: data.prs };
    if (url.pathname === '/api/review-tickets') return { json: data.reviewTickets };
    if (url.pathname === '/api/spec-reviews') return { json: data.specReviews };
    if (url.pathname === '/api/ticket-prs') return { json: data.ticketPrs };
    if (url.pathname === '/api/ticket-specs') return { json: data.ticketSpecs };
    if (url.pathname === '/api/my-tickets') {
      const includeDone = url.searchParams.get('includeDone') === '1';
      const tickets = data.tickets.tickets.filter(
        (ticket) => includeDone || ticket.statusCategory !== 'Done',
      );
      const groupsByCategory = {};
      for (const ticket of tickets) (groupsByCategory[ticket.statusCategory] ||= []).push(ticket);
      return {
        json: { ...data.tickets, tickets, groupsByCategory, total: tickets.length, includeDone },
      };
    }
    if (url.pathname === '/api/releases' && data.releases)
      return releasesResponse(url, data.releases);
    if (url.pathname === '/api/pr-diff') return { json: data.diff };
    const log = url.pathname.match(/^\/api\/logs\/([^/]+)$/);
    if (log && Object.hasOwn(data.logs, log[1])) {
      const value = url.searchParams.get('lines')?.trim();
      const lines = value && !/[^0-9]/.test(value) ? Number(value) : NaN;
      const count = Number.isSafeInteger(lines) ? lines : data.config.defaultTailLines;
      return {
        contentType: 'text/plain',
        body:
          count === 0 ? data.logs[log[1]] : data.logs[log[1]].split('\n').slice(-count).join('\n'),
      };
    }
  }
  if (method === 'PUT' && url.pathname === '/api/settings')
    return data.saveResponse || { json: data.settings };
  if (method === 'POST' && url.pathname === '/api/releases/scripts' && data.releaseScripts)
    return {
      json: {
        ...data.releaseScripts,
        updatedAt: '2026-10-08T09:00:00.000Z',
      },
    };
  if (method === 'POST' && url.pathname === '/api/settings/validate')
    return data.validateResponse || { json: { ...data.settings, setup: data.config.setup } };
  const checkout = url.pathname.match(/^\/api\/repos\/([^/]+)\/checkout$/);
  if (method === 'PUT' && checkout) {
    const dir = decodeURIComponent(checkout[1]);
    if (data.services?.some((service) => service.dir === dir))
      return {
        json: {
          ok: true,
          dir,
          checkout: body?.path,
          checkoutLabel: body?.path === `/repos/${dir}` ? null : body?.path.split('/').pop(),
          restarted: [],
        },
      };
  }
  const control = url.pathname.match(/^\/api\/services\/([^/]+)\/(start|stop|restart)$/);
  if (method === 'POST' && control && data.services.some((service) => service.id === control[1])) {
    return { json: { ok: true } };
  }
  return null;
}

export function settingsData(mode = 'fresh') {
  const data = dashboardData();
  data.config.setup = {
    ready: false,
    revision: 1,
    origin: mode === 'migration' ? 'legacy' : 'fresh',
    errors: [
      { field: 'credentials.jira', code: 'REQUIRED', message: 'Add a Jira token to finish setup' },
    ],
    connection: { state: mode === 'migration' ? 'legacy-unverified' : 'unverified' },
  };
  data.settings.origin = data.config.setup.origin;
  data.settings.credentials.jira.present = false;
  if (mode === 'fresh') {
    data.settings.github.repos = [];
    data.settings.jira.baseUrl = '';
    data.settings.jira.email = '';
    data.settings.credentials.github.present = false;
  }
  return data;
}
