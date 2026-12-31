import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../content.js', import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

class Element {
  events = {};
  children = [];
  addEventListener(type, fn, options = {}) {
    (this.events[type] ??= []).push(event => {
      if (!options.signal?.aborted) fn(event);
    });
  }
  emit(type, details = {}) {
    this.events[type]?.forEach(callback => callback({ type, ...details }));
  }
  append(...children) {
    this.children.push(...children);
    for (const child of children) child.isConnected = true;
  }
  attachShadow() { return this.shadow = new Element(); }
  setAttribute(key, value) { this[key] = value; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  remove() { this.isConnected = false; }
}

function page(reply = () => ({ block: null })) {
  const root = new Element();
  const media = { paused: false, pause() { this.paused = true; } };
  const document = Object.assign(new Element(), {
    documentElement: root,
    hasFocus: () => true,
    createElement: () => new Element(),
    querySelectorAll: () => [media],
  });
  const window = Object.assign(new Element(), { navigation: new Element() });
  const location = new URL('https://www.youtube.com/shorts/example');
  const messages = [];
  let now = 100_000;
  let timer, receive;
  const runtime = {
    id: 'extension',
    onMessage: { addListener(fn) { receive = fn; } },
    sendMessage(message) {
      messages.push({ ...message });
      return reply();
    },
  };
  runInNewContext(script, {
    document, location, window, chrome: { runtime }, AbortController,
    Date: class extends Date { static now() { return now; } },
    setInterval(fn) { timer = fn; },
  });
  return {
    messages, document, window, root, media,
    advance(ms) { now += ms; timer(); },
    navigate(url) { location.href = url; window.navigation.emit('currententrychange'); },
    refresh() { receive({ type: 'refresh' }); },
  };
}

test('signals are coarse, rate-limited and visible/focused only', () => {
  const { messages, window, document, advance } = page();
  window.emit('click');
  window.emit('keydown', { key: 'x', isTrusted: true });
  window.emit('wheel', { isTrusted: true, deltaY: 120 });
  window.emit('wheel', { isTrusted: true, deltaY: 120 });
  window.emit('click', { isTrusted: true });
  advance(5000);
  document.hidden = true;
  advance(5000);
  window.emit('click', { isTrusted: true });
  document.hidden = false;
  document.hasFocus = () => false;
  advance(5000);
  window.emit('keydown', { key: 'PageDown', isTrusted: true });
  assert.deepEqual(messages, ['tick', 'scroll', 'input', 'tick'].map(signal => ({ type: 'activity', signal })));
});

test('ordinary feeds require a trusted gesture followed by actual scroll movement', () => {
  const p = page();
  p.navigate('https://www.reddit.com/r/example/');
  p.window.emit('scroll', { isTrusted: true });
  p.window.emit('wheel', { isTrusted: true, deltaY: 20 });
  p.advance(1500);
  p.window.emit('scroll', { isTrusted: true });
  p.window.emit('keydown', { isTrusted: true, key: 'PageDown' });
  p.window.emit('scroll', { isTrusted: true });
  assert.deepEqual(p.messages.map(m => m.signal), ['tick', 'navigation', 'scroll']);
});

test('modal pauses media, resists Escape, respects route changes and expires', async () => {
  const block = { site: 'youtube', until: 160_000, reason: 'Shorts activity' };
  let reply = { block };
  const p = page(() => reply);
  await settle();
  const dialog = p.root.children[0].shadow.children[1];
  assert.equal(dialog.open, true);
  assert.equal(p.media.paused, true);
  let cancelled = false;
  dialog.emit('cancel', { preventDefault() { cancelled = true; } });
  assert.equal(cancelled, true);
  reply = { block: null, hideRecommendations: true };
  p.navigate('https://www.youtube.com/watch?v=tutorial');
  await settle();
  assert.equal(dialog.open, false);
  const style = p.root.children[1];
  assert.match(style.textContent, /#related/);
  reply = { block };
  p.navigate('https://www.youtube.com/shorts/example');
  await settle();
  assert.equal(style.isConnected, false);
  const next = p.root.children[2];
  assert.equal(next.isConnected, true);
  p.advance(60_000);
  await settle();
  assert.equal(next.isConnected, false);
});

test('late block from previous route cannot cover a newly opened video', async () => {
  let resolve;
  let reply = new Promise(done => { resolve = done; });
  const p = page(() => reply);
  reply = { block: null };
  p.navigate('https://www.youtube.com/watch?v=tutorial');
  resolve({ block: { site: 'youtube', until: 120_000, reason: 'Shorts' } });
  await settle();
  assert.equal(p.root.children.length, 0);
});
