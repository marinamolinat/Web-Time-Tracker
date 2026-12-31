import test from 'node:test';
import assert from 'node:assert/strict';
import {daily, dayKey, shiftDay, flatten, parseImport, duration} from '../dashboard.js';
import {addInterval, mergeStats} from '../utils.js';

const day = '2026-12-31';
const start = +new Date(day + 'T00:00:00');
const now = start + 90_000;

test('local midnight clips both session and flag and agrees with daily totals', () => {
  const session = {startMs:start - 45_000, endMs:start + 12_000, domain:'example.org'};
  const data = {sessions:[session], detections:[session], stats:{}};
  addInterval(data.stats, session, session.endMs);
  const today = daily(data, day, now);
  const yesterday = daily(data, shiftDay(day, -1), now);
  assert.equal(today.blocks[0].startMs, start);
  assert.equal(yesterday.blocks[0].endMs, start);
  assert.equal(today.flagged, 12);
  assert.equal(yesterday.flagged, 45);
  assert.equal(today.total, today.flagged);
  assert.equal(yesterday.total, yesterday.flagged);
  assert.equal(dayKey(new Date(start)), day);
  assert.equal(shiftDay(day, 1), '2027-01-01');
});

test('sorts sessions, labels profile, preserves gaps, and limits open sessions to last heartbeat', () => {
  const first = {profileId:'a', startMs:start, endMs:start + 1_000};
  const second = {profileId:'b', startMs:start + 30_000, endMs:null, lastSeenMs:start + 40_000};
  const {blocks} = daily({sessions:[second, first], stats:{}, detections:[]}, day, now);
  assert.deepEqual(blocks, [first, {gap:true, startMs:first.endMs, endMs:second.startMs},
    {...second, endMs:second.lastSeenMs}]);
});

test('overlapping detections are counted once, with no sessions inferred from totals', () => {
  const event = {startMs:start, endMs:start + 50_000};
  const data = {sessions:[], stats:{[day]:{'example.org':90}}, detections:[event, event,
    {startMs:start + 30_000, endMs:start + 80_000}]};
  const model = daily(data, day, now);
  assert.deepEqual(model.blocks, []);
  assert.equal(model.total, 90);
  assert.equal(model.flagged, 80);
  assert.equal(duration(model.flagged), '1m 20s');
  assert.equal(duration(0.123), '<1s');
});

test('summary JSON round-trips and reimport keeps the larger total', () => {
  const original = {[day]:{'example.org':90.5, 'other.net':89}};
  const stats = parseImport(JSON.stringify(flatten(original)));
  assert.deepEqual(stats, original);
  assert.deepEqual(mergeStats({[day]:{'example.org':45}}, stats), original);
  assert.deepEqual(mergeStats(stats, stats), original);
});

test('invalid dates, full URLs, unsafe keys and invalid durations are rejected', () => {
  for (const override of [{date:'2026-02-30'}, {domain:'example.org/foo'}, {domain:'__proto__'},
    {domain:'<script>'}, {seconds:-1}, {seconds:'10'}]) {
    assert.throws(() => parseImport(JSON.stringify([{date:day, domain:'example.org', seconds:4, ...override}])));
  }
});
