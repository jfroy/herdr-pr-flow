// GitHub event subscriptions (`gh event listen`, in preview): a PR refreshes when GitHub says it
// changed, instead of on the poll timer. Each open PR gets one listener; each listener is one
// `gh event listen` call that ends at its first event, or after LISTEN_S. Pure and timer-free:
// main.js drives the loops, so tests run it with a fake `exec`.
//
// Accounts without the preview get HTTP 403 "Event subscriptions are not enabled": events turn off
// for an hour and the panel polls as before. Any other failure backs off that one PR, which keeps
// polling in the meantime.

export const PR_EVENTS = [
  'com.github.pull_request.review.submitted.v1',
  'com.github.pull_request.state.changed.v1',
  'com.github.pull_request.head.changed.v1',
  'com.github.pull_request.merge_conflict.v1',
  'com.github.pull_request.check_suite.status.changed.v1',
];

// The app caps an exec at 10 minutes; gh exits with status 8 a little before that.
export const LISTEN_S = 540;
export const EXEC_TIMEOUT_MS = (LISTEN_S + 30) * 1000;
const TIMEOUT_EXIT = 8;
const DISABLED_RETRY_MS = 60 * 60_000;
const BACKOFF_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000];

export function listenArgs(url) {
  return ['event', 'listen', '--resource', url, '--event', PR_EVENTS.join(','), '--timeout', `${LISTEN_S}s`, '--jq', '.type'];
}

// What one `gh event listen` run says: an event (with its type), a quiet timeout, events not
// available to this account, or some other failure.
export function classify(result) {
  const out = String(result?.stdout ?? '').trim();
  const err = String(result?.stderr ?? '');
  if (result?.code === 0) return { kind: 'event', type: out.split('\n').pop() || 'unknown' };
  if (result?.code === TIMEOUT_EXIT) return { kind: 'timeout' };
  if (/not enabled for this account|event subscriptions are in preview|unknown command "event"/i.test(err)) return { kind: 'disabled', error: err.trim() };
  return { kind: 'error', error: err.trim() || `gh event listen exited ${result?.code}` };
}

export function createEvents({ exec, now = Date.now, enabled = true }) {
  let disabledUntil = enabled ? 0 : Infinity;
  let lastError = '';
  const listening = new Set(); // urls with a listener running now
  const healthy = new Set(); // urls whose last listen attached (an event or a quiet timeout)
  const failures = new Map(); // url -> { count, retryAt }

  const available = () => now() >= disabledUntil;

  return {
    // Events can be tried now (not turned off by the prop, not refused by GitHub within the hour).
    available,
    // Refused by GitHub (no preview) rather than turned off: the panel says it polls.
    refused: () => disabledUntil !== Infinity && !available(),
    lastError: () => lastError,
    // This PR's changes arrive as events, so the timer can poll it slowly.
    live: (url) => available() && listening.has(url) && healthy.has(url),
    // A listener should be (re)started for this PR now.
    wanted: (url) => available() && !listening.has(url) && now() >= (failures.get(url)?.retryAt ?? 0),
    listening: (url) => listening.has(url),
    // Listeners for PRs no longer open just end at their next timeout or event; nothing to kill.
    forget(url) {
      healthy.delete(url);
      failures.delete(url);
    },
    // One `gh event listen`. Resolves with classify()'s result once it ends.
    async listenOnce(url) {
      listening.add(url);
      try {
        const result = await exec('gh', listenArgs(url), { timeout: EXEC_TIMEOUT_MS }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
        const r = classify(result);
        if (r.kind === 'event' || r.kind === 'timeout') {
          healthy.add(url);
          failures.delete(url);
        } else if (r.kind === 'disabled') {
          disabledUntil = now() + DISABLED_RETRY_MS;
          lastError = r.error;
          healthy.clear();
        } else {
          healthy.delete(url);
          const count = (failures.get(url)?.count ?? 0) + 1;
          failures.set(url, { count, retryAt: now() + BACKOFF_MS[Math.min(count, BACKOFF_MS.length) - 1] });
          lastError = r.error;
        }
        return r;
      } finally {
        listening.delete(url);
      }
    },
  };
}
