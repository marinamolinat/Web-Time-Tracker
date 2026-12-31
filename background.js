import { getAllSessions, getOpenSessions, putSession, touchSession, closeSession, clearSessions } from './sessions.js';
import { classify, advance, shouldBlock } from './detector.js';
import { defaults, validateSettings, addInterval, domainFromUrl, mergeStats } from './utils.js';
import { dayKey } from './dashboard.js';

const local = chrome.storage.local;
const volatile = chrome.storage.session;
const MAX_GAP = 100_000;
let profileId, settings, cooldowns, detections;
let current, tabId, run;
let focused = true, active = true;
let boundaryDuringStartup = false;
let starting = true;

function icon(on) {
  const path = on ? 'icons/icon128-active.png' : 'icons/icon128-inactive.png';
  chrome.action.setIcon({path}).catch(() => {});
}

async function foreground() {
  const [win, idle, [tab]] = await Promise.all([
    chrome.windows.getLastFocused(), chrome.idle.queryState(60),
    chrome.tabs.query({active:true, lastFocusedWindow:true})
  ]);
  if (!focused || !active || !win.focused || win.state === 'minimized' || idle !== 'active') return;

  if (tab?.active && !tab.discarded && !tab.incognito &&
      (win.id == null || tab.windowId === win.id)) return tab;
}

function restriction(target, now) {
  const site = target?.site;
  const item = cooldowns[site];
  if (!settings.blocking || !settings.sites[site] || !(item?.until > now)) return {block:null};
  return shouldBlock(target) ? {block:{site, ...item}} : {block:null, hideRecommendations:true};
}

// Journal the exact boundary together with totals. If interrupted between
// storage.local and IndexedDB commits, recovery finishes only the latter.
async function finish(record, endMs) {
  const {statsByDay = {}, closing, recoveryApplied} =
    await local.get(['statsByDay', 'closing', 'recoveryApplied']);
  if (closing?.id === record.id) endMs = closing.endMs;
  else if (!recoveryApplied?.[record.id]) {
    addInterval(statsByDay, record, endMs);
    await local.set({statsByDay, closing:{id:record.id, endMs}});
  }
  await closeSession(record.id, endMs, record);
  await local.set({closing:null});
}

async function stop(now) {
  run = null;
  if (!current) return;
  const gap = now - current.lastSeenMs;
  await finish(current, gap > MAX_GAP || gap < 0 ? current.lastSeenMs : now);
  current = null;
  icon(false);
}

async function track(tab, now) {
  const domain = domainFromUrl(tab?.url);
  const target = classify(tab?.url);
  const {block} = restriction(target, now);
  if (current && (block || current.domain !== domain || tabId !== tab?.id ||
      now - current.lastSeenMs > MAX_GAP || now < current.lastSeenMs)) await stop(now);
  if (!domain || block) return;
  if (!current) {
    tabId = tab.id;
    const record = {id:crypto.randomUUID(), profileId, domain, startMs:now, endMs:null, lastSeenMs:now, open:1};
    await putSession(record);
    current = record;
    await volatile?.set({continuity:{id:current.id, tabId}});
    icon(true);
  } else if (now - current.lastSeenMs >= 10_000) {
    await touchSession(current.id, now);
    current.lastSeenMs = now;
  }
  if (!target || run?.site !== target.site || run.surface !== target.surface) run = null;
}

async function initialize(now) {
  chrome.idle.setDetectionInterval(60);
  const data = await local.get(['profileId','settings','cooldowns','detections','closing','recoveryApplied','resetPending']);
  profileId = data.profileId || crypto.randomUUID();
  settings = data.settings || defaults;
  cooldowns = data.cooldowns || {};
  detections = data.detections || [];
  await local.set({profileId});
  await chrome.alarms.clear?.('hourlyUploadCheck');
  if (data.resetPending) await erase();
  const tab = await foreground();
  const continuity = (await volatile?.get('continuity'))?.continuity;
  for (const record of await getOpenSessions()) {
    const gap = now - record.lastSeenMs;
    const sameTab = tab && continuity?.tabId === tab.id && record.domain === domainFromUrl(tab.url);
    if (!current && continuity?.id === record.id && (sameTab || boundaryDuringStartup) &&
        !data.recoveryApplied?.[record.id] && data.closing?.id !== record.id &&
        gap >= 0 && gap <= MAX_GAP) {
      current = record;
      tabId = continuity.tabId;
    } else await finish(record, record.lastSeenMs);
  }
  starting = false;
  await track(tab, now);
  icon(Boolean(current));
  if ((await chrome.alarms.get?.('sessionHeartbeat'))?.periodInMinutes !== 0.5) {
    chrome.alarms.create('sessionHeartbeat', {periodInMinutes:0.5});
  }
}

