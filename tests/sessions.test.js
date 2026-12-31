// Tests for per-session recording (IndexedDB): distinct records per browsing
// session, correct boundaries, service-worker restart recovery, and no
// duplicate/overlapping records.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  browse, RealDate, WINDOW_ID_NONE, installClock, loadExtension, flush,
  setActiveTab, secondsFor, getAllSessions, registerCleanup,
} from './harness.js';

const DAY = '2026-01-15';
const T0 = +new RealDate(2026, 0, 15, 12, 0, 0);

registerCleanup();

function assertWellFormed(session, profileId) {
  assert.ok(session.id, 'session has an id');
  assert.equal(session.profileId, profileId);
  assert.ok(Number.isFinite(session.startMs));
  assert.ok(Number.isFinite(session.endMs));
  assert.ok(session.endMs > session.startMs, 'endMs after startMs');
  assert.equal(session.open, 0);
}

test('a tab switch produces two distinct session records', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  await browse(clock, 120_000);

  setActiveTab(env, 'https://site-b.example/', 2);
  chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await flush();
  await browse(clock, 180_000);

  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  const sessions = await getAllSessions();
  assert.equal(sessions.length, 2);

  const [a, b] = sessions;
  assert.equal(a.domain, 'site-a.example');
  assert.equal(b.domain, 'site-b.example');
  assert.notEqual(a.id, b.id);
  assert.equal(a.startMs, T0);
  assert.equal(a.endMs, T0 + 120_000);
  assert.equal(b.startMs, T0 + 120_000);
  assert.equal(b.endMs, T0 + 300_000);
  assertWellFormed(a, storage.profileId);
  assertWellFormed(b, storage.profileId);
});

test('repeated visits produce separate records (Instagram 4-4:25, GitHub 4:25-4:40, Instagram 4:45-5)', async () => {
  const clock = installClock(T0);
  const { chrome, env } = await loadExtension();

  setActiveTab(env, 'https://instagram.com/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  await browse(clock, 25 * 60_000); // 4:00 -> 4:25

  setActiveTab(env, 'https://github.com/', 2);
  chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await flush();
  await browse(clock, 15 * 60_000); // 4:25 -> 4:40

  // Untracked gap: user leaves Chrome for 5 minutes.
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();
  clock.advance(5 * 60_000); // 4:40 -> 4:45

  chrome.windows.onFocusChanged.fire(1);
  setActiveTab(env, 'https://instagram.com/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  await browse(clock, 15 * 60_000); // 4:45 -> 5:00

  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  const sessions = await getAllSessions();
  assert.equal(sessions.length, 3);
  assert.deepEqual(sessions.map((s) => s.domain), [
    'instagram.com', 'github.com', 'instagram.com',
  ]);
  assert.deepEqual(sessions.map((s) => s.endMs - s.startMs), [
    25 * 60_000, 15 * 60_000, 15 * 60_000,
  ]);
  // Records are sequential and never overlap.
  for (let i = 1; i < sessions.length; i++) {
    assert.ok(sessions[i].startMs >= sessions[i - 1].endMs, 'no overlapping records');
  }
});

test('idle pause and resume produce distinct records for the same domain', async () => {
  const clock = installClock(T0);
  const { chrome, env } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  clock.advance(60_000);

  chrome.idle.onStateChanged.fire('idle');
  await flush();
  clock.advance(600_000);

  chrome.idle.onStateChanged.fire('active');
  await flush();
  clock.advance(30_000);

  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  const sessions = await getAllSessions();
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0].id, sessions[1].id);
  assert.equal(sessions[0].domain, 'site-a.example');
  assert.equal(sessions[1].domain, 'site-a.example');
  assert.equal(sessions[0].endMs - sessions[0].startMs, 60_000);
  assert.equal(sessions[1].endMs - sessions[1].startMs, 30_000);
  // The 10 idle minutes are a gap between the two records, not counted time.
  assert.equal(sessions[1].startMs - sessions[0].endMs, 600_000);
});

test('an instantaneous switch leaves no zero-length record behind', async () => {
  const clock = installClock(T0);
  const { chrome, env } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();

  // Switch away before a millisecond elapsed.
  setActiveTab(env, 'https://site-b.example/', 2);
  chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await flush();
  clock.advance(30_000);

  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  const sessions = await getAllSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].domain, 'site-b.example');
});

