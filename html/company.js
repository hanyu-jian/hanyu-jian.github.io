/* Overview 页的 “Company info” 按钮：点开弹窗显示项目公司信息。用法：<button id="coBtn" data-project="tokaj|victor">。
   数据来自 /ops/api/company（私有 vcom 仓库），本文件里没有任何公司信息。 */
(() => {
  const btn = document.getElementById("coBtn");
  if (!btn) return;
  const css = document.createElement("style");
  css.textContent = `
.co-btn{height:30px;padding:0 12px;border:1px solid #ccc;border-radius:6px;background:#fff;color:#555;font:500 13px inherit;font-family:inherit;cursor:pointer}
.co-btn:hover{background:#f0f2f5;color:#2c3e50}
.co-back{position:fixed;inset:0;background:rgba(20,30,40,.45);display:flex;align-items:center;justify-content:center;padding:16px;z-index:100000}
.co-box{background:#fff;border-radius:12px;width:max-content;max-width:100%;min-width:min(520px,100%);max-height:92vh;display:flex;flex-direction:column;box-shadow:0 12px 40px rgba(0,0,0,.25)}
.co-head{display:flex;justify-content:space-between;align-items:center;gap:24px;padding:14px 20px;border-bottom:1px solid #e6e9ed}
.co-head h3{font-size:18px;font-weight:500;color:#2c3e50}
.co-close{border:none;background:none;font-size:18px;color:#888;cursor:pointer;padding:4px 8px}
.co-body{overflow:auto;padding:14px 20px 20px;font-size:13px}
.co-body th,.co-body td{text-align:left;vertical-align:top;white-space:normal;min-width:140px}
.co-body td:first-child{font-weight:600;color:#4a5560}`;
  document.head.appendChild(css);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let back = null;
  const close = () => { if (back) { back.remove(); back = null; btn.focus(); } };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });

  btn.addEventListener("click", async () => {
    close();
    const mine = (back = document.createElement("div"));
    mine.className = "co-back";
    mine.innerHTML = `<div class="co-box" role="dialog" aria-modal="true" aria-label="Project companies"><div class="co-head"><h3>Project companies</h3><button class="co-close" aria-label="Close">&#x2715;</button></div><div class="co-body">Loading…</div></div>`;
    mine.addEventListener("click", (e) => { if (e.target === mine || e.target.closest(".co-close")) close(); });
    document.body.appendChild(mine);
    mine.querySelector(".co-close").focus();
    const body = mine.querySelector(".co-body");
    try {
      const r = await fetch("/ops/api/company?project=" + encodeURIComponent(btn.dataset.project), { credentials: "same-origin" });
      if (r.status === 401) { location.href = "/ops/login?next=" + encodeURIComponent(location.pathname + location.search); return; }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || r.status);
      // 一行一个字段（至少一家公司有值才显示），一列一家公司
      const rows = j.fields.slice(1).filter((f) => j.companies.some((c) => c[f]));
      body.innerHTML = `<table><tr><th></th>${j.companies.map((c) => `<th>${esc(c[j.fields[0]] || "")}</th>`).join("")}</tr>`
        + rows.map((f) => `<tr><td>${esc(f)}</td>${j.companies.map((c) => `<td>${esc(c[f] || "–")}</td>`).join("")}</tr>`).join("") + "</table>";
    } catch (e) {
      body.textContent = "Failed to load: " + e.message;
    }
  });
})();
