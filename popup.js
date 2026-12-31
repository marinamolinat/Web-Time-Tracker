import {daily, dayKey, duration, renderDomains, renderMode} from './dashboard.js';

const byId = id => document.getElementById(id);
byId('open').onclick = () => chrome.runtime.openOptionsPage();

async function render() {
  try {
    const data = await chrome.runtime.sendMessage({type: 'popup'});
    const day = daily(data, dayKey());
    const current = data.sessions.find(r => r.open);
    byId('total').textContent = duration(day.total);
    byId('flagged').textContent = duration(day.flagged);
    byId('current').textContent = current
      ? 'Now · ' + current.domain + ' · ' + duration((current.lastSeenMs - current.startMs) / 1000)
      : 'No active session';
    renderDomains(byId('domains'), day);
    renderMode(byId('mode'), byId('active'), data);
  } catch {
    byId('current').textContent = 'Waiting for the tracker…';
  }
  setTimeout(render, 5000);
}
render();
