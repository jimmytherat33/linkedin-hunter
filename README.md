# LinkedIn Hunter

<p align="center">
  <img src="linkedin.png" alt="LinkedIn Hunter" width="200"/>
</p>

<p align="center">
  <strong>Scrape LinkedIn jobs, score fake/scam listings, and batch-apply via Easy Apply — all from one panel.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-1.0.0-blue.svg" alt="Version"/>
  <img src="https://img.shields.io/badge/platform-Firefox%20MV2-orange.svg" alt="Platform"/>
  <img src="https://img.shields.io/badge/license-MIT-green.svg" alt="License"/>
  <img src="https://img.shields.io/badge/jobs-scraped-50%2B-brightgreen.svg" alt="Jobs"/>
  <img src="https://img.shields.io/badge/auto--apply-verified-success.svg" alt="Auto-Apply"/>
</p>

---

## Why LinkedIn Hunter?

Job hunting on LinkedIn is **painful**. You scroll through hundreds of listings, manually click "Easy Apply" on each one, fill the same contact info over and over, upload your resume repeatedly, answer the same screening questions — and half the listings are scams anyway.

**LinkedIn Hunter automates the entire pipeline.**

> Scrape → Score → Filter → Batch Apply → Done. In minutes, not hours.

<p align="center">
  <img src="screenshot_panel.png" alt="LinkedIn Hunter Panel" width="700"/>
</p>

---

## Features

### 🔍 Smart Scraping
- Scrape **1–10 pages** in one click (verified: 75 unique jobs from 3 pages)
- Handles LinkedIn's virtualized list (no duplicate cards)
- Extracts title, company, location, posted date, applicants, Easy Apply badge, Verified badge

### 🛡️ Scam / Fake Job Detection
- Scores every job **0–100** (100 = safest) based on FTC, NY ITS, CNET & Santander guidance
- Detects: upfront fees, gift cards, SSN/bank requests, WhatsApp/Telegram contact, urgency tactics, too-good-to-be-true pay, chat-only hiring, fake-check patterns, vague roles
- Trust signals: LinkedIn "Verified job", Easy Apply, real company domain
- **Unverified jobs get -90 penalty** — they show up red immediately
- Color gradient: 🔴 Red (0) → 🟠 Amber (50) → 🟢 Green (100)

### 📊 Filter & Rank
- Filter by title keywords (include/skip), description bad words, minimum score
- Show All / Applied / Not Applied
- Hide high-risk jobs (toggle in settings)
- Sort by score, applicants, or date

### ⚡ Batch Apply
- Checkbox on every card + **Select All** (unchecked by default)
- **Batch Apply (N)** submits to all selected jobs in sequence
- Each job opens in a **real browser tab**, applies automatically, and **closes itself**
- Fills contact info, attaches your resume (or built-in placeholder CV), answers Yes/No questions, advances all steps, clicks Submit
- Success confirmed only when LinkedIn shows "Your application was sent"
- Success overlay auto-closes so the next application isn't blocked

### 💾 Applied-Job Memory
- Submitted jobs saved in browser storage — survive reloads
- Marked "Already applied" on cards and in panel
- Cannot be selected or applied to again
- Cross-tab: applied status appears immediately after a delegated tab submits

### 📋 Message Drafts & CSV Export
- Generate outreach messages from job text (copyable, never auto-sent)
- Export everything scraped to CSV

### 🔒 Safety Design
- **Confirmed submissions only** — every Apply asks for confirmation first
- **Daily cap** (default 25, max 150) with randomized delays (2.5–5s)
- **No auto-messaging** — outreach is text for you to review
- **Memory-safe** — throttled timers, no MutationObserver loops
- **Only your own logged-in session** — no headless scraping, no other accounts

---

## Screenshots

### Main Panel
<p align="center">
  <img src="screenshot_panel.png" alt="Main Panel" width="600"/>
</p>

### Job Cards with Scam Scores
<p align="center">
  <img src="screenshot_cards.png" alt="Job Cards" width="600"/>
</p>

### Settings Panel
<p align="center">
  <img src="screenshot_settings.png" alt="Settings" width="600"/>
</p>

---

## Quick Start

### 1. Install (Firefox Add-on)

