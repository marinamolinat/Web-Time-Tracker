# Web Time Tracker | Overnight development brief

Repository: https://github.com/marinamolinat/Web-Time-Tracker

## Mission

Build a genuinely useful personal anti-doomscrolling extension that helps me see where my time goes and interrupts compulsive browsing before I lose an entire evening. I already have a working Chrome time tracker. I want to turn it into something I can actually use every day, not just a proof of concept.

The finished project should feel simple, reliable, and visually pleasant. Focus on Instagram, Reddit, and YouTube first. The app must work locally on my Mac across my Chrome profiles. I do not want a cloud account or a service that uploads my browsing history.

I want to leave the agent working independently overnight and wake up with a usable, tested project. Make reasonable reversible decisions yourself, document important choices, and do not pause for trivial preferences. If something genuinely requires permission or cannot be completed safely, leave it documented and finish the other work.

## Start from the existing project

- Inspect the current checkout, its documentation, and the way the existing tracker works. Do not assume an earlier branch or feature is already merged; check.
- Preserve useful functionality, including the existing per-domain time summaries, historical data, and individual session records. Do not fabricate historic sessions.
- If the local Flask/SQLite backend is present, understand its interface before changing it. If it is being developed separately, avoid interfering with that work. The extension should still work on its own when the backend is unavailable.
- Improve the existing project rather than rebuilding everything from scratch. Keep the code straightforward enough for me to understand and maintain.

## 1. A clear picture of my browsing

I want to see not just how many minutes I spent on a site, but *when* I spent them.

Build a clean daily timeline that shows chronological blocks of actual browsing. For example:

| Time | Activity |
| --- | --- |
| 4:00–4:25 PM | Instagram |
| 4:25–4:40 PM | GitHub |
| 4:40–4:45 PM | Away / not browsing |
| 4:45–5:00 PM | Reddit |

Let me navigate between days, see the duration of each block, and distinguish sessions from different Chrome profiles when that information is available. Use local time for display. Do not pretend gaps were active browsing.

Keep the existing daily summaries and charts, but make the timeline easy to find. Help me distinguish total browsing time from time flagged as doomscrolling.

Make sure the data is consistent: no double-counting, unrealistic time blocks, lost sessions when switching tabs, or fabricated activity when the browser is closed.

## 2. Identify doomscrolling, not simply visiting a website

I do not want to ban all social media. I want to detect the behavior of endlessly consuming new content, especially when I am too tired to stop myself.

The detector should consider a combination of:

- Time spent actively browsing a potentially addictive feed.
- Repeated scrolling or moving through new posts, reels, or videos.
- Whether the pattern continues for a substantial period rather than a short intentional visit.
- Whether I am actually using the tab, rather than leaving it open in the background or being away from the computer.

Begin with transparent, configurable rules. Do not introduce AI merely for the sake of using AI. A rule that I can understand, test, and adjust is better than a mysterious score. A reasonable starting example is ten minutes of active feed consumption with repeated content changes, but choose thresholds based on what you learn and make them adjustable. Clearly explain why an event was flagged.

Different sites need different judgments:

### Instagram

Distinguish Reels, Explore, and continuous browsing through the home feed from intentional uses, such as checking a direct message, looking up a specific account, or viewing a single post.

### Reddit

Detect sustained movement through the home page, popular feeds, and subreddit feeds. Do not automatically classify reading a single thread or its comments as doomscrolling. Recognize when the user has moved from a feed into intentional reading.

### YouTube

Detect Shorts and rapid, repetitive movement through recommended videos. Avoid treating a single long tutorial, lecture, music video, or deliberately opened video as doomscrolling simply because it lasts a long time. Be especially careful not to count background playback as active browsing.

Design each detector to degrade gracefully if a website changes its layout. If a signal is unavailable or uncertain, avoid aggressive classification. Explain known false positives and false negatives.

## 3. Actually interrupt the behavior

The point is to reduce reliance on willpower. A notification alone is not enough, because I can ignore it.

Build an optional automatic cooldown mode. When a detector identifies a sustained doomscrolling session above my configured threshold, stop access to the affected feed for a period of time, such as 30 minutes. Show a clear, friendly block page with the reason, the remaining time, and when access will be restored.