test('service-worker restart resumes a recent open session instead of duplicating it', async () => {
  const clock = installClock(T0);
  const { chrome, env, restartServiceWorker } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  clock.advance(60_000);

  // Heartbeat persists lastSeenMs, then the worker is suspended.
  chrome.alarms.onAlarm.fire({ name: 'sessionHeartbeat' });
  await flush();
  clock.advance(90_000); // unobserved gap, under the 100-second resume limit

  await restartServiceWorker();
  await flush();

  clock.advance(30_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  const sessions = await getAllSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].domain, 'site-a.example');
  // The short unobserved gap is attributed to the continuing session.
  assert.equal(sessions[0].startMs, T0);
  assert.equal(sessions[0].endMs, T0 + 180_000);
  assert.equal(sessions[0].open, 0);
});

test('service-worker restart after a long gap closes the orphan at lastSeenMs', async () => {
  const clock = installClock(T0);
  const { chrome, env, restartServiceWorker } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  clock.advance(60_000);

  chrome.alarms.onAlarm.fire({ name: 'sessionHeartbeat' });
  await flush();
  clock.advance(10 * 60_000); // long unobserved gap: worker dead, user moved on

  setActiveTab(env, 'https://site-b.example/', 2);
  await restartServiceWorker();
  await flush();

  clock.advance(30_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  const sessions = await getAllSessions();
  assert.equal(sessions.length, 2);

  // Orphan closed at its last heartbeat — dead time is never attributed.
  assert.equal(sessions[0].domain, 'site-a.example');
  assert.equal(sessions[0].endMs, T0 + 60_000);

  // New browsing after the restart is a separate, non-overlapping record.
  assert.equal(sessions[1].domain, 'site-b.example');
  assert.equal(sessions[1].startMs, T0 + 660_000);
  assert.ok(sessions[1].startMs >= sessions[0].endMs, 'no overlapping records');
});

test('restart on a different domain closes the old session at lastSeenMs, not now', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage, restartServiceWorker } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  clock.advance(60_000);

  chrome.alarms.onAlarm.fire({ name: 'sessionHeartbeat' });
  await flush();
  clock.advance(90_000); // suspended; user switched to B during the gap

  setActiveTab(env, 'https://site-b.example/', 2);
  await restartServiceWorker();
  await flush();

  clock.advance(30_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  const sessions = await getAllSessions();
  assert.equal(sessions.length, 2);
  // Only the observed 60s count — the unobserved gap must not be attributed.
  assert.equal(sessions[0].domain, 'site-a.example');
  assert.equal(sessions[0].endMs, T0 + 60_000);
  assert.equal(sessions[1].domain, 'site-b.example');
  assert.equal(sessions[1].endMs - sessions[1].startMs, 30_000);

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 60);
  assert.equal(secondsFor(storage, 'site-b.example', DAY), 30);
});

test('closing a recovered session updates daily totals exactly once across restarts', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage, restartServiceWorker } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  clock.advance(60_000);

  chrome.alarms.onAlarm.fire({ name: 'sessionHeartbeat' });
  await flush();
  clock.advance(10 * 60_000); // long suspension: orphan must close at lastSeenMs

  setActiveTab(env, 'https://site-b.example/', 2);
  await restartServiceWorker();
  await flush();

  clock.advance(30_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 60);
  assert.equal(secondsFor(storage, 'site-b.example', DAY), 30);

  // Repeated restarts must not re-apply the recovered session's totals.
  await restartServiceWorker();
  await flush();
  await restartServiceWorker();
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 60);
  assert.equal(secondsFor(storage, 'site-b.example', DAY), 30);

  const closed = (await getAllSessions()).filter((s) => s.open === 0);
  assert.equal(closed.length, 2);
});

test('recovery with the window unfocused cannot resume — session closes at lastSeenMs', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage, restartServiceWorker } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  clock.advance(60_000);

  chrome.alarms.onAlarm.fire({ name: 'sessionHeartbeat' });
  await flush();
  clock.advance(90_000);

  env.focused = false; // user left Chrome while the worker was suspended
  await restartServiceWorker();
  await flush();

  const sessions = await getAllSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].domain, 'site-a.example');
  assert.equal(sessions[0].endMs, T0 + 60_000);
  assert.equal(sessions[0].open, 0);
  assert.equal(secondsFor(storage, 'site-a.example', DAY), 60);
});

test('daily aggregates are still recorded alongside session records', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  clock.advance(45_000);

  setActiveTab(env, 'https://site-b.example/', 2);
  chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await flush();
  clock.advance(15_000);

  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 45);
  assert.equal(secondsFor(storage, 'site-b.example', DAY), 15);

  const sessions = await getAllSessions();
  assert.equal(sessions.length, 2);
  assert.equal(sessions.reduce((sum, s) => sum + (s.endMs - s.startMs), 0), 60_000);
});
