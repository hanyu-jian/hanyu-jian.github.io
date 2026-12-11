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
    { label: 'Balancing',          href: 'imbalance', match: ['imbalance', 'balancing-afrr-capacity'] }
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

  // /ops/… 运营页面：一级导航换成 TOKAJ（和主看板的标签分开）；以后有别的运营项目在这里加
  const inOps = /^\/ops(\/|$)/i.test(window.location.pathname);
  const OPS_NAV_ITEMS = [
    { label: 'TOKAJ', href: '/ops/overview' },
  ];
  const navItems = inOps ? OPS_NAV_ITEMS : NAV_ITEMS;

  function isActive(item) {
    if (inOps) return true;   // 目前运营区只有 TOKAJ 一项，永远高亮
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
 * URL state — mirrors every control on the page into the address bar and restores it on load.
 *
 *   price-intraday.html?idaYear=2025&idaFreq=daily&idaSel=ida1
 *
 * Handles <select>, <input> (text/date/number/range), single checkboxes, checkbox groups
 * (value = checked items, omitted when all are checked), radio groups and button groups
 * (.btn-group-*, value = the active button's data-* value or label). Key = element id (radio: name).
 * Controls that are filled in later (after data loads) are restored as soon as they exist.
 * Unknown/invalid values are ignored. Other query parameters are left untouched.
 */
(function () {
  'use strict';
  const NAV_IDS = /^nav/;
  const dataVal = b => { for (const a of b.attributes) if (a.name.startsWith('data-')) return a.value; return b.textContent.trim(); };
  const btnMatches = (b, v) => [...b.attributes].some(a => a.name.startsWith('data-') && a.value === v) || b.textContent.trim() === v;

  function controls() {
    const list = [], inGroup = new Set();
    /* checkbox groups */
    const groups = new Map();
    document.querySelectorAll('input[type=checkbox][value]').forEach(cb => {
      const c = cb.parentElement && cb.parentElement.closest('[id]');
      if (c && !NAV_IDS.test(c.id)) (groups.get(c) || groups.set(c, []).get(c)).push(cb);
    });
    groups.forEach((cbs, c) => {
      if (cbs.length < 2) return;
      cbs.forEach(cb => inGroup.add(cb));
      list.push({
        key: c.id,
        get: () => { const on = cbs.filter(x => x.checked); return on.length === cbs.length ? '' : on.map(x => x.value).join(','); },
        set: v => { const want = new Set(v.split(',')); if (!cbs.some(x => want.has(x.value))) return false;
          cbs.forEach(x => { if (x.checked !== want.has(x.value)) { x.checked = want.has(x.value); x.dispatchEvent(new Event('change', { bubbles: true })); } }); return true; }
      });
    });
    /* radio groups */
    const radios = {};
    document.querySelectorAll('input[type=radio][name]').forEach(r => (radios[r.name] = radios[r.name] || []).push(r));
    Object.entries(radios).forEach(([name, rs]) => {
      rs.forEach(r => inGroup.add(r));
      list.push({
        key: name,
        get: () => { const r = rs.find(x => x.checked); return r ? r.value : ''; },
        set: v => { const r = rs.find(x => x.value === v); if (!r) return false; if (!r.checked) r.click(); return true; }
      });
    });
    /* button groups */
    document.querySelectorAll('[id][class*="btn-group"]').forEach(g => {
      if (NAV_IDS.test(g.id)) return;
      const bs = () => [...g.querySelectorAll('button')];
      list.push({
        key: g.id,
        get: () => { const a = bs().find(b => b.classList.contains('active')); return a ? dataVal(a) : ''; },
        set: v => { const b = bs().find(x => btnMatches(x, v)); if (!b) return false; if (!b.classList.contains('active')) b.click(); return true; }
      });
    });
    /* selects and inputs */
    document.querySelectorAll('select[id], input[id]').forEach(el => {
      if (NAV_IDS.test(el.id) || inGroup.has(el)) return;
      const t = (el.type || '').toLowerCase();
      if (['button', 'submit', 'reset', 'file', 'hidden', 'password', 'radio'].includes(t)) return;
      if (t === 'checkbox') {
        list.push({ key: el.id, get: () => (el.checked ? '1' : '0'),
          set: v => { const on = v === '1'; if (el.checked !== on) { el.checked = on; el.dispatchEvent(new Event('change', { bubbles: true })); } return true; } });
        return;
      }
      list.push({
        key: el.id,
        get: () => (el.disabled ? '' : el.value),
        set: v => {
          if (el.disabled) return false;
          if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === v)) return false;
          if (el.value !== v) { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
          return true;
        }
      });
    });
    return list;
  }

  const want = new URLSearchParams(location.search);
  let restoring = true, seen = new Set(), timer = null;

  function writeUrl() {
    if (restoring) return;
    try {
      const p = new URLSearchParams(location.search);
      controls().forEach(c => { seen.add(c.key); const v = c.get(); if (v !== '' && v != null) p.set(c.key, v); else p.delete(c.key); });
      const q = p.toString();
      history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
    } catch (e) { /* the address bar is only a convenience */ }
  }
  const scheduleWrite = () => { clearTimeout(timer); timer = setTimeout(writeUrl, 150); };

  function start() {
    ['change', 'input', 'click'].forEach(ev => document.addEventListener(ev, () => setTimeout(scheduleWrite, 30), true));
    const requested = [...want.keys()];
    const attempts = {};
    let ticks = 0, quiet = 0;
    const finish = () => { restoring = false; clearInterval(iv); writeUrl(); };
    ['pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, e => { if (restoring && e.isTrusted) finish(); }, true));
    const iv = setInterval(() => {
      ticks++;
      const byKey = {}; controls().forEach(c => { byKey[c.key] = c; });
      let ok = true;
      requested.forEach(k => {
        const c = byKey[k]; if (!c) { ok = false; return; }
        if (c.get() === want.get(k)) return;
        if ((attempts[k] = (attempts[k] || 0) + 1) > 8) return;      // give up on this one
        if (!c.set(want.get(k))) ok = false;
      });
      quiet = ok ? quiet + 1 : 0;
      if (quiet >= 6 || ticks > 80 || !requested.length) finish();   // stable for ~1.5 s, or 20 s max
    }, 250);
    if (!requested.length) finish();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
