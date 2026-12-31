// Shared test harness: mock `chrome` API, controllable fake clock, and a
// per-test IndexedDB so background.js can be imported and driven by the same
// events Chrome fires (tab activation, navigation, window focus, idle,
// alarms), including simulated service-worker restarts.

import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';

export const RealDate = Date;
export const realSetInterval = globalThis.setInterval;
export const WINDOW_ID_NONE = -1;

let importCounter = 0;

/**
 * Replaces the global Date with a controllable fake.
 * Both `Date.now()` and `new Date()` follow the fake clock.
 */
export function installClock(startMs) {
  let now = startMs;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(now);
      else super(...args);
    }
    static now() { return now; }
  }
  globalThis.Date = FakeDate;
  return { advance: (ms) => { now += ms; }, now: () => now };
}

function makeEvent(registry) {
  const fns = [];
  const event = {
    addListener: (fn) => fns.push(fn),
    fire: (...args) => fns.forEach((fn) => fn(...args)),
  };
  registry.push(fns);
  return event;
}

/**
 * Installs a fresh chrome mock and fresh IndexedDB, then imports a new
 * instance of background.js (the ?test=N query bypasses the module cache so
 * each test gets clean STATE and clean listener registrations).
 */
export async function loadExtension() {
  const storage = {};
  const env = { activeTab: null, focused: true, idleState: 'active', alarms: {} };
  const listenerLists = [];

  const session = {};
  const chrome = {
    storage: {
      session: {
        get: async key => ({ [key]: session[key] }),
        set: async obj => Object.assign(session, obj),
        clear: async () => { for (const name of Object.keys(session)) delete session[name]; },
      },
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
      sendMessage: async () => {},
      onActivated: makeEvent(listenerLists),
      onUpdated: makeEvent(listenerLists),
      onRemoved: makeEvent(listenerLists),
      onDetached: makeEvent(listenerLists),
      query: async () => (env.activeTab ? [env.activeTab] : []),
    },
    windows: {
      onFocusChanged: makeEvent(listenerLists),
      getCurrent: (cb) => cb({ focused: env.focused }),
      getLastFocused: async () => ({ focused: env.focused, type: 'normal' }),
      get: async () => ({ type: 'normal' }),
      WINDOW_ID_NONE,
    },
    idle: {
      onStateChanged: makeEvent(listenerLists),
      setDetectionInterval: () => {},
      queryState: async () => env.idleState,
    },
    alarms: {
      create: (name, info) => { env.alarms[name] = info; },
      onAlarm: makeEvent(listenerLists),
    },
    runtime: {
      getURL: page => 'chrome-extension://test/' + page,
      onInstalled: makeEvent(listenerLists),
      onStartup: makeEvent(listenerLists),
      onMessage: makeEvent(listenerLists),
    },
    action: { setIcon: () => Promise.resolve() },
    _resetListeners: () => listenerLists.forEach((fns) => fns.splice(0)),
  };

  const intervalCallbacks = [];
  globalThis.chrome = chrome;
  globalThis.setInterval = (fn) => { intervalCallbacks.push(fn); return intervalCallbacks.length; };
  globalThis.indexedDB = new IDBFactory();

  await import(`../background.js?test=${++importCounter}`);

  /**
   * Simulates service-worker suspension and wake: drops the dead worker's
   * listeners and imports a fresh module instance. Storage, IndexedDB,
   * alarms, and env survive exactly like a real restart.
   */
  const restartServiceWorker = async () => {
    chrome._resetListeners();
    await import(`../background.js?test=${++importCounter}`);
  };

  return { chrome, env, storage, intervalCallbacks, restartServiceWorker };
}

/**
 * Lets recomputeTracking's debounced setTimeout(0), async storage writes,
 * IndexedDB transactions, and session ops run to completion.
 */
export async function flush() {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export function setActiveTab(env, url, tabId, windowId = 1) {
  env.activeTab = { id: tabId, windowId, url, active: true };
}

export function secondsFor(storage, domain, day) {
  return storage.statsByDay?.[day]?.[domain];
}

/**
 * Reads all session records through a fresh sessions.js instance bound to the
 * current test's IndexedDB.
 */
export async function getAllSessions() {
  const { getAllSessions } = await import(`../sessions.js?test=${++importCounter}`);
  return getAllSessions();
}

export function registerCleanup() {
  test.after(() => {
    globalThis.Date = RealDate;
    globalThis.setInterval = realSetInterval;
  });
}

// Simulate the periodic Chrome alarm on longer uninterrupted visits.
// Leave clock.advance available for suspension and sleep tests.
export async function browse(clock, ms) {
  while (ms > 90000) {
    clock.advance(90000);
    chrome.alarms.onAlarm.fire({name:'sessionHeartbeat'});
    await flush();
    ms -= 90000;
  }
  clock.advance(ms);
}
