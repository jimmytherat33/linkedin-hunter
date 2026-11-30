# JobHunter Assistant

A browser tool for LinkedIn that makes job hunting easier to do in batches:

- **Scrape** jobs across multiple result pages (slider, 1–10 pages; verified 75 unique jobs from 3 pages) with LinkedIn's virtualized list handled.
- **Score each job 0–100 for fake/scam risk** and show the reasons on the job card and in the panel.
- **Filter & rank** by title keywords, bad words, score, Easy Apply and verified badges.
- **Batch-apply**: each card has a checkbox (plus **Select All**, unchecked by default) and the panel has a **Batch Apply** button that submits to all selected jobs in sequence with human-like pacing. An **Apply** button on every card also applies to a single job. Both fill contact info, attach your resume (or a built-in placeholder CV), answer simple Yes/No questions, advance all steps, and click Submit. Success is confirmed when LinkedIn shows "Your application was sent"; the success overlay auto-closes.
- **Applied-job memory**: submitted jobs are saved in browser storage and survive reloads. They are marked "Already applied" on the card and in the panel and cannot be selected or applied to again. A **Show** filter lets you view **All jobs / Applied / Not applied** (default: Not applied) instead of hiding them outright.
- **Message drafts** generated from the job text — copyable, never auto-sent.
- **CSV export** of everything scraped.

It ships in two forms from the same core script:

| Form | Files | Install |
| --- | --- | --- |
| Tampermonkey / Greasemonkey userscript | `jobhunter.user.js` | Drag into Tampermonkey → Install |
| Firefox temporary add-on | `manifest.json`, `jobhunter.user.js`, `popup.html`, `popup.js`, `background.js` | `about:debugging` → This Firefox → Load Temporary Add-on → select `manifest.json` |

**Why the add-on is required for batch tabs:** Firefox blocks `window.open()` from a content script ("prevented this site from opening pop-ups"), so a manually injected userscript cannot open real tabs. The add-on uses `browser.tabs.create()` from its background script — real tabs in the same window, no pop-up warning. Each job tab applies once and closes itself when done; the command-center tab never navigates.

## Live debugging (RemoteFox-style)

RemoteFox is the debugging bridge — no second bridge needed. With the add-on loaded, from any LinkedIn tab:

```powershell
$env:PYTHONIOENCODING="utf-8"
python C:\Users\Home\Desktop\test\remoteFox\rf.py tabs.list
python C:\Users\Home\Desktop\test\remoteFox\rf.py js '{"id":37,"code":"JSON.stringify(window.__jobhunter.state.log.slice(-10))"}'
python C:\Users\Home\Desktop\test\remoteFox\rf.py js '{"id":37,"code":"JSON.stringify(window.__jobhunter.batchQueue())"}'
```

`window.__jobhunter` exposes `scrape`, `jobs`, `score`, `apply`, `batchApply`, `batchQueue`, `appliedIds`, `runBatchStep`, `runDelegatedApply`, and `state` (including the live log). Tab creation/closing is visible through RemoteFox's `tabs.list` / `network` / `logs`.

## Master on/off switch & settings panel

- The header has a **green ON / red OFF** switch. It disables all automation (apply, batch, delegated tabs) when off, and **persists across page refreshes and add-on reloads** (stored in `browser.storage.local`).
- **Settings** now open in their own closable panel with **Save** and **X** buttons, separate from the main Jobs panel.

## Quick start (userscript or add-on)