async function activity(signal, sender, now) {
  const tab = await foreground();
  if (!tab) await stop(now);
  if (!tab || tab.id !== sender.tab?.id || sender.frameId !== 0) {
    return restriction(classify(sender.tab?.url), now);
  }
  await track(tab, now);
  const target = classify(tab.url);
  const limits = restriction(target, now);
  if (!target || !settings.sites[target.site] || limits.block || limits.hideRecommendations) return limits;

  const result = advance(run, target, signal, now, settings);
  run = result.state;
  // Extend the same monitored event through its last qualifying movement.
  // Its reason describes the original trigger, not the eventual total.
  const previous = detections.at(-1);
  if (!settings.blocking && run.flagged && run.lastMove === now &&
      previous?.startMs === run.startMs && previous.endMs < now) {
    const updated = {...previous, endMs:now};
    await touchSession(current.id, now);
    await local.set({detections:[...detections.slice(0,-1),updated]});
    detections[detections.length-1] = updated;
  }
  if (result.detection) {
    const event = {...result.detection, profileId, id:crypto.randomUUID()};
    const next = {...cooldowns};
    if (settings.blocking) next[event.site] = {until:now + settings.cooldown * 60000, reason:event.reason};
    await touchSession(current.id, now);
    await local.set({detections:[...detections,event], cooldowns:next});
    detections.push(event);
    cooldowns = next;
    if (settings.blocking && shouldBlock(target)) await stop(now);
  }
  return restriction(target, now);
}

async function snapshot(now, small) {
  await track(await foreground(), now);
  const {statsByDay = {}} = await local.get('statsByDay');
  const stats = structuredClone(statsByDay);
  if (current) addInterval(stats, current, now);
  const sessions = small ? (current ? [{...current}] : []) : await getAllSessions();
  for (const s of sessions) if (s.open) s.lastSeenMs = now;
  const day = dayKey(new Date(now));
  return {
    profileId, settings, cooldowns, sessions,
    stats:small ? {[day]:stats[day] || {}} : stats,
    detections:small ? detections.filter(d => d.endMs >= +new Date(day+'T00:00')) : detections
  };
}

async function erase() {
  await local.set({resetPending:true});
  await clearSessions();
  cooldowns = Object.fromEntries(Object.entries(cooldowns)
    .filter(([,item]) => item.until > Date.now())
    .map(([site,item]) => [site,{until:item.until, reason:'Scheduled feed break'}]));
  await local.set({statsByDay:{}, detections:[], cooldowns, closing:null, recoveryApplied:{}, resetPending:false});
  current = run = null;
  detections = [];
  icon(false);
}

async function handle(message, sender, now) {
  if (message.type === 'activity') return activity(message.signal, sender, now);
  if (!['options.html','popup.html'].some(page => sender.url?.split('#')[0] === chrome.runtime.getURL(page))) return;
  switch (message.type) {
    case 'popup':
    case 'dashboard': return snapshot(now, message.type === 'popup');
    case 'settings': {
      const next = validateSettings(message.settings);
      const remaining = Object.fromEntries(Object.entries(cooldowns).filter(([site,item]) =>
        next.blocking && next.sites[site] && item.until > now));
      await local.set({settings:next,cooldowns:remaining});
      settings = next;
      cooldowns = remaining;
      run = null;
      for (const tab of await chrome.tabs.query({})) {
        if (classify(tab.url)) chrome.tabs.sendMessage(tab.id,{type:'refresh'}).catch(() => {});
      }
      break;
    }
    case 'import': {
      await stop(now);
      const {statsByDay = {}} = await local.get('statsByDay');
      await local.set({statsByDay:mergeStats(structuredClone(statsByDay),message.stats)});
      break;
    }
    case 'reset': await erase(); break;
    default: return;
  }
  await track(await foreground(), now);
  return {ok:true};
}

// Serialize lifecycle events, snapshots and writes in arrival order. Capture
// timestamps immediately so storage latency doesn't lengthen a session.
let queue = initialize(Date.now());
function enqueue(task) {
  const now = Date.now();
  const response = queue.then(() => task(now));
  queue = response.catch(error => console.error('Tracker operation failed', error.name));
  return response;
}
function refresh() {
  const observed = foreground().catch(() => undefined);
  enqueue(async now => track(focused && active ? await observed : undefined, now));
}
chrome.runtime.onStartup.addListener(refresh);
chrome.runtime.onInstalled.addListener(refresh);
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'sessionHeartbeat') refresh();
});
function boundary() {
  // An actual switch event can wake the worker between heartbeat alarms.
  // In that case we know when the old tab stopped being active.
  if (starting) boundaryDuringStartup = true;
  refresh();
}
chrome.tabs.onActivated.addListener(boundary);
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (tab.active && (change.url || change.discarded !== undefined)) boundary();
});
function removed(id) {
  enqueue(async now => {
    if (id === tabId) await stop(now);
  });
}
chrome.tabs.onRemoved.addListener(removed);
chrome.tabs.onDetached.addListener(removed);
chrome.windows.onFocusChanged.addListener(id => enqueue(async now => {
  focused = id !== chrome.windows.WINDOW_ID_NONE;
  if (!focused) return stop(now);
  await track(await foreground(), now);
}));
chrome.idle.onStateChanged.addListener(state => enqueue(async now => {
  active = state === 'active';
  if (!active) return stop(now);
  await track(await foreground(), now);
}));
chrome.runtime.onMessage.addListener((message,sender,respond) => {
  enqueue(now => handle(message,sender,now)).then(respond, () => respond({error:'Could not complete this operation.'}));
  return true;
});
