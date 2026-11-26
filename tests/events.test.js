import test from 'node:test';
import assert from 'node:assert/strict';
import { createEvents, classify, listenArgs, PR_EVENTS, CHECK_SUITE, LISTEN_S, EXEC_TIMEOUT_MS } from '../mods/pr-flow/events.js';
import { createTracker } from '../mods/pr-flow/tracker.js';

const URL = 'https://github.com/o/r/pull/7';
const DISABLED = { code: 1, stdout: '', stderr: 'event subscriptions are in preview and not enabled for this account: HTTP 403: Event subscriptions are not enabled for this account (https://api.github.com/event-subscriptions)\n' };

function setup(results, { enabled = true } = {}) {
  let clock = 1_000_000;
  const calls = [];
  const exec = async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return results.shift() ?? { code: 8, stdout: '', stderr: '' }; };
  const events = createEvents({ exec, now: () => clock, enabled });
  return { events, calls, advance: (ms) => { clock += ms; } };
}

test('listens to every PR event type, within the app exec limit', () => {
  const args = listenArgs(URL);
  assert.deepEqual(args.slice(0, 4), ['event', 'listen', '--resource', URL]);
  assert.equal(args[args.indexOf('--event') + 1], PR_EVENTS.join(','));
  assert.equal(args[args.indexOf('--timeout') + 1], `${LISTEN_S}s`);
  assert.ok(EXEC_TIMEOUT_MS <= 600_000 && EXEC_TIMEOUT_MS > LISTEN_S * 1000);
});

test('classifies events, timeouts, a refusing account and other failures', () => {
  assert.deepEqual(classify({ code: 0, stdout: 'com.github.pull_request.head.changed.v1\n' }), { kind: 'event', type: 'com.github.pull_request.head.changed.v1' });
  assert.deepEqual(classify({ code: 8, stdout: '' }), { kind: 'timeout' });
  assert.equal(classify(DISABLED).kind, 'disabled');
  assert.equal(classify({ code: 1, stderr: 'unknown command "event" for "gh"' }).kind, 'disabled');
  assert.equal(classify({ code: 1, stderr: 'HTTP 429: too many subscriptions' }).kind, 'error');
  // The 404 for a PR you can't see is a per-PR failure, not a refusal of the whole feature.
  assert.equal(classify({ code: 1, stderr: 'could not subscribe to https://github.com/o/r/pull/7; the pull request was not found, or you cannot access it: resource not found: HTTP 404: Not Found' }).kind, 'error');
});

// What GitHub answered in November 2026 while check-suite events weren't served yet.
const UNSUPPORTED = { code: 1, stdout: '', stderr: 'invalid subscription request: HTTP 422: Unsupported event types: com.github.pull_request.check_suite.status.changed.v1 (https://api.github.com/event-subscriptions)\nEventSubscription.event_types unsupported\n' };

test('event types GitHub does not serve are left out for an hour, and listening goes on without them', async () => {
  assert.deepEqual(classify(UNSUPPORTED), { kind: 'unsupported', types: [CHECK_SUITE], error: UNSUPPORTED.stderr.trim() });
  const { events, calls, advance } = setup([UNSUPPORTED, { code: 8 }]);
  assert.equal(events.coversCi(), true);
  const r = await events.listenOnce(URL);
  assert.equal(r.kind, 'unsupported');
  assert.equal(events.wanted(URL), true, 'no backoff: the next listen just asks for fewer types');
  assert.equal(events.coversCi(), false);
  assert.equal(events.refused(), false);
  await events.listenOnce(URL);
  const asked = calls[1].args[calls[1].args.indexOf('--event') + 1].split(',');
  assert.ok(!asked.includes(CHECK_SUITE));
  assert.equal(asked.length, PR_EVENTS.length - 1);
  advance(60 * 60_000);
  assert.equal(events.coversCi(), true, 'tried again after an hour');
});

test('a PR is live once a listener attached, and only while it runs', async () => {
  let release;
  const pending = new Promise((r) => { release = r; });
  let clock = 0;
  const events = createEvents({ exec: () => pending, now: () => clock });
  assert.equal(events.wanted(URL), true);
  const run = events.listenOnce(URL);
  assert.equal(events.wanted(URL), false, 'no second listener while one runs');
  assert.equal(events.live(URL), false, 'not live before it ever attached');
  release({ code: 8 });
  await run;
  assert.equal(events.live(URL), false, 'between listeners it polls');
  const second = events.listenOnce(URL);
  assert.equal(events.live(URL), true);
  await second;
});

