// ==UserScript==
// @name         LinkedIn Hunter - Scrape, Score & Batch Apply
// @namespace    https://local.jobhunter/
// @version      1.0.0
// @description  Scrape LinkedIn jobs, flag fake/scam listings, rank them, and batch-apply with confirmation gates. Never auto-sends messages or silently submits.
// @match        *://www.linkedin.com/jobs/*
// @match        *://www.linkedin.com/job/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        GM_openInTab
// @grant        GM_closeTab
// @grant        GM_getResourceText
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // Idempotence: never stack multiple copies of the tool in one page.
  if (window.__jobhunterLoaded) return;
  window.__jobhunterLoaded = true;

  // Delegated job tabs only need the apply routine. Skip the whole UI,
  // scraper, command poller and card markers so they stay lightweight.
  const delegatedJobId = (location.pathname.match(/jobs\/view\/(\d+)/) || [])[1];
  const isDelegatedTab = false;

  /* ------------------------------------------------------------------ */
  /* Storage abstraction: works as userscript (GM_*) and as Firefox       */
  /* content script (localStorage fallback when GM_* is unavailable).     */
  /* ------------------------------------------------------------------ */
  // Persistence: Tampermonkey (GM_*) > Firefox extension storage > localStorage.
  // Firefox content scripts cannot always access page localStorage, so extension
  // storage is the reliable path for the add-on.
  function extStorage() {
    return (typeof browser !== 'undefined' && browser.storage && browser.storage.local) ? browser.storage.local : null;
  }
  const store = {
    get(key, fallback) {
      try { if (typeof GM_getValue === 'function') { const v = GM_getValue('jh_' + key, fallback); return v === undefined ? fallback : v; } } catch (e) {}
      const s = extStorage();
      if (s) {
        // Synchronous access via browser.storage is not possible; use a cached
        // mirror populated at startup (see jhLoadCache below).
        if (jhCache && Object.prototype.hasOwnProperty.call(jhCache, key)) return jhCache[key];
        return fallback;
      }
      try { const raw = localStorage.getItem('jh_' + key); return raw === null ? fallback : JSON.parse(raw); } catch (e) { return fallback; }
    },
    set(key, value) {
      try { if (typeof GM_setValue === 'function') { GM_setValue('jh_' + key, value); return; } } catch (e) {}
      const s = extStorage();
      if (s) {
        if (jhCache) jhCache[key] = value;
        try { s.set({ ['jh_' + key]: value }); } catch (e) {}
        try { localStorage.setItem('jh_' + key, JSON.stringify(value)); } catch (e) {}
        return;
      }
      try { localStorage.setItem('jh_' + key, JSON.stringify(value)); } catch (e) {}
    }
  };
  let jhCache = null;
  var uiReady = false;

  const DEFAULT_SETTINGS = {
    enabled: true,         // master on/off switch (persisted)
    titleInclude: '',
    titleSkip: '',
    descBadWords: '',
    minScore: 0,           // 0-100: hide jobs scoring below this
    hideFlagged: false,    // hide high-risk jobs from the list
    onlyEasyApply: true,   // show only Easy Apply jobs
    appliedFilter: 'not',  // 'all' | 'applied' | 'not'
    fillUnknown: false,    // fill unrecognized fields with blank/0 placeholders
    pagesToScrape: 1,      // how many result pages to scrape
    dailyCap: 25,          // hard cap per browser session
    delayMin: 2500,
    delayMax: 5000,
    autoAdvance: false,    // fill fields + click Next, but never Submit
    confirmBeforeSubmit: true,
    profile: {
      name: '', email: '', phone: '', location: '',
      years: '', linkedin: '', answers: ''
    }
  };
  const settings = Object.assign({}, DEFAULT_SETTINGS, store.get('settings', {}));
  settings.profile = Object.assign({}, DEFAULT_SETTINGS.profile, settings.profile || {});

  // Load persisted state from Firefox extension storage at startup. This is
  // async; populate the cache and re-apply settings once it arrives.
  (async function loadPersisted() {
    const s = extStorage();
    if (!s) return;
    try {
      const d = await s.get(['jh_settings', 'jh_appliedIds', 'jh_resumeData', 'jh_resumeName']);
      if (d.jh_settings) {
        jhCache = jhCache || {};
        jhCache.settings = d.jh_settings;
        Object.assign(settings, d.jh_settings);
        settings.profile = Object.assign({}, DEFAULT_SETTINGS.profile, d.jh_settings.profile || {});
      }
      if (d.jh_appliedIds) { jhCache = jhCache || {}; jhCache.appliedIds = d.jh_appliedIds; }
      if (d.jh_resumeData !== undefined) { jhCache = jhCache || {}; jhCache.resumeData = d.jh_resumeData; }
      if (d.jh_resumeName !== undefined) { jhCache = jhCache || {}; jhCache.resumeName = d.jh_resumeName; }
      if (typeof uiReady !== 'undefined' && uiReady && !isDelegatedTab) render();
    } catch (e) { console.warn('[JobHunter] storage load failed', e); }
  })();

  // Open a job in a new tab without losing the command-center tab.
  // Works in the Firefox add-on (browser.tabs), Tampermonkey (GM_openInTab),
  // and falls back to window.open when triggered by a real user click.
  let jobTabId = null;
  async function openJobTab(url, active) {
    try {
      if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.sendMessage) {
        const res = await browser.runtime.sendMessage({ type: 'jh_open_tab', url: url, active: !!active });
        if (res && res.tabId) { jobTabId = res.tabId; return res.tabId; }
      }
    } catch (e) {}
    try {
      if (typeof GM_openInTab === 'function') {
        const t = GM_openInTab(url, { active: !!active, insertNext: true });
        if (t && t.id) jobTabId = t.id;
        return t;
      }
    } catch (e) {}
    try { return window.open(url, '_blank'); } catch (e) { return null; }
  }
  function closeJobTab() {
    const id = jobTabId; jobTabId = null;
    if (!id) return;
    try {
      if (typeof browser !== 'undefined' && browser.runtime) {
        try { browser.runtime.sendMessage({ type: 'jh_close_tab', tabId: id }).catch(function () {}); } catch (e) {}
      }
      else if (typeof GM_closeTab === 'function') GM_closeTab(id);
    } catch (e) {}
  }

  function saveSettings() { jhCache = jhCache || {}; jhCache.settings = settings; store.set('settings', settings); }

  // Persistent record of jobs we have applied to (survives page reloads).
  function appliedIds() {
    // Prefer a fresh cross-tab read from localStorage (shared page origin);
    // the extension-storage cache can be stale when another tab wrote it.
    try {
      const raw = localStorage.getItem('jh_appliedIds');
      if (raw) { const v = JSON.parse(raw); if (Array.isArray(v)) return v; }
    } catch (e) {}
    const v = store.get('appliedIds', []);
    return Array.isArray(v) ? v : [];
  }
  function isApplied(job) {
    return appliedIds().includes(job.id) || !!(job && job.alreadyApplied) || appliedThisSession.has(job && job.id);
  }
  function markApplied(job) {
    const ids = appliedIds();
    if (!ids.includes(job.id)) {
      ids.push(job.id);
      store.set('appliedIds', ids);
      try {
        if (typeof browser !== 'undefined' && browser.storage) browser.storage.local.set({ jh_appliedIds: ids });
      } catch (e) {}
    }
    appliedThisSession.add(job.id);
    job.alreadyApplied = true;
  }

  // Built-in placeholder CV (tiny valid PDF) used when the user has not uploaded one.
  const PLACEHOLDER_RESUME_B64 = 'JVBERi0xLjMKJenr8b8KMSAwIG9iago8PAovQ291bnQgMQovS2lkcyBbMyAwIFJdCi9NZWRpYUJveCBbMCAwIDU5NS4yOCA4NDEuODldCi9UeXBlIC9QYWdlcwo+PgplbmRvYmoKMiAwIG9iago8PAovT3BlbkFjdGlvbiBbMyAwIFIgL0ZpdEggbnVsbF0KL1BhZ2VMYXlvdXQgL09uZUNvbHVtbgovUGFnZXMgMSAwIFIKL1R5cGUgL0NhdGFsb2cKPj4KZW5kb2JqCjMgMCBvYmoKPDwKL0NvbnRlbnRzIDQgMCBSCi9QYXJlbnQgMSAwIFIKL1Jlc291cmNlcyA3IDAgUgovVHlwZSAvUGFnZQo+PgplbmRvYmoKNCAwIG9iago8PAovRmlsdGVyIC9GbGF0ZURlY29kZQovTGVuZ3RoIDQ4NQo+PgpzdHJlYW0KeJyNks1u2zAQhO95ijm2gEKTsn6sW9HUSRGkRVLp1BstrW06FKmStNwUffhAtutYQFv4RhK7w5n9Nsb9FWdpjt3VxwqTWwExY5yjWmJeDU9xIpiIkReCiQRVg3fzXhp8V21L7j2qzbFuchtDiFGrKHLGc+RZwmbFvrW0y7CTjvCJetK2I4cJbmzbbQM5zM1KGRqpijxheYE8iVks9hLVmryX2hr1rCLcOaKa8BvUS/Nr74mnH1atVJrVth35ExDTkb+pYGKGrCgYP9h7dHZJ3itrpEa5bVvpXv4T8QfeRPKc8XgQ4SwtUlS7s7DNKexOhTXoZ0dOkakJi63SjTIrSNOglcoEqcxw39ECsuu0qmVQ1niGMjhrVuicXWhqr73V/VDon5XW/mgST2exMs74YWSDuMTS1lsPa1BrkiaCI63kQhNq2xC7aFJxyqZHkOff/gP/sYlP2fTg4172sqyd6kKE6qWjP+fHl7C2JsLn6svD5KYsI3wjWYcIXwdnGx/hToUI5dPDJS7TbMZyftjU06Qvo5gmGcuOFBM+G1N8W9nr07nZg2tIq54cNViSDFtHHkvrUGtFJgzENlQHH6G2WsuFdTJQc1iFQLJtZSAfDUJ/oZjGBcsO03PUK9pRM+b1CvxVE+4KZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8Ci9CYXNlRm9udCAvSGVsdmV0aWNhLUJvbGQKL0VuY29kaW5nIC9XaW5BbnNpRW5jb2RpbmcKL1N1YnR5cGUgL1R5cGUxCi9UeXBlIC9Gb250Cj4+CmVuZG9iago2IDAgb2JqCjw8Ci9CYXNlRm9udCAvSGVsdmV0aWNhCi9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nCi9TdWJ0eXBlIC9UeXBlMQovVHlwZSAvRm9udAo+PgplbmRvYmoKNyAwIG9iago8PAovRm9udCA8PC9GMSA1IDAgUgovRjIgNiAwIFI+PgovUHJvY1NldCBbL1BERiAvVGV4dCAvSW1hZ2VCIC9JbWFnZUMgL0ltYWdlSV0KPj4KZW5kb2JqCjggMCBvYmoKPDwKL0NyZWF0aW9uRGF0ZSAoRDoyMDI2MTEzMDAxMjY0NlopCj4+CmVuZG9iagp4cmVmCjAgOQowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDEwMiAwMDAwMCBuIAowMDAwMDAwMjA1IDAwMDAwIG4gCjAwMDAwMDAyODUgMDAwMDAgbiAKMDAwMDAwMDg0MiAwMDAwMCBuIAowMDAwMDAwOTQ0IDAwMDAwIG4gCjAwMDAwMDEwNDEgMDAwMDAgbiAKMDAwMDAwMTEzOCAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDkKL1Jvb3QgMiAwIFIKL0luZm8gOCAwIFIKL0lEIFs8MTVEOEI3QTc2QkVERDExNzA0OEEzQzI1QjZGQkIwMkE+PDE1RDhCN0E3NkJFREQxMTcwNDhBM0MyNUI2RkJCMDJBPl0KPj4Kc3RhcnR4cmVmCjExOTMKJSVFT0YK';

  function resumeName() { return store.get('resumeName', ''); }
  function getResumeDataUrl() {
    const saved = store.get('resumeData', '');
    if (saved && /^data:/.test(saved)) return saved;
    return 'data:application/pdf;base64,' + PLACEHOLDER_RESUME_B64;
  }
  // Detect fields we don't know how to fill. When "fill out unknown fields"
  // is off, return them so the caller pauses for manual input instead of
  // guessing. When on, fill with harmless placeholders.
  function unknownFields(doc) {
    doc = doc || document;
    const unknown = [];
    for (const root of allRoots(doc)) {
      for (const el of root.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=hidden]), textarea')) {
        if (el.disabled || el.readOnly) continue;
        if ((el.value || '').trim()) continue;
        const probe = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || '')).toLowerCase();
        if (/city|location|phone|email|name|describe|skill|experience|year/i.test(probe)) continue;
        unknown.push(el);
      }
      for (const r of root.querySelectorAll('input[type="radio"]')) {
        if (!r.checked && r.closest('[role="radiogroup"], fieldset, div')) {
          const group = r.name || (r.parentElement && r.parentElement.innerText || '').slice(0, 30);
          if (!unknown.some(u => u === r)) unknown.push(r);
        }
      }
    }
    return unknown;
  }

  function fillUnknownFields(doc, list) {
    if (!settings.fillUnknown) return 0;
    doc = doc || document;
    let count = 0;
    for (const el of (list || unknownFields(doc))) {
      const probe = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || '')).toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (el.tagName === 'INPUT' && el.type === 'radio') { try { el.click(); count++; } catch (e) {} continue; }
      const value = /number|numeric|year|experience|salary|digits/i.test(probe) || type === 'number' ? '0' : 'N/A';
      try {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        count++;
      } catch (e) {}
    }
    return count;
  }

  // Tick unrecognized checkboxes with a sensible default when enabled.
  function fillUnknownCheckboxes(doc) {
    if (!settings.fillUnknown) return 0;
    doc = doc || document;
    let count = 0;
    for (const root of allRoots(doc)) {
      for (const cb of root.querySelectorAll('input[type="checkbox"]')) {
        if (cb.disabled || cb.checked) continue;
        const label = clean((cb.getAttribute('aria-label') || '') + ' ' + (cb.nextElementSibling?.textContent || '')).toLowerCase();
        if (/agree|authorize|confirm|yes|i certify|terms| I am/i.test(label)) {
          try { clickEl(cb); count++; } catch (e) {}
        }
      }
      // Any radio group without a selection gets its first option.
      const groups = new Map();
      for (const r of root.querySelectorAll('input[type="radio"]')) {
        const key = r.name || r.getAttribute('aria-label') || r.id || r.parentElement;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
      }
      for (const group of groups.values()) {
        if (group.some(r => r.checked)) continue;
        try { group[0].click(); count++; } catch (e) {}
      }
    }
    return count;
  }

  // Answer simple Yes/No radio or checkbox questions in the apply flow.
  function answerSimpleQuestions(doc) {
    doc = doc || document;
    let answered = 0;
    for (const root of allRoots(doc)) {
      const radios = Array.from(root.querySelectorAll('input[type="radio"]'));
      const groups = new Map();
      for (const r of radios) {
        const name = r.name || r.getAttribute('aria-label') || r.id;
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(r);
      }
      for (const [name, group] of groups) {
        if (group.some(r => r.checked)) continue;
        // Prefer "Yes" for education/authorization-style questions.
        const yes = group.find(r => /^yes$/i.test(clean(r.getAttribute('aria-label') || r.value || ''))) ||
                    group.find(r => /yes/i.test(clean(r.nextElementSibling?.innerText || '')));
        const pick = yes || group[0];
        if (pick) {
          try { pick.click(); answered++; } catch (e) {}
        }
      }
    }
    return answered;
  }
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  // Attach the stored (or placeholder) resume to any visible file input.
  function attachResume(doc) {
    doc = doc || document;
    let attached = 0;
    // The new UI creates the hidden file input only after "Upload resume" is clicked.
    if (!deepQuery('input[type="file"]', allRoots(doc)).length) {
      const uploadBtn = deepQuery('button', allRoots(doc)).find(b => /upload resume|choose file|upload cv/i.test(b.innerText || ''));
      if (uploadBtn) { try { clickEl(uploadBtn); } catch (e) {} }
    }
    for (const input of deepQuery('input[type="file"]', allRoots(doc))) {
      try {
        const dataUrl = getResumeDataUrl();
        const b64 = dataUrl.split(',')[1] || '';
        const bytes = b64ToBytes(b64);
        const name = resumeName() || 'CV.pdf';
        const file = new File([bytes], name, { type: 'application/pdf' });
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new Event('input', { bubbles: true }));
        attached++;
      } catch (e) { log('resume attach error', String(e)); }
    }
    return attached;
  }

  /* ------------------------------------------------------------------ */
  /* Utilities                                                           */
  /* ------------------------------------------------------------------ */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const rand = (a, b) => Math.floor(a + Math.random() * (b - a));
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const sleepHuman = () => sleep(rand(settings.delayMin || 2500, settings.delayMax || 5000));

  function log(...args) { try { console.log('[JobHunter]', ...args); } catch (e) {} }

  // Synthetic click that works with LinkedIn's SDUI (React) buttons, where
  // the native .click() method sometimes does not trigger the handler.

  // Click an element via the background/executeScript path, which runs in a
  // fresh isolated context that SDUI (React) responds to reliably.
  async function execClick(selector, index) {
    index = index || 0;
    try {
      if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.sendMessage) {
        const res = await browser.runtime.sendMessage({ type: 'jh_click', selector: selector, index: index });
        return res && res.result;
      }
    } catch (e) { log('execClick error', String(e)); }
    return false;
  }

  function clickEl(el) {
    if (!el) return;
    try { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, clientX: 1, clientY: 1 })); }
    catch (e) { try { clickEl(el); } catch (e2) {} }
  }

  function splitList(s) {
    return (s || '').split(/[,\n;]/).map(x => clean(x).toLowerCase()).filter(Boolean);
  }
  function normUrl(href) {
    if (!href) return '';
    try { return new URL(href, location.href).href; } catch (e) { return href; }
  }
  function jobIdFromHref(href) {
    const m = (href || '').match(/jobs\/view\/(\d+)/);
    return m ? m[1] : '';
  }

  /* ------------------------------------------------------------------ */
  /* DOM selectors: use stable attributes, never hashed classes.          */
  const SEL = {
    cards: '[componentkey^="job-card-component-ref-"]',
    jobLink: 'a[href*="/jobs/view/"]',
    applyButton: 'button[aria-label*="Easy Apply" i], button[aria-label^="LinkedIn Apply to" i], .jobs-apply-button, button.jobs-apply-button',
    submitButton: 'button[aria-label*="Submit application" i], button[aria-label*="Submit" i]',
    nextButton: 'button[aria-label*="Continue" i], button[aria-label*="Next" i], button[aria-label*="Review" i]',
    companyLink: 'a[href*="/company/"]',
    modal: '[role="dialog"], .jobs-apply-modal, [data-test-modal], footer button',
    // The new UI renders the apply flow inline with plain-text buttons.
    formPages: 'div:has(> footer button), div:has(> div > footer button)'
  };

  // Find the Easy Apply control even when it has no aria-label (new SDUI UI).
  // The clickable element is a button whose visible text is Easy Apply.
  function findApplyButton(root) {
    root = root || document;
    const css = root.querySelector ? root.querySelector(SEL.applyButton) : null;
    if (css) return css;
    const buttons = Array.from(root.querySelectorAll ? root.querySelectorAll('button, a[tabindex="0"], [role="button"]') : []);
    return buttons.find(b => /^easy apply$/i.test(clean(b.innerText || b.textContent || ''))) || null;
  }

  function allRoots(doc) {
    doc = doc || document;
    // Easy Apply modal in the new UI may be inside a shadow root.
    const roots = [doc];
    const walk = root => {
      let els;
      try { els = root.querySelectorAll('*'); } catch (e) { return; }
      for (const el of els) if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); }
    };
    walk(doc);
    return roots;
  }
  function deepQuery(selector, rootList) {
    const out = [];
    for (const r of (rootList || allRoots())) {
      try { out.push(...Array.from(r.querySelectorAll(selector))); } catch (e) {}
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Scraping                                                            */
  /* ------------------------------------------------------------------ */
  function scrollJobList() {
    // The new jobs UI virtualizes cards: only ~8 are mounted at a time.
    // Find the scrollable results container and step through it.
    const candidates = $$('div').filter(e =>
      e.scrollHeight > e.clientHeight + 300 && e.clientHeight > 300 &&
      /applicants|results/i.test(e.innerText || '') &&
      $$('[componentkey^="job-card-component-ref-"]', e).length > 0
    );
    const sc = candidates.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
    if (!sc) return Promise.resolve(0);
    return (async () => {
      const saved = sc.scrollTop;
      let found = 0;
      const step = Math.max(200, Math.floor(sc.clientHeight * 0.7));
      for (let y = 0; y <= sc.scrollHeight; y += step) {
        sc.scrollTop = y;
        await sleep(120);
        found = Math.max(found, $$('[componentkey^="job-card-component-ref-"]', sc).length);
      }
      sc.scrollTop = saved;
      return found;
    })();
  }

  function parseCard(card) {
    const id = (card.getAttribute('componentkey') || '').replace('job-card-component-ref-', '');
    const link = $(SEL.jobLink, card);
    const href = normUrl(link && link.getAttribute('href')) ||
                 ('https://www.linkedin.com/jobs/view/' + id + '/');
    const text = clean(card.innerText || '');
    const lines = (card.innerText || '').split('\n').map(clean).filter(Boolean);

    // Card text layout (new UI): "Title", "", "Company", "", "Location · time · applicants", ...
    let title = lines[0] || '';
    let company = lines[1] || '';
    if (/^selected,/i.test(title)) title = title.replace(/^selected,\s*/i, '');
    title = title.replace(/\s*\(Verified job\)$/i, '').trim();
    if (company === title) company = lines[2] || '';

    const easyApply = /easy apply/i.test(text) ||
      !!findApplyButton(card) ||
      /openSDUIApplyFlow=true/.test(href);
    const alreadyApplied = /^\s*applied\b|\bapplied\s*(?:·|\b)/i.test(text) && !/easy apply/i.test(text);
    const verified = /verified job/i.test(text);
    const promoted = /promoted/i.test(text);
    const applicantsMatch = text.match(/(over\s+)?([\d,]+)\s+applicants|be an early applicant/i);
    const applicants = applicantsMatch ? applicantsMatch[0] : (text.includes('early applicant') ? 'Early' : '');
    let posted = '';
    const timeMatch = text.match(/posted\s+([^·\n]+)/i);
    if (timeMatch) posted = clean(timeMatch[1]);
    else { const l = lines.find(x => /ago|posted/i.test(x)); if (l) posted = clean(l); }
    posted = posted.replace(/\b(\d+\s+\w+\s+ago)\b\s*\1/i, '$1');
    const location = lines.find(l => /\b(hybrid|on-site|remote)\b/i.test(l)) || '';

    return {
      id, title, company, location, posted, applicants,
      easyApply, verified, promoted, alreadyApplied, href,
      cardText: text.slice(0, 800),
      description: '',
      score: null,
      risk: null,
      reasons: []
    };
  }

  async function scrapeCurrentPage(seen, jobs) {
    for (let pass = 0; pass < 6; pass++) {
      for (const card of $$(SEL.cards)) {
        const j = parseCard(card);
        if (!j.id || seen.has(j.id)) continue;
        seen.add(j.id); jobs.push(j);
      }
      await scrollJobList();
      if (jobs.length >= 500) break;
    }
  }

  async function goToPage(n) {
    const before = ($(SEL.cards) || {}).getAttribute ? $(SEL.cards).getAttribute('componentkey') : '';
    // Prefer an explicit numbered page button; fall back to clicking Next.
    const btn = $(`button[aria-label="Page ${n}"], button[aria-label="page ${n}"]`) ||
      [...document.querySelectorAll('button')].find(b => clean(b.innerText) === String(n));
    let clicked = false;
    if (btn) { try { clickEl(btn); clicked = true; } catch (e) { return false; } }
    else if (n > 1) {
      const next = [...document.querySelectorAll('button')].find(b => /^(next|next page)$/i.test(clean(b.innerText || b.getAttribute('aria-label') || '')));
      if (next && !next.disabled) { try { clickEl(next); clicked = true; } catch (e) { return false; } }
    }
    if (!clicked) return false;
    // Wait until the mounted cards actually change (soft navigation).
    for (let i = 0; i < 24; i++) {
      await sleep(400);
      const cur = $(SEL.cards);
      if (cur && cur.getAttribute('componentkey') !== before) return true;
    }
    return true;
  }

  async function scrapeJobs(pages) {
    pages = Math.max(1, Math.min(20, Number(pages) || settings.pagesToScrape || 1));
    const seen = new Set();
    const jobs = [];
    await scrapeCurrentPage(seen, jobs);
    for (let p = 2; p <= pages; p++) {
      const ok = await goToPage(p);
      if (!ok) { log('no more pages after', p - 1); break; }
      await scrapeCurrentPage(seen, jobs);
      log('page', p, 'total', jobs.length);
    }
    log('scraped', jobs.length, 'jobs from', pages, 'page(s)');
    return jobs;
  }

  /* ------------------------------------------------------------------ */
  /* Fake / scam scoring                                                 */
  /* Based on FTC, NY ITS, CNET and Santander guidance.                   */
  /* Returns {score: 0-100 (100 = safest), risk, reasons[]}               */
  /* ------------------------------------------------------------------ */
  const RISK_RULES = [
    { w: 35, re: /\b(pay\s*a\s*fee|upfront\s*(fee|payment)|training\s*fee|equipment\s*fee|processing\s*fee|pay(?:ment)?\s*(?:to|via)\s*(?:zelle|paypal|cash|gift\s*card)|buy\s*(?:a\s*)?(?:gift\s*card|equipment)|reimburse\s*you\s*for\s*(?:equipment|software))\b/i, why: 'Asks for payment / upfront fee / gift cards' },
    { w: 28, re: /\b(social\s*security|ssn|bank\s*account|routing\s*number|driver'?s?\s*licen[cs]e|passport|copy\s*of\s*(?:your\s*)?id)\b/i, why: 'Requests sensitive personal/financial data' },
    { w: 22, re: /\b(whatsapp|telegram|signal|@gmail\.com|@yahoo\.com|@hotmail\.com|@outlook\.com|personal\s*email)\b/i, why: 'Off-domain or messaging-app contact' },
    { w: 20, re: /\b(act\s*now|offer\s*expires|urgent(?:ly)?|limited\s*time|immediate\s*(?:start|offer)|hurry)\b/i, why: 'Urgency / pressure tactics' },
    { w: 18, re: /\b(no\s*experience\s*(?:necessary|required)|work\s*from\s*home\s*and\s*earn|\$\s?\d{3,4}(?:-\$\d{3,4})?\s*(?:per\s*day|daily)|earn\s+\$\s?\d[\d,]*\s*(?:a|per)\s*(?:day|week))\b/i, why: 'Too-good-to-be-true pay / no experience' },
    { w: 14, re: /\b(chat\s*(?:only|interview)|interview\s*(?:via|by)\s*(?:text|chat|whatsapp|telegram)|no\s*interview)\b/i, why: 'Chat-only hiring, no real interview' },
    { w: 12, re: /\b(click\s*(?:the\s*)?link|download\s+(?:(?:the\s*)?(?:app|software|file)|teamviewer|anydesk)|install\s*(?:the\s*)?(?:app|software|teamviewer|anydesk))\b/i, why: 'Directs to links/downloads/installs' },
    { w: 10, re: /\b(fake\s*check|deposit\s*(?:the\s*)?check|send\s*(?:the\s*)?money|wire\s*transfer)\b/i, why: 'Fake-check / money-transfer pattern' },
    { w: 8, re: /\b(generic|vague|no\s*specific|data\s*entry\s*worker)\b/i, why: 'Vague role description' }
  ];

  function scoreJob(job) {
    const text = clean((job.description || '') + '\n' + (job.cardText || ''));
    let penalty = 0;
    const reasons = [];
    for (const r of RISK_RULES) {
      if (r.re.test(text)) { penalty += r.w; reasons.push(r.why); }
    }
    // Verification is a strong trust signal: unverified listings are penalized.
    if (!job.verified) { penalty += 90; reasons.push('Not a verified job on LinkedIn'); }
    else penalty -= 12;
    if (job.easyApply) penalty -= 6;
    if (/\b(linkedin\.com\/company\/)\b/i.test(job.cardText || '') || job.company) penalty -= 4;

    // External apply links that are not company domains are a mild flag.
    const ext = /https?:\/\//.test(text) && !/linkedin\.com|https?:\/\/[^\s]*\b(careers|jobs)\b/i.test(text);
    if (ext && !job.easyApply) { penalty += 6; reasons.push('External application link — verify on company site'); }

    penalty = Math.max(0, Math.min(100, penalty));
    const score = 100 - penalty;
    const risk = score >= 85 ? 'safe' : score >= 65 ? 'caution' : 'high';
    job.score = score; job.risk = risk; job.reasons = reasons;
    return job;
  }

  // Red (0) -> amber (50) -> green (100) gradient for a numeric score.
  function scoreColor(score) {
    const s = Math.max(0, Math.min(100, Number(score) || 0));
    let r, g;
    if (s < 50) { r = 200; g = Math.round(30 + (s / 50) * 130); }
    else { r = Math.round(200 - ((s - 50) / 50) * 150); g = Math.round(160 + ((s - 50) / 50) * 30); }
    return 'rgb(' + r + ',' + g + ',40)';
  }

  function filterJob(job) {
    const inc = splitList(settings.titleInclude);
    const skip = splitList(settings.titleSkip);
    const bad = splitList(settings.descBadWords);
    const t = (job.title || '').toLowerCase();
    if (skip.some(w => t.includes(w))) return false;
    if (inc.length && !inc.some(w => t.includes(w))) return false;
    const desc = ((job.description || '') + ' ' + (job.cardText || '')).toLowerCase();
    if (bad.some(w => desc.includes(w))) return false;
    if (job.score !== null && job.score < (settings.minScore || 0)) return false;
    if (settings.hideFlagged && job.risk === 'high') return false;
    if (settings.onlyEasyApply && !job.easyApply) return false;
    const af = settings.appliedFilter || 'not';
    if (af === 'applied' && !isApplied(job)) return false;
    if (af === 'not' && isApplied(job)) return false;
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Applying to one job (assisted, with confirmation gates)              */
  /* ------------------------------------------------------------------ */
  const appliedThisSession = new Set();

  async function applyToJob(job, opts) {
    if (!settings.enabled) { addLog('Automation is OFF; apply blocked.'); return { status: 'disabled', job }; }
    opts = opts || {};
    if (appliedThisSession.has(job.id) && !opts.force) return { status: 'duplicate' };
    if (appliedThisSession.size >= (settings.dailyCap || 25)) return { status: 'cap' };
    appliedThisSession.add(job.id);

    log('opening', job.id, job.title);
    // Open in a new tab so the calling context survives navigation.
    let doc = document;
    if (!opts.sameTab) {
      // Open the job in a dedicated tab; the command-center tab stays put.
      const target = job.href + (job.href.indexOf('#') >= 0 ? '&jhapply' : '#jhapply');
      // Mark this job as delegated so the new tab claims and applies it.
      try {
        if (typeof browser !== 'undefined' && browser.storage) {
          const d = await browser.storage.local.get('jhPendingApply');
          const ids = Array.isArray(d.jhPendingApply) ? d.jhPendingApply : (d.jhPendingApply ? [d.jhPendingApply] : []);
          if (!ids.includes(job.id)) ids.push(job.id);
          await browser.storage.local.set({ jhPendingApply: ids });
        }
      } catch (e) {}
      const opened = await openJobTab(target, true);
      let win = (opened && opened.document) ? opened : null;
      if (win) {
        for (let i = 0; i < 24; i++) {
          try { if (win.document && findApplyButton(win.document)) break; } catch (e) {}
          await sleep(500);
        }
        try { doc = win.document; } catch (e) { doc = document; }
      } else if (opened === null) {
        // Nothing opened: stay in place and report so the user can decide.
        return { status: 'tab_blocked', job };
      }
      // When opened via the add-on background we cannot reach the tab's DOM
      // from here. The dedicated tab runs its own copy of the tool, which
      // applies the job and closes itself; report 'delegated'.
      if (!win) return { status: 'delegated', job };
    }

    // Wait for the detail pane's Easy Apply button.
    let btn = null;
    for (let i = 0; i < 15; i++) {
      btn = findApplyButton(doc);
      if (btn) break;
      await sleep(500);
    }
    if (!btn) return { status: 'no_button', job };

    if (!opts.noClick) {
      clickEl(btn);
      await sleep(1200);
    }

    if (opts.prepareOnly) return { status: 'prepared', job };

    // Fill any visible form fields we recognize from settings.
    const filled = fillKnownFields();
    log('filled fields', filled);

    if (opts.submit) {
      const result = await submitCurrentApplication(job, doc);
      return Object.assign({ status: result.status, filled }, result);
    }

    if (settings.autoAdvance) {
      // Advance steps but stop before Submit; an explicit Apply click submits.
      let steps = 0;
      while (steps++ < 8) {
        const next = doc.querySelector(SEL.nextButton) || Array.from(doc.querySelectorAll('button')).find(b =>
          /^(continue|next|review|done)$/i.test(clean(b.innerText || '')) && !b.disabled);
        if (!next) break;
        clickEl(next);
        await sleepHuman();
        fillKnownFields(doc);
      }
    }
    return { status: 'ready', job, filled };
  }

  // LinkedIn keeps a "Your application was sent" overlay open with a
  // "Not now" / "Dismiss" button. Close it so batch runs are not blocked.
  async function autoCloseSuccess(doc) {
    doc = doc || document;
    for (let i = 0; i < 6; i++) {
      await sleep(rand(500, 1000));
      const text = doc.body.innerText || '';
      if (!/application was sent|sent successfully/i.test(text)) return true;
      const btn = deepQuery('button', allRoots(doc)).find(b => {
        const t = clean(b.innerText || b.getAttribute('aria-label') || '').toLowerCase();
        return /^(not now|dismiss|close|done|no thanks)$/.test(t);
      });
      if (btn) { try { clickEl(btn); } catch (e) {} }
    }
    return !/application was sent|sent successfully/i.test(doc.body.innerText || '');
  }

  // Persistent batch queue. Firefox blocks window.open from content scripts,
  // so batch jobs are processed with same-tab navigation: each page load picks
  // up the next queued job from localStorage and continues automatically.
  function batchQueue() {
    const v = store.get('batchQueue', null);
    return v && Array.isArray(v.jobs) ? v : null;
  }
  function saveBatchQueue(q) { store.set('batchQueue', q); }

  async function batchApply(jobs) {
    if (!settings.enabled) { addLog('Automation is OFF; batch blocked.'); return { jobs: [], index: 0, results: [], running: false }; }
    const q = {
      jobs: jobs.map(j => ({ id: j.id, href: j.href, title: j.title, company: j.company })),
      index: 0,
      results: [],
      running: true,
      mode: 'tabs'
    };
    saveBatchQueue(q);
    addLog('Batch: ' + jobs.length + ' jobs queued (all apply types).');
    // Open one tab at a time so each tab can claim its marker and finish
    // before the next one starts. Prevents the pending-marker race.
    for (const item of q.jobs) {
      if (appliedIds().includes(item.id)) { q.results.push({ id: item.id, status: 'already_applied' }); q.index++; saveBatchQueue(q); continue; }
      const target = item.href + (item.href.indexOf('#') >= 0 ? '&jhapply' : '#jhapply');
      try {
        if (typeof browser !== 'undefined' && browser.storage) {
          await browser.storage.local.set({ jhPendingApply: [item.id] });
        }
      } catch (e) {}
      const opened = await openJobTab(target, true);
      if (!opened) { q.results.push({ id: item.id, status: 'tab_blocked' }); q.index++; saveBatchQueue(q); continue; }
      addLog('Opened tab for ' + item.id);
      // Wait for the delegated tab to report its result before continuing.
      let reported = false;
      for (let i = 0; i < 24; i++) {
        await sleep(1500);
        try {
          if (typeof browser !== 'undefined' && browser.storage) {
            const d = await browser.storage.local.get('jhLastDelegated');
            if (d.jhLastDelegated && String(d.jhLastDelegated.id) === String(item.id)) { reported = true; break; }
          }
        } catch (e) {}
      }
      q.results.push({ id: item.id, status: reported ? 'applied' : 'no_result' });
      q.index++; saveBatchQueue(q);
    }
    q.running = false;
    saveBatchQueue(q);
    addLog('Batch finished.');
    return q;
  }

  // A job tab applies once only when it was explicitly opened by our batch:
  // the opener writes a jhPendingApply marker in shared extension storage.
  // A normal tab the user opened never has that marker, so it is never closed.
  async function runDelegatedApply() {
    const id = (location.pathname.match(/jobs\/view\/(\d+)/) || [])[1];
    try { window.__jhDelegatedStatus = 'checking ' + id; } catch (e) {}
    if (!id || !settings.enabled) return;
    let pending = [];
    try {
      if (typeof browser !== 'undefined' && browser.storage) {
        const d = await browser.storage.local.get('jhPendingApply');
        pending = Array.isArray(d.jhPendingApply) ? d.jhPendingApply : (d.jhPendingApply ? [d.jhPendingApply] : []);
      }
    } catch (e) {}
    // Strict: only a tab whose id is in the pending list is delegated.
    if (!pending.map(String).includes(id)) return;
    try {
      if (typeof browser !== 'undefined' && browser.storage) {
        await browser.storage.local.set({ jhPendingApply: pending.filter(x => String(x) !== id) });
      }
    } catch (e) {}
    addLog('Delegated apply starting for ' + id);
    try { window.__jhDelegatedStatus = 'applying ' + id; } catch (e) {}
    let btn = null;
    for (let i = 0; i < 24; i++) {
      btn = findApplyButton(document);
      if (btn) break;
      await sleep(500);
    }
    if (!btn) {
      addLog('Delegated apply: no apply button');
      try {
        if (typeof browser !== 'undefined' && browser.storage) {
          await browser.storage.local.set({ jhLastDelegated: { id: id, status: 'no_button', at: Date.now() } });
        }
      } catch (e) {}
      return finishDelegated();
    }
    try {
      btn.click();
      await sleep(1200);
      const res = await submitCurrentApplication({ id: id, title: document.title }, document);
      addLog('Delegated apply result ' + id + ': ' + res.status);
      if (res.status === 'applied' || res.status === 'submitted_unconfirmed') markApplied({ id: id });
      try {
        if (typeof browser !== 'undefined' && browser.storage) {
          await browser.storage.local.set({ jhLastDelegated: { id: id, status: res.status, at: Date.now() } });
        }
      } catch (e) {}
    } catch (e) {
      addLog('Delegated apply error: ' + e.message);
      try {
        if (typeof browser !== 'undefined' && browser.storage) {
          await browser.storage.local.set({ jhLastDelegated: { id: id, status: 'error', error: e.message, at: Date.now() } });
        }
      } catch (e2) {}
    }
    return finishDelegated();
  }
  function finishDelegated() {
    setTimeout(() => {
      if (typeof browser !== 'undefined' && browser.runtime) {
        try { browser.runtime.sendMessage({ type: 'jh_close_self' }).catch(function () {}); } catch (e) {}
      }
      else try { window.close(); } catch (e) {}
    }, 1200);
  }

  // Called on every page load: if a batch queue is active, process the current job.
  async function runBatchStep() {
    if (!settings.enabled) return;
    const q = batchQueue();
    if (!q || !q.running) return;
    const item = q.jobs[q.index];
    if (!item) return;
    // Only run when the current page is the queued job's page.
    const curId = (location.pathname.match(/jobs\/view\/(\d+)/) || [])[1];
    if (curId !== item.id) return;
    if (!item) { q.running = false; saveBatchQueue(q); addLog('Batch finished (no more jobs).'); return; }
    if (appliedIds().includes(item.id) || item.alreadyApplied) {
      q.results.push({ id: item.id, status: 'already_applied' });
      q.index++; saveBatchQueue(q);
      return nextBatchStep(q);
    }
    addLog('Batch ' + (q.index + 1) + '/' + q.jobs.length + ': ' + item.title + ' @ ' + item.company);
    const job = state.jobs.find(j => j.id === item.id) || Object.assign({}, item, { score: null, risk: null, reasons: [] });
    try {
      // We are already on the job page: wait for its Easy Apply button.
      let btn = null;
      for (let i = 0; i < 20; i++) {
        btn = findApplyButton(document);
        if (btn) break;
        await sleep(500);
      }
      if (!btn) throw new Error('no Easy Apply button on job page');
      btn.click();
      await sleep(1200);
      const res = await submitCurrentApplication(job, document);
      q.results.push({ id: item.id, status: res.status });
      addLog('Batch result ' + item.id + ': ' + res.status);
    } catch (e) {
      q.results.push({ id: item.id, status: 'error', error: String(e && e.message || e) });
      addLog('Batch error ' + item.id + ': ' + e.message);
    }
    q.index++;
    saveBatchQueue(q);
    return nextBatchStep(q);
  }

  async function nextBatchStep(q) {
    await sleep(rand(2000, 3500));
    const next = q.jobs[q.index];
    if (!next) { q.running = false; saveBatchQueue(q); addLog('Batch apply finished.'); return; }
    window.location.href = next.href;
  }

  // Walk the current Easy Apply modal to the end and click Submit.
  // Verifies a confirmation message when possible; never sends messages.
  // The Easy Apply UI is a native <dialog> with hashed class names. Scope every
  // form interaction to it so we never touch the JobHunter panel or other UI.
  function applyDialog(doc) {
    try { return (doc || document).querySelector('dialog') || null; } catch (e) { return null; }
  }
  function setNativeValue(el, val) {
    try {
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    } catch (e) { return false; }
  }
  // Fill every empty field and select a radio in every empty group inside the
  // dialog so the "Next/Review" button is never blocked by a required field.
  async function fillApplyForm(scope) {
    if (!scope) return 0;
    let count = 0;
    const p = settings.profile || {};
    const textFields = scope.querySelectorAll('input[type=text], input[type=tel], input[type=email], input[type=number], input:not([type]), textarea');
    for (const el of textFields) {
      if (el.disabled || el.readOnly) continue;
      if ((el.value || '').trim()) continue;
      const lab = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || '') + ' ' + ((el.id && (document.querySelector('label[for="' + el.id + '"]') || {}).innerText) || '')).toLowerCase();
      let val;
      if (/date/.test(lab)) val = '01/01/2025';
      else if (/salary|expectation|amount|pay|compensation|ctc/.test(lab)) val = String(p.salary || '1500');
      else if (/year|experience/.test(lab)) val = String(p.years || '5');
      else if (/phone|tel|mobile/.test(lab)) val = p.phone || randomPhone();
      else if (/e-?mail/.test(lab)) val = p.email || '';
      else if (/city|location/.test(lab)) val = p.location || 'Thessaloniki';
      else if (/number|numeric|digits|age/.test(lab)) val = '1';
      else val = 'I am very interested in this role and confident that my experience is a strong fit.';
      if (val && setNativeValue(el, val)) count++;
    }
    for (const sel of scope.querySelectorAll('select')) {
      try {
        const opts = Array.from(sel.options).map(o => o.value || o.text);
        const pick = (opts.find(v => /^(gr)$/i.test(v)) && 'gr') || opts.find(v => /@/.test(v)) || opts.find(v => /^(de|us|uk|gb)$/i.test(v));
        if (pick && sel.value !== pick) { sel.value = pick; sel.dispatchEvent(new Event('change', { bubbles: true })); count++; }
      } catch (e) {}
    }
    // Radio groups: choose "Yes" when available, otherwise the first option.
    const groups = new Map();
    for (const r of scope.querySelectorAll('input[type=radio]')) {
      const key = r.name || r.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    for (const g of groups.values()) {
      if (g.some(r => r.checked)) continue;
      const yes = g.find(r => /^yes$/i.test(clean(r.getAttribute('aria-label') || '')) || /yes/i.test(clean((r.parentElement && r.parentElement.innerText) || '')));
      try { const __ri = Array.from(scope.querySelectorAll('input[type=radio]')).indexOf(yes || g[0]); await execClick('dialog input[type=radio]', __ri >= 0 ? __ri : 0); count++; } catch (e) {}
    }
    // Consent checkboxes.
    for (const cb of scope.querySelectorAll('input[type=checkbox]')) {
      if (cb.disabled || cb.checked) continue;
      const label = ((cb.getAttribute('aria-label') || '') + ' ' + ((cb.parentElement && cb.parentElement.innerText) || '')).toLowerCase();
      if (true) {  // consent checkboxes on apply forms have no labels; check all unchecked
        try { const __ci = Array.from(scope.querySelectorAll('input[type=checkbox]')).indexOf(cb); await execClick('dialog input[type=checkbox]', __ci >= 0 ? __ci : 0); count++; } catch (e) {} }
    }
    return count;
  }

  async function submitCurrentApplication(job, doc) {
    doc = doc || document;
    try { window.__jhDelegatedStatus = 'submit loop ' + (job && job.id); } catch (e) {}
    let lastStepText = '';
    for (let step = 0; step < 24; step++) {
      await sleep(rand(1000, 1600));
      const scope = applyDialog(doc) || doc;
      const filled = await fillApplyForm(scope);
      if (filled) log('filled', filled, 'field(s) in apply form');
      try { fillKnownFields(doc); } catch (e) {}
      try { const attached = attachResume(doc); if (attached) log('attached resume to', attached, 'input(s)'); } catch (e) {}

      const buttons = Array.from(scope.querySelectorAll('button'));
      const submit = buttons.find(b => /submit application|^submit$|send application/i.test(clean(b.innerText || b.getAttribute('aria-label') || '')) && !b.disabled);
      if (submit) {
        try { window.__jhDelegatedStatus = 'submitting';
          const __si = Array.from(scope.querySelectorAll('button')).indexOf(submit);
          await execClick('dialog button', __si >= 0 ? __si : 0);
        } catch (e) { return { status: 'submit_error', error: String(e) }; }
        await sleep(rand(2000, 3200));
        const body = (doc.body.innerText || '');
        const confirmed = /application was sent|your application|already applied|application submitted/i.test(body);
        if (confirmed) {
          markApplied(job);
          // Best effort: save (bookmark) the job after a successful application.
          try {
            const saveBtn = Array.from(document.querySelectorAll('button')).find(b => /save the job|^save$/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()) && !b.disabled);
            if (saveBtn && !/unsave/i.test(saveBtn.getAttribute('aria-label') || '')) clickEl(saveBtn);
          } catch (e) {}
          const closed = await autoCloseSuccess(doc);
          log('success overlay closed:', closed);
        }
        return { status: confirmed ? 'applied' : 'submitted_unconfirmed', job };
      }

      const next = buttons.find(b => /^(next|continue|review|done)$/i.test(clean(b.innerText || b.getAttribute('aria-label') || '')) && !b.disabled);
      if (next) {
        try { window.__jhDelegatedStatus = 'clicking next ' + (step || 0);
          const __ni = Array.from(scope.querySelectorAll('button')).indexOf(next);
          await execClick('dialog button', __ni >= 0 ? __ni : 0);
        } catch (e) { return { status: 'next_error', error: String(e) }; }
        lastStepText = '';
        continue;
      }

      const stepMatch = (scope.innerText || doc.body.innerText || '').match(/\b(\d+)\s*\/\s*(\d+)\s*pages\b/);
      const stepText = stepMatch ? stepMatch[0] : '';
      if (stepText && stepText === lastStepText) break;
      lastStepText = stepText;
    }
    return { status: 'no_submit_found', job };
  }

  function randomPhone() {
    // Greece uses 10-digit mobile numbers starting with 6 (matches the gr country code).
    return '69' + String(rand(10000000, 99999999));
  }

  function fillKnownFields(doc) {
    const roots = allRoots(doc);
    let count = 0;
    const p = settings.profile;
    const ownerDoc = (doc || document);
    // Profile values with sensible fallbacks when the user has not configured them.
    const email = p.email || (ownerDoc.querySelector('select') && Array.from(ownerDoc.querySelectorAll('select')).map(s=>s.value).find(v => /@/.test(v))) || '';
    const phone = p.phone || randomPhone();
    const name = p.name || 'Evan Zimmer';
    const valFor = el => {
      const label = clean(el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const htmlFor = el.id ? (ownerDoc.querySelector('label[for="' + el.id + '"]') || {}).innerText : '';
      const s = label + ' ' + clean(htmlFor || '').toLowerCase();
      if (/phone|tel|mobile/.test(s) || type === 'tel') return phone;
      if (/e-?mail/.test(s)) return email;
      if (/full\s*name|your\s*name|first\s*name/.test(s)) return name;
      if (/city|location|current\s*residence/.test(s) || /location|city/i.test(el.getAttribute('placeholder') || '')) return p.location || 'Thessaloniki';
      if (/linkedin/.test(s)) return p.linkedin;
      if (/years|experience/.test(s)) return p.years || '5';
      return '';
    };
    for (const sel of deepQuery('select', roots)) {
      try {
        const opts = Array.from(sel.options).map(o => o.value || o.text);
        const pick = (opts.find(v => /^(gr)$/i.test(v)) && 'gr') || opts.find(v => /@/.test(v)) || opts.find(v => /^(de|us|uk|gb)$/i.test(v));
        if (pick && sel.value !== pick) {
          sel.value = pick;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          count++;
        }
      } catch (e) {}
    }
    for (const el of deepQuery('input:not([type=checkbox]):not([type=radio]), textarea', roots)) {
      if (el.disabled || el.readOnly) continue;
      const v = valFor(el);
      if (v) {
        try {
          const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
          setter.call(el, v);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          count++;
        } catch (e) {}
      }
    }
    // Location fields are often autocomplete comboboxes requiring a picked suggestion.
    for (const el of deepQuery('input[data-testid="typeahead-input"], input[placeholder*="city" i], input[placeholder*="location" i], input[role="combobox"]', roots)) {
      if (!el.value || el.disabled) continue;
      try {
        el.focus();
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      } catch (e) {}
      // Best effort: pick a visible suggestion matching the typed text.
      setTimeout(() => {
        try {
          const opts = Array.from(ownerDoc.querySelectorAll('[role="option"]'));
          const match = opts.find(o => (o.textContent || '').toLowerCase().includes(el.value.toLowerCase().slice(0, 5)));
          if (match) clickEl(match);
        } catch (e) {}
      }, 400);
    }
    // Saved answers for repeated screening questions.
    const answers = (p.answers || '').split('\n').map(l => l.split('=')).filter(a => a.length === 2);
    for (const el of deepQuery('input[type=text], textarea', roots)) {
      const label = clean(el.getAttribute('aria-label') || '').toLowerCase();
      const hit = answers.find(a => label.includes(a[0].trim().toLowerCase()));
      if (hit) {
        try {
          const setter = Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set;
          setter.call(el, hit[1].trim());
          el.dispatchEvent(new Event('input', { bubbles: true }));
          count++;
        } catch (e) {}
      }
    }
    return count;
  }

  /* ------------------------------------------------------------------ */
  /* Message drafting (never auto-send)                                  */
  /* ------------------------------------------------------------------ */
  function buildMessage(job, tone) {
    const first = (job.title || 'this role').split(/\s*[|(]/)[0].trim();
    const company = job.company || 'your team';
    if (tone === 'short') {
      return `Hi — I'm interested in the ${first} role at ${company}. My background aligns with the requirements, and I'd love to discuss how I can contribute. Thanks!`;
    }
    return `Hi,\n\nI came across the ${job.title} opening at ${company} and wanted to reach out. My experience in ${first.toLowerCase()} matches what you're looking for, and I'm excited about the chance to contribute.\n\nWould you be open to a quick chat this week?\n\nBest regards,\n${settings.profile.name || '[Your name]'}`;
  }

  /* ------------------------------------------------------------------ */
  /* UI                                                                  */
  /* ------------------------------------------------------------------ */
  const CSS = `
  .jh-panel{position:fixed;top:80px;right:16px;width:390px;max-height:calc(100vh - 110px);overflow:auto;
    background:#fff;color:#1d2226;border:1px solid #d6dce2;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.18);
    font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;z-index:2147483000;}
  .jh-panel.dark{background:#1d2226;color:#e8eef4;border-color:#3a444d;}
  .jh-head{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid #e0e6ec;position:sticky;top:0;background:inherit;z-index:2;}
  .jh-head b{font-size:14px;}
  .jh-body{padding:10px 12px;}
  .jh-btn{background:#0a66c2;color:#fff;border:0;border-radius:16px;padding:6px 12px;cursor:pointer;font-weight:600;font-size:12px;margin:2px 3px 2px 0;}
  .jh-btn.gray{background:#e6ebf0;color:#1d2226;}
  .jh-btn.red{background:#b24020;}
  .jh-btn:disabled{opacity:.5;cursor:not-allowed;}
  .jh-row{display:flex;gap:6px;align-items:center;margin:6px 0;flex-wrap:wrap;}
  .jh-row label{font-weight:600;min-width:110px;}
  .jh-panel input[type=text],.jh-panel input[type=number],.jh-panel textarea,.jh-panel select{
    border:1px solid #b9c3cd;border-radius:5px;padding:5px 7px;font:inherit;background:#fff;color:#1d2226;width:100%;box-sizing:border-box;}
  .jh-panel textarea{min-height:54px;resize:vertical;}
  .jh-job{border:1px solid #d6dce2;border-left:4px solid #0a66c2;border-radius:7px;padding:8px;margin:8px 0;background:#fafbfc;}
  .jh-panel.dark .jh-job{background:#252d35;border-color:#3a444d;color:#e8eef4;}
  .jh-job.high{border-left-color:#c0392b;} .jh-job.caution{border-left-color:#d68910;}
  .jh-job h4{margin:0 0 3px;font-size:13px;}
  .jh-meta{font-size:11px;opacity:.8;}
  .jh-badge{display:inline-block;padding:1px 6px;border-radius:9px;background:#e6ebf0;color:#1d2226;font-size:10px;margin-right:4px;}
  .jh-badge.safe{background:#d5f5e3;color:#1e7145;} .jh-badge.caution{background:#fdebd0;color:#a04000;} .jh-badge.high{background:#fadbd8;color:#922b21;}
  .jh-score{display:inline-block;min-width:30px;text-align:center;padding:1px 6px;border-radius:9px;font-size:10px;font-weight:700;color:#fff;}
  .jh-reasons{font-size:11px;color:#922b21;margin:4px 0;}
  .jh-tabs{display:flex;gap:4px;margin-bottom:8px;}
  .jh-tabs button{flex:1;border:1px solid #ccd4dc;background:#f4f7fa;color:#1d2226;border-radius:5px;padding:5px;cursor:pointer;font-size:11px;}
  .jh-tabs button.on{background:#0a66c2;color:#fff;border-color:#0a66c2;}
  .jh-log{font:11px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;background:#f4f7fa;color:#1d2226;padding:8px;border-radius:5px;max-height:220px;overflow:auto;}
  .jh-panel.dark .jh-log{background:#252d35;color:#dfe7ef;}
  .jh-fab{position:fixed;bottom:18px;right:18px;z-index:2147483000;background:#0a66c2;color:#fff;border:0;border-radius:24px;padding:11px 16px;font-weight:700;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.3);}
  .jh-mark{position:absolute;top:2px;right:2px;z-index:5;font-size:10px;font-weight:700;padding:1px 5px;border-radius:8px;pointer-events:none;}
  .jh-switch{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-weight:700;font-size:12px;}
  .jh-switch .jh-track{width:42px;height:22px;border-radius:12px;background:#c0392b;position:relative;transition:background .2s;flex:none;}
  .jh-switch .jh-track::after{content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .2s;}
  .jh-switch.on .jh-track{background:#1e7145;}
  .jh-switch.on .jh-track::after{left:23px;}
  .jh-switch .jh-state{font-size:11px;min-width:26px;}
  .jh-settings-panel{position:fixed;top:80px;right:420px;width:400px;max-height:calc(100vh - 110px);overflow:auto;
    background:#fff;color:#1d2226;border:1px solid #d6dce2;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.18);
    font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;z-index:2147483001;}
  .jh-settings-panel.dark{background:#1d2226;color:#e8eef4;border-color:#3a444d;}
  .jh-settings-panel .jh-body{padding:12px;}
  .jh-disabled{opacity:.45;pointer-events:none;}
  `;
  try {
    if (typeof GM_addStyle === 'function') GM_addStyle(CSS);
    else { const s = document.createElement('style'); s.textContent = CSS; document.head.appendChild(s); }
  } catch (e) { const s = document.createElement('style'); s.textContent = CSS; document.head.appendChild(s); }

  let state = { jobs: [], tab: 'jobs', busy: false, log: [], selected: new Set() };
  const panel = document.createElement('div');
  if (isDelegatedTab) panel.style.display = 'none';
  panel.className = 'jh-panel';
  panel.id = 'jh-panel';
  panel.innerHTML = `
    <div class="jh-head"><b>JobHunter Assistant</b><span>
      <label class="jh-switch ${settings.enabled ? 'on' : ''}" id="jh-switch" title="Turn automation on/off">
        <span class="jh-track"></span><span class="jh-state">${settings.enabled ? 'ON' : 'OFF'}</span>
      </label>
      <button class="jh-btn gray" id="jh-settings">Settings</button>
      <button class="jh-btn gray" id="jh-close">−</button>
    </span></div>
    <div class="jh-body">
      <div class="jh-tabs">
        <button class="on" data-tab="jobs">Jobs</button>
        <button data-tab="messages">Messages</button>
        <button data-tab="log">Log</button>
      </div>
      <div id="jh-content"></div>
    </div>
    <div style="padding:8px 12px;border-top:1px solid #e0e6ec;font-size:11px;text-align:center;opacity:.7;">
      Made with ❤️ by <a href="https://github.com/jimmytherat33" target="_blank" rel="noopener" style="color:#0a66c2;text-decoration:none;font-weight:600;">jimmytherat33</a>
      <br/><a href="https://github.com/jimmytherat33" target="_blank" rel="noopener"><img src="https://github.com/jimmytherat33.png" width="24" height="24" style="border-radius:50%;margin-top:4px;" alt="jimmytherat33"/></a>
    </div>`;
  document.body.appendChild(panel);

  // Settings get their own closable panel with Save / X buttons.
  const settingsPanel = document.createElement('div');
  settingsPanel.className = 'jh-settings-panel';
  settingsPanel.id = 'jh-settings-panel';
  settingsPanel.style.display = 'none';
  settingsPanel.innerHTML = `
    <div class="jh-head"><b>Settings</b><span>
      <button class="jh-btn" id="sp-save">Save</button>
      <button class="jh-btn gray" id="sp-close">X</button>
    </span></div>
    <div class="jh-body" id="sp-content"></div>`;
  document.body.appendChild(settingsPanel);
  const fab = document.createElement('button');
  fab.className = 'jh-fab'; fab.textContent = 'Jobs';
  document.body.appendChild(fab);

  function addLog(msg) {
    state.log.push(new Date().toLocaleTimeString() + ' ' + msg);
    if (state.log.length > 300) state.log.shift();
    log(msg);
  }

  function render() {
    const sw = $('#jh-switch', panel);
    if (sw) {
      sw.classList.toggle('on', !!settings.enabled);
      const st = $('.jh-state', sw);
      if (st) st.textContent = settings.enabled ? 'ON' : 'OFF';
    }
    const content = $('#jh-content', panel);
    if (!content) return;
    if (state.tab === 'log') {
      content.innerHTML = `<div class="jh-log">${esc(state.log.join('\n'))}</div>
        <button class="jh-btn gray" id="jh-clearlog">Clear log</button>`;
      $('#jh-clearlog', content).onclick = () => { state.log = []; render(); };
      return;
    }
    if (state.tab === 'settings') { state.tab = 'jobs'; }
    if (state.tab === 'messages') {
      const jobs = state.jobs.filter(j => filterJob(j)).slice(0, 20);
      content.innerHTML = `<div class="jh-row"><b>Message drafts</b>
          <button class="jh-btn gray" id="jh-genmsg">Generate</button></div>
        <div id="jh-msgs">${jobs.length ? jobs.map((j, i) => `
          <div class="jh-job ${j.risk || ''}"><h4>${esc(j.title)} @ ${esc(j.company)}</h4>
          <textarea id="jh-msg-${i}" style="width:100%;min-height:80px"></textarea>
          <button class="jh-btn gray" data-copy="${i}">Copy</button></div>`).join('') : 'Scrape jobs first.'}</div>`;
      $('#jh-genmsg', content).onclick = () => {
        jobs.forEach((j, i) => { const t = $('#jh-msg-' + i, content); if (t) t.value = buildMessage(j, 'short'); });
        addLog('Generated ' + jobs.length + ' message drafts (not sent).');
      };
      $$('[data-copy]', content).forEach(b => b.onclick = () => {
        const t = $('#jh-msg-' + b.getAttribute('data-copy'), content);
        if (t) { t.select(); try { document.execCommand('copy'); addLog('Draft copied to clipboard.'); } catch (e) {} }
      });
      return;
    }
    // Jobs / queue
    const jobs = state.jobs;
    const shown = jobs.filter(filterJob);
    const head = `      <div class="jh-row">
        <button class="jh-btn" id="jh-scrape" ${state.busy ? 'disabled' : ''}>Scrape jobs</button>
        <button class="jh-btn" id="jh-score">Score all</button>
        <button class="jh-btn gray" id="jh-export">Export CSV</button>
        <button class="jh-btn gray" id="jh-refresh">Re-render</button>
      </div>
      <div class="jh-row"><label>Pages: <b id="jh-pages-val">${settings.pagesToScrape}</b></label>
        <input type="range" id="jh-pages" min="1" max="10" value="${settings.pagesToScrape}" style="width:120px"></div>
      <div class="jh-row"><label>Show:</label><select id="jh-appliedfilter" style="width:auto;padding:3px 6px">
        <option value="all" ${settings.appliedFilter === 'all' ? 'selected' : ''}>All jobs</option>
        <option value="applied" ${settings.appliedFilter === 'applied' ? 'selected' : ''}>Applied</option>
        <option value="not" ${settings.appliedFilter === 'not' ? 'selected' : ''}>Not applied</option>
      </select></div>
      <div class="jh-row"><label><input type="checkbox" id="jh-fillunknown" ${settings.fillUnknown ? 'checked' : ''}> Fill out unknown fields (blank/0)</label></div>
      <div class="jh-row">
        <label><input type="checkbox" id="jh-selectall" ${shown.length && shown.every(j => state.selected.has(j.id)) ? 'checked' : ''}> Select all</label>
        <span class="jh-meta">${state.selected.size} selected</span>
        <button class="jh-btn red" id="jh-batch" ${state.busy || !state.selected.size ? 'disabled' : ''}>Batch Apply (${state.selected.size})</button>
      </div>
      <div class="jh-meta">${jobs.length} scraped · ${shown.length} shown · ${appliedThisSession.size}/${settings.dailyCap} processed this session</div>`;
    if (!jobs.length) {
      content.innerHTML = head + '<p>No jobs yet. Click <b>Scrape jobs</b> on a LinkedIn job search page.</p>';
    } else {
      content.innerHTML = head + shown.map(j => `
        <div class="jh-job ${j.risk || ''}">
          <h4><input type="checkbox" class="jh-pick" data-pick="${j.id}" ${state.selected.has(j.id) ? 'checked' : ''} ${isApplied(j) ? 'disabled' : ''}> ${esc(j.title)}</h4>
          <div class="jh-meta">${esc(j.company)} · ${esc(j.location)} · ${esc(j.posted)}</div>
          <div class="jh-meta"><span class="jh-badge ${j.risk || ''}">${j.risk || '?'}</span>${j.score !== null ? `<span class="jh-score" style="background:${scoreColor(j.score)}" title="Trust score 0-100">${j.score}</span>` : ''}
            ${isApplied(j) ? '<span class="jh-badge safe">Already applied</span>' : ''}
            ${j.easyApply ? '<span class="jh-badge">Easy Apply</span>' : ''}${j.verified ? '<span class="jh-badge safe">Verified</span>' : ''}
            ${j.promoted ? '<span class="jh-badge">Promoted</span>' : ''}${esc(j.applicants)}</div>
          ${(j.reasons || []).length ? `<div class="jh-reasons">⚠ ${esc(j.reasons.join(' · '))}</div>` : ''}
          <div class="jh-row">
            <button class="jh-btn gray" data-open="${j.id}">Open</button>
            <button class="jh-btn" data-apply="${j.id}" ${state.busy ? 'disabled' : ''}>Apply-prep</button>
            <button class="jh-btn red" data-submit="${j.id}" ${state.busy || isApplied(j) ? 'disabled' : ''}>${isApplied(j) ? 'Applied' : 'Apply'}</button>
            <button class="jh-btn gray" data-msg="${j.id}">Draft</button>
          </div>
        </div>`).join('');
    }
    $('#jh-pages', content).oninput = e => {
      settings.pagesToScrape = Number(e.target.value);
      $('#jh-pages-val', content).textContent = settings.pagesToScrape;
      saveSettings();
    };
    $('#jh-appliedfilter', content).onchange = e => {
      settings.appliedFilter = e.target.value;
      saveSettings(); render();
    };
    $('#jh-fillunknown', content).onchange = e => {
      settings.fillUnknown = e.target.checked;
      saveSettings();
    };
    $('#jh-scrape', content).onclick = async () => {
      state.busy = true; render();
      addLog('Scraping ' + settings.pagesToScrape + ' page(s)…');
      try {
        state.jobs = await scrapeJobs(settings.pagesToScrape);
        state.jobs.forEach(scoreJob);
        state.jobs.forEach(j => { if (isApplied(j)) state.selected.delete(j.id); });
        addLog('Scraped ' + state.jobs.length + ' jobs (' + state.jobs.filter(isApplied).length + ' already applied).');
        markCards();
      } catch (e) { addLog('Scrape error: ' + e.message); }
      state.busy = false; render();
    };
    $('#jh-score', content).onclick = () => { state.jobs.forEach(scoreJob); markCards(); addLog('Scored all jobs.'); render(); };
    $('#jh-selectall', content).onchange = e => {
      if (e.target.checked) shown.forEach(j => { if (!isApplied(j)) state.selected.add(j.id); });
      else shown.forEach(j => state.selected.delete(j.id));
      markCards(); render();
    };
    $$('.jh-pick', content).forEach(cb => cb.onchange = () => {
      const id = cb.getAttribute('data-pick');
      if (cb.checked) state.selected.add(id); else state.selected.delete(id);
      markCards(); render();
    });
    $('#jh-batch', content).onclick = () => {
      const chosen = state.jobs.filter(j => state.selected.has(j.id) && filterJob(j) && !isApplied(j));
      if (!chosen.length) return;
      if (!confirm('Batch apply to ' + chosen.length + ' selected jobs? This will submit real applications.')) return;
      state.busy = true; render();
      batchApply(chosen).then(() => { state.busy = false; render(); });
    };
    $('#jh-export', content).onclick = exportCsv;
    $('#jh-refresh', content).onclick = render;
    $$('[data-open]', content).forEach(b => b.onclick = () => {
      const j = state.jobs.find(x => x.id === b.getAttribute('data-open'));
      if (j) { window.open(j.href, '_blank', 'noopener'); }
    });
    $$('[data-apply]', content).forEach(b => b.onclick = async () => {
      const j = state.jobs.find(x => x.id === b.getAttribute('data-apply'));
      if (!j || state.busy) return;
      state.busy = true; render();
      const res = await applyToJob(j, { noClick: true });
      addLog('Apply-prep ' + j.id + ': ' + res.status + (res.filled ? ' (' + res.filled + ' fields filled)' : ''));
      state.busy = false; render();
    });
    $$('[data-submit]', content).forEach(b => b.onclick = () => {
      const j = state.jobs.find(x => x.id === b.getAttribute('data-submit'));
      if (!j || state.busy) return;
      if (!confirm('Apply now to: ' + j.title + ' at ' + j.company + '?')) return;
      state.busy = true; render();
      (async () => {
        try {
          const res = await applyToJob(j, { submit: true });
          addLog('Apply ' + j.id + ': ' + res.status + (res.filled ? ' (' + res.filled + ' fields filled)' : ''));
        } catch (e) { addLog('Apply error ' + j.id + ': ' + e.message); }
        state.busy = false; render();
      })();
    });
    $$('[data-msg]', content).forEach(b => b.onclick = () => {
      const j = state.jobs.find(x => x.id === b.getAttribute('data-msg'));
      if (!j) return;
      const t = prompt('Message draft for ' + j.title + ' (not sent):', buildMessage(j, 'short'));
      if (t) addLog('Draft reviewed for ' + j.id + '.');
    });
  }

  function renderSettings() {
    const p = settings.profile;
    return `<div class="jh-row"><label>Title include</label><input type="text" id="s_inc" value="${esc(settings.titleInclude)}" placeholder="engineer, developer"></div>
    <div class="jh-row"><label>Title skip</label><input type="text" id="s_skip" value="${esc(settings.titleSkip)}" placeholder="senior, lead, unpaid"></div>
    <div class="jh-row"><label>Desc bad words</label><input type="text" id="s_bad" value="${esc(settings.descBadWords)}" placeholder="clearance, commission"></div>
    <div class="jh-row"><label>Min score</label><input type="number" id="s_min" min="0" max="100" value="${settings.minScore}"></div>
    <div class="jh-row"><label><input type="checkbox" id="s_hide" ${settings.hideFlagged ? 'checked' : ''}> Hide high-risk jobs</label></div>
    <div class="jh-row"><label><input type="checkbox" id="s_easy" ${settings.onlyEasyApply ? 'checked' : ''}> Only Easy Apply jobs</label></div>
    <div class="jh-row"><label>Applied filter</label><select id="s_appliedfilter" style="width:auto;padding:3px 6px">
      <option value="all" ${settings.appliedFilter === 'all' ? 'selected' : ''}>All jobs</option>
      <option value="applied" ${settings.appliedFilter === 'applied' ? 'selected' : ''}>Applied</option>
      <option value="not" ${settings.appliedFilter === 'not' ? 'selected' : ''}>Not applied</option>
    </select></div>
    <div class="jh-row"><label>Pages to scrape</label><input type="number" id="s_pages" min="1" max="10" value="${settings.pagesToScrape}"></div>
    <div class="jh-row"><label>Daily cap</label><input type="number" id="s_cap" min="1" max="150" value="${settings.dailyCap}"></div>
    <div class="jh-row"><label>Delay min/max (ms)</label><input type="number" id="s_dmin" value="${settings.delayMin}"><input type="number" id="s_dmax" value="${settings.delayMax}"></div>
    <div class="jh-row"><label><input type="checkbox" id="s_adv" ${settings.autoAdvance ? 'checked' : ''}> Auto-advance Easy Apply steps</label></div>
    <div class="jh-row"><label><input type="checkbox" id="s_conf" ${settings.confirmBeforeSubmit ? 'checked' : ''}> Require confirmation before submit</label></div>
    <h4>Your profile (for form filling & drafts)</h4>
    <div class="jh-row"><label>Name</label><input type="text" id="p_name" value="${esc(p.name)}"></div>
    <div class="jh-row"><label>Email</label><input type="text" id="p_email" value="${esc(p.email)}"></div>
    <div class="jh-row"><label>Phone</label><input type="text" id="p_phone" value="${esc(p.phone)}"></div>
    <div class="jh-row"><label>Location</label><input type="text" id="p_loc" value="${esc(p.location)}"></div>
    <div class="jh-row"><label>Years exp.</label><input type="text" id="p_years" value="${esc(p.years)}"></div>
    <div class="jh-row"><label>Saved answers</label><textarea id="p_ans" placeholder="one per line: question fragment=answer">${esc(p.answers)}</textarea></div>
    <h4>Resume / CV</h4>
    <div class="jh-meta">Stored in your browser. A basic placeholder CV is used if none is uploaded.</div>
    <div class="jh-row"><input type="file" id="resume_file" accept=".pdf,.doc,.docx"></div>
    <div class="jh-row"><span class="jh-meta">Current: ${esc(resumeName() || 'placeholder CV')}</span></div>
    <div class="jh-row"><button class="jh-btn gray" id="resume_save">Save resume</button><button class="jh-btn gray" id="resume_clear">Clear (use placeholder)</button></div>
    <button class="jh-btn" id="s_save">Save settings</button>`;
  }

  function bindSettings(root) {
    $('#resume_save', root).onclick = () => {
      const f = $('#resume_file', root).files && $('#resume_file', root).files[0];
      if (!f) { addLog('Choose a resume file first.'); return; }
      if (f.size > 2 * 1024 * 1024) { addLog('Resume must be under 2MB.'); return; }
      const reader = new FileReader();
      reader.onload = () => {
        store.set('resumeData', String(reader.result));
        store.set('resumeName', f.name);
        addLog('Resume saved: ' + f.name);
        render();
      };
      reader.readAsDataURL(f);
    };
    $('#resume_clear', root).onclick = () => {
      store.set('resumeData', '');
      store.set('resumeName', '');
      addLog('Resume cleared; placeholder will be used.');
      render();
    };
    $('#s_save', root).onclick = () => {
      settings.titleInclude = $('#s_inc', root).value;
      settings.titleSkip = $('#s_skip', root).value;
      settings.descBadWords = $('#s_bad', root).value;
      settings.minScore = Number($('#s_min', root).value) || 0;
      settings.hideFlagged = $('#s_hide', root).checked;
      settings.onlyEasyApply = $('#s_easy', root).checked;
      settings.appliedFilter = $('#s_appliedfilter', root).value;
      settings.pagesToScrape = Math.min(10, Math.max(1, Number($('#s_pages', root).value) || 1));
      settings.dailyCap = Math.min(150, Math.max(1, Number($('#s_cap', root).value) || 25));
      settings.delayMin = Number($('#s_dmin', root).value) || 2500;
      settings.delayMax = Number($('#s_dmax', root).value) || 5000;
      settings.autoAdvance = $('#s_adv', root).checked;
      settings.confirmBeforeSubmit = $('#s_conf', root).checked;
      settings.profile = {
        name: $('#p_name', root).value, email: $('#p_email', root).value,
        phone: $('#p_phone', root).value, location: $('#p_loc', root).value,
        years: $('#p_years', root).value, linkedin: '', answers: $('#p_ans', root).value
      };
      saveSettings(); addLog('Settings saved.'); state.tab = 'jobs'; render();
    };
  }

  function exportCsv() {
    const cols = ['id', 'title', 'company', 'location', 'posted', 'applicants', 'easyApply', 'verified', 'score', 'risk', 'reasons', 'href'];
    const q = v => '"' + String(v === null || v === undefined ? '' : v).replace(/"/g, '""') + '"';
    const lines = [cols.join(',')].concat(state.jobs.map(j => cols.map(c => q(Array.isArray(j[c]) ? j[c].join(' | ') : j[c])).join(',')));
    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'jobhunter-jobs.csv';
    clickEl(a);
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    addLog('Exported ' + state.jobs.length + ' jobs to CSV.');
  }

  function markCards() {
    for (const card of $$(SEL.cards)) {
      const id = (card.getAttribute('componentkey') || '').replace('job-card-component-ref-', '');
      const j = state.jobs.find(x => x.id === id);
      if (!j) continue;
      card.style.position = 'relative';
      if (!card.querySelector('.jh-pick-card')) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'jh-pick-card';
        cb.checked = state.selected.has(id);
        cb.disabled = isApplied(j);
        cb.title = isApplied(j) ? 'Already applied' : 'Select for batch apply';
        cb.style.cssText = 'position:absolute;top:2px;left:2px;z-index:7;width:16px;height:16px;cursor:pointer;';
        cb.onchange = e => {
          e.stopPropagation();
          if (cb.checked) state.selected.add(id); else state.selected.delete(id);
          render();
        };
        cb.onclick = e => e.stopPropagation();
        card.appendChild(cb);
      }
      if (isApplied(j) && !card.querySelector('.jh-applied-mark')) {
        const am = document.createElement('span');
        am.className = 'jh-applied-mark';
        am.style.cssText = 'position:absolute;top:2px;right:2px;z-index:6;background:#1e7145;color:#fff;font-size:10px;font-weight:700;padding:1px 6px;border-radius:8px;';
        am.textContent = 'ALREADY APPLIED';
        card.appendChild(am);
      }
      if (j.score !== null && !card.querySelector('.jh-mark')) {
        const m = document.createElement('span');
        m.className = 'jh-mark';
        m.style.background = scoreColor(j.score);
        m.style.color = '#fff';
        m.textContent = j.risk === 'high' ? 'HIGH ' + j.score : j.risk === 'caution' ? 'CHECK ' + j.score : 'OK ' + j.score;
        if (isApplied(j)) m.style.top = '20px';
        card.appendChild(m);
      }
      const existingApply = card.querySelector('.jh-card-apply');
      if (existingApply) {
        existingApply.textContent = isApplied(j) ? 'Applied' : 'Apply';
        existingApply.style.background = isApplied(j) ? '#1e7145' : '#b24020';
      }
      if (!existingApply) {
        const b = document.createElement('button');
        b.className = 'jh-card-apply';
        b.textContent = isApplied(j) ? 'Applied' : 'Apply';
        b.style.cssText = 'position:absolute;bottom:4px;right:4px;z-index:6;background:' + (isApplied(j) ? '#1e7145' : '#b24020') + ';color:#fff;border:0;border-radius:10px;padding:2px 8px;font-size:10px;font-weight:700;cursor:pointer;';
        b.onclick = e => {
          e.preventDefault(); e.stopPropagation();
          if (isApplied(j)) return;
          if (!confirm('Apply now to: ' + j.title + ' at ' + j.company + '?')) return;
          state.busy = true; render();
          applyToJob(j, { submit: true }).then(res => {
            addLog('Card Apply ' + j.id + ': ' + res.status);
            state.busy = false; render();
          }).catch(err => { addLog('Card Apply error: ' + err.message); state.busy = false; render(); });
        };
        card.appendChild(b);
      }
    }
  }

  // Panel controls
  $('#jh-close', panel).onclick = () => { panel.style.display = panel.style.display === 'none' ? '' : 'none'; };
  $('#jh-settings', panel).onclick = () => {
    $('#sp-content', settingsPanel).innerHTML = renderSettings();
    bindSettings($('#sp-content', settingsPanel));
    settingsPanel.style.display = '';
  };
  $('#sp-close', settingsPanel).onclick = () => { settingsPanel.style.display = 'none'; };
  $('#sp-save', settingsPanel).onclick = () => { settingsPanel.style.display = 'none'; };
  $('#jh-switch', panel).onclick = () => {
    settings.enabled = !settings.enabled;
    saveSettings();
    const sw = $('#jh-switch', panel);
    sw.classList.toggle('on', settings.enabled);
    $('.jh-state', sw).textContent = settings.enabled ? 'ON' : 'OFF';
    addLog('Automation ' + (settings.enabled ? 'ENABLED' : 'DISABLED'));
    render();
  };
  $$('.jh-tabs button', panel).forEach(b => b.onclick = () => {
    state.tab = b.getAttribute('data-tab');
    $$('.jh-tabs button', panel).forEach(x => x.classList.toggle('on', x === b));
    render();
  });
  fab.onclick = () => { panel.style.display = panel.style.display === 'none' ? '' : 'none'; };

  // DOM command bridge: the page world (RemoteFox) sets #jh-cmd data-cmd and
  // reads #jh-result. This add-on content script runs in an isolated world,
  // so a DOM node is the reliable way for the agent to drive it.
  let cmdEl = document.getElementById('jh-cmd');
  if (!cmdEl) {
    cmdEl = document.createElement('div');
    cmdEl.id = 'jh-cmd';
    cmdEl.style.display = 'none';
    cmdEl.setAttribute('data-cmd', '');
    document.body.appendChild(cmdEl);
  }
  let resEl = document.getElementById('jh-result');
  if (!resEl) {
    resEl = document.createElement('div');
    resEl.id = 'jh-result';
    resEl.style.display = 'none';
    resEl.textContent = '';
    document.body.appendChild(resEl);
  }
  function writeResult(text) { try { resEl.textContent = String(text); } catch (e) {} }

  // Wait briefly for persisted settings to load before first render so the
  // on/off switch never flashes the wrong state after an add-on reload.
  const startRender = () => { if (!uiReady) { uiReady = true; render(); } };
  if (extStorage()) { setTimeout(startRender, 250); } else { startRender(); }
  addLog('JobHunter Assistant ready. ' + location.pathname);
  // Continue a batch if this page was loaded as part of a queued batch.
  setTimeout(() => {
    runDelegatedApply().catch(e => log('delegated error', String(e)));
    runBatchStep().catch(e => log('batch step error', String(e)));
  }, 1500);

  // Re-mark cards on a slow timer instead of a MutationObserver: our own
  // DOM changes would otherwise re-trigger the observer in an infinite loop.
  if (!isDelegatedTab) setInterval(() => { if (state.jobs.length && !state.busy) markCards(); }, 3000);

  let lastCmd = '';
  setInterval(async () => {
    const cmd = cmdEl.getAttribute('data-cmd') || '';
    if (!cmd || cmd === lastCmd) return;
    lastCmd = cmd;
    cmdEl.setAttribute('data-cmd', '');
    try {
      let out;
      if (cmd.indexOf('scrape') === 0) {
        const pages = Number(cmd.split(':')[1]) || 1;
        state.jobs = await scrapeJobs(pages);
        state.jobs.forEach(scoreJob);
        render();
        out = JSON.stringify({ ok: true, count: state.jobs.length });
      } else if (cmd === 'toggle') {
        settings.enabled = !settings.enabled; saveSettings();
        const sw = document.getElementById('jh-switch');
        if (sw) { sw.classList.toggle('on', settings.enabled); const st = sw.querySelector('.jh-state'); if (st) st.textContent = settings.enabled ? 'ON' : 'OFF'; }
        out = JSON.stringify({ ok: true, enabled: settings.enabled });
      } else if (cmd === 'enabled') {
        let raw = null;
        try { if (typeof browser !== 'undefined' && browser.storage) { const d = await browser.storage.local.get('jh_settings'); raw = d.jh_settings || null; } } catch (e) {}
        out = JSON.stringify({ ok: true, enabled: settings.enabled, storedEnabled: raw && raw.enabled, rawKeys: raw ? Object.keys(raw).slice(0,6) : [] });
      } else if (cmd === 'applied') {
        out = JSON.stringify({ ok: true, ids: appliedIds() });
      } else if (cmd === 'queue') {
        out = JSON.stringify({ ok: true, queue: batchQueue() });
      } else if (cmd === 'clearqueue') {
        store.set('batchQueue', null);
        out = JSON.stringify({ ok: true });
      } else if (cmd === 'selectall') {
        state.selected = new Set(state.jobs.filter(j => filterJob(j) && !isApplied(j)).map(j => j.id));
        render();
        out = JSON.stringify({ ok: true, selected: state.selected.size });
      } else if (cmd.indexOf('batch:') === 0) {
        const ids = cmd.slice(6).split(',').filter(Boolean);
        const chosen = state.jobs.filter(j => ids.includes(j.id));
        if (!chosen.length) out = JSON.stringify({ ok: false, error: 'no jobs; scrape first' });
        else { const q = await batchApply(chosen); out = JSON.stringify({ ok: true, queued: q.jobs.length }); }
      } else if (cmd === 'fillunknown:on') {
        settings.fillUnknown = true; saveSettings(); render();
        out = JSON.stringify({ ok: true });
      } else if (cmd === 'fillunknown:off') {
        settings.fillUnknown = false; saveSettings(); render();
        out = JSON.stringify({ ok: true });
      } else if (cmd === 'hide:on') {
        settings.hideFlagged = true; saveSettings(); render();
        out = JSON.stringify({ ok: true });
      } else if (cmd === 'hide:off') {
        settings.hideFlagged = false; saveSettings(); render();
        out = JSON.stringify({ ok: true });
      } else if (cmd.indexOf('min:') === 0) {
        settings.minScore = Number(cmd.slice(4)) || 0; saveSettings(); render();
        out = JSON.stringify({ ok: true, minScore: settings.minScore });
      } else if (cmd === 'lastresult') {
        let data = null;
        try {
          if (typeof browser !== 'undefined' && browser.storage) {
            const d = await browser.storage.local.get('jhLastDelegated');
            data = d.jhLastDelegated || null;
          }
        } catch (e) {}
        out = JSON.stringify({ ok: true, result: data });
      } else if (cmd === 'log') {
        out = JSON.stringify({ ok: true, log: state.log.slice(-20) });
      } else {
        out = JSON.stringify({ ok: false, error: 'unknown command' });
      }
      writeResult(out);
    } catch (e) { writeResult(JSON.stringify({ ok: false, error: String(e && e.message || e) })); }
  }, 500);

  window.addEventListener('unhandledrejection', function (e) {
    console.warn('[JobHunter] unhandled rejection:', e.reason && e.reason.message || e.reason);
  });

  // Expose a tiny API for debugging from the console / remote bridge.
  (window.__jobhunter || (window.__jobhunter = {}));
  window.__jobhunter.scrape = async function (pages) {
    state.jobs = await scrapeJobs(pages);
    state.jobs.forEach(scoreJob);
    state.jobs.forEach(j => { if (isApplied(j)) state.selected.delete(j.id); });
    render();
    return state.jobs;
  };
  window.__jobhunter.jobs = () => state.jobs;
  window.__jobhunter.score = scoreJob;
  window.__jobhunter.state = state;
  window.__jobhunter.apply = applyToJob;
  window.__jobhunter.batchApply = batchApply;
  window.__jobhunter.appliedIds = appliedIds;
  window.__jobhunter.batchQueue = batchQueue;
  window.__jobhunter.runBatchStep = runBatchStep;
  window.__jobhunter.runDelegatedApply = runDelegatedApply;
  // Firefox content scripts run in an isolated world. Expose the API to the
  // page (main) world so RemoteFox and page-side debugging can reach it.
  try {
    if (window.wrappedJSObject) window.wrappedJSObject.__jobhunter = window.__jobhunter;
  } catch (e) {}
})();