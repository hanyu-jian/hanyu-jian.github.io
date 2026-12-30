/**
 * nav.js — Shared navigation for European Electricity Dashboard
 * 
 * Usage: Add ONE line inside <head> of every page:
 *   <script src="nav.js"></script>
 *
 * The script auto-detects the current page and marks the active tab.
 * It also injects the Disclaimer modal (triggered from the header).
 *
 * To add a new nav item in future, edit NAV_ITEMS below — one place, all pages.
 * If a nav item has multiple sub-pages that should share its highlight,
 * add a `match` array listing all the href suffixes that should activate it.
 */


(function () {
  'use strict';

  /* ── 1. Nav definition ──────────────────────────────────────────────────
     Add / remove / reorder items here. href is the link target; match (optional)
     is the list of pathname suffixes that should mark this item active — use it
     when a nav item has multiple sub-pages (e.g. Generation → overview + by-type).
     If match is omitted, href itself is used for matching.
  ─────────────────────────────────────────────────────────────────────── */
  const NAV_ITEMS = [
    { label: 'Projects',           href: 'project' },
    { label: 'Price',              href: 'price-overview', match: ['price-overview','capture-price', 'price-spread','price-intraday'] },
    { label: 'Load',               href: 'load' },
    { label: 'Generation',         href: 'generation-overview', match: ['generation-overview', 'generation-type'] },
    { label: 'Installed Capacity', href: 'capacity' },
    { label: 'Balancing',          href: 'imbalance', match: ['imbalance', 'balancing-afrr-capacity', 'energy-activation'] }
  ];

  /* ── 2. Disclaimer text ─────────────────────────────────────────────── */
  const DISCLAIMER_HTML = `
    <p style="margin:0 0 10px 0;">By accessing this dashboard you acknowledge the following:</p>
    <ol style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:8px;">
      <li>All information on this site is based on public knowledge, from various sources.</li>
      <li>One with access to this information should still keep all the information on this
          site <strong>confidential</strong> and must not disclose, divulge or provide it to
          anyone except as permitted by Shanghai Electric Power; information here should be
          used only as permitted by Shanghai Electric Power.</li>
      <li>Most information here is based on TSO submissions to ENTSO-E. The lack of DSO-level
          and residential/industrial-side data may impact further analysis.</li>
      <li>Anyone shall make decisions on their own judgement. No liabilities or
          responsibilities shall be assumed by Shanghai Electric Power or the designer of
          this site.</li>
    </ol>`;

  /* ── 3. Shared styles injected once ─────────────────────────────────── */
  const CSS = `
    .nav-header{background:#2c3e50;color:#fff;padding:20px 30px 0}
    .nav-header-top{padding-bottom:16px;display:flex;align-items:center;gap:14px}
    .nav-header-top h1{font-size:24px;font-weight:500;letter-spacing:.2px}
    .nav-disclaimer-btn{
      display:inline-flex;align-items:center;gap:5px;
      padding:4px 11px;border:1px solid rgba(255,255,255,.35);border-radius:5px;
      font-size:11px;font-weight:600;color:rgba(255,255,255,.75);
      background:rgba(255,255,255,.08);cursor:pointer;white-space:nowrap;
      letter-spacing:.2px;transition:background .2s,color .2s;font-family:inherit;
    }
    .nav-disclaimer-btn:hover{background:rgba(255,255,255,.18);color:#fff}
    .main-nav{display:flex;gap:2px;margin-top:4px}
    .main-nav-link{
      display:inline-flex;align-items:center;gap:7px;
      padding:10px 24px;font-size:14px;font-weight:600;
      color:rgba(255,255,255,.65);text-decoration:none;
      border-radius:6px 6px 0 0;background:rgba(255,255,255,.06);
      border:1px solid transparent;border-bottom:none;
      letter-spacing:.2px;transition:background .2s,color .2s;
      white-space:nowrap;position:relative;top:1px;
    }
    .main-nav-link:hover{color:rgba(255,255,255,.95);background:rgba(255,255,255,.14)}
    .main-nav-link.active{color:#2c3e50;background:#f8f9fa;border-color:#e6e9ed;border-bottom-color:#f8f9fa}

    /* Disclaimer modal */
    .nav-modal-overlay{
      display:none;position:fixed;inset:0;background:rgba(0,0,0,.45);
      z-index:10000;align-items:center;justify-content:center;
    }
    .nav-modal-overlay.open{display:flex}
    .nav-modal{
      background:#fff;border-radius:10px;max-width:560px;width:calc(100% - 40px);
      box-shadow:0 8px 32px rgba(0,0,0,.25);overflow:hidden;
    }
    .nav-modal-head{
      background:#2c3e50;color:#fff;padding:16px 20px;
      display:flex;align-items:center;justify-content:space-between;
    }
    .nav-modal-head h2{font-size:15px;font-weight:600;margin:0}
    .nav-modal-close{
      background:none;border:none;color:rgba(255,255,255,.7);font-size:20px;
      cursor:pointer;line-height:1;padding:0 2px;transition:color .2s;font-family:inherit;
    }
    .nav-modal-close:hover{color:#fff}
    .nav-modal-body{
      padding:20px;font-size:13px;line-height:1.65;color:#2c3e50;
    }
    .nav-modal-footer{
      padding:12px 20px;border-top:1px solid #e6e9ed;
      display:flex;justify-content:flex-end;background:#fafbfc;
    }
    .nav-modal-ok{
      padding:8px 22px;background:#2c3e50;color:#fff;border:none;
      border-radius:6px;font-size:13px;font-weight:600;cursor:pointer;
      transition:background .2s;font-family:inherit;
    }
    .nav-modal-ok:hover{background:#1a252f}
    @media(max-width:900px){
      .nav-header{padding:14px 14px 0}
      .nav-header-top h1{font-size:18px}
      .main-nav-link{padding:8px 14px;font-size:13px}
    }`;

  /* ── 4. Detect active page ──────────────────────────────────────────── */
  // 取地址最后一段并去掉 .html，/html/load、/html/load.html、/html/load/ 都得到 "load"
  const pageName = p => (String(p).split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop() || '').replace(/\.html$/, '');
  const currentPage = pageName(window.location.pathname);

  // /ops/… 运营页面：一级导航换成运营项目 TOKAJ / VICTOR（和主看板的标签分开）；以后有别的运营项目在这里加
  const inOps = /^\/ops(\/|$)/i.test(window.location.pathname);
  const OPS_NAV_ITEMS = [
    { label: 'TOKAJ', href: '/ops/overview' },
    { label: 'VICTOR', href: '/ops/victor' },
  ];
  const navItems = inOps ? OPS_NAV_ITEMS : NAV_ITEMS;

  function isActive(item) {
    if (inOps) return currentPage.startsWith('victor') === (item.label === 'VICTOR');   // TOKAJ 有多个子页面，除 victor 外都算它
    return (item.match || [item.href]).some(h => pageName(h) === currentPage);
  }

  /* Sub-nav (页面里的二级标签)：按当前页面自动高亮，不再依赖每页手写 active */
  function markSubNav() {
    const links = document.querySelectorAll('.sub-nav-link');
    if (!links.length) return;
    let hit = false;
    links.forEach(a => {
      const on = pageName(a.getAttribute('href')) === currentPage;
      a.classList.toggle('active', on);
      hit = hit || on;
    });
  }

  /* ── 5. Build nav HTML ─────────────────────────────────────────────── */
  function buildNavHTML(titleText) {
    const links = navItems.map(item => {
      const active = isActive(item) ? ' active' : '';
      return `<a href="${item.href.startsWith('/') ? item.href : '/' + item.href}" class="main-nav-link${active}">${item.label}</a>`;
    }).join('\n          ');

    return `
      <div class="nav-header" id="navHeader">
        <div class="nav-header-top">
          <h1><a href="/project" title="Back to Dashboard" style="color:inherit;text-decoration:none;">${titleText}</a></h1>
          <button class="nav-disclaimer-btn" id="navDisclaimerBtn">
            &#9432; Disclaimer
          </button>
        </div>
        <div class="main-nav">
          ${links}
        </div>
      </div>`;
  }

  /* ── 6. Build modal HTML ───────────────────────────────────────────── */
  function buildModalHTML() {
    return `
      <div class="nav-modal-overlay" id="navModalOverlay">
        <div class="nav-modal" role="dialog" aria-modal="true" aria-labelledby="navModalTitle">
          <div class="nav-modal-head">
            <h2 id="navModalTitle">Disclaimer</h2>
            <button class="nav-modal-close" id="navModalClose" aria-label="Close">&#x2715;</button>
          </div>
          <div class="nav-modal-body">${DISCLAIMER_HTML}</div>
          <div class="nav-modal-footer">
            <button class="nav-modal-ok" id="navModalOk">I understand</button>
          </div>
        </div>
      </div>`;
  }

  /* ── 7. Inject everything ─────────────────────────────────────────── */
  function inject() {
    /* Style */
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    /* Find or create a mount point.
       Convention: pages should have <div id="navMount"></div> as the very first
       child of .container, or we prepend to .container automatically. */
    const container = document.querySelector('.container');
    if (!container) return; // page not ready yet — see DOMContentLoaded below

    const titleEl = document.querySelector('.header-top h1');
    const titleText = titleEl ? titleEl.textContent.trim() : 'European Electricity Dashboard';

    /* Remove existing static header if present (for pages already having one) */
    const existingHeader = container.querySelector('.header');
    if (existingHeader) existingHeader.remove();

    /* Inject nav at top of container */
    const navDiv = document.createElement('div');
    navDiv.innerHTML = buildNavHTML(titleText);
    container.insertAdjacentElement('afterbegin', navDiv.firstElementChild);

    /* Inject modal at end of body */
    const modalDiv = document.createElement('div');
    modalDiv.innerHTML = buildModalHTML();
    document.body.appendChild(modalDiv.firstElementChild);

    markSubNav();

    /* Wire up modal */
    const overlay = document.getElementById('navModalOverlay');
    document.getElementById('navDisclaimerBtn').addEventListener('click', () => {
      overlay.classList.add('open');
    });
    document.getElementById('navModalClose').addEventListener('click', () => {
      overlay.classList.remove('open');
    });
    document.getElementById('navModalOk').addEventListener('click', () => {
      overlay.classList.remove('open');
    });
    overlay.addEventListener('click', e => {
      if (e.target === overlay) overlay.classList.remove('open');
    });
  }

  /* Run after DOM is ready */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', inject);
  } else {
    inject();
  }

})();

