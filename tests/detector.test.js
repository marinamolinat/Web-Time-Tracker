import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advance, classify, shouldBlock } from '../detector.js';

const visit = path => classify('https://' + path);
const settings = { minutes: 1, changes: 4 };
const home = visit('www.instagram.com/');

test('cooldowns apply to known feeds but leave intentional and uncertain pages alone', () => {
  for (const path of [
    'www.instagram.com/', 'instagram.com/reels/', 'instagram.com/reels/abcd_1',
    'instagram.com/explore/', 'www.reddit.com/', 'reddit.com/r/popular/',
    'reddit.com/r/all/top?t=day', 'old.reddit.com/r/learnjavascript/new/',
    'reddit.com/r/news/', 'reddit.com/hot/', 'youtube.com/', 'm.youtube.com/shorts/ab-c',
  ]) assert.equal(shouldBlock(visit(path)), true, path);

  for (const path of [
    'instagram.com/direct/inbox/', 'instagram.com/user/', 'instagram.com/reel/abc',
    'instagram.com/p/post1', 'instagram.com/explore/search/', 'reddit.com/r/x/comments/abc',
    'reddit.com/comments/abc', 'reddit.com/r/news/wiki/index', 'reddit.com/search?q=test',
    'youtube.com/results', 'youtube.com/watch?v=abc&list=PL', 'music.youtube.com/',
    'youtube.com.example.org/', 'someinstagram.com/', 'reddit.com/r/foo/unknown',
  ]) {
    assert.equal(visit(path), null, path);
    assert.equal(shouldBlock(visit(path)), false);
  }
  assert.equal(classify('bad url'), null);
  assert.equal(shouldBlock(visit('youtube.com/watch?v=tutorial')), false);
});

test('requires both thresholds, flags once per run and keeps tokens out of records', () => {
  for (const path of ['instagram.com/reels/secret', 'reddit.com/r/news/', 'youtube.com/shorts/secret']) {
    const feed = visit(path);
    let state;
    for (let i = 0; i <= 10; i++) {
      const result = advance(state, feed, 'scroll', i * 15_000, { minutes: 1, changes: 6 });
      state = result.state;
      assert.equal(Boolean(result.detection), i === 5);
      if (result.detection) {
        assert.equal(result.detection.startMs, 0);
        assert.equal(result.detection.endMs, 75_000);
        assert.match(result.detection.reason, /6 feed movements/);
        assert.ok(!JSON.stringify(result.detection).includes('secret'));
      }
    }
  }
});

test('short bursts, long pauses, clock reversal, lost heartbeat and route exits break continuity', () => {
  let state;
  for (let i = 0; i < 200; i++) state = advance(state, home, 'scroll', i, settings).state;
  assert.equal(state.changes, 1);
  for (const t of [-1, 50_000]) {
    assert.equal(advance(state, home, 'tick', t, settings).state.changes, 0);
  }
  assert.equal(advance(state, null, 'navigation', 500, settings).state, null);
  assert.equal(advance(state, visit('instagram.com/reels'), 'navigation', 500, settings).state.changes, 0);
  for (let t = 5000; t <= 100_000; t += 5000) {
    state = advance(state, home, 'tick', t, settings).state;
  }
  assert.equal(state.changes, 0);
});

test('a long video, autoplay, and back/forward clicks are not recommendation runs', () => {
  for (const pattern of ['same', 'autoplay', 'comments', 'toggle', 'sequence']) {
    let state;
    const events = [];
    for (let i = 0; i <= 40; i++) {
      const id = pattern === 'same' ? 0 : pattern === 'toggle' ? i % 2 : i;
      const video = visit('youtube.com/watch?v=clip' + id);
      const result = advance(state, video, 'navigation', i * 15_000, settings);
      if (result.detection) events.push(result.detection);
      const signal = { autoplay: 'tick', comments: 'scroll' }[pattern] ?? 'input';
      state = advance(result.state, video, signal, i * 15_000 + 14_000, settings).state;
    }
    assert.equal(events.length, pattern === 'sequence' ? 1 : 0, pattern);
    if (events.length) assert.match(events[0].reason, /video switches after input/);
  }
});

test('ten minutes of repeated feed movement qualifies only at the configured duration', () => {
  let state;
  for (let t = 0; t <= 600_000; t += 5000) {
    const result = advance(state, home, t % 20_000 ? 'tick' : 'scroll',
      t, { minutes: 10, changes: 20 });
    state = result.state;
    assert.equal(Boolean(result.detection), t === 600_000);
  }
});
