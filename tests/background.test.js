// Regression tests for the background service worker's time-tracking logic.
//
// background.js is imported as a real ES module against a mock `chrome` API and
// a controllable fake clock, so each test can drive the same events Chrome
// fires (tab activation, navigation, window focus, idle) and inspect what was
// written to chrome.storage.local.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  browse, RealDate, WINDOW_ID_NONE, installClock, loadExtension, flush,
  setActiveTab, secondsFor, registerCleanup,
} from './harness.js';

// Local noon keeps these sessions on the same calendar day in any time zone.
const DAY = '2026-01-15';
const T0 = +new RealDate(2026, 0, 15, 12, 0, 0);

registerCleanup();

test('switching to a tab on a different domain saves the previous session', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://www.site-a.example/path', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();

  await browse(clock, 120_000); // 2 minutes on site A

  setActiveTab(env, 'https://site-b.example/', 2);
  chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await flush();

  await browse(clock, 180_000); // 3 minutes on site B

  // User leaves Chrome entirely.
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 120);
  assert.equal(secondsFor(storage, 'site-b.example', DAY), 180);
});

test('navigating to a different domain in the same tab saves the previous session', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 7);
  chrome.tabs.onActivated.fire({ tabId: 7, windowId: 1 });
  await flush();

  clock.advance(60_000);

  // Same tab navigates to a new domain.
  setActiveTab(env, 'https://site-b.example/', 7);
  chrome.tabs.onUpdated.fire(7, { url: 'https://site-b.example/' }, { id: 7, active: true });
  await flush();

  clock.advance(30_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 60);
  assert.equal(secondsFor(storage, 'site-b.example', DAY), 30);
});

test('switching between tabs on the same domain keeps accumulated time', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/one', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();

  clock.advance(60_000);

  setActiveTab(env, 'https://site-a.example/two', 2);
  chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await flush();

  clock.advance(60_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 120);
});

test('losing window focus saves the session; refocusing resumes without double counting', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();

  clock.advance(60_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  await browse(clock, 120_000); // 2 minutes away from Chrome: must not be counted

  chrome.windows.onFocusChanged.fire(1); // refocus same window/tab
  await flush();

  clock.advance(60_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 120);
});

test('going idle stops tracking and becoming active resumes it', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();

  clock.advance(60_000);
  chrome.idle.onStateChanged.fire('idle');
  await flush();

  clock.advance(600_000); // 10 minutes idle: must not be counted

  chrome.idle.onStateChanged.fire('active');
  await flush();

  clock.advance(30_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 90);
});

test('several switches accumulate per-domain without losing or double counting time', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  clock.advance(60_000);

  setActiveTab(env, 'https://site-b.example/', 2);
  chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await flush();
  clock.advance(60_000);

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();
  clock.advance(60_000);

  // A non-http(s) page (e.g. the new tab page) pauses tracking entirely.
  setActiveTab(env, 'chrome://newtab/', 3);
  chrome.tabs.onActivated.fire({ tabId: 3, windowId: 1 });
  await flush();
  clock.advance(30_000);

  setActiveTab(env, 'https://site-b.example/', 2);
  chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await flush();
  clock.advance(30_000);

  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', DAY), 120);
  assert.equal(secondsFor(storage, 'site-b.example', DAY), 90);

  const total = Object.values(storage.statsByDay[DAY]).reduce((a, b) => a + b, 0);
  assert.equal(total, 210);
});

test('a session crossing the local day boundary is split across both days', async () => {
  const clock = installClock(+new RealDate(2026, 0, 15, 23, 59, 0));
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();

  await browse(clock, 120_000); // 60s before midnight, 60s after
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', '2026-01-15'), 60);
  assert.equal(secondsFor(storage, 'site-a.example', '2026-01-16'), 60);
});