/**
 * URL state — the selection on each page is mirrored into the address bar (history.replaceState: no extra
 * history entries) and restored from it when the page opens. Same behaviour as the ops pages:
 *   - short, readable parameter names (below, one table for all pages)
 *   - a value equal to the page's own default is left out of the URL
 *   - a missing / invalid parameter is ignored and the default is used
 *   - other query parameters are left untouched
 *
 *   price-intraday.html?year=2025&freq=daily&thr=1
 *
 * Table: PAGE -> { parameter: control }. A control is an element id, a radio-group name, or an id of a
 * button group / checkbox group (value = the checked items, left out when all are checked).
 * Controls that are filled in after data loads are restored as soon as they exist.
 * To add a parameter, add one line here.
 */
(function () {
  'use strict';
  const PAGE_PARAMS = {
    'price-overview':   { year: 'yearSelect', freq: 'freqGroupOverview', month: 'monthSelect', countries: 'countryCheckboxes', yoy: 'yoyCountrySelect',
                          d1a: 'diff1A', d1b: 'diff1B', d2a: 'diff2A', d2b: 'diff2B', d3a: 'diff3A', d3b: 'diff3B' },
    'capture-price':    { mode: 'modeGroup', freq: 'freqGroup1', year: 'yearSelect', mapfreq: 'mapFreqGroup', mapyear: 'mapYear', quarter: 'mapQuarter',
                          month: 'mapMonth', negthr: 'negThreshGroup', from: 'tableRangeStart', to: 'tableRangeEnd', thr: 'tableThreshGroup' },
    'price-spread':     { peak: 'nPeak', valley: 'nValley', tab: 'tab-bar' },
    'price-intraday':   { year: 'idaYear', freq: 'idaFreq', thr: 'idaSel', uyear: 'selYear', ufrom: 'startMonth', uto: 'endMonth' },
    'load':             { country: 'maCountryRadio', weekday: 'showWeekday', weekend: 'showWeekend', hfrom: 'maStartHour', hto: 'maEndHour',
                          month: 'monthSelect', year: 'yearSelect' },
    'generation-overview': { from: 'monthFrom', to: 'monthTo', year: 'annualYear', countries: 'countryCheckboxes' },
    'generation-type':  { country: 'countrySelect', type: 'typeSelect', from: 'startMonth', to: 'endMonth' },
    'capacity':         { year: 'mapYearSel', from: 'startSel', to: 'endSel' },
    'imbalance':        { countries: 'countryCheckboxes', freq: 'freqGroup1', weekday: 'cbWeekday', weekend: 'cbWeekend', hfrom: 'hourStart', hto: 'hourEnd',
                          compare: 'compareCountrySelect', a85min: 'a85PriceMin', a85max: 'a85PriceMax', boxmin: 'boxplotPriceMin', boxmax: 'boxplotPriceMax' },
    'balancing-afrr-capacity': { country: 'afrrCountry', year: 'afrrYear', dir: 'afrrDir', freq: 'afrrFreq', thr: 'afrrSel', hmdir: 'hmDir', hmprod: 'hmProd', hmfreq: 'hmFreq', hmyear: 'hmYear' },
    'energy-activation': { country: 'enCountry', year: 'enYear', dir: 'enDir', freq: 'enFreq', prod: 'enProd', hmdir: 'hmDir', hmprod: 'hmProd', hmfreq: 'hmFreq', hmyear: 'hmYear' }
  };
  const page = location.pathname.split('/').pop().replace(/\.html$/, '');
  const MAP = PAGE_PARAMS[page];
  if (!MAP) return;

  const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const dataVals = b => [...b.attributes].filter(a => a.name.startsWith('data-')).map(a => a.value).concat(b.textContent.trim());
  const btnVal = b => { for (const a of b.attributes) if (a.name.startsWith('data-')) return a.value; return b.textContent.trim().toLowerCase(); };

  /* find the control behind a table entry (looked up fresh each time: many are built after data loads) */
  function find(key) {
    const el = document.getElementById(key) || (key === 'tab-bar' ? document.querySelector('.tab-bar') : null);
    if (el) {
      const tag = el.tagName;
      if (tag === 'SELECT' || tag === 'INPUT') {
        if (el.type === 'checkbox') return { get: () => (el.checked ? '1' : '0'),
          set: v => { const on = v === '1'; if (el.checked !== on) { el.checked = on; el.dispatchEvent(new Event('change', { bubbles: true })); } return true; } };
        return { get: () => (el.disabled ? '' : el.value),
          set: v => {
            if (el.disabled || (tag === 'SELECT' && ![...el.options].some(o => o.value === v))) return false;
            if (el.value !== v) { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
            return true;
          } };
      }
      const cbs = [...el.querySelectorAll('input[type=checkbox][value]')];
      if (cbs.length > 1) return {
        get: () => { const on = cbs.filter(x => x.checked); return on.length === cbs.length ? '' : on.map(x => x.value).join(','); },
        set: v => { const w = new Set(v.split(',')); if (!cbs.some(x => w.has(x.value))) return false;
          cbs.forEach(x => { if (x.checked !== w.has(x.value)) { x.checked = w.has(x.value); x.dispatchEvent(new Event('change', { bubbles: true })); } }); return true; } };
      const bs = [...el.querySelectorAll('button')];
      if (bs.length) return {
        get: () => { const a = bs.find(b => b.classList.contains('active')); return a ? btnVal(a) : ''; },
        set: v => { const b = bs.find(x => dataVals(x).some(d => eq(d, v))); if (!b) return false; if (!b.classList.contains('active')) b.click(); return true; } };
      return null;
    }
    const rs = [...document.querySelectorAll('input[type=radio]')].filter(r => r.name === key);   // radio group by name
    if (rs.length) return {
      get: () => { const r = rs.find(x => x.checked); return r ? r.value : ''; },
      set: v => { const r = rs.find(x => x.value === v); if (!r) return false; if (!r.checked) r.click(); return true; } };
    return null;
  }

  const Q = new URLSearchParams(location.search);
  const defaults = {};                 // first value each control showed on its own = the page default
  let restoring = true, timer = null;

  function snapshotDefaults() {
    Object.entries(MAP).forEach(([p, k]) => { if (p in defaults) return; const c = find(k); const v = c && c.get(); if (v) defaults[p] = v; });
  }
  function writeUrl() {
    if (restoring) return;
    try {
      const q = new URLSearchParams(location.search);
      Object.entries(MAP).forEach(([p, k]) => {
        const c = find(k); if (!c) return;
        const v = c.get();
        if (v === '' || v == null || (p in defaults && eq(v, defaults[p]))) q.delete(p); else q.set(p, v);
      });
      const s = q.toString();
      history.replaceState(null, '', location.pathname + (s ? '?' + s : '') + location.hash);
    } catch (e) { /* the address bar is only a convenience */ }
  }
  const scheduleWrite = () => { clearTimeout(timer); timer = setTimeout(writeUrl, 150); };

  function start() {
    ['change', 'input', 'click'].forEach(ev => document.addEventListener(ev, () => { if (!restoring) setTimeout(scheduleWrite, 30); }, true));
    const requested = Object.keys(MAP).filter(p => Q.has(p));
    const tries = {};
    let ticks = 0;
    const finish = () => { snapshotDefaults(); restoring = false; clearInterval(iv); writeUrl(); };
    // Nothing is written to the URL until the person touches the page (or 20 s pass): until then the controls
    // are still being filled in by the page itself, and that is when each one's default is recorded.
    ['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, e => { if (restoring && e.isTrusted) finish(); }, true));
    const iv = setInterval(() => {
      snapshotDefaults();   // before anything is applied: a control fills itself with the page default first
      requested.forEach(p => {
        const c = find(MAP[p]); if (!c) return;
        const want = Q.get(p);
        if (eq(c.get(), want)) return;
        if ((tries[p] = (tries[p] || 0) + 1) > 60) return;            // invalid value: give up, keep the default
        c.set(want);
      });
      if (++ticks > 80) finish();
    }, 250);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
