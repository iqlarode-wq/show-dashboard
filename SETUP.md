# Show Ops Dashboard — SETUP (updated 2026-10-30, build r14.1 — LIVE; InfoDoc send deployed + verified)

**Live:** https://fuse-dashboard-proxy.iqlarodework.workers.dev/ — served by Cloudflare, PIN-gated (enforced; enter once per device).
Data is fetched live from Airtable on every open. No daily regeneration. No push needed for data changes.

**Full documentation** (architecture, Radar rules, Airtable queries, runbook, testing, changelog, handoff): `~/Documents/Work Shortcut/Work Shortcut/docs/show-ops-dashboard/`. Start with `HANDOFF.md`. All documentation is saved there; update its `CHANGELOG.md` and `HANDOFF.md` with every change.

## Rules for Claude — read before touching anything

- Edit `index.html` / `worker.js` in this folder, in place. Never write the dashboard anywhere else — the push script only deploys what's here.
- No baked-in data. The push script blocks any `index.html` over 300 KB or containing a hardcoded `Updated: <date>`. Data must come from Airtable via the worker at runtime.
- Airtable and Calendar are read-only for Claude. Show planned changes and get Iq's explicit approval before creating, editing, or deleting anything.
- Travel vs Remote is computed at runtime from EventPositions: Iqral in the crew list → TRAVEL, else REMOTE. Never hardcode it.
- Must work on phone and laptop. Check both viewports after layout changes.
- Before telling Iq to push, run the same checks the push script runs (size 15–300 KB, required tokens present, `node --check` on the inline script) so the deploy doesn't block on him. Fix failures first.
- After any generation or update, open the live URL in Chrome via the Control Chrome MCP (`open_url`) and check visually. Iq hard-refreshes (Cmd+Shift+R) after a deploy.

## Files

| File | Status |
|---|---|
| `index.html` | **Live page** (~133 KB). Fetches Airtable through the worker; PIN gate; all UI, including Radar. |
| `worker.js` | **Live worker** (`fuse-dashboard-proxy`). Holds `AIRTABLE_PAT` + `DASH_PIN` server-side. Routes: `/v0/appcbc1CDJKyKb8db/*` proxy, `/upload` + `/delete-file` (Files table only), `/notes` (KV), `/radar` (KV), `/tmp/*`. |
| `time.html` | **Show Hours page** (`/time`, `/time?show=<event id>`). Crew hours per day, drafts held on the page, pushed to Airtable Time Tracking on Iq's tap. Docs: `~/Documents/Work Shortcut/Work Shortcut/docs/show-time-tracking/`. |
| `wrangler.toml` | Worker config. Serves `./public` as static assets. KV: `TEMP_FILES`, `DASH_NOTES`. |
| `push-dashboard.sh` | Deploy script — see below. |
| `public/index.html` | Copy the push script makes. Don't edit. |
| `.github/workflows/deploy-pages.yml` | Legacy GitHub Pages deploy. Backup only, unreliable. |
| `show-dashboard.html`, `sync-notes.py`, `exported-notes.json`, `*.bak-*` | Legacy / backups from the old baked-data era. Ignore. |

## Data — all read live via the worker

- Base `appcbc1CDJKyKb8db`. Events `tblno1XUMyyVeA2z6` (view `viwT3CcaSHtTVAZBi` = Iqral), EventPositions `tblloB4sAREi8YqrC`, Zapier Emails `tblu9DkXv7Z8e7vNq`, Files `tblivTW2lEP56DiuQ`.
- Per show: key dates (Booth Ship → Travel Out) + countdown, `URGENT_DAYS = 5` flag, crew (tap-to-call/email), AM contact, emails (new-mail count, latest senders/subjects, Gmail + reply-all links), Files (upload/delete via worker), Dropbox / AV Binder / InfoDoc / Airtable links, weather (open-meteo), .ics export.
- Meeting Notes: Granola notes land in worker KV via `POST /notes` from the 7 AM sync. Never touches Airtable.
- Shows auto-archive 7 days after Timeline End.

## Layout: the Brief (r10, 2026-10-08)

