// Domain Time Tracker — background.js (MV3 service worker)
// Tracks time spent on the active tab's domain, pausing on window blur or system idle/lock.
// Stores totals per-UTC-day in chrome.storage.local under:
// { statsByDay: { [YYYY-MM-DD]: { [domain]: seconds } } }

// ============================================================================
// CONSTANTS & STATE
// ============================================================================

/**
 * Storage keys used in chrome.storage.local
 */
const STORAGE_KEYS = { 
  STATS: 'statsByDay',
  LAST_UPLOAD_TIME: 'lastUploadTime',
  SERVER_UPLOAD_URL: 'serverUploadUrl',
  SERVER_UPLOAD_PASSWORD: 'serverUploadPassword',
  DEVICE_NAME: 'deviceName',
  USE_EXTERNAL_SERVER: 'useExternalServer',
  PROFILE_ID: 'profileId',
  RECOVERY_APPLIED: 'recoveryApplied'
};

/**
 * Maximum gap since an open session's last heartbeat for it to be resumed
 * after a service-worker restart. Longer gaps are closed at lastSeenMs so
 * unobserved time is never attributed.
 */
const SESSION_RESUME_MAX_GAP_MS = 3 * 60 * 1000;

/**
 * Minimum interval between lastSeenMs heartbeat writes for the open session.
 */
const SESSION_TOUCH_MIN_MS = 10 * 1000;

/**
 * Periodic alarm that keeps the open session's heartbeat fresh. Firing an
 * alarm also wakes a suspended service worker.
 */
const HEARTBEAT_ALARM = 'sessionHeartbeat';

/**
 * Global state object tracking current timing session and activity status
 */
const STATE = {
  current: {
    isTiming: false,
    tabId: null,
    windowId: null,
    domain: null,
    startMs: null,
    isFocused: true,
    isIdle: false,
    lastUserActivity: null,
    hasMediaPlaying: false,
    sessionId: null,
    sessionTouchedMs: null,
  },
  _recomputePending: false,
  _activityTimeoutId: null,
};

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Returns current timestamp in ISO format
 */
function nowIso() { return new Date().toISOString(); }

/**
 * Returns today's date key in YYYY-MM-DD format (UTC)
 */
function todayKeyUTC() { return new Date().toISOString().slice(0, 10); }

/**
 * Converts timestamp to date key in YYYY-MM-DD format (UTC)
 */
function dayKeyFromMs(ms) { return new Date(ms).toISOString().slice(0, 10); }

/**
 * Returns the last millisecond of a given UTC day
 */
function endOfDayMsUTC(dayKey) { return Date.parse(`${dayKey}T23:59:59.999Z`); }

/**
 * Returns the next day's date key in YYYY-MM-DD format
 */