- Keep the cooldown across tab switches and page reloads. When local synchronization is available, apply the same cooldown in each participating Chrome profile.
- Block distracting feed surfaces as precisely as possible. Preserve intentional uses such as YouTube tutorials, direct messages, and specific Reddit threads when feasible.
- Do not disable my computer's internet, manipulate system networking, block unrelated websites, or prevent access to important services.
- Let me configure thresholds, cooldown duration, and participating sites. Include a clear distinction between monitoring-only mode and blocking mode.
- Default to monitoring-only until I explicitly enable blocking. In strict mode, avoid a trivial one-click dismissal, but retain a deliberate, clearly documented recovery/disable option. Do not create an irreversible lockout or disable browser controls.
- Test the block using synthetic/local examples or a temporary test configuration. Do not enable restrictions on my real browser profile while I am asleep.

## 4. One combined view across Chrome profiles

The main reason I started this project was to consolidate my activity from several Chrome profiles on the same Mac.

Where the existing local backend supports it, make the extension able to send session and detection records to that backend and fetch a combined timeline. Preserve the per-profile identity without requiring a Google login. Do not count the same session again if an upload is retried, and keep data locally if the backend is offline.

Do not introduce cloud synchronization or any remote account system. If backend integration is not ready or its branch conflicts with this work, deliver a working single-profile extension, clearly identify the remaining integration work, and leave a clean interface for it. Do not fake synchronization.

## 5. User experience and privacy

The dashboard should be calm and functional, not a moral judgment. Provide a clear overview of today's usage, the chronological timeline, detected doomscrolling sessions, and any active cooldown. Settings should be discoverable and understandable.

Use neutral wording. Don't shame me for my activity. Give concise explanations for detections and distinguish observed data from estimates. Make controls accessible, readable and consistent with the rest of the extension.

Keep browsing data local. Record only the minimum needed for the app: domain, times, profile identifier, coarse activity signals and detection reasons. Do not store post contents, passwords, screenshots, microphone recordings, or full browsing history URLs. Do not send personal activity to an AI or third-party API. Do not introduce Screenpipe in this version; revisit it only if the browser-only approach proves insufficient.

## How the coding agents should work

The lead agent may spawn as many subagents as it sees fit, and should actively look for independent work that can benefit from parallel research, implementation, or review. Do not force a fixed number or rigid distribution of roles. Choose the task boundaries and team structure based on what is already in the repository.

Some useful ways to split the work are site-specific detector research, dashboard improvements, data integration, cooldown behavior, and independent code review. These are suggestions, not mandatory assignments. Give each subagent a clear outcome, coordinate any shared file edits, and wait for relevant results before integrating dependent work.

The lead agent is responsible for integrating the finished product and running end-to-end checks. Have independent reviewers challenge substantive correctness, privacy, and UX decisions where useful, and address concrete issues. Do not leave conflicting implementations or half-integrated features.

## Verification and definition of done

Please test the extension itself where possible, rather than relying solely on unit tests or saying that it should work.

In particular, verify:

- Switching between websites and tabs saves accurate time blocks.
- Idle, locked, unfocused or closed-browser periods are not counted as active use.
- The daily timeline and summaries are consistent, including around midnight and after worker restarts.
- Typical examples of sustained feed consumption trigger a detection, while normal browsing examples do not.
- Detector settings affect the behavior as intended, and monitoring-only mode never blocks.
- A test cooldown prevents repeated access to its target feed and expires correctly. Unrelated pages remain accessible.
- No duplicate sessions or detections appear after retries or restarts.
- Existing tests and new tests pass; the extension loads successfully and its dashboard is usable. State explicitly what could not be tested using a real browser.

Use mock/test data as needed. A complete small feature that works is preferable to several broken or disconnected features. Prioritize reliable measurement, detection, and blocking for the three target sites before expanding the scope.

## Permissions and overnight boundaries

- Stay inside the project directory and local testing workspace. Do not read unrelated personal files, credentials, or browsing data.
- Use internet access or the built-in browser for public documentation, public website inspection, installing necessary project dependencies, and testing where appropriate. Do not sign into my accounts, submit forms, send messages, post content, or transfer private data.
- Do not push commits, publish the extension, open a pull request, deploy a service, modify system or network settings, install global packages, or make changes outside the project. Keep all changes local for my review.
- Test via the agent's own browser or local test environment if supported. If an external permission or sign-in would be required, skip that step and document the limitation rather than working around it.
- Do not request broad access or modify the agent's permission settings.

## What I want to see tomorrow

Finish with a concise summary of the changes, features that work, tests and real-browser checks performed, remaining issues, and a simple guide to running the project and testing the extension on my Mac. Include any local setup needed for the server and instructions for reviewing changes. Leave the project in a clean, usable state.

The goal is an extension I can install, understand, and turn on intentionally, not a collection of impressive-looking unfinished experiments.
