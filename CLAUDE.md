# Say To Leads – notes for Claude Code

Chrome/Firefox MV3 extension (`extension/`, one folder and manifest for both) that automates one linked tab with human-like pacing,
plus a local debug bridge (`bridge/`, Python stdlib) so Claude Code can be the "AI" during
development. Later the analyzer is switched to the Claude API (`analyzer.mode = 'anthropic'`).

## Debug loop (Claude Code acting as the analyzer)

1. Bridge must be running: `python3 bridge/bridge.py` (user usually starts it in a terminal;
   otherwise start it with `run_in_background`).
2. Wait for a request: `python3 bridge/cli.py wait --timeout 600`
   It prints the request id, the screenshot path, the system prompt (rules + the Job from Settings, in full
   whenever it changed, else one "unchanged" line; `cli.py job` prints it) and the per-turn text.
   This is exactly what the Claude API gets in API mode; debug mode differs only in who answers.
3. Look at the screenshot with the Read tool (`bridge/data/inbox/<id>.jpg`).
4. Decide like the API would: from the SYSTEM text (the Settings Job wins over `jobs/*.md` and chat memory),
   the per-turn text and the screenshot. Saved Settings (all of them, the lead list too) reach a running run at its next cycle, so a changed
   SYSTEM block or SEND MODE / messages apply from that request on. Then answer:
   `python3 bridge/cli.py respond <id> '<json>'` (or `respond latest -` with JSON on stdin).
5. Repeat. Only the newest request is live; older ones are auto-archived as superseded.
   The extension waits up to `analyzer.bridgeTimeoutSec` (default 900s) per request.

## Feed

Settings → Leads & job holds the leads (`task.feed`): page URLs, one per line. This list is the only source of leads;
nothing is fetched from or sent to a server. Start needs at least one (except in mode `none`), opens nothing and does no job on its own; it
sends screenshots and, while idle, makes small humanized mouse drifts / scroll-and-back moves
(`human.idleMoveChance`, `human.idleScrollChance`). The first `next` action opens URL 1;
when the job on a page is done, answer `next` again for the following URL (history is reset per
page). After the last URL, `next` ends the run (or leaves it on for the inbox, see Inbox monitor) and a Telegram table goes out (`sendRunReport`: sent, already pending,
failed). Each lead's last outcome is kept in `leadResults` (by `leadKey`):
`sent` and `pending` also remove the lead from `task.feed` (`removeLead`); failed leads
stay in the list and go last at the next Start. A saved list change reaches a running run (`updateLeads`), like all Settings. The prompt's `FEED:` line shows `not opened yet` or
`page i of n – <url>`.

Settings → First messages holds saved openers (`messages.first`); they appear in the prompt under
`SAVED FIRST MESSAGES` and are used only when the job asks for one. `SEND MODE` (`messages.sendMode`)
says whether to click Send (`auto`) or type, notify and pause for the human (`review`).
With `messages.addNote` off the prompt has no saved messages and says `NOTES: off`: use `send_without_note` (`auto`) or
notify + pause (`review`). The engine refuses `send_without_note` and box clicks on that button in every other case.

## Limits

There is no schedule: work starts with Start and ends with Stop, an error alarm or the end of the list. `loop()` waits
(`state.wait`, status `break`) and goes on by itself when one of these holds it back (Settings → Human behaviour):
- `human.dailySends` (default 30, 0 = no limit): connections sent today (`dayStats`, counted by `next` with `outcome: sent`).
  A day starts at 6 AM US Eastern (`sendDay()` in `lib/eastern.js`).
- `human.maxActionsPerHour`.

An idle worker is stopped by the browser; `ready` in `background.js` restores the linked tab before any message is handled.
Settings from before 0.3.0 are converted by `migrate()` in `settings.js`.

## Inbox monitor

Every `monitor.inboxEveryMin` minutes (Settings → Inbox monitor, default 60, 0 = off) the next request
carries an `INBOX CHECK DUE` section with the previously seen top of the Messaging panel. Add to the
answer `"inbox": {"top": "<first non-Sponsored name in the list>", "unread": [blue bold names], "accepted": [names
above the previous top that are not unread]}` – the extension stores `top` and sends the Telegram note
itself. Leave `inbox` out (it stays due) if the panel is collapsed; open it instead.
Checks happen only between `monitor.windowStart` and `windowEnd` (US Eastern, `easternTime()`). With `monitor.afterWork`
(default on) they go on after the daily limit and after the last lead (`state.wait` = `done`, until Stop): those requests
have `inboxOnly`, the job `INBOX_JOB`, and the engine drops every action except click, scroll, wait, Escape and notify.

## Claude API mode (production)

Gemini (`analyzer.mode = 'gemini'`, key `analyzer.geminiKey`, model `analyzer.geminiModel`) is the second API
mode: `viaGemini` in `lib/analyzer.js` sends the same system text, per-turn text, screenshot and `RESULT_SCHEMA`
(as `responseJsonSchema`, with null-enums rewritten by `geminiSchema`), and maps its usage to Claude's field
names so cost, log and mirror treat both alike. Keys of both providers live in `lib/apikey.js` (`PROVIDERS`).
Everything below applies to either API mode.

