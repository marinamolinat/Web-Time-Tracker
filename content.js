// Runs only in top-level Instagram, Reddit and YouTube documents. The worker
// checks the active tab and classifies its route. Never send keys, URLs or text.
(() => {
  const listeners = new AbortController();
  const listen = (target, type, handler, passive = true) =>
    target.addEventListener(type, handler, { capture: true, passive, signal: listeners.signal });

  let panel = null;
  let recommendations = null;
  let lastLocation = location.href;
  let lastHeartbeat = 0;
  let lastScroll = 0;
  let pendingScrollUntil = 0;
  let request = 0;

  function clearPanel() {
    if (!panel) return;
    panel.controls.abort();
    panel.dialog.close();
    panel.host.remove();
    panel = null;
  }

  function updateClock() {
    const seconds = Math.ceil((panel.until - Date.now()) / 1000);
    if (seconds <= 0) {
      clearPanel();
      report('tick');
      return;
    }
    panel.clock.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }

  function showPanel({ site, reason, until }) {
    if (!panel?.host.isConnected || !panel.dialog.open) {
      clearPanel();
      // A native modal makes the page inert without changing the site's own
      // focusability or disabling browser controls. Keep styles in a shadow.
      const host = document.createElement('div');
      const shadow = host.attachShadow({ mode: 'closed' });
      const dialog = document.createElement('dialog');
      dialog.setAttribute('aria-labelledby', 'title');
      dialog.setAttribute('aria-describedby', 'why restore');
      dialog.addEventListener('cancel', event => event.preventDefault());
      const style = document.createElement('style');
      style.textContent = `
        :host { all: initial; }
        dialog {
          box-sizing: border-box; width: min(440px, 94vw); padding: clamp(20px, 6vw, 44px);
          margin: auto; border: none; border-radius: 24px; background: white;
          color: #183c38; font: 16px/1.5 system-ui,sans-serif; text-align: center;
          box-shadow: 0 16px 60px #2746411c; overscroll-behavior: contain;
        }
        dialog::backdrop { background: #edf5f2; }
        h1 { font-size: 26px; line-height: 1.25; margin: 0 0 16px; }
        p { margin: 0; }
        [role=timer] { margin-top: 22px; color: #12675b; font-size: 50px;
                       font-weight: 600; font-variant-numeric: tabular-nums; }
        small { display: block; margin-top: 24px; color: #4d6562; font-size: 14px; }
        a { display: inline-block; margin-top: 20px; color: #12675b; font-weight: 600; }
      `;
      const append = (tag, text, id) => {
        const node = document.createElement(tag);
        if (id) node.id = id;
        node.textContent = text;
        dialog.append(node);
        return node;
      };
      const name = { instagram: 'Instagram', reddit: 'Reddit', youtube: 'YouTube' }[site];
      append('h1', name + ' feed paused', 'title');
      append('p', reason, 'why');
      const clock = append('p', '');
      clock.setAttribute('role', 'timer');
      const restore = append('p', '', 'restore');
      append('small', 'You can use other pages during this break. To end it early, switch to monitoring only in Web Time Tracker settings.');
      if (site === 'instagram') {
        append('a', 'Open direct messages').href = 'https://www.instagram.com/direct/inbox/';
      }
      shadow.append(style, dialog);
      document.documentElement.append(host);
      // Suppress page shortcuts and background scrolling only while paused.
      // Keep default keyboard navigation and browser shortcuts usable.
      const controls = new AbortController();
      for (const type of ['keydown', 'keyup', 'wheel', 'touchmove']) {
        window.addEventListener(type, event => {
          event.stopImmediatePropagation();
          if ((type === 'wheel' || type === 'touchmove') &&
              dialog.scrollHeight <= dialog.clientHeight) event.preventDefault();
        }, { capture: true, passive: false, signal: controls.signal });
      }
      panel = { host, dialog, clock, restore, until, controls };
      dialog.showModal();
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
    panel.until = until;
    panel.restore.textContent = 'Available again at ' +
      new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    document.querySelectorAll('video,audio').forEach(media => {
      if (!media.paused) media.pause();
    });
    updateClock();
  }

  // Best effort on watch pages. Do not cover the player, comments or playlist
  // when YouTube changes its markup or these containers are unavailable.
  function hideRecommendations(hide) {
    if (!hide) {
      recommendations?.remove();
      recommendations = null;
    } else if (!recommendations?.isConnected) {
      recommendations = document.createElement('style');
      recommendations.textContent = `
        ytd-watch-flexy #related, ytm-watch ytm-item-section-renderer[section-identifier="related-items"],
        .ytp-endscreen-content, .ytp-ce-video, .ytp-pause-overlay { display: none !important; }
      `;
      document.documentElement.append(recommendations);
    }
  }

  async function report(signal) {
    if (document.hidden || !document.hasFocus() || !document.documentElement) return;
    const sequence = ++request;
    const route = lastLocation = location.href;
    lastHeartbeat = Date.now();
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'activity', signal });
      if (sequence !== request || location.href !== route || !reply || !('block' in reply)) return;
      hideRecommendations(reply.hideRecommendations);
      if (reply.block?.until > Date.now()) showPanel(reply.block);
      else clearPanel();
    } catch {
      // Extension reloaded or uninstalled. Never leave an orphaned modal.
      if (!chrome.runtime.id) {
        listeners.abort();
        clearInterval(timer);
        clearPanel();
        hideRecommendations(false);
      }
    }
  }

  function refresh() {
    report(location.href === lastLocation ? 'tick' : 'navigation');
  }

  function gesture(event) {
    if (panel || !event.isTrusted || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target?.closest?.('input,textarea,select,[contenteditable]')) return;
    if (event.type === 'click' || event.key === 'Enter') {
      report('input');
      return;
    }
    if (event.type === 'keydown' && (event.repeat ||
        !['PageUp', 'PageDown', 'ArrowDown', 'ArrowUp', ' '].includes(event.key))) return;
    if (event.type === 'wheel' && !event.deltaY) return;
    // Short video players often advance with CSS transforms and never emit
    // a scroll event. Other feeds require both a gesture and actual movement.
    if (/^\/(?:reels|shorts)(?:\/|$)/.test(location.pathname)) recordScroll();
    else pendingScrollUntil = Date.now() + 1000;
  }

  function recordScroll() {
    pendingScrollUntil = 0;
    if (Date.now() - lastScroll >= 1000) {
      lastScroll = Date.now();
      report('scroll');
    }
  }

  for (const type of ['wheel', 'touchmove', 'click', 'keydown']) listen(window, type, gesture);
  listen(window, 'scroll', event => {
    if (event.isTrusted && !panel && Date.now() <= pendingScrollUntil) recordScroll();
  });
  listen(window, 'play', event => {
    if (panel && event.target instanceof HTMLMediaElement) event.target.pause();
  });
  listen(window, 'focus', event => { if (event.target === window) refresh(); });
  listen(document, 'visibilitychange', refresh);
  listen(window, 'pageshow', refresh);
  listen(window, 'popstate', refresh);
  if (window.navigation) listen(window.navigation, 'currententrychange', refresh);
  chrome.runtime.onMessage.addListener(message => {
    if (message?.type === 'refresh') refresh();
  });
  const timer = setInterval(() => {
    if (panel) updateClock();
    if (lastLocation !== location.href || Date.now() - lastHeartbeat >= 5000) refresh();
  }, 1000);
  if (document.documentElement) refresh();
  if (document.readyState === 'loading') listen(document, 'DOMContentLoaded', refresh);
})();