function nextDayKey(dayKey) {
  const d = new Date(`${dayKey}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Extracts domain from URL, returns null for non-http(s) pages
 * Removes 'www.' prefix for consistency
 */
function domainFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.replace(/^www\./, '');
  } catch (_) {
    return null;
  }
}

/**
 * Serializes statsByDay writes. Each write is a read-modify-write cycle, so
 * concurrent calls (rapid tab switches, day-boundary splits) would race and
 * silently drop recorded time.
 */
let _statsWriteQueue = Promise.resolve();
function enqueueStatsWrite(op) {
  const run = _statsWriteQueue.then(op);
  _statsWriteQueue = run.catch(() => {});
  return run;
}

/**
 * Adds seconds to a domain's total for a specific day
 * Creates day/domain entries if they don't exist
 */
function addSeconds(domain, seconds, dayKey = todayKeyUTC()) {
  if (!domain || seconds <= 0) return Promise.resolve();
  return enqueueStatsWrite(async () => {
    const { [STORAGE_KEYS.STATS]: stats = {} } = await chrome.storage.local.get(STORAGE_KEYS.STATS);
    if (!stats[dayKey]) stats[dayKey] = {};
    stats[dayKey][domain] = (stats[dayKey][domain] || 0) + Math.round(seconds);
    await chrome.storage.local.set({ [STORAGE_KEYS.STATS]: stats });
  });
}

/**
 * Splits an elapsed interval into per-UTC-day seconds.
 */
function splitByDay(startMs, endMs) {
  const splits = [];
  let cursorMs = startMs;
  let cursorDay = dayKeyFromMs(cursorMs);
  const endDay = dayKeyFromMs(endMs);
  while (cursorDay !== endDay) {
    const dayEndMs = endOfDayMsUTC(cursorDay);
    splits.push({ dayKey: cursorDay, seconds: (dayEndMs - cursorMs + 1) / 1000 });
    cursorDay = nextDayKey(cursorDay);
    cursorMs = dayEndMs + 1;
  }
  splits.push({ dayKey: endDay, seconds: (endMs - cursorMs) / 1000 });
  return splits;
}


// ============================================================================
// UPLOAD MANAGEMENT
// ============================================================================

import { buildRecords, uploadData } from './utils.js';
import { putSession, getOpenSessions, closeSession, touchSession } from './sessions.js';

/**
 * Safely extracts response text, returns placeholder on error
 */
async function safeText(res) {
  try { return await res.text(); } catch { return '<no-body>'; }
}

/**
 * Checks if upload is due (>12 hours since last upload) and triggers if needed
 * Only uploads if external server upload is enabled in settings
 */
async function maybeUploadIfDue(trigger = 'alarm') {
  const { 
    [STORAGE_KEYS.LAST_UPLOAD_TIME]: lastUploadTime,
    [STORAGE_KEYS.USE_EXTERNAL_SERVER]: useExternalServer 
  } = await chrome.storage.local.get([STORAGE_KEYS.LAST_UPLOAD_TIME, STORAGE_KEYS.USE_EXTERNAL_SERVER]);
  
  // Skip if external server upload is not enabled
  if (!useExternalServer) {
    return;
  }
  
  const now = Date.now();
  const last = lastUploadTime ? Date.parse(lastUploadTime) : 0;
  const hours = (now - last) / (1000 * 60 * 60);
  
  if (!lastUploadTime || hours > 12) {
    console.log(`[TimeTracker] maybeUploadIfDue (${trigger}): due (last=${lastUploadTime || 'never'}, ${hours.toFixed(2)}h)`);
    await uploadData(STORAGE_KEYS, nowIso, safeText);
  }
}

/**
 * Schedules hourly alarm for checking upload status
 */
function scheduleHourlyUploadCheck() {
  chrome.alarms.create('hourlyUploadCheck', { periodInMinutes: 60 });
}

/**
 * Schedules the per-minute session heartbeat. The alarm also wakes a
 * suspended service worker so open sessions keep a fresh lastSeenMs even
 * during quiet periods like video playback.
 */
function scheduleSessionHeartbeat() {
  chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 1 });
}

// ============================================================================
// UI UPDATES
// ============================================================================

/**
 * Updates extension icon to show active/inactive tracking state
 */
function updateIcon(active) {
  const path = active
    ? { 128: "icons/icon128-active.png" }
    : { 128: "icons/icon128-inactive.png" };
  chrome.action.setIcon({ path }).catch(err => console.warn('setIcon failed:', err));
}

// ============================================================================
// SESSION PERSISTENCE (IndexedDB, one record per contiguous tracking run)
// ============================================================================

/**
 * Stable local profile ID, generated once and kept in chrome.storage.local
 * so session records can be attributed to this install in a future sync.
 */
let _profileIdPromise = null;
function getProfileId() {
  if (!_profileIdPromise) {
    _profileIdPromise = (async () => {
      const { [STORAGE_KEYS.PROFILE_ID]: existing } = await chrome.storage.local.get(STORAGE_KEYS.PROFILE_ID);
      if (existing) return existing;
      const id = crypto.randomUUID();
      await chrome.storage.local.set({ [STORAGE_KEYS.PROFILE_ID]: id });
      return id;
    })();
  }
  return _profileIdPromise;
}

/**
 * Serializes IndexedDB session writes so create/close calls for the same or
 * consecutive sessions cannot land out of order and clobber each other.
 */
let _sessionOpQueue = Promise.resolve();
function enqueueSessionOp(op) {
  const run = _sessionOpQueue.then(op);
  _sessionOpQueue = run.catch(() => {});
  return run;
}

/**
 * Starts a timing session for a domain and opens its IndexedDB record.
 * The record is written open so a service-worker suspension mid-session
 * leaves recoverable state instead of losing the whole session.
 */
function startTiming(domain, tabId, windowId) {
  const now = Date.now();
  const sessionId = crypto.randomUUID();
  STATE.current.tabId = tabId;
  STATE.current.windowId = windowId;
  STATE.current.domain = domain;
  STATE.current.startMs = now;
  STATE.current.isTiming = true;
  STATE.current.sessionId = sessionId;
  STATE.current.sessionTouchedMs = now;
  updateIcon(true);

  enqueueSessionOp(async () => putSession({
    id: sessionId,
    profileId: await getProfileId(),
    domain,
    startMs: now,
    endMs: null,
    lastSeenMs: now,
    open: 1,
  })).catch(err => console.warn('[TimeTracker] session create failed:', err));
}

/**
 * Closes the IndexedDB record of the current session at the given timestamp.
 */
function closeSessionRecord(endMs) {
  const { sessionId, domain, startMs } = STATE.current;
  STATE.current.sessionId = null;
  STATE.current.sessionTouchedMs = null;
  if (!sessionId) return;
  enqueueSessionOp(async () => closeSession(sessionId, endMs, {
    profileId: await getProfileId(),
    domain,
    startMs,
  })).catch(err => console.warn('[TimeTracker] session close failed:', err));
}

/**
 * Refreshes the open session record's heartbeat, throttled to
 * SESSION_TOUCH_MIN_MS unless `force`d (e.g. by the heartbeat alarm).
 */
function touchSessionIfDue(force = false) {
  const { isTiming, sessionId, sessionTouchedMs } = STATE.current;
  if (!isTiming || !sessionId) return;
  const now = Date.now();
  if (!force && now - (sessionTouchedMs || 0) < SESSION_TOUCH_MIN_MS) return;
  STATE.current.sessionTouchedMs = now;
  enqueueSessionOp(() => touchSession(sessionId, now))
    .catch(err => console.warn('[TimeTracker] session touch failed:', err));
}

/**
 * Applies a recovered session's elapsed time to statsByDay exactly once.
 * The totals update and the per-session marker are written in a single
 * atomic storage.local.set: a crash before the set retries cleanly (the
 * record is still open); a crash after it is skipped on the next wake.
 */
async function applyRecoveredTotals(rec, endMs) {
  const {
    [STORAGE_KEYS.STATS]: stats = {},
    [STORAGE_KEYS.RECOVERY_APPLIED]: applied = {},
  } = await chrome.storage.local.get([STORAGE_KEYS.STATS, STORAGE_KEYS.RECOVERY_APPLIED]);
  if (applied[rec.id]) return;
  for (const { dayKey, seconds } of splitByDay(rec.startMs, endMs)) {
    if (!rec.domain || seconds <= 0) continue;
    if (!stats[dayKey]) stats[dayKey] = {};
    stats[dayKey][rec.domain] = (stats[dayKey][rec.domain] || 0) + Math.round(seconds);
  }
  applied[rec.id] = true;
  await chrome.storage.local.set({
    [STORAGE_KEYS.STATS]: stats,
    [STORAGE_KEYS.RECOVERY_APPLIED]: applied,
  });
}

/**
 * Removes the once-applied marker after the record is safely closed.
 * Serialized through the stats queue so it can't clobber a concurrent apply.
 */
function clearRecoveredMark(sessionId) {
  return enqueueStatsWrite(async () => {
    const { [STORAGE_KEYS.RECOVERY_APPLIED]: applied = {} } =
      await chrome.storage.local.get(STORAGE_KEYS.RECOVERY_APPLIED);
    if (!(sessionId in applied)) return;
    delete applied[sessionId];
    await chrome.storage.local.set({ [STORAGE_KEYS.RECOVERY_APPLIED]: applied });
  });
}

/**
 * Closes a session orphaned by service-worker suspension: first applies its
 * observed elapsed time to statsByDay (exactly once), then closes the record.
 */
function closeRecoveredSession(rec, endMs) {
  enqueueSessionOp(async () => {
    await enqueueStatsWrite(() => applyRecoveredTotals(rec, endMs));
    await closeSession(rec.id, endMs, rec);
    await clearRecoveredMark(rec.id);
  }).catch(err => console.warn('[TimeTracker] recovered session close failed:', err));
}

/**
 * Whether an orphaned session can be resumed as continuous activity:
 * the worker must not already be timing, the system must be trackable
 * (focused/recent activity/media, not idle), and the active tab must still
 * be on the same domain.
 */
async function canResumeSession(domain) {
  if (STATE.current.isTiming || STATE.current.isIdle) return false;
  const hasRecentUserActivity = STATE.current.lastUserActivity &&
    (Date.now() - STATE.current.lastUserActivity) < 10000;
  if (!STATE.current.isFocused && !hasRecentUserActivity && !STATE.current.hasMediaPlaying) {
    return false;
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return !!tab?.url && domainFromUrl(tab.url) === domain;
  } catch (e) {
    console.warn('[TimeTracker] tabs.query failed:', e);
    return false;
  }
}

/**
 * Recovers session records left open by service-worker suspension.
 * At most one session can be legitimately open; extras are closed at their
 * last observed heartbeat. The most recent one is adopted as the live session
 * only when continuity can be established — short heartbeat gap AND the user
 * is still active on the same domain — otherwise it is closed at lastSeenMs
 * so unobserved time is never attributed to the wrong domain.
 */
async function recoverOpenSessions() {
  const opens = await getOpenSessions();
  if (!opens.length) return;

  const now = Date.now();
  opens.sort((a, b) => (b.lastSeenMs || b.startMs) - (a.lastSeenMs || a.startMs));
  const [latest, ...rest] = opens;

  for (const rec of rest) {
    closeRecoveredSession(rec, rec.lastSeenMs || rec.startMs);
  }

  const lastSeen = latest.lastSeenMs || latest.startMs;
  if (now - lastSeen <= SESSION_RESUME_MAX_GAP_MS && await canResumeSession(latest.domain)) {
    STATE.current.isTiming = true;
    STATE.current.domain = latest.domain;
    STATE.current.startMs = latest.startMs;
    STATE.current.sessionId = latest.id;
    STATE.current.tabId = null;
    STATE.current.windowId = null;
    STATE.current.sessionTouchedMs = lastSeen;
    updateIcon(true);
  } else {
    closeRecoveredSession(latest, lastSeen);
  }
}

// ============================================================================
// TIME TRACKING LOGIC
// ============================================================================

/**
 * Stops current timing session and saves elapsed time to storage
 * Handles splitting time across UTC day boundaries
 */
function stopTiming(reason = 'unknown') {
  if (!STATE.current.isTiming) return;

  const now = Date.now();
  const { domain, startMs } = STATE.current;

  // Sanity guard: if state is inconsistent, bail safely
  if (!domain || !startMs) {
    console.warn('[TimeTracker] stopTiming: inconsistent state', { domain, startMs, reason });
    STATE.current.isTiming = false;
    STATE.current.startMs = null;
    closeSessionRecord(now);
    updateIcon(false);
    return;
  }

  for (const { dayKey, seconds } of splitByDay(startMs, now)) {
    addSeconds(domain, seconds, dayKey).catch(console.error);
  }

  closeSessionRecord(now);
  STATE.current.startMs = null;
  STATE.current.isTiming = false;
  updateIcon(false);
}

/**
 * Central decision-maker for tracking state
 * Determines if tracking should be active based on:
 * - Window focus
 * - User activity (within 10 seconds)
 * - Media playback
 * - System idle state
 * Debounced to handle event bursts
 */
async function recomputeTracking(reason = 'event') {
  if (STATE._recomputePending) return;
  STATE._recomputePending = true;
  setTimeout(async () => {
    STATE._recomputePending = false;

    const hasRecentUserActivity = STATE.current.lastUserActivity && 
      (Date.now() - STATE.current.lastUserActivity) < 10000;    const canTrack = (STATE.current.isFocused || hasRecentUserActivity || STATE.current.hasMediaPlaying) && !STATE.current.isIdle;

    let activeTab = null;
    if (canTrack) {
      try {
        const arr = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        activeTab = arr && arr[0];
      } catch (e) {
        console.warn('[TimeTracker] tabs.query failed:', e);
      }
    }
    let newDomain = null, newTabId = null, newWindowId = null;
    if (activeTab?.url) {
      newDomain = domainFromUrl(activeTab.url);
      newTabId = activeTab.id;
      newWindowId = activeTab.windowId;
    }
    const currentlyTiming = STATE.current.isTiming && !!STATE.current.startMs && !!STATE.current.domain;

    if (!canTrack || !newDomain) {
      if (currentlyTiming) stopTiming(`pause:${reason}`);
      STATE.current.isTiming = false;
      closeSessionRecord(Date.now());
      updateIcon(false);
      return;
    }
    
    const sameTab = STATE.current.tabId === newTabId;
    const sameDomain = STATE.current.domain === newDomain;

    // A session recovered from storage has no tabId yet; on the same domain
    // it is the same continuous session, not a switch.
    if (currentlyTiming && sameDomain && (sameTab || STATE.current.tabId == null)) {
      STATE.current.tabId = newTabId;
      STATE.current.windowId = newWindowId;
      touchSessionIfDue();
      return;
    }

    // A different tab or domain became active while a session was running:
    // persist its elapsed time before overwriting the session's start
    // timestamp, otherwise the previous domain's time is silently discarded.
    if (currentlyTiming) {
      stopTiming(`switch:${reason}`);
    }

    startTiming(newDomain, newTabId, newWindowId);
  }, 0);
}

// ============================================================================
// EXTENSION LIFECYCLE
// ============================================================================

/**
 * Initialize extension on install
 */
chrome.runtime.onInstalled.addListener(() => {
  updateIcon(false);
  chrome.idle.setDetectionInterval(60);
  scheduleHourlyUploadCheck();
  scheduleSessionHeartbeat();
  recomputeTracking('installed');
});

/**
 * Initialize extension on browser startup
 */
chrome.runtime.onStartup.addListener(() => {
  updateIcon(false);
  chrome.idle.setDetectionInterval(60);
  scheduleHourlyUploadCheck();
  scheduleSessionHeartbeat();
  recomputeTracking('startup');
});

/**
 * Handle scheduled alarms (upload checks)
 */
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'hourlyUploadCheck') {
    maybeUploadIfDue('alarm').catch(console.warn);
  }
  if (alarm.name === HEARTBEAT_ALARM) {
    touchSessionIfDue(true);
    recomputeTracking('heartbeat');
  }
});

// ============================================================================
// EVENT LISTENERS
// ============================================================================

/**
 * Handle active tab changes
 */
chrome.tabs.onActivated.addListener(() => {
  STATE.current.isFocused = true;
  recomputeTracking('tabs.onActivated');
});

/**
 * Handle tab navigation and updates
 */
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tab?.active) return;
  if (changeInfo.url || changeInfo.status === 'complete') {
    STATE.current.isFocused = true;
    recomputeTracking('tabs.onUpdated');
  }
});

/**
 * Periodically check Chrome window focus
 * Helps detect when user switches to other applications
 */
setInterval(() => {
    chrome.windows.getCurrent((window) => {
        if (window.focused.toString()) {
          recomputeTracking('windows.onChromeWindowFocusChanged');
        }
    });
}, 10000);

/**
 * Handle Chrome window focus changes
 */
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    try {
      const window = await chrome.windows.get(windowId);
      if (window.type === 'popup') return;
    } catch (e) {
      console.warn('[TimeTracker] windows.get failed:', e);
    }
  }
  STATE.current.isFocused = (windowId !== chrome.windows.WINDOW_ID_NONE);
  recomputeTracking('windows.onFocusChanged');
});

/**
 * Handle system idle state changes
 */
chrome.idle.onStateChanged.addListener((newState) => {
  const idleNow = newState === 'idle' || newState === 'locked';
  STATE.current.isIdle = idleNow;
  recomputeTracking('idle.onStateChanged');
});

/**
 * Handle tab removal
 */
chrome.tabs.onRemoved.addListener((tabId) => {
  if (STATE.current.tabId === tabId) {
    stopTiming('tabs.onRemoved');
    STATE.current.tabId = null;
    STATE.current.domain = null;
    recomputeTracking('tabs.onRemoved');
  }
});

/**
 * Handle tab detachment (moved to another window)
 */
chrome.tabs.onDetached.addListener((tabId) => {
  if (STATE.current.tabId === tabId) {
    stopTiming('tabs.onDetached');
    STATE.current.tabId = null;
    STATE.current.domain = null;
    recomputeTracking('tabs.onDetached');
  }
});

// ============================================================================
// MESSAGE HANDLERS
// ============================================================================

/**
 * Handle messages from popup and content scripts
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Popup requests current tracking state
  if (msg?.type === 'getCurrentTracking') {
    const elapsed = (STATE.current.isTiming && STATE.current.startMs)
      ? Math.max(0, Math.floor((Date.now() - STATE.current.startMs) / 1000))
      : 0;
    sendResponse({
      isTiming: STATE.current.isTiming,
      domain: STATE.current.domain,
      elapsedSeconds: elapsed,
      isFocused: STATE.current.isFocused,
      isIdle: STATE.current.isIdle,
      tabId: STATE.current.tabId,
      windowId: STATE.current.windowId,
      startMs: STATE.current.startMs,
      nowMs: Date.now(),
    });
    return true;
  }
  
  // Content script reports user activity
  if (msg?.type === 'userActivity') {
    if (msg.isVisible) {
      STATE.current.lastUserActivity = Date.now();
      
      if (STATE._activityTimeoutId) {
        clearTimeout(STATE._activityTimeoutId);
      }
      
      STATE._activityTimeoutId = setTimeout(() => {
        STATE.current.lastUserActivity = null;
        recomputeTracking('activityTimeout');
      }, 10000);
      
      if (!STATE.current.isFocused) {
        recomputeTracking('userActivity');
      }
    }
    return true;
  }
  
  // Content script reports media playback state
  if (msg?.type === 'mediaActivity') {
    STATE.current.hasMediaPlaying = msg.isPlaying && msg.isVisible;
    
    if (!STATE.current.isFocused) {
      recomputeTracking('mediaActivity');
    }
    return true;
  }
});

// ============================================================================
// SERVICE WORKER INIT
// ============================================================================

/**
 * Runs on every service-worker wake: ensures the heartbeat alarm exists,
 * syncs the real idle state, recovers any session left open by a previous
 * suspension, and reconciles tracking with the current active tab.
 */
(async function init() {
  scheduleSessionHeartbeat();
  try {
    const idleState = await chrome.idle.queryState(60);
    STATE.current.isIdle = idleState === 'idle' || idleState === 'locked';
  } catch (e) {
    console.warn('[TimeTracker] idle.queryState failed:', e);
  }
  try {
    const win = await chrome.windows.getLastFocused();
    STATE.current.isFocused = !!win?.focused;
  } catch (e) {
    console.warn('[TimeTracker] windows.getLastFocused failed:', e);
  }
  try {
    await recoverOpenSessions();
  } catch (e) {
    console.warn('[TimeTracker] session recovery failed:', e);
  }
  recomputeTracking('init');
})();