The home view (`selectedId === "radar"`) is the Brief: a headline ("N things need you."), one line of context, and only the red (sev 3) items. Everything else is a closed row with a one-line summary, built with `acc(id, label, summary, body)`; open state is remembered per device in `localStorage ui_open`. Show pages follow the same pattern (status sentence, red items, dates, links, then rows). On a phone the sidebar is hidden and the show list sits inside the Brief. Rule for changes: new information gets a row and a summary, not a spot on the first screen. Details: `ARCHITECTURE.md` in the docs folder.

## Remote oversight override (r10.1, 2026-10-08)

Travel vs Remote comes from the crew list (Iq in EventPositions = Travel). `REMOTE_OVERRIDE` in `index.html` lists event IDs where Iq is remote even though Airtable still lists him. Currently: `recaVfmNbH94gsnYE` (JM Vertex @ ASN 2026). Dashboard only; Airtable is not changed. Remove the ID once his position is deleted in Airtable.

## Radar (added 2026-10-08, r9)

Radar is the home view (first row of the list; `selectedId === "radar"`). It is computed in the browser on every load by `computeRadar()`. Nothing is baked in and nothing is written by it.

- **Second-pass reads** (`loadRadar()`, runs after the page has painted; each one fails on its own without breaking the page):
  - Events by `RECORD_ID()`: `Event Type`, `LoadIn Check` / `LoadOut Check` / `ShipDate Check`, `RWSynced LoadInDate` / `LoadOutDate` / `ShipDate` / `Status`, `Drawing Needed`, `Drawing Status`, `loadCalcsNeeded`, `Rigging Needed`, `Infodoc Email Sent`.
  - Tasks `tbl5RQ4eWcGKrwNDR`: open tasks with a Due Status, assigned to Iq (`FIND('Iqral',{Assignee}&'')`).
  - EventPositions for every non-Staff crew member on a still-running show, `Timeline End` from yesterday on. This is how cross-show double-bookings, Away blocks and Iq's own whereabouts are found. Cancelled event types and Empty positions are ignored.
  - `GET /radar` on the worker (analyst catches, see below).
- **Rules** (sev 3 = needs action, 2 = watch, 1 = FYI): booth ship within `URGENT_DAYS`; Airtable vs RentalWorks date mismatch; crew pencilled / not confirmed / Empty; crew double-booked, away, or on a same-day turnaround; ship / prep / load-in landing while Iq is Away; no flight-hotel note within 14 days of travel; "NO prep booked" notes; show not Confirmed with crew confirmed; no booth number; Show Start equal to Load-in; drawing not Done; InfoDoc email not sent within 10 days of travel; email gap after a real thread; tasks past due or due this week; Granola `dateFlags`; analyst catches.
- **Resolve / Snooze / In progress** (r11): every flag has these three actions. State is kept per flag key in `localStorage flag_state` and mirrored to the worker (`GET/POST /flags`, KV `DASH_NOTES` key `flags_index`, merge per key, newest wins) so phone and laptop agree. Keys include the underlying values, so a resolved flag comes back if its facts change. A note typed under In progress is appended to the show's `PM Notes` in Airtable (Iq's own tap; the field is re-read first). Details: `RADAR.md` in the docs folder.
- **Run of show** and **Next 14 days** are drawn from the same data. Iq's lane comes from his EventPositions, including Away.
- **Analyst catches**: `POST /radar?key=<PIN>` with `{"generatedAt":"<ISO>","items":[{"id","showId","sev":1-3,"title","detail","src","when":"YYYY-MM-DD","expires":"YYYY-MM-DD"}]}` stores judgement-call catches in KV (`DASH_NOTES` key `radar_index`). Write it the same way the Granola sync writes `/notes` (from the open dashboard tab, using the PIN in localStorage). Always set `expires`. Never touches Airtable.
- Cache: `localStorage dash_radar` gives an instant paint on reopen, same as `dash_cache`.

## My tasks (added 2026-10-08, r9)

Each show has a "My tasks" panel (lazy-loaded). Tapping a circle sets Task Status to one of `Not Started | In Process | Done | Not Needed`; "Mark all done" on a group takes two taps. These are Iq's own taps and PATCH the Tasks table through the worker, same path as PM Notes. Claude never calls these writes.

## Look, font and offline copy (r16 / t1.4, live 2026-11-15)