The job text lives in Settings → Leads & job → Job (`task.job`; the default is `extension/lib/job-default.js`,
a model-facing version of `jobs/linkedin-connect.md`, so keep the two in sync). It is sent as a cached
system block. The extension picks one random saved first message per page (`pickedMessage`).
To watch an API run, use `python3 bridge/cli.py mirror [N]` (turns are mirrored to `bridge/data/mirror/`
when `analyzer.mirrorToBridge` is on). Look at the screenshots and answers and report problems.
Never answer them; the API already did.

## Jobs

The job the user gives in chat is written down in `jobs/*.md` (e.g. `jobs/linkedin-connect.md`) and, in
model-facing form, in `lib/job-default.js` (the Settings default). In the debug loop the Job in the request
(Settings) is what to follow; add layout lessons learned from screenshots to both files.

## Answer format (must match `extension/lib/schema.js`)

```json
{
  "summary": "Inbox shows 1 new lead from Anna; opening it.",
  "actions": [
    {"type": "click", "box": [0.02, 0.31, 0.30, 0.36]},
    {"type": "type", "box": [0.35, 0.90, 0.95, 0.95], "text": "Hi Anna, thanks for reaching out!"},
    {"type": "key", "key": "Enter"},
    {"type": "notify", "text": "Replied to Anna", "photo": false}
  ],
  "next_check_sec": 5
}
```

- Coordinates are normalized to the screenshot (0..1, origin top-left). Prefer `box`
  (whole target) – the extension picks a human-like point inside it. `x`/`y` and `selector` also work.
- Types: click, double_click, hover, type (optional target, `clear`), key (`Enter`, `Escape`,
  `Ctrl+A`…), scroll (`dy` px), browse (reads the whole page by itself – random depths, pauses,
  back to top – with no screenshots; optional `sec`), connect (LinkedIn profile: the extension finds
  the header's Connect, or More → Connect, in the DOM and clicks it; the result note comes back in the next
  prompt), add_note / note (`text`) / send_invite (LinkedIn invitation modal, found in the DOM: Add a note –
  never "Send without a note" –, type into the note box with a character-count report, click Send), send_without_note (same modal, only with notes off and `auto`), wait (`ms`), notify (Telegram, `photo`; `alert: "weekly_limit" | "linkedin_error"` marks an
  error alarm – the extension sends it if enabled and stops the run), next (page done → next feed
  URL; later actions are skipped; `outcome: sent | pending | error` counts toward the weekly summary that
  goes to Telegram when the weekly limit stops the run, then resets), pause, stop.
- Keep 0–5 actions per turn and verify on the next screenshot. `"\n"` in `type` text is sent as
  Shift+Enter (newline without sending). Use `key: Enter` to send.
- Empty `actions` is a valid answer ("nothing to do").

## Versions and branches

- Work goes to `dev`; `master` holds tested releases only. Merge `dev` into `master` (`--no-ff`) after testing.
- `version` in `extension/manifest.json` is the only place the number is kept; the popup and Settings read it from there.
- Every release raises it: patch (0.2.1) for fixes, minor (0.3.0) for features, major (1.0.0) when saved settings or
  the bridge protocol stop being compatible. Browsers accept only numbers and dots.
- In the same commit add the release to `CHANGELOG.md`; after merging, tag `master` with `v<version>`.
- The GitHub repository is public: never commit keys, tokens, `extension/.env` or `bridge/data/`.

## Layout

- Firefox (128+): no `chrome.debugger`, so `lib/platform.js` (`HAS_DEBUGGER`, `IS_FIREFOX`, `captureTabApi`,
  `hasSiteAccess`) switches start() to the DOM driver, capture to `tabs.captureTab`, and box-click checks to
  the content script's `labelAt`. Anything CDP-only needs a content-script path too. chrome.* returns
  promises in Firefox MV3, so code stays on `chrome.*`; a permissions.request must come before any await.
- `extension/lib/cdpdom.js` – the invitation modal through the debugger (pierced tree: iframes, closed shadow
  roots) for add_note/note/send_invite, and `labelAt` – box clicks report the label hit and refuse forbidden buttons.
- `extension/.env` (gitignored; template `extension/.env.example`, read by `lib/env.js`) – per-PC API key,
  model, mode, bridge URL, Telegram token/chat. They fill Settings fields left empty; saved values win.
- The Claude API key is entered only in Settings → Analyzer (Save key / Remove, saved on its own after a free
  key check `GET /v1/models`; the main Save never writes it). `lib/apikey.js` holds the check and the status line
  shown under the key box; the key is never shown back, only …last4 and where it comes from (saved / .env).
  The mode is set only in Settings → Analyzer too; the popup has no AI card.

- `extension/options/` – Settings: a sidebar, one section at a time (`options.html#<id>` opens one). Fields are declared
  in `SECTIONS` in `options.js` (`when` = shown only in that mode, `min`/`max`/`int` = validated before Save,
  `adv` = under Advanced). Save changes writes nothing while a visible field is invalid; the tests save nothing.
- `extension/popup/` – `describe()` turns the state into the headline; only the buttons that apply now are shown.
- `extension/background.js` – engine: loop, change detection, limits/breaks, Telegram messages.
- `extension/lib/` – `human.js` (timing, mouse paths, typing/typos), `input.js` (CDP vs DOM backends +
  humanizing layer), `capture.js`, `analyzer.js`, `schema.js`, `telegram.js`, `settings.js`, `profiles.js`.
- `extension/content/` – the page side: finds LinkedIn's buttons, DOM driver, debug cursor.
- When changing the action schema, update `schema.js`, `bridge/cli.py` (`ACTION_TYPES`) and this file together.
