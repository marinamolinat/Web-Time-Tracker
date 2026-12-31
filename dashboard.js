// Shared display model. Keep day boundaries in local time, including DST changes.
export function dayKey(date = new Date()) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(n => String(n).padStart(2, '0')).join('-');
}

export function shiftDay(day, offset) {
  const date = new Date(day + 'T12:00:00');
  date.setDate(date.getDate() + offset);
  return dayKey(date);
}

export function duration(seconds) {
  if (seconds > 0 && seconds < 1) return '<1s';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60) % 60;
  const s = Math.floor(seconds % 60);
  return [h && h + 'h', m && m + 'm', s && s + 's'].filter(Boolean).join(' ') || '0s';
}

const clock = new Intl.DateTimeFormat(undefined, {timeStyle: 'medium'});
export const time = ms => clock.format(ms);
export const sites = { instagram: 'Instagram', reddit: 'Reddit', youtube: 'YouTube' };
export const sum = values => values.reduce((total, n) => total + n, 0);

export function daily(data, day, now = Date.now()) {
  const start = +new Date(day + 'T00:00:00');
  const end = Math.min(now, +new Date(shiftDay(day, 1) + 'T00:00:00'));
  function clip(records) {
    return records.filter(r => r.startMs < end && (r.endMs ?? r.lastSeenMs) > start)
      .map(r => ({...r, startMs: Math.max(start, r.startMs), endMs: Math.min(end, r.endMs ?? r.lastSeenMs)}))
      .filter(r => r.endMs > r.startMs)
      .sort((a, b) => a.startMs - b.startMs);
  }
  const detections = clip(data.detections);
  const sessions = clip(data.sessions);
  const blocks = [];
  let lastEnd = 0;
  for (const session of sessions) {
    if (lastEnd && session.startMs > lastEnd) {
      blocks.push({gap: true, startMs: lastEnd, endMs: session.startMs});
    }
    blocks.push(session);
    lastEnd = Math.max(lastEnd, session.endMs);
  }
  // Count overlapping flagged intervals only once.
  let flaggedMs = 0;
  let cursor = start;
  for (const event of detections) {
    flaggedMs += Math.max(0, event.endMs - Math.max(cursor, event.startMs));
    cursor = Math.max(cursor, event.endMs);
  }
  const domains = Object.entries(data.stats[day] || {}).sort((a,b) => b[1] - a[1]);
  return {blocks, detections, domains, total: sum(domains.map(([, n]) => n)), flagged: flaggedMs / 1000};
}

export function flatten(stats) {
  return Object.keys(stats).sort().flatMap(date =>
    Object.entries(stats[date]).map(([domain, seconds]) => ({date, domain, seconds})));
}

export function parseImport(text) {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error('Choose a JSON array of daily summaries.');
  const stats = {};
  for (const row of rows) {
    const {date, domain, seconds} = row || {};
    if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date) ||
        dayKey(new Date(date + 'T12:00:00')) !== date ||
        typeof domain !== 'string' || domain.length > 253 || Object.hasOwn(Object.prototype, domain) ||
        !/^(?:[a-z0-9][a-z0-9.-]*|\[[a-f0-9:]+\])$/i.test(domain) ||
        !Number.isFinite(seconds) || seconds < 0 || seconds > 90000) {
      throw new Error('Each row needs a valid date, domain and daily seconds.');
    }
    stats[date] ??= {};
    stats[date][domain] = Math.max(stats[date][domain] ?? 0, seconds);
  }
  return stats;
}

export function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  return el;
}

export function renderDomains(container, {domains, total}) {
  container.replaceChildren();
  if (!domains.length) container.append(element('p', 'No sites recorded yet.'));
  for (const [domain, seconds] of domains) {
    const row = element('div', null, 'domain');
    const bar = element('progress');
    bar.max = total || 1;
    bar.value = seconds;
    bar.setAttribute('aria-label', domain + ' share of browsing time');
    row.append(element('span', domain), element('strong', duration(seconds)), bar);
    container.append(row);
  }
}

export function renderMode(mode, active, {settings, cooldowns}) {
  mode.textContent = settings.blocking ? 'Automatic cooldowns' : 'Monitoring only';
  active.replaceChildren();
  if (!settings.blocking) return;
  for (const [site, item] of Object.entries(cooldowns)) {
    const remaining = Math.ceil((item.until - Date.now()) / 1000);
    if (remaining <= 0 || !settings.sites[site]) continue;
    const notice = element('div', null, 'notice');
    notice.append(element('strong', sites[site] + ' paused until ' + time(item.until) + ' · ' + duration(remaining) + ' left'),
      element('div', item.reason));
    active.append(notice);
  }
}
