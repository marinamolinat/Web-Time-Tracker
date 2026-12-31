import { dayKey } from './dashboard.js';

export const defaults = {
  blocking: false, minutes: 10, changes: 12, cooldown: 30,
  sites: { instagram: true, reddit: true, youtube: true }
};

export function validateSettings(value) {
  const { blocking, minutes, changes, cooldown, sites } = value;
  const valid = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
  const keys = Object.keys(defaults.sites);
  if (typeof blocking !== 'boolean' || !valid(minutes, 1, 120) ||
      !valid(changes, 2, 100) || !valid(cooldown, 1, 180) ||
      keys.some(k => typeof sites?.[k] !== 'boolean')) throw Error('Check your settings.');
  return { blocking, minutes, changes, cooldown, sites: Object.fromEntries(keys.map(k => [k, sites[k]])) };
}

export function domainFromUrl(url) {
  try {
    const u = new URL(url);
    if (['http:', 'https:'].includes(u.protocol)) return u.hostname.replace(/^www\./, '');
  } catch { /* Restricted browser page */ }
  return null;
}

function secondsFor(row, domain) {
  return Object.hasOwn(row, domain) ? row[domain] : 0;
}

// Advance by local calendar dates, including 23- and 25-hour days.
export function addInterval(stats, {domain, startMs}, endMs) {
  let cursor = startMs;
  while (cursor < endMs) {
    const date = new Date(cursor);
    const row = stats[dayKey(date)] ??= {};
    const until = Math.min(endMs, date.setHours(24, 0, 0, 0));
    const ms = Math.round(secondsFor(row, domain) * 1000) + until - cursor;
    Object.defineProperty(row, domain, {value: ms / 1000, enumerable:true, writable:true, configurable:true});
    cursor = until;
  }
}

export function mergeStats(stats, incoming) {
  for (const [day, domains] of Object.entries(incoming)) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || dayKey(new Date(day+'T12:00')) !== day)
      throw Error('Invalid date.');
    const row = stats[day] ??= {};
    for (const [domain, seconds] of Object.entries(domains)) {
      if (!domain || domain.length > 253 || domain === '__proto__' ||
          !/^([a-z0-9._-]+|\[[a-f0-9:]+\])$/i.test(domain) ||
          !Number.isFinite(seconds) || seconds < 0) throw Error('Invalid summary.');
      row[domain] = Math.max(secondsFor(row, domain), seconds);
    }
  }
  return stats;
}