1. Download or clone this repo
2. Open Firefox → `about:debugging` → **This Firefox** → **Load Temporary Add-on**
3. Select `manifest.json` from the `jobhunter` folder
4. A blue **Jobs** button appears bottom-right on any LinkedIn page

### 2. Install (Tampermonkey Userscript)

1. Install [Tampermonkey](https://www.tampermonkey.net/) extension
2. Drag `jobhunter.user.js` into Tampermonkey → Install
3. Note: batch tabs require the Firefox add-on (Firefox blocks `window.open` from content scripts)

### 3. Use It

1. Log into LinkedIn and run a job search
2. Click the **Jobs** button (bottom-right) to open the panel
3. Set **Pages** slider (1–10) and click **Scrape jobs** → **Score all**
4. Review the list — red = high risk, green = safe
5. Set filters in **Settings** (title keywords, bad words, min score, profile details)
6. Upload your CV in **Settings → Resume** (or leave blank for placeholder CV)
7. Click **Apply** on any card (confirms first) or tick checkboxes + **Batch Apply (N)**
8. Watch the tabs open, apply, and close themselves automatically

---

## Scam Score Reference

| Signal | Example |
|---|---|
| Upfront payment / fees / gift cards | "pay a training fee via Zelle" |
| Sensitive data requests | "social security", "bank account", "copy of ID" |
| Off-domain contact | WhatsApp, Telegram, @gmail.com |
| Pressure / urgency | "act now", "offer expires soon" |
| Too-good-to-be-true pay | "$5000/day, no experience necessary" |
| Chat-only hiring | "interview via text/chat only" |
| Link/download/install pushes | "download TeamViewer", "click the link" |
| Fake-check patterns | "deposit the check and send part back" |
| Vague role | generic "data entry worker" language |

**100 = safest. Below 65 = flagged `high` and hidden by default.**

---

## Verified Selectors (LinkedIn "New" Jobs UI)

LinkedIn uses hashed CSS classes (`ekf...`), so the tool uses stable attributes:

- Job cards: `[componentkey^="job-card-component-ref-"]`
- Job link: `a[href*="/jobs/view/"]`
- Easy Apply: text-based button matching (no aria-label in new UI)
- Company: `a[href*="/company/"]`
- Shadow DOM: walks all shadow roots for fields/buttons

---

## Files

| File | Purpose |
|---|---|
| `jobhunter.user.js` | Core tool — works as both userscript and add-on content script |
| `manifest.json` | Firefox MV2 add-on definition |
| `popup.html` / `popup.js` | Toolbar popup |
| `background.js` | Tab creation, closing, and SDUI click routing via executeScript |
| `placeholder_resume.pdf` | Built-in placeholder CV (1.5KB) |

---

## Testing Performed

- ✅ Scraper: 25 unique jobs from virtualized list of 50 duplicated nodes
- ✅ Scoring: obvious scam = 0 (5 reasons), milder scam < 65, legitimate = 100
- ✅ Multi-page: 3 pages → 75 unique jobs
- ✅ Single Apply: opens tab, fills form, submits, auto-closes, marks applied
- ✅ Batch Apply (3 jobs): all submitted, all tabs auto-closed, applied count increased
- ✅ Settings persist across page refreshes and add-on reloads
- ✅ Cross-tab applied mark: appears immediately after delegated tab submits
- ✅ `node --check` passed for all JavaScript files

---

## Notes

LinkedIn changes its DOM frequently. If scraping stops working, update the `SEL` object near the top of `jobhunter.user.js` — prefer stable attributes (`componentkey`, `aria-label`, `data-*`) over hashed CSS classes.

---

## Made with ❤️ by

<p align="center">
  <a href="https://github.com/jimmytherat33">
    <img src="https://github.com/jimmytherat33.png" width="80" height="80" style="border-radius:50%;" alt="jimmytherat33"/>
  </a>
</p>

<p align="center">
  <a href="https://github.com/jimmytherat33">
    <img src="https://img.shields.io/badge/GitHub-jimmytherat33-181717?style=for-the-badge&logo=github" alt="GitHub"/>
  </a>
</p>

<p align="center">
  <sub>If this tool helped you land a job, give it a ⭐ on GitHub!</sub>
</p>