- The dashboard is restyled to match Show Hours: black ground, DM Sans, pill buttons. Colour roles: yellow = main action, coral = needs you, lilac = on watch (`--amber` holds it), orange = Hours / links / new. The theme is the `:root` block plus the "r16 theme" block at the end of the stylesheet.
- `fonts/dm-sans-latin-wght-normal.woff2` is served by the worker for both pages. `_headers` sets its cache lifetime.
- `sw.js` is the offline copy (service worker): page shells, font and icons only, never data. Off-switch and checks are in the docs `RUNBOOK.md`.
- The push script validates and copies `sw.js`, `fonts/` and `_headers` into `public/`.

## Show Hours (t1.3 live 2026-11-14)

**t1.7 (built 2026-12-18; see the Show Hours `HANDOFF.md` for whether it is live).** Page only. From 1100 px wide the day list is a crew by day grid of the whole show (`renderGrid`, `gridCell`, `WIDE_MQ`), hours are entered in a panel beside it, and saving a new entry steps to the next person with no hours that day (`nextEmpty`). Phone unchanged. Backup `time.html.bak-2026-12-18-t1.6`.

**t1.6 (built 2026-12-17; see the Show Hours `HANDOFF.md` for whether it is live).** Page only. Travel day button on the hours screen: 8:00 AM to 6:00 PM with "Travel Day" first in Notes (Time Tracking has no type field; `isTravel` reads it back). A plus at each end of the day tabs adds a day outside the show dates (`localStorage tt_x_<eventId>`, this device only). Backup: `time.html.bak-2026-12-17-t1.5`.

**t1.5 (built 2026-12-17; see the Show Hours `HANDOFF.md` for whether it is live).** Page only, no worker change. Start and End are half-hour scroll wheels (`wheelHtml`, `wheelSet`, `placeWheels`), and a new entry opens on 8:00 AM to 6:00 PM (`DEF_START`, `DEF_END`). A time off the half hour that a record already holds stays on its wheel until Iq scrolls away. Every day tab shows logged over scheduled and a strip under the tabs lists past days still missing hours (`dayStatus`). To go back: `cp time.html.bak-2026-12-17-t1.4 time.html`, then push.

`time.html` is a second page on the same worker, same PIN. Reads Events, EventPositions and Time Tracking (`tbl3IbfS8Elvlkddx`); writes Time Tracking only when Iq taps Push (create and update, never delete). Drafts live in `localStorage tt_d_<eventId>` and are mirrored to the worker route `/timedrafts` (KV `DASH_NOTES`, key `tt_<eventId>`). Hours rule: past 10 hours, round up to the next whole hour. Times typed are stored as that clock time in Central. The dashboard links to it from every show page (r15). Tests: `docs/show-time-tracking/test-harness/time_test.mjs` and `docs/show-ops-dashboard/test-harness/timedrafts_worker_test.mjs`. The push script validates and ships `time.html` with `index.html`.

## Deploy — only when page or worker code changes

Iq runs `bash ~/show-dashboard-test/push-dashboard.sh` in Terminal, then Cmd+Shift+R in the browser.

In order: (1) validates `index.html` — size 15–300 KB; required tokens `fuse-dashboard-proxy`, `async function loadAll`, `function renderDetail`, `function renderList`, `function buildModel`, `function computeRadar`, `async function toggleMail`, `function tryPin`, `pinGate`, `dash_pin`, `viwT3CcaSHtTVAZBi`; no hardcoded `Updated:` date; `node --check` on the inline script — exits on any failure; (2) copies to `public/`; (3) `npx wrangler deploy` (if it asks to log in: `npx wrangler login`); (4) best-effort `git push origin main` as backup — failures there are non-critical.

Repo backup: `iqlarode-wq/show-dashboard`. The GitHub Pages URL (`iqlarode-wq.github.io/show-dashboard/`) is **not** the live site.

## PIN

Enforced via the `DASH_PIN` secret on the worker. To rotate: `npx wrangler secret put DASH_PIN` from this folder (or Cloudflare dash → Workers & Pages → fuse-dashboard-proxy → Settings → Variables and Secrets). Users re-enter once per device.

## Day-to-day

Nothing. Open the URL — it's always current. ↻ re-pulls; the page also auto-refreshes when you return after 10+ minutes away.

## Notes to-dos and file viewer (r12, 2026-10-11)

