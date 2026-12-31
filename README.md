# Web Time Tracker

A local Chrome extension for macOS. Review your browsing day and choose whether sustained feed use should start a break. **Monitoring only is the default.** No account, server, build step or network service is needed.

## Install or update

1. Use Chrome 120 or newer. Open `chrome://extensions` and enable Developer mode.
2. If this checkout is already loaded, click **Reload** on its card. Otherwise choose **Load unpacked** and select the project directory containing `manifest.json`. Keep the same path and extension ID to retain existing local data. Uninstalling can erase that data.
3. Reload any already open Instagram, Reddit and YouTube tabs so they receive the current content script. Allow site access on these three services for detection and cooldowns.
4. Pin the extension. Its popup shows the current session, today's totals, flagged time and pauses. Open the dashboard from the popup or right-click the extension and choose **Options**.
5. Repeat in each desired Chrome profile. Each has an independent profile ID, history, settings and cooldowns. Incognito is excluded.

**Overview** shows sessions in local time, gaps between them, daily totals and reasons for estimated feed activity. Use the arrows or date picker to change days. Gaps mean no session was recorded. **History** shows daily hours, site shares and the full summary table. **Settings** contains mode, sites, thresholds and data tools.

## Choose how to interrupt a feed

Start in monitoring mode. After reviewing a few flags, choose **Start an automatic cooldown** in Settings and save if you want breaks. Default rules require 10 minutes and 12 qualifying movements, then pause that site's eligible feeds for 30 minutes. You can set 1–120 minutes, 2–100 movements and 1–180 minutes of cooldown. Unchecked sites still contribute to ordinary browsing totals.

A paused feed shows a modal with the reason, countdown and local return time. It pauses page media and resists Escape. Reopening the feed or switching tabs keeps the deadline. To recover early, open **Settings**, select **Monitor only**, type **CHANGE** and save. This clears all pauses. Disabling one site removes its pause. Chrome's own extension controls remain available. Clearing browsing data keeps settings and active deadlines.

| Site | Eligible surfaces | Available during a pause |
| --- | --- | --- |
| Instagram | Home, Explore landing page, Reels feed | Direct messages, profiles, individual posts and singular /reel/ links |
| Reddit | Home, popular, all, subreddit listings and common sorts | Threads, comments, search, wiki |
| YouTube | Home, Shorts, repeated changes of watch videos after input | Search, playlists and individual watch pages. On regular watch pages the extension tries to hide related videos during a pause. |

### What counts

- Only a focused, active HTTP(S) tab in a non-minimized Chrome window counts. Chrome's idle cutoff is 60 seconds. A locked computer, background media, another foreground app and blocked feeds stop tracking. The idle grace period can include time after the last input.
- Detection starts at the first movement. Ordinary feeds require a trusted gesture and a scroll within one second. Reels and Shorts can use a gesture alone because players may animate without scrolling. A click or Enter within eight seconds of a video change can count a transition. A single long video and ordinary autoplay don't qualify by duration.
- Count at most one movement every three seconds. Visible, focused pages check in every five seconds. More than 30 seconds between signals or 90 seconds between movements breaks continuity. Changing tab, leaving the eligible surface, losing focus or restarting the worker resets the in-memory detector.
- The first movement meeting both limits records one flag. Monitoring extends it through later qualifying movements. The explanation reflects the initial trigger. Flagged time is a subset of browsing time, never added on top of it.
- These are estimates. Repeated deliberate browsing, scrolling a nested pane, player gestures at an endpoint or clicks near autoplay may qualify. Slow scrolling, dragging a scrollbar, new site layouts, unknown URLs and missing signals can be missed. Watch URLs cannot prove intent. The extension preserves the player and relies on known recommendation selectors. Blocking is a browser aid, not a tamper-proof lock.

## Data and recovery

Chrome's tabs permission supplies the active address. Only the domain is saved. Content scripts run on the three site families and report coarse activity. Routes and transition identifiers are used transiently. There is no page text, key value, screenshot, full URL log, cloud sync, AI analysis or upload. The old uploader and its alarm are retired. Previously stored server configuration is unused and left untouched.

- IndexedDB keeps individual sessions with UUID, profile ID, domain, start, end and last observation in epoch milliseconds. A 30-second alarm checks continuity. A browser-session marker distinguishes worker suspension from a new browser process. A recent continuous visit may bridge up to 100 seconds between observations. Longer gaps and browser exits close at the last observation, which can omit the final seconds. A journal prevents applying totals twice if a close is interrupted.
- Chrome local storage holds daily seconds, profile ID, preferences, flagged intervals and deadlines. New totals split at local midnight. Existing UTC totals retain their dates because older summaries lack reliable timestamps. Time zone changes and legacy or imported data can cause discrepancies with the timeline. No sessions are inferred from totals.
- JSON export and import cover **daily summaries only**. Format example: `[{"date":"2026-01-15","domain":"example.org","seconds":120}]`. Import keeps the larger value for each date and domain so retries are safe. It cannot combine profiles accurately. Store exports privately. **Clear data** requires typing **DELETE** and removes sessions, summaries and detections. Local history otherwise remains until cleared, subject to Chrome storage limits.

### Local integration boundary

This checkout has no Flask/SQLite backend or compatible local API. There is no server setup or cross-profile synchronization in this version. The previous upload format contained only aggregate totals and cleared local data after upload.

For future integration, use the dashboard snapshot in `background.js` and the pure daily projection in `dashboard.js`. Read closed records through `getAllSessions()` in `sessions.js`. Detections carry `id, profileId, site, surface, startMs, endMs, reason`. A future loopback adapter should upsert both record types by (profileId, id), accept an extended end time for the same flag, retry from retained local records, and fetch intervals overlapping the requested local day. Reconcile overlapping sessions before computing combined totals. Share site deadlines with explicit cancellation and expiry across opted-in profiles only. No endpoint is assumed.

## Verify and review

Run `npm ci` and `npm test` with Node 22 or newer. Tests use an isolated Chrome mock, fake clock and in-memory IndexedDB. Run `TZ=America/Los_Angeles npm test` to check a different local time zone.

For an optional real-browser smoke test on macOS, install the test browser inside the ignored project folder. The script launches a fresh temporary profile, intercepts HTTP(S) page requests with synthetic HTML, and sets a one-minute threshold and cooldown there. It never connects to a personal Chrome profile. Allow about two minutes for Reddit and just over one minute each for the other sites.

```sh
npm install --prefix .local-test --cache .local-test/cache playwright
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.local-test/browsers"
export TMPDIR="$PWD/.local-test"
.local-test/node_modules/.bin/playwright install chromium --no-shell
node scripts/browser-check.mjs reddit
node scripts/browser-check.mjs instagram
node scripts/browser-check.mjs youtube
```

For a manual check in monitoring mode, switch between two sites, leave Chrome briefly, then inspect Overview. Check that the gap and both domains appear. For real cooldown testing use a separate temporary Chrome profile. Open a feed, set a one-minute threshold with four movements and a one-minute break, then scroll regularly for over a minute. Confirm reload stays blocked, an intentional page remains available and the feed returns after expiry.

Review tracked edits with `git diff` and list new files with `git status --short`. The detector and its tests are in `detector.js` and `tests/detector.test.js`. The service worker owns timing and restrictions, while `content.js` implements the in-page break. See [LICENSE](LICENSE).
