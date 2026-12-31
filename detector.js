// Only known feed routes qualify. Tokens distinguish video transitions in
// memory and must never be persisted with detections.
const REDDIT_FEED = /^\/(?:r\/([a-z0-9_]+)(?:\/|$))?(?:hot|new|rising|top|controversial|best)?$/i;
const CLIP = /^[\w-]+$/;

export function classify(url) {
  let page;
  try {
    page = new URL(url);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(page.protocol)) return null;
  const host = page.hostname.replace(/^www\./, '');
  const path = page.pathname.replace(/\/$/, '') || '/';
  const feed = (site, surface, token = null) => ({ site, surface, token });

  if (host === 'instagram.com') {
    if (path === '/') return feed('instagram', 'Home');
    if (path === '/explore') return feed('instagram', 'Explore');
    const reels = path.match(/^\/reels(?:\/([\w-]+))?$/);
    if (reels) return feed('instagram', 'Reels', reels[1]);
  }

  if (['reddit.com', 'old.reddit.com', 'new.reddit.com', 'm.reddit.com'].includes(host)) {
    const match = path.match(REDDIT_FEED);
    if (!match) return null;
    if (!match[1]) return feed('reddit', 'Home');
    if (/^(popular|all)$/i.test(match[1])) return feed('reddit', 'Popular');
    return feed('reddit', 'Subreddit');
  }

  if (host === 'youtube.com' || host === 'm.youtube.com') {
    if (path === '/') return feed('youtube', 'Home');
    const shorts = path.match(/^\/shorts(?:\/([\w-]+))?$/);
    if (shorts) return feed('youtube', 'Shorts', shorts[1]);
    const id = page.searchParams.get('v');
    if (path === '/watch' && id && CLIP.test(id) && !page.searchParams.has('list')) {
      return feed('youtube', 'Recommendations', id);
    }
  }
  return null;
}

// A watch URL alone cannot tell us whether the viewer intended to open it.
export function shouldBlock(target) {
  return Boolean(target && target.surface !== 'Recommendations');
}

const MAX_SIGNAL_GAP = 30_000;
const MAX_MOVEMENT_GAP = 90_000;
const MOVEMENT_INTERVAL = 3_000;
const INPUT_WINDOW = 8_000;

// Caller supplies signals from one active, focused, non-idle tab and clears
// state on loss of focus. A heartbeat can maintain continuity but never add
// movements or trigger a detection by itself on an unchanged page.
export function advance(state, target, signal, now, settings) {
  if (!target) return { state: null };
  const { site, surface, token } = target;
  const sameRun = state && state.site === site && state.surface === surface &&
    now >= state.seen && now - state.seen <= MAX_SIGNAL_GAP;
  const next = sameRun ? { ...state } : { site, surface, token, changes: 0 };
  next.seen = now;
  if (next.changes && now - next.lastMove > MAX_MOVEMENT_GAP) {
    next.changes = 0;
    next.flagged = false;
  }

  // Scrolling through video comments does not show an intention to switch
  // videos. Only a click or Enter can qualify a watch-page transition.
  if (signal === 'input') next.input = now;
  let moved = signal === 'scroll' && surface !== 'Recommendations';
  if (token !== next.token) {
    // Ignore autoplay, metadata-only changes and simple back/forward loops.
    if (token && next.token && token !== next.previous && now - next.input <= INPUT_WINDOW) {
      moved = true;
    }
    next.previous = next.token;
    next.token = token;
    delete next.input;
  }
  if (!moved || (next.changes && now - next.lastMove < MOVEMENT_INTERVAL)) {
    return { state: next };
  }

  if (!next.changes) next.startMs = now;
  next.changes++;
  next.lastMove = now;
  const elapsed = now - next.startMs;
  if (!next.flagged && elapsed >= settings.minutes * 60_000 && next.changes >= settings.changes) {
    next.flagged = true;
    const kind = surface === 'Recommendations' ? 'video switches after input' : 'feed movements';
    const reason = `${surface} · ${next.changes} ${kind} over ${Math.floor(elapsed / 60_000)} min`;
    return { state: next, detection: { site, surface, startMs: next.startMs, endMs: now, reason } };
  }
  return { state: next };
}