- The "Notes" row (was "Call notes") shows the Granola notes; every action item is a checkable to-do. Ticks are stored in `localStorage flag_state` under `todo|<meeting id>|<text>` keys and synced through the existing `/flags` route — no new worker route, nothing written to Airtable. Items starting `Iq:` are marked as his.
- Files open in an overlay (`openViewer`): images zoom/pan, PDFs use the browser's viewer in a frame, other types get Open ↗. iPhone Safari shows only page 1 of a framed PDF — Open ↗ for the rest.
- Tests: `test-harness/r12_test.mjs` in the docs folder, plus the full `run.mjs all`.

## AV Binder link (r13, 2026-10-11)

The AV Binder entry in a show's links strip has a pencil (or reads "Add AV Binder link"). Save writes `AV Binder Live Link` on the Events record through the worker — Iq's own tap, like PM notes. Test: `test-harness/r13_test.mjs`.

## InfoDoc send (r14, 2026-10-13)

Show page → InfoDoc row: live checklist (AV Binder, files, InfoDoc link, crew emails, no Empty/Pencilled), Prepare (worker creates the Send Infodoc Email record, Airtable's own automation composes it), preview, Send (two taps) or Send a test to me. Worker routes `/infodoc/status|prepare|send`. r14.1 (2026-10-30): `shapeRecipients()` in worker.js enforces Iq's rule — never on To, exactly once on CC — in both preview and send. Needs the `INFODOC_FLOW_URL` secret: `npx wrangler secret put INFODOC_FLOW_URL < .secrets/infodoc-flow-url.txt` (`.secrets/` is git-ignored). Tests: `test-harness/infodoc_worker_test.mjs` and `r14_test.mjs`.

## RentalWorks pull status (r17 worker route and page p1, both live and verified 2026-12-03)

- `worker.js` route `GET /rw/status?order=<order number>` (PIN as usual). Read-only. Signs in to RentalWorks with the `RW_USER` and `RW_PASSWORD` secrets and returns the order's Order Status grid as JSON. Proven live 2026-12-03. Without the secrets it answers 503 and everything else behaves as before. To change the sign-in: `npx wrangler secret put RW_USER` / `RW_PASSWORD` from this folder.
- `pull.html` is the phone page, served at `/pull` (`/pull?order=371201`). Same PIN. Built to the Show Hours design rules: orange = the order, coral = one item, red = not staged, black = summary. It reads RentalWorks through the route on open and every 10 minutes while open. The push script copies it to `public/` when the file exists; it has no entry in the push checks, so run `node --check` on its inline script before telling Iq to push.
- To remove: delete `pull.html` and `public/pull.html`; delete the block marked "RentalWorks order status (r17)" and the `/rw/status` route in `worker.js` (or `cp worker.js.bak-2026-12-03-r16 worker.js`); delete the two secrets.
- Tests: `test-harness/rw_worker_test.mjs` (worker, stand-in RentalWorks) and `test-harness/pull_test.mjs` (page, needs jsdom). Details: `CHANGELOG.md` r17.
- **r18 + page p2 (worker r18 and page p2.1 live and verified 2026-12-03).** The worker also answers `GET /rw/deal?order=<n>` (the other orders on the same deal) and `/rw/crew` (GET lists crew links, POST makes one, POST `?revoke=<code>` switches one off), all behind the PIN. Crew links live in KV `DASH_NOTES`, key `rw_crew`. A crew link is `/pull?c=<code>`: with `?crew=<code>` the worker answers `/rw/status`, `/rw/deal` and `/rw/crew/me` WITHOUT the PIN, for that code's orders only, GET only. This is the one place the worker answers without the PIN besides temp-file serving; it is the block at the top of `fetch` that tests `url.pathname.startsWith('/rw/') && url.searchParams.has('crew')`. Never hand crew the dashboard PIN: it opens Airtable writes, InfoDoc send and Show Hours.
- The page has two modes. PIN mode (Iq): verdict headline, Items / Pull sheet / Departments, what changed, the show's orders, Crew links. Crew mode (opened from a link): the same order views, starting on the Pull sheet, nothing else. To kill all crew access at once: delete the KV key `rw_crew` (or switch each link off on the Crew links screen).
- To go back to r17 + p1: `cp worker.js.bak-2026-12-03-r17 worker.js; cp pull.html.bak-2026-12-03-p1 pull.html`, then push.
- Tests for r18 / p2: same two files; `pull_test.mjs` now takes `pull_fixture_p2.json`. Details: `CHANGELOG.md` r18.
- **Dashboard r20.1 (live and verified 2026-12-03 2:43 PM CT):** `index.html` links to Pull Status and Show Hours from the top bar on desktop (`#pullBtn`, `#hoursBtn`), from a split row under the top bar on phones (`#subnav`, Brief only), and to a show's own order from each show (`/pull?order=<quote number>`). Backups `index.html.bak-2026-12-03-r16` (before any of this) and `-r20`.
- **r19 + page p2.4 + `sw.js` 2026-12-03-1 (live and verified 2026-12-03 12:53 PM CT).** `/rw/status` also returns `header.showShip`, the show's ship date from Airtable Events "Booth Ship Date" (matched by quote number = order number; this is the one place the RentalWorks block reads Airtable, read-only, and it can never fail the order). The page shows that date to everyone and, for the PM only, a reminder when RentalWorks' own ship date on the order differs. `sw.js` now also keeps `/pull` for use with no signal, and `pull.html` registers it; `/rw/...` data is never cached. Rules the page applies are written at the top of `buildModel` in `pull.html`: class K lines with nothing under them count as ordinary lines; staged + out + returned = there; COMPLETE / CLOSED orders are shown as Complete. To go back: `worker.js.bak-2026-12-03-r18`, `pull.html.bak-2026-12-03-p2.3`, `sw.js.bak-2026-12-03`, then push. Tests: also `test-harness/sw_test.mjs`.
- **r21 + page p2.6 + dashboard r21 (built 2026-12-03 3:45 PM CT; see `HANDOFF.md` for whether it is live).** `/rw/deal` also returns `warehouse` and `wh` (short code) for each order. `/pull` opens on the show's Orders screen; `/pull?show=<any order on the show>` opens that show's Orders (the dashboard's per-show "Pull status" link); `/pull?order=<n>` opens one order. Orders has warehouse tabs when a show pulls from more than one warehouse, and tick boxes: ticked orders form a set you move through inside an order (swipe, the number row under the top bar, arrow keys). Orders re-checks its verdicts every 30 seconds while open (10-minute freshness, ten orders a pass). New keys on the phone: `pull_set` (the ticked orders), `pull_wh` (the warehouse tab, kept 12 hours). To go back: `cp worker.js.bak-2026-12-03-r19 worker.js; cp pull.html.bak-2026-12-03-p2.5 pull.html; cp index.html.bak-2026-12-03-r20.1 index.html`, then push.
- **Page p2.7 (built 2026-12-03 4:50 PM CT; see `HANDOFF.md` for whether it is live).** On Orders, ticked orders can be sent to crew from the bar: Send to crew, then Make link (14 days, exactly those orders), Use that link (when one for the same orders is already in use) or Customize (the Crew links screen, which now offers 3 / 7 / 14 / 30 days). No worker change: it uses the same `/rw/crew` GET and POST as before. To go back: `cp pull.html.bak-2026-12-03-p2.6 pull.html`, then push.
- **page p3.2 (built 2026-12-03 7:28 PM CT; see `HANDOFF.md` for whether it is live).** Page only. `localStorage pull_deals` holds the order lists of the last six shows looked at on that device (14 days at most; `pull_deal`, the last show, is still written); a saved list shows at once and is read again behind it. A made crew link has its own screen state (`S.newLink`): Copy is the one yellow action, and orders that already have a link offer it before a second can be made. On the phone layout, with one order ticked a row tap ticks (`data-act="picktap"`). Nothing on the worker changed.
- **r22 + page p3.3 (built 2026-12-03 7:55 PM CT; see `HANDOFF.md` for whether it is live).** The worker keeps every show list it reads from RentalWorks in KV: `DASH_NOTES` key `rw_shows` (`{ shows: { <dealId>: { at, body } } }`, 40 shows, 14 days). `/rw/deal?order=N&saved=1` (PIN or crew code, as before) answers from that copy at once with `saved: <ISO time>`; without a copy, and always without `saved=1`, it reads RentalWorks. A live read of an order whose deal is in the copy skips the find-the-order call. The page asks `saved=1` first only when the phone has no list for the show, shows the answer as a saved list, then reads the live one. No new secret, no new binding, no new route.
- **page p3.4 (built 2026-12-03 8:24 PM CT; see `HANDOFF.md` for whether it is live).** Page only, crew view: on an order a crew link's bar shows Summary (outline) and the pull list (yellow) when there is gear to pull; tick boxes on a crew link's Orders list need three or more open orders; the first-read waiting screen appears only after 500 ms.
- **page p3.5 (built 2026-12-04 11:35 AM CT; see `HANDOFF.md` for whether it is live).** Page only. A watch list kept on the device (`localStorage pull_watch`, PM only, 30 items, 6 orders); a `#moment` dialog when a watched item is fully staged or out (Scan line, Stamp while typing, Jackpot for the last one); `watchTick` re-reads orders with waiting items every 2 minutes at most, 3 a tick, only while the page is visible. Nothing is sent to the worker for it.
- **page p3.6 (built 2026-12-04 12:05 PM CT; see `HANDOFF.md` for whether it is live).** Page only. A shot found with no tap in this visit waits behind a bar (`#away`, "1 shot while you were away. Tap to see") and opens with sound on the tap; a module flag `touched` (tap, click or key; cleared when the page is hidden) decides. For one item the count rolls up on the big line (at most 5 steps, a rising beep each) under a 12 px scan line. `beep(notes, times)` drops a beep it cannot play within 0.4 s. Words: "in", "Sound on" / "Sound off" (switching on plays it), an honest line on the Watch list.
- **worker r23 + page p3.7 (built 2026-12-04 7:20 PM CT; see `HANDOFF.md` for whether it is live).** "My shows". Worker: `GET /rw/mine?key=<PIN>` (and `&saved=1`): the shows where the signed-in RentalWorks user (the `usersid` claim in the sign-in token, `rwWho`) is `ProjectManagerId` on at least one order, through each show's load-out (`StrikeDate`) day; cancelled orders left out; one read of `orderstatus/validateorder/browse`, 200 rows at most; 5-minute memory; KV key `rw_mine` (`{ pin: { at, body } }`, holds no ids). Crew links get 403. Page: screen `shows` (a bare `/pull` with nothing to open lands there; Orders has a "My shows: N" row); `localStorage pull_mine` keeps the last answer 14 days. Known limit: an order with no dates at all is not returned by RentalWorks' date search; "Open an order by number" still reaches it.
- **worker r25 + page p3.9 (built 2026-12-05; see `HANDOFF.md` for whether it is live).** `/rw/mine` now lists the shows AIRTABLE names the person Project Manager on (Events `ProjectManager Email`), matched by the email on their RentalWorks account (`GET /api/v1/account/session`, `webUser.email`); not Cancelled, not Cal, listed through the load-out day; each order number is checked in RentalWorks (`noOrder`). Falls back to the r24 RentalWorks ProjectManagerId list (`src: "rw"`) when there is no email, Airtable fails or has nothing. Airtable is only read. A PM's `rw_pms` record now also keeps their `email`. Page: Orders top left is "My shows"; a home button sits beside the back button on every screen below Orders (never for crew).
- **page p4.0 (built 2026-12-17; see `HANDOFF.md` for whether it is live).** Page only. A bare `/pull` (the dashboard's Pull link) always opens My shows; it no longer opens the show last looked at. `/pull?show=<order>` opens that one show's Orders, which now lists that show's orders only (no "Other recent orders"), and Orders keeps `?show=` in its address so a reload stays on the show (`showKey`, `urlOf`). Another order can still be opened by number. To go back: `cp pull.html.bak-2026-12-17-p3.9 pull.html`, then push.
- **worker r24 + page p3.8 (built 2026-12-04 10:45 PM CT; see `HANDOFF.md` for whether it is live).** PM sign-in. Other PMs sign in on `/pull` with their own RentalWorks login and get Pull Status as themselves (their shows, their crew links, their watch list); never the dashboard, Show Hours or Airtable. Iq's PIN works as before.
  - **Switch on:** in `~/show-dashboard-test`, `openssl rand -base64 32 | npx wrangler secret put RW_VAULT_KEY`. Do not write the value down or paste it anywhere. **Switch off for everyone at once:** `npx wrangler secret delete RW_VAULT_KEY` (sign-in answers 503, sessions get 401, and nothing kept can be opened without the secret). Setting a new value has the same effect on what was kept before: everyone signs in again.
  - **What is kept, and where.** KV `DASH_NOTES`: `rw_pms` (per PM, filed under their RentalWorks user id: the username they typed, when they first and last signed in, their RentalWorks sign-in token sealed with AES-GCM 256 under `RW_VAULT_KEY`, SHA-256 hashes of up to 5 device sessions, and whether RentalWorks ended the token); `rw_shows:<id>` and `rw_mine:<id>` (their saved show lists and My shows); `rw_crew` entries with `owner: <id>`; `rw_signin_rl` (sign-in attempt times, keyed by hashes). **Never kept:** a password, in any form, anywhere. On the PM's device: `localStorage pull_pm` = `{ session, user }` plus the usual `pull_*` lists.
  - **Remove one person:** Pull Status with the PIN → an order → Crew links → "PMs signed in" → Switch off (two taps). Or the person: Sign out → "Sign out and forget my sign-in". Either deletes their record, sealed token, sessions, saved lists and crew links.
  - **How long a sign-in lasts** is RentalWorks' decision (at least 50 hours seen on 2026-12-04). When RentalWorks refuses the token the PM is asked to sign in again; their crew links pause until they do. Note here how many days Iq's own sign-in lasted once known.
  - **Limits:** a PM whose RentalWorks account uses single sign-on has no password to type and will be refused. Sign-in attempts: 5 per username and 10 per network address in 15 minutes.
- **Dashboard r27 + page p4.1 (built 2026-12-18; see `HANDOFF.md` for whether they are live).** A show whose quote is not an order in RentalWorks yet: the dashboard reads the worker's `/rw/mine` list on every load (`RADAR.noOrder`) and shows "Pull: no order yet" in place of that show's Pull status button; Pull Status says "quote N is not an order in RentalWorks yet" and heads the orders under it "Recent orders from your other shows". Pages only, no worker change.
- **page p4.2 (built 2026-12-18; see `HANDOFF.md` for whether it is live).** Page only, laptop only. The order's head is two bands (verdict line; search and views). The Orders pane is 300 px and folds to a 76 px strip while a one-order show's order is open (`body.slim`; "Orders" opens it, "Hide list" folds it). The Lines column is left out when no item sits on more than one line (`#app.nolines`). From 1700 px the page is no longer drawn larger; a clicked line opens in `#itempane` on the right (`body.p3`) and the list stays put. To go back: `cp pull.html.bak-2026-12-18-p4.1 pull.html`, push.
- **Dashboard r26 (built 2026-12-18; see `HANDOFF.md` for whether it is live).** Phone pass, 760 px and under only (`PHONE_MQ`): `#backBtn` and the show name (`#topShow`) in the top bar, a sticky row of section chips on a show page (`#shChips`), crew one line a person with the rest on a tap, dates four to a row where no row of one is left, outline links that wrap, a one-line headline on a calm Brief. Page only, no worker change, nothing new read or written.
- **Dashboard r25 (built 2026-12-18; see `HANDOFF.md` for whether it is live).** Time off row on the Brief for the Airtable event "Request for time off - PM STAFF" (`recUfyl9R9oG2KD22`). Reads every EventPositions line under Iq's name from today on; lists his time off with its state; checks dates against his shows; keeps drafts under `to|` keys in the flags store; Send request opens Airtable's own screen (`TIMEOFF_URL`) because the page's Airtable key cannot create crew lines. Read-only, page only, no worker change. The trial statuses are four `TIMEOFF_*` constants in `index.html`.
- **Dashboard r24 (built 2026-12-18; see `HANDOFF.md` for whether it is live).** Laptop layout. From 1100 px wide (`WIDE_MQ`, `body.wide`) the pane fills the window: the Brief is a headline over two columns, a show page is a two-part header (Hours and Pull status as two large buttons at the right, in `.lgo`, no longer inside `.links`) over sections that start open in two columns, three from a 1250 px pane. Open state for the wide page is stored under `w.<id>` in `ui_open`, apart from the narrow page's. The fixed zoom at 1500 / 1900 px is gone; "Large text" in the top bar (`#bigBtn`, `ui_big`) draws the page 15% larger. My tasks lists past due and the next 14 days (`TASK_DAYS`) and folds the rest, at every width. Emails list the latest six on the wide page (`MAIL_TOP`). Page only: no worker, data or Airtable change. Tests: `r24_test.mjs` in the docs test kit.
