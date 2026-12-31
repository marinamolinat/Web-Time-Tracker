import {daily, dayKey, duration, element, flatten, parseImport, renderDomains, renderMode,
  shiftDay, sites, sum, time} from './dashboard.js';

const $ = id => document.getElementById(id);
const form = $('preferences');
const fields = form.elements;
const limits = ['minutes', 'changes', 'cooldown'];
let data;
let page;
let day = dayKey();
let requestId = 0;

async function send(type, params = {}) {
  const result = await chrome.runtime.sendMessage({type, ...params});
  if (!result || result.error) throw new Error(result?.error || 'Tracker unavailable. Reload the extension and try again.');
  return result;
}

function renderDay() {
  const today = dayKey();
  $('date').max = today;
  $('date').value = day;
  $('next').disabled = day >= today;
  $('today').disabled = day === today;
  $('heading').textContent = day === today ? 'Today' : new Date(day + 'T12:00:00')
    .toLocaleDateString(undefined, {weekday:'long', month:'short', day:'numeric'});
  const model = daily(data, day);
  $('total').textContent = duration(model.total);
  $('count').textContent = model.domains.length;
  $('flagged').textContent = duration(model.flagged);
  renderDomains($('domains'), model);

  const timeline = $('timeline');
  timeline.replaceChildren();
  let recorded = 0;
  for (const block of model.blocks) {
    const seconds = (block.endMs - block.startMs) / 1000;
    const row = element('div', null, block.gap ? 'block gap' : 'block');
    const activity = element('div', block.gap ? 'No activity recorded' : block.domain);
    if (!block.gap) {
      recorded += seconds;
      const profile = block.profileId === data.profileId ? 'This profile'
        : block.profileId ? 'Profile ' + block.profileId.slice(0, 8) : 'Unknown profile';
      activity.append(element('small', profile));
    }
    row.append(element('time', time(block.startMs) + ' – ' + time(block.endMs)), activity,
      element('strong', duration(seconds)));
    timeline.append(row);
  }
  if (!model.blocks.length) timeline.append(element('p', 'No browsing sessions recorded for this day.'));
  $('note').textContent = Math.abs(recorded - model.total) > 1
    ? 'Totals and timeline differ. Older summaries may use UTC dates, and imports don’t include session times.' : '';

  $('flags').replaceChildren();
  for (const event of model.detections) {
    const row = element('div', null, 'flag');
    row.append(element('strong', sites[event.site] + ' · ' + duration((event.endMs - event.startMs) / 1000)),
      element('div', time(event.startMs) + ' – ' + time(event.endMs)),
      element('div', event.reason));
    $('flags').append(row);
  }
  if (!model.detections.length) $('flags').append(element('small', 'No activity flagged.'));
}

function renderPie(records) {
  const totals = new Map();
  for (const {domain, seconds} of records) totals.set(domain, (totals.get(domain) || 0) + seconds);
  const total = sum([...totals.values()]);
  $('pie').hidden = !total;
  $('legend').replaceChildren();
  if (!total) {
    $('legend').append(element('p', 'No site data yet.'));
    return;
  }
  const colors = ['#12675b','#da9850','#729ecd','#ab6c87','#6a8c58','#926eba',
    '#cc6f5e','#364978','#61b1a6','#95654d','#cad4d3'];
  const sorted = [...totals.entries()].sort((a,b) => b[1] - a[1]);
  const top = sorted.slice(0, 10);
  if (sorted.length > 10) top.push(['Other sites', sum(sorted.slice(10).map(([, n]) => n))]);
  let offset = 0;
  const slices = top.map(([domain, seconds], i) => {
    const row = element('div', null, 'flex');
    const marker = element('i');
    marker.style.background = colors[i];
    row.append(marker, element('span', domain), element('strong', duration(seconds)));
    $('legend').append(row);
    const start = offset;
    offset += seconds / total * 100;
    return colors[i] + ' ' + start + '% ' + offset + '%';
  });
  $('pie').style.background = 'conic-gradient(' + slices.join(',') + ')';
}

function renderTrend(stats) {
  const days = Object.keys(stats).sort();
  const container = $('trend');
  container.replaceChildren();
  if (!days.length) return container.append(element('p', 'No daily totals yet.'));
  const hours = days.map(day => sum(Object.values(stats[day])) / 3600);
  const peak = Math.max(1, Math.ceil(Math.max(...hours)));
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 800 220');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Browsing hours from ' + days[0] + ' to ' + days.at(-1) + '. Details in Daily summaries.');
  function draw(tag, attributes, text) {
    const item = document.createElementNS(svg.namespaceURI, tag);
    for (const [name, value] of Object.entries(attributes)) item.setAttribute(name, value);
    if (text != null) item.textContent = text;
    svg.append(item);
    return item;
  }
  const label = {fill:'#536968', 'font-size':14};
  for (let i = 0; i <= 4; i++) {
    const y = 180 - i * 40;
    draw('line', {x1:58, x2:755, y1:y, y2:y, stroke:'#dce5e0'});
    draw('text', {...label, x:0, y:y + 4}, peak * i / 4 + 'h');
  }
  const points = days.map((day, i) => [days.length === 1 ? 404 : 58 + 697 * i / (days.length - 1),
    180 - hours[i] / peak * 160]);
  draw('polyline', {points:points.join(' '), stroke:'#12675b', fill:'none', 'stroke-width':2.5});
  points.forEach(([cx,cy], i) => {
    const dot = draw('circle', {cx, cy, r:days.length > 100 ? 2 : 4, fill:'#12675b'});
    const tip = document.createElementNS(svg.namespaceURI, 'title');
    tip.textContent = days[i] + ' · ' + duration(hours[i] * 3600);
    dot.append(tip);
    if (i === days.length - 1 || (i % Math.ceil(days.length / 6) === 0 &&
        days.length - 1 - i >= Math.ceil(days.length / 6))) {
      draw('text', {...label, x:cx, y:210, 'text-anchor':'middle'}, days[i]);
    }
  });
  container.append(svg);
}