1. Log into LinkedIn and run a job search (e.g. `https://www.linkedin.com/jobs/search/?keywords=software%20engineer&f_AL=true`).
2. A blue **Jobs** button appears bottom-right. Click it to open the panel.
3. Set the **Pages** slider (1–10) and click **Scrape jobs**, then **Score all**.
4. Review the list. Each job shows a badge: `safe` (green), `caution` (amber), or `high` (red) with the specific red flags found.
5. Set your filters in **Settings** (title include/skip, description bad words, minimum score, daily cap, your profile details).
6. In **Settings → Resume / CV**, upload your PDF/DOCX (under 2MB) or leave it blank to use the generated placeholder CV (`placeholder_resume.pdf`). The file is stored in your browser only.
7. Click **Apply** on any card to submit a real Easy Apply application. Each click asks for confirmation first. Auto-advancing fills contact info from your profile (or sensible defaults: a generated phone number when you haven't entered one), attaches the CV, answers simple Yes/No questions, and submits.
8. To batch apply: tick the checkboxes on the cards you want (or **Select All**), then click **Batch Apply (N)**. Already-applied jobs are skipped automatically.
9. **Export CSV** for a spreadsheet, or **Draft** for a message (never auto-sent).

## What the scam score looks for

Rules are based on guidance from the FTC, New York ITS, CNET and Santander. Each match reduces the score; trust signals (LinkedIn "Verified job", Easy Apply, a real company) increase it.

| Signal | Example phrase |
| --- | --- |
| Upfront payment / fees / gift cards | "pay a training fee via Zelle", "buy equipment with a gift card" |
| Sensitive data requests | "social security", "bank account", "copy of your ID" before an interview |
| Off-domain contact | WhatsApp, Telegram, `@gmail.com`, personal email |
| Pressure / urgency | "act now", "offer expires soon" |
| Too-good-to-be-true pay | "$5000/day, no experience necessary" |
| Chat-only hiring | "interview via text/chat only" |
| Link/download/install pushes | "download TeamViewer", "click the link" |
| Fake-check patterns | "deposit the check and send part of it back" |
| Vague role | generic "data entry worker" language |

A 100 score is safest; below 65 is flagged `high` and hidden by default (toggle in Settings).

## Safety design decisions

- **Confirmed submissions only.** Each Apply/Batch Apply asks you to confirm first, and success is reported only when LinkedIn shows "Your application was sent". The tool then clicks **Not now / Dismiss** to close the success overlay so the next application isn't blocked.
- **Memory-safe.** A previous dev version used a `MutationObserver` that re-triggered on its own DOM edits and crashed the tab with ~4GB memory use. It was replaced with a throttled 3-second timer plus idempotent injection. Delegated job tabs skip the panel, scraper and command poller entirely (they only run the apply routine) — Firefox stayed at ~2GB after a delegated apply, versus spiking to ~4GB when every tab ran the full tool.
- **No auto-messaging.** Outreach is generated as text for you to review and copy. Auto-sending recruiter messages risks account restrictions and deception, so it is intentionally not implemented.
- **Daily cap** (default 25, hard max 150) and randomized delays (2.5–5 s) to reduce restriction risk. Community reports show LinkedIn throttles above ~150 applications/day.
- **Only your own logged-in session** — no headless scraping, no other accounts, no profile scraping of other users.

## Verified selectors (LinkedIn "new" Jobs UI, Nov 2026)

LinkedIn replaced stable class names with hashed ones (`ekf...`), so the tool avoids classes and uses:

- Job cards: `[componentkey^="job-card-component-ref-"]` — contains the numeric job ID.
- Job link: `a[href*="/jobs/view/"]`.
- Easy Apply: `button[aria-label*="Easy Apply"]`, `button[aria-label^="LinkedIn Apply to"]`, `.jobs-apply-button`.
- Company: `a[href*="/company/"]`.
- Shadow DOM: applies modal can be inside a shadow root; the tool walks all shadow roots when querying fields/buttons.

## Testing performed

- Local DOM inspected live on a logged-in LinkedIn search page via Firefox background tab (no focus stolen).
- Scraper extracted 25 unique jobs from a virtualized list of 50 duplicated card nodes.
- Scoring verified against three synthetic listings: an obvious scam scored 0 with 5 reasons, a milder scam scored below 65, a legitimate job scored 100.
- Panel, badges and settings screenshots checked in a background tab.
- Add-on mode verified with `GM_*` globals absent: settings persist through `localStorage`.
- **Real Easy Apply test passed end-to-end**: the tool applied to "Full-Stack Software Engineer @ iLINK"; LinkedIn displayed "Your application was sent to iLINK!". Contact info, placeholder CV upload, a Yes/No question, all 4 steps and Submit were handled automatically; the success overlay auto-closed.
- Multi-page scrape verified: 3 pages → 75 unique jobs; Show filter verified (All = 25, Applied = 1, Not applied = 24); Select All default off.
- Real new-tab batch verified end-to-end: a delegated Easy Apply tab opened, walked all form pages, submitted, **auto-closed itself**, and wrote the applied ID back to the command-center tab's persisted memory. Firefox memory stayed ~2GB.
- **Bug test suite (all pass):** options changed then page reloaded retained Pages=4, filter=all, fillUnknown=true; applied IDs survived reloads; 3-page scrape returned 75 jobs; Select All default off and toggles 0↔25; exactly one panel after reload; delegated result recorded in extension storage (`jhLastDelegated`); settings now load from `browser.storage.local` at startup so they survive add-on reloads too.
- **Cross-tab applied mark fixed:** when a delegated tab submits, the main tab reads the applied ID list from shared `localStorage` so "Already applied" appears immediately after success, not only after a reload. Normal job tabs are never auto-closed — only tabs opened by a batch/single Apply (tracked via a pending-ID list in extension storage) close themselves.
- **Single-card Apply fixed:** it now sets the same pending marker as batch, so clicking Apply on one card also opens a tab that applies and closes itself.
- **3-job random batch verified:** 3 different forms (6-page Workable, 4-page Join, LinkedIn) all submitted, all 3 IDs appeared in the applied list only after their tabs closed, all tabs auto-closed, only the command-center tab remained, Firefox ~1.97GB.
- `node --check` passed for all JavaScript files.
- **Score gradient**: unverified jobs get -90 penalty; score displayed as a red→amber→green gradient badge (0=red, 50=amber, 100=green).
- **SDUI click fix**: LinkedIn's new SDUI buttons don't respond to in-world `.click()` or synthetic `MouseEvent`. All form navigation (Next/Review/Submit/consent checkboxes/radios) now routes through `background.js` via `browser.tabs.executeScript`, matching RemoteFox's proven approach. Easy Apply button uses native click. Verified end-to-end: single job and 3-job batch all submitted, applied count increased, all tabs auto-closed.

## Files

- `jobhunter.user.js` — core tool; works as both userscript and add-on content script.
- `manifest.json` — Firefox MV2 add-on definition.
- `popup.html` / `popup.js` — toolbar popup.
- `background.js` — minimal install hook (placeholder for future cross-tab coordination).

## Notes

LinkedIn changes its DOM frequently. If scraping stops working, the likely fix is updating the `SEL` object near the top of `jobhunter.user.js` — prefer stable attributes (`componentkey`, `aria-label`, `data-*`) over hashed CSS classes.
