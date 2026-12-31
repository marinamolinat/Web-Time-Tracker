import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadExtension, installClock, flush, setActiveTab, registerCleanup, getAllSessions} from './harness.js';
import {defaults} from '../utils.js';

registerCleanup();
const feed = 'https://www.reddit.com/r/popular/';
const start = +new Date(2026,0,15,23,59,30);

async function setup() {
  const clock = installClock(start);
  const app = await loadExtension();
  const {env,chrome} = app;
  function send(type, params={}, sender={url:chrome.runtime.getURL('options.html')}) {
    return new Promise(resolve => chrome.runtime.onMessage.fire({type,...params},sender,resolve));
  }
  const signal = (signal='scroll', tab=env.activeTab) => send('activity',{signal},{tab,frameId:0});
  const configure = overrides => send('settings',{settings:{...defaults, minutes:1, changes:4,...overrides}});
  function visit(url,id=1) {
    setActiveTab(env,url,id);
    chrome.tabs.onActivated.fire({tabId:id,windowId:1});
  }
  async function scroll() {
    await signal();
    for (let i=0;i<4;i++) {
      clock.advance(15000);
      await signal();
    }
  }
  await flush();
  return {...app,clock,send,signal,configure,visit,scroll};
}

test('rapid tab switches preserve even a subsecond middle visit', async () => {
  const {visit,clock,send} = await setup();
  visit('https://a.example',1);
  await flush();
  clock.advance(10000);
  visit('https://b.example',2);
  clock.advance(700);
  visit('https://c.example',3);
  clock.advance(2000);
  await flush();
  const {sessions} = await send('dashboard');
  assert.deepEqual(sessions.map(s => [s.domain,(s.endMs ?? s.lastSeenMs)-s.startMs]),
    [['a.example',10000],['b.example',700],['c.example',2000]]);
});

test('monitoring records once across midnight, preserves totals and never restricts', async () => {
  const {visit,scroll,configure,signal,send,restartServiceWorker} = await setup();
  visit(feed);
  assert.equal((await send('dashboard')).settings.blocking,false);
  await configure({});
  await scroll();
  assert.equal((await signal()).block,null);
  const {stats,detections,cooldowns} = await send('dashboard');
  assert.deepEqual(stats,{'2026-01-15':{'reddit.com':30},'2026-01-16':{'reddit.com':30}});
  assert.equal(detections.length,1);
  assert.deepEqual(cooldowns,{});
  await restartServiceWorker();
  await flush();
  assert.deepEqual((await send('dashboard')).detections,detections);
});

test('cooldown persists across tabs and worker restarts, exempts threads and expires', async () => {
  const {visit,scroll,clock,configure,signal,send,restartServiceWorker} = await setup();
  visit(feed);
  await configure({blocking:true,cooldown:1});
  await scroll();
  assert.equal((await signal()).block.until,start+120000);
  await restartServiceWorker();
  await flush();
  visit('https://reddit.com/r/x/comments/y/title',2);
  assert.equal((await signal()).block,null);
  clock.advance(5000);
  visit('https://reddit.com/',3);
  assert((await signal()).block);
  clock.advance(55000);
  assert.equal((await signal()).block,null);
  const {sessions,detections} = await send('dashboard');
  assert.equal(detections.length,1);
  assert.equal(sessions.length,3);
  assert.equal(sessions[1].endMs-sessions[1].startMs,5000);
  assert.equal(sessions[2].startMs,start+120000);
});

test('disabled sites, background senders and lock produce no flags', async () => {
  const {visit,scroll,configure,signal,clock,send,chrome} = await setup();
  visit(feed);
  await configure({sites:{...defaults.sites,reddit:false}});
  await scroll();
  await configure({});
  visit('https://example.org/',2);
  for (let i=0;i<6;i++) {
    clock.advance(15000);
    await signal('scroll',{id:1,url:feed});
  }
  visit(feed);
  chrome.idle.onStateChanged.fire('locked');
  await scroll();
  const data = await send('dashboard');
  assert.equal(data.detections.length,0);
  assert.equal(data.sessions.filter(s=>s.open).length,0);
});

test('new browser process cannot resume a recent session even at the same address', async () => {
  const {visit,clock,signal,chrome,restartServiceWorker,send} = await setup();
  visit(feed);
  await signal();
  clock.advance(15000);
  await signal();
  await chrome.storage.session.clear();
  clock.advance(40000);
  await restartServiceWorker();
  await flush();
  const {sessions} = await send('dashboard');
  assert.equal(sessions[0].endMs,start+15000);
  assert.equal(sessions[1].startMs,start+55000);
});

test('summary import is idempotent, reset clears records and retains preferences', async () => {
  const {visit,clock,send,configure} = await setup();
  await configure({minutes:8});
  visit(feed);
  await flush();
  clock.advance(5000);
  visit('chrome://newtab');
  const stats = {'2026-01-15':{'reddit.com':50}};
  for (let i=0;i<2;i++) await send('import',{stats});
  assert.deepEqual((await send('dashboard')).stats,stats);
  assert.equal((await getAllSessions()).length,1);
  await send('reset');
  assert.deepEqual(await getAllSessions(),[]);
  assert.equal((await send('dashboard')).settings.minutes,8);
});

test('monitoring extends an existing event until the last movement without duplication', async () => {
  const {visit,scroll,configure,signal,clock,send} = await setup();
  visit('https://instagram.com/reels/private_token');
  await configure({});
  await scroll();
  const first = (await send('dashboard')).detections[0];
  clock.advance(10000);
  await signal();
  clock.advance(10000);
  await signal('tick');
  const data = await send('dashboard');
  assert.deepEqual(data.detections,[{...first,endMs:start+70000}]);
  assert.equal(JSON.stringify(data).includes('private_token'),false);
});

test('an interrupted close finishes the journaled record without counting twice', async () => {
  const {visit,storage,send,clock,restartServiceWorker} = await setup();
  visit('https://example.org/');
  await flush();
  clock.advance(20000);
  const [session] = (await send('dashboard')).sessions;
  storage.closing = {id:session.id,endMs:clock.now()};
  storage.statsByDay = {'2026-01-15':{'example.org':20}};
  clock.advance(5000);
  await restartServiceWorker();
  await flush();
  const data = await send('dashboard');
  assert.equal(data.stats['2026-01-15']['example.org'],20);
  assert.equal(data.sessions[0].endMs,start+20000);
});

test('a long sleep without an alarm stops at the last observation', async () => {
  const {visit,clock,send,signal} = await setup();
  visit(feed);
  await signal();
  clock.advance(20000);
  await signal();
  clock.advance(3600000);
  await signal();
  const data = await send('dashboard');
  assert.equal(data.sessions[0].endMs,start+20000);
  assert.equal(data.sessions[1].startMs,clock.now());
});