function renderHistory() {
  const records = flatten(data.stats);
  renderPie(records);
  renderTrend(data.stats);
  const rows = document.createDocumentFragment();
  for (const {date, domain, seconds} of records.reverse()) {
    const row = element('tr');
    row.append(element('td', date), element('td', domain), element('td', duration(seconds)));
    rows.append(row);
  }
  $('rows').replaceChildren(rows);
}

function loadSettings() {
  const settings = data.settings;
  fields.mode.value = settings.blocking ? 'block' : 'monitor';
  for (const key of limits) fields[key].value = settings[key];
  for (const site of Object.keys(sites)) fields[site].checked = settings.sites[site];
  $('confirmation').hidden = !settings.blocking;
  fields.confirm.disabled = !settings.blocking;
  fields.confirm.required = settings.blocking;
  fields.confirm.value = '';
  $('profile').textContent = 'Profile ' + data.profileId.slice(0,8) + ' · No synchronization or external uploads.';
  $('save').disabled = false;
}

async function refresh(initialize = false) {
  const id = ++requestId;
  try {
    const result = await send('dashboard');
    if (id !== requestId) return;
    const changed = data?.settings.blocking !== result.settings.blocking;
    data = result;
    $('status').textContent = '';
    renderMode($('mode'), $('active'), data);
    if (page === 'day') renderDay();
    if (page === 'history') renderHistory();
    if (page === 'settings' && (initialize || changed || $('save').disabled)) loadSettings();
  } catch (error) {
    if (id === requestId) $('status').textContent = error.message;
  }
}

function navigate() {
  const sections = ['day','history','settings'];
  page = sections.find(key => location.hash === '#' + key) || 'day';
  for (const key of sections) $(key).hidden = page !== key;
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === '#' + page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('saved').textContent = $('result').textContent = '';
  if (page === 'settings') $('save').disabled = true;
  window.scrollTo(0, 0);
  refresh(true);
}

function selectDay(value) {
  day = value && value <= dayKey() ? value : dayKey();
  if (data) renderDay();
  $('timeline').scrollTop = 0;
}
$('date').onchange = () => selectDay($('date').value);
$('previous').onclick = () => selectDay(shiftDay(day, -1));
$('next').onclick = () => selectDay(shiftDay(day, 1));
$('today').onclick = () => selectDay(dayKey());

form.oninput = () => { $('saved').textContent = ''; };
form.onsubmit = async event => {
  event.preventDefault();
  const settings = {blocking: fields.mode.value === 'block', sites: {}};
  for (const key of limits) settings[key] = fields[key].valueAsNumber;
  for (const site of Object.keys(sites)) settings.sites[site] = fields[site].checked;
  try {
    await send('settings', {settings});
    $('saved').textContent = 'Settings saved.';
    await refresh(true);
  } catch (error) {
    $('saved').textContent = error.message;
  }
};

$('export').onclick = () => {
  if (!data) return;
  const blob = new Blob([JSON.stringify(flatten(data.stats), null, 2)], {type:'application/json'});
  const a = element('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'domain-time.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('import').onclick = () => $('file').click();
$('file').onchange = async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const stats = parseImport(await file.text());
    await send('import', {stats});
    await refresh();
    $('result').textContent = 'Daily summaries imported.';
  } catch (error) {
    $('result').textContent = 'Import failed. ' + error.message;
  }
  event.target.value = '';
};
$('reset').onclick = async () => {
  if (prompt('Permanently clear all browsing totals, sessions and detections in this profile? Settings and active cooldowns are kept. Type DELETE to continue.') !== 'DELETE') return;
  try {
    await send('reset');
    await refresh();
    $('result').textContent = 'Local browsing data cleared.';
  } catch (error) {
    $('result').textContent = error.message;
  }
};

window.addEventListener('hashchange', navigate);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if ($('date').max && day === $('date').max) day = dayKey();
    refresh();
  }
});
setInterval(() => {
  if (document.hidden || !data) return;
  if (page === 'day' && $('date').max !== dayKey()) {
    if (day === $('date').max) day = dayKey();
    refresh();
  } else if ($('active').childElementCount) {
    renderMode($('mode'), $('active'), data);
  }
}, 1000);
navigate();