test('an account without the preview turns events off for an hour', async () => {
  const { events, advance } = setup([DISABLED]);
  const r = await events.listenOnce(URL);
  assert.equal(r.kind, 'disabled');
  assert.equal(events.available(), false);
  assert.equal(events.refused(), true);
  assert.equal(events.wanted(URL), false);
  advance(60 * 60_000);
  assert.equal(events.wanted(URL), true);
});

test('other failures back off that PR alone', async () => {
  const { events, advance } = setup([{ code: 1, stderr: 'boom' }, { code: 1, stderr: 'boom' }]);
  await events.listenOnce(URL);
  assert.equal(events.wanted(URL), false);
  assert.equal(events.wanted('https://github.com/o/r/pull/8'), true);
  advance(15_000);
  assert.equal(events.wanted(URL), true);
  await events.listenOnce(URL);
  advance(15_000);
  assert.equal(events.wanted(URL), false, 'the second failure waits longer');
  advance(45_000);
  assert.equal(events.wanted(URL), true);
  assert.equal(events.lastError(), 'boom');
});

test('turned off with the prop, nothing ever listens', () => {
  const { events } = setup([], { enabled: false });
  assert.equal(events.wanted(URL), false);
  assert.equal(events.refused(), false);
});

test('a live PR is polled at the slow event interval; others keep the normal one', async () => {
  let clock = 1_000_000, fetches = 0, live = false;
  const tracker = createTracker({
    gh: {
      discover: async () => URL,
      fetchPr: async (url) => { fetches += 1; return { url, title: 'T', body: '', state: 'OPEN', headRefOid: 'a', headRefName: 'feat', statusCheckRollup: [], updatedAt: '2026-01-01T00:00:00Z' }; },
      fetchThreads: async () => ({ threads: [], headCommittedAt: null }),
    },
    settings: { pollMs: 30_000, eventPollMs: 300_000, ciWaitMs: 120_000, aiChecks: [], mine: false },
    now: () => clock,
    isLive: () => live,
    remoteOf: async () => 'o/r',
    store: { load: () => ({}), save: () => {} },
  });
  const agents = [{ address: 't1', status: 'working', cwd: '/w', branch: 'feat' }];
  await tracker.tick(agents);
  assert.equal(fetches, 1);
  assert.deepEqual(tracker.openUrls(), [URL]);
  live = true;
  clock += 60_000;
  await tracker.tick(agents);
  assert.equal(fetches, 1, 'live: no poll after a minute');
  clock += 240_000;
  await tracker.tick(agents);
  assert.equal(fetches, 2, 'live: safety poll after five');
  live = false;
  clock += 30_000;
  await tracker.tick(agents);
  assert.equal(fetches, 3, 'not live: back to the normal interval');
});

test('the tracker tells isLive whether CI is still running on the head', async () => {
  let clock = 1_000_000;
  let rollup = [{ __typename: 'CheckRun', name: 'unit', status: 'IN_PROGRESS', conclusion: null }];
  const seen = [];
  const tracker = createTracker({
    gh: {
      discover: async () => URL,
      fetchPr: async (url) => ({ url, title: 'T', body: '', state: 'OPEN', headRefOid: 'a', headRefName: 'feat', statusCheckRollup: rollup, updatedAt: '2026-01-01T00:00:00Z' }),
      fetchThreads: async () => ({ threads: [], headCommittedAt: '2025-12-31T00:00:00Z' }),
    },
    settings: { pollMs: 30_000, ciWaitMs: 120_000, aiChecks: [], mine: false },
    now: () => clock,
    isLive: (_url, ciRunning) => { seen.push(ciRunning); return false; },
    remoteOf: async () => 'o/r',
    store: { load: () => ({}), save: () => {} },
  });
  const agents = [{ address: 't1', status: 'working', cwd: '/w', branch: 'feat' }];
  await tracker.tick(agents);
  clock += 5_000;
  await tracker.tick(agents);
  assert.equal(seen.at(-1), true, 'a check in progress');
  rollup = [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }];
  clock += 30_000;
  await tracker.tick(agents);
  clock += 5_000;
  await tracker.tick(agents);
  assert.equal(seen.at(-1), false, 'all checks finished');
  rollup = [{ __typename: 'StatusContext', context: 'ci/legacy', state: 'PENDING' }];
  clock += 30_000;
  await tracker.tick(agents);
  clock += 5_000;
  await tracker.tick(agents);
  assert.equal(seen.at(-1), true, 'a pending commit status');
});
