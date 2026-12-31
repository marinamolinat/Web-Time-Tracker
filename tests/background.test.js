// Regression tests for the background service worker's time-tracking logic.
//
// background.js is imported as a real ES module against a mock `chrome` API and
// a controllable fake clock, so each test can drive the same events Chrome
// fires (tab activation, navigation, window focus, idle) and inspect what was
// written to chrome.storage.local.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const RealDate = Date;
const realSetInterval = globalThis.setInterval;
const WINDOW_ID_NONE = -1;

// Fixed reference instant: 2026-01-15T12:00:00Z (a Thursday, mid-day UTC).
const DAY = '2026-01-15';
const T0 = RealDate.UTC(2026, 0, 15, 12, 0, 0);

let importCounter = 0;

/**
 * Replaces the global Date with a controllable fake.
 * Both `Date.now()` and `new Date()` follow the fake clock.
 */
function installClock(startMs) {
  let now = startMs;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(now);
      else super(...args);
    }
    static now() { return now; }
  }
  globalThis.Date = FakeDate;
  return { advance: (ms) => { now += ms; } };
}

function makeEvent() {
  const fns = [];
  return {
    addListener: (fn) => fns.push(fn),
    fire: (...args) => fns.forEach((fn) => fn(...args)),
  };
}

/**
 * Installs a fresh chrome mock and imports a fresh instance of background.js.
 * The ?test=N query string bypasses the module cache so each test gets clean
 * STATE and clean listener registrations.
 */
async function loadExtension() {
  const storage = {};
  const env = { activeTab: null, focused: true };

  const chrome = {
    storage: {
      local: {
        get: async (key) => {
          if (typeof key === 'string') return { [key]: storage[key] };
          const out = {};
          for (const k of [].concat(key)) out[k] = storage[k];
          return out;
        },
        set: async (obj) => { Object.assign(storage, obj); },
      },
    },
    tabs: {
      onActivated: makeEvent(),
      onUpdated: makeEvent(),
      onRemoved: makeEvent(),
      onDetached: makeEvent(),
      query: async () => (env.activeTab ? [env.activeTab] : []),
    },
    windows: {
      onFocusChanged: makeEvent(),
      getCurrent: (cb) => cb({ focused: env.focused }),
      get: async () => ({ type: 'normal' }),
      WINDOW_ID_NONE,
    },
    idle: {
      onStateChanged: makeEvent(),
      setDetectionInterval: () => {},
    },
    alarms: { create: () => {}, onAlarm: makeEvent() },
    runtime: {
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
      onMessage: makeEvent(),
    },
    action: { setIcon: () => Promise.resolve() },
  };

  const intervalCallbacks = [];
  globalThis.chrome = chrome;
  globalThis.setInterval = (fn) => { intervalCallbacks.push(fn); return intervalCallbacks.length; };

  await import(`../background.js?test=${++importCounter}`);

  return { chrome, env, storage, intervalCallbacks };
}

/**
 * Lets recomputeTracking's debounced setTimeout(0) and the async storage
 * writes inside stopTiming/addSeconds run to completion.
 */
async function flush() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function setActiveTab(env, url, tabId, windowId = 1) {
  env.activeTab = { id: tabId, windowId, url, active: true };
}

function secondsFor(storage, domain, day = DAY) {
  return storage.statsByDay?.[day]?.[domain];
}

test.after(() => {
  globalThis.Date = RealDate;
  globalThis.setInterval = realSetInterval;
});

test('switching to a tab on a different domain saves the previous session', async () => {
  const clock = installClock(T0);
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://www.site-a.example/path', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();

  clock.advance(120_000); // 2 minutes on site A

  setActiveTab(env, 'https://site-b.example/', 2);
  chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await flush();

  clock.advance(180_000); // 3 minutes on site B

  // User leaves Chrome entirely.
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example'), 120);
  assert.equal(secondsFor(storage, 'site-b.example'), 180);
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

  assert.equal(secondsFor(storage, 'site-a.example'), 60);
  assert.equal(secondsFor(storage, 'site-b.example'), 30);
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

  assert.equal(secondsFor(storage, 'site-a.example'), 120);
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

  clock.advance(120_000); // 2 minutes away from Chrome: must not be counted

  chrome.windows.onFocusChanged.fire(1); // refocus same window/tab
  await flush();

  clock.advance(60_000);
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example'), 120);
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

  assert.equal(secondsFor(storage, 'site-a.example'), 90);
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

  assert.equal(secondsFor(storage, 'site-a.example'), 120);
  assert.equal(secondsFor(storage, 'site-b.example'), 90);

  const total = Object.values(storage.statsByDay[DAY]).reduce((a, b) => a + b, 0);
  assert.equal(total, 210);
});

test('a session crossing the UTC day boundary is split across both days', async () => {
  const clock = installClock(RealDate.UTC(2026, 0, 15, 23, 59, 0));
  const { chrome, env, storage } = await loadExtension();

  setActiveTab(env, 'https://site-a.example/', 1);
  chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await flush();

  clock.advance(120_000); // 60s before midnight, 60s after
  chrome.windows.onFocusChanged.fire(WINDOW_ID_NONE);
  await flush();

  assert.equal(secondsFor(storage, 'site-a.example', '2026-01-15'), 60);
  assert.equal(secondsFor(storage, 'site-a.example', '2026-01-16'), 60);
});
