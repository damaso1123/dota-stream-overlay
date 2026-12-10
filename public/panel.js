/* panel.js - the control panel. Plain DOM + fetch; every button is one POST to the server. */
(() => {
  // Closing this window stops the whole app (when the switch below is on). The page tells the app as it goes away; a refresh reopens at once.
  fetch('/api/ui/open', { method: 'POST' }).catch(() => {});
  addEventListener('pagehide', (e) => { if (!e.persisted) navigator.sendBeacon('/api/ui/closing'); });
  const { WIDGETS, MODES, esc, rankName, screenOf, designSize } = window.DO;
  const $ = (s) => document.querySelector(s);
  const post = (u, b) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b || {}) }).then((r) => r.json());
  const getJson = (u) => fetch(u).then((r) => r.json());
  let tab = 'portrait';
  let status = {};
  const screenUi = ScreenUI.mount($('#screenUi'), { layout: tab, getStatus: () => status, onChange: () => poll() });

  // ---------- copy helpers ----------
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-copy],[data-copy-el]');
    if (t) { const txt = t.dataset.copy || $('#' + t.dataset.copyEl).textContent; navigator.clipboard.writeText(txt); const o = t.textContent; t.textContent = 'copied'; setTimeout(() => (t.textContent = o), 1200); }
    const a = e.target.closest('[data-alert]'); if (a) post('/api/alert', JSON.parse(a.dataset.alert));
    const m = e.target.closest('[data-mmr]'); if (m) post('/api/mmr', { delta: Number(m.dataset.mmr) }).then(poll);
  });

  // numbers instead of the name "localhost": TikTok LIVE Studio refuses "localhost" links ("Enter correct URL"), OBS takes both
  const base = location.origin.replace('//localhost:', '//127.0.0.1:');
  $('#urlL').textContent = base + '/overlay/landscape';
  $('#urlP').textContent = base + '/overlay/portrait';

  // ---------- step 1: GSI ----------
  $('#btnInstall').onclick = async () => {
    const r = await post('/api/install-gsi', {});
    const n = $('#installMsg'); n.hidden = false; n.className = 'note' + (r.ok ? '' : ' bad');
    n.innerHTML = r.ok ? `Config written to <code>${esc(r.file)}</code><br>Now add the launch option and restart Dota.` : `${esc(r.error)}<br>Use the manual download instead.`;
  };

  // ---------- step 2: account ----------
  $('#btnConnect').onclick = async () => {
    const id = $('#accId').value.trim(); if (!id) return;
    $('#btnConnect').textContent = 'Connecting...';
    const r = await post('/api/connect', { id });
    $('#btnConnect').textContent = 'Connect';
    if (!r.ok && r.error) { const e = $('#accErr'); e.hidden = false; e.textContent = r.error; }
    poll();
  };
  $('#btnRefresh').onclick = async () => { await post('/api/refresh'); poll(); };
  $('#btnDisc').onclick = async () => { await post('/api/disconnect'); poll(); };
  $('#btnKey').onclick = async () => { await post('/api/settings', { opendotaKey: $('#odKey').value.trim() }); $('#odKey').value = ''; };

  // ---------- step 4: MMR / session ----------
  $('#btnMmrSet').onclick = () => { const v = Number($('#mmrVal').value); if (v) post('/api/mmr', { set: v }).then(poll); };
  $('#mmrAuto').onchange = () => post('/api/settings', { mmr: { auto: $('#mmrAuto').checked } });
  $('#mmrStep').onchange = () => post('/api/settings', { mmr: { perMatch: Number($('#mmrStep').value) || 25 } });
  $('#btnReset').onclick = () => confirm('Reset session wins/losses?') && post('/api/session/reset').then(poll);

  // ---------- look ----------
  const sendTheme = () => post('/api/settings', { theme: { accent: $('#colA').value, accent2: $('#colB').value, opacity: Number($('#opacity').value) } });
  ['#colA', '#colB', '#opacity'].forEach((s) => ($(s).oninput = sendTheme));

  // ---------- layout editor ----------
  function sizePreview() {
    const box = $('#previewBox'), f = $('#preview'), sc = screenOf(status.screen, tab), S = designSize(sc.w, sc.h);
    const maxW = box.parentElement.clientWidth - 4, maxH = tab === 'portrait' ? 760 : 560;
    if (maxW < 60) return; // the Layout section is hidden right now; it is sized again when you open it
    const k = Math.min(maxW / S.w, maxH / S.h);
    box.style.width = S.w * k + 'px'; box.style.height = S.h * k + 'px';
    f.style.width = S.w + 'px'; f.style.height = S.h + 'px'; f.style.transform = `scale(${k})`;
  }
  function loadPreview() { screenUi.setLayout(tab); $('#scrName').textContent = '(' + tab + ')'; $('#preview').src = `/overlay/${tab}?edit=1`; sizePreview(); $('#tabName').textContent = '(' + tab + ')'; drawWidgets(); }
  document.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => {
    tab = b.dataset.tab; document.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('on', x === b)); loadPreview();
  }));
  addEventListener('resize', sizePreview);
  $('#chkCal').onchange = () => post('/api/settings', { calibrate: $('#chkCal').checked });
  $('#btnLayoutReset').onclick = () => confirm(`Reset the ${tab} layout to defaults?`) && post('/api/layout/reset', { layout: tab }).then(poll);

  function drawWidgets() {
    const cfg = (status.widgets || {})[tab] || {};
    $('#widgetList').innerHTML = WIDGETS.map((w) => {
      const c = cfg[w.id] || {};
      const on = c.on != null ? c.on : w.on[tab];
      const mode = c.mode || w.mode;
      const sel = w.blocker ? `<span class="muted small">auto</span>` : `<select data-w="${w.id}" data-k="mode">${MODES.map((m) => `<option ${m === mode ? 'selected' : ''}>${m}</option>`).join('')}</select>`;
      return `<div class="wrow"><input type="checkbox" data-w="${w.id}" data-k="on" ${on ? 'checked' : ''}><b>${esc(w.label)}</b><span class="h">${esc(w.hint)}</span>${sel}</div>`;
    }).join('');
  }
  $('#widgetList').onchange = (e) => {
    const t = e.target, id = t.dataset.w; if (!id) return;
    const val = t.dataset.k === 'on' ? t.checked : t.value;
    post('/api/settings', { widgets: { [tab]: { [id]: { [t.dataset.k]: val } } } }).then(poll);
  };

  // ---------- raw inspector ----------
  $('#btnRaw').onclick = async () => {
    const r = await getJson('/api/raw'); const p = $('#raw'); p.hidden = false;
    const s = JSON.stringify(r, null, 2); p.textContent = s.length > 2 ? s.slice(0, 14000) : 'Nothing received yet - start a match.';
  };

  // ---------- status polling ----------
  let lastScr = '';
  const focused = (el) => document.activeElement === el;
  async function poll() {
    status = await getJson('/api/status');
    const st = await getJson('/api/state');
    $('#demoTag').hidden = !status.demo;

    const g = $('#stGame');
    if (status.gsiConnected) { g.className = 'pill ok'; g.textContent = `Game: ${status.mode === 'playing' ? 'in match (' + status.phase + ')' : 'connected'}`; }
    else { g.className = 'pill'; g.textContent = 'Game: waiting for Dota'; }

    const a = st.account, acc = $('#stAcc');
    acc.className = 'pill' + (a ? ' ok' : ''); acc.textContent = a ? 'Account: ' + a.profile.name : 'Account: not connected';

    const card = $('#accCard');
    card.hidden = !a;
    if (a) card.innerHTML = `${a.profile.avatar ? `<img src="${esc(a.profile.avatar)}" alt="">` : `<div class="av">${esc((a.profile.name[0] || '?').toUpperCase())}</div>`}
      <div><b>${esc(a.profile.name)}</b><div class="muted small">${esc(rankName(a.profile.rankTier, a.profile.leaderboard))} · ${a.wl ? `${a.wl.win}W ${a.wl.lose}L` : 'W/L hidden'} · ID ${esc(a.accountId)}</div></div>`;
    const err = $('#accErr'); err.hidden = !status.accountError; err.textContent = status.accountError || '';

    const hint = $('#gsiHint');
    hint.hidden = !(status.gsiAccountId && !status.accountId);
    if (!hint.hidden) hint.innerHTML = `Dota says you are account <b>${esc(status.gsiAccountId)}</b>. <button class="mini" id="useGsi">Use it</button>`;

    if (!focused($('#mmrVal')) && status.mmr.current != null) $('#mmrVal').value = status.mmr.current;
    $('#mmrAuto').checked = status.mmr.auto;
    if (!focused($('#mmrStep'))) $('#mmrStep').value = status.mmr.perMatch;
    if (status.theme) { $('#colA').value = status.theme.accent; $('#colB').value = status.theme.accent2; $('#opacity').value = status.theme.opacity; }
    $('#chkCal').checked = !!status.calibrate;
    for (const [id, key] of [['btnQuitClose', 'quitOnClose'], ['btnAutoUpd', 'autoUpdate']]) { const b = $('#' + id); b.textContent = status[key] ? 'On' : 'Off'; b.classList.toggle('primary', !!status[key]); }
    $('#stVer').textContent = 'v' + status.version; $('#verNow').textContent = status.version;
    $('#updSrc').textContent = status.updateUrl || 'not configured';
    showUpdate(status.update);
    screenUi.refresh(tab);
    const sig = JSON.stringify(status.screen && status.screen[tab]) ; if (sig !== lastScr) { lastScr = sig; sizePreview(); }
    if (!document.activeElement || !document.activeElement.matches('#widgetList *')) drawWidgets();
  }
  document.addEventListener('click', (e) => { if (e.target.id === 'useGsi') { $('#accId').value = status.gsiAccountId; $('#btnConnect').click(); } });

  // ---------- updates ----------
  function showUpdate(u) {
    const bar = $('#updBar'), btn = $('#btnUpdApply'), msg = $('#updMsg');
    if (u && u.available) { bar.hidden = false; bar.innerHTML = `New version <b>${esc(u.latest)}</b> is ready. ${esc(u.notes || '')} <button class="mini primary" id="barUpd">Update now</button>`; btn.hidden = false; msg.textContent = `Version ${u.latest} is available. ${u.notes || ''}`; }
    else { bar.hidden = true; btn.hidden = true; msg.textContent = !u ? '' : u.error ? 'Could not check: ' + u.error : !u.configured ? 'No update address set yet.' : 'You are up to date.'; }
  }
  async function applyUpdate() {
    const b = $('#btnUpdApply'); b.textContent = 'Updating...';
    const r = await post('/api/update/apply');
    if (!r.ok) { alert('Update failed: ' + r.error); b.textContent = 'Update now'; return; }
    document.body.innerHTML = '<p style="padding:40px;font:18px sans-serif;color:#eee">Updated to ' + r.version + '. Restarting... this page reloads by itself.</p>';
    const t = setInterval(() => fetch('/api/version').then((x) => x.ok && (clearInterval(t), location.reload())).catch(() => {}), 1500);
  }
  $('#btnUpdApply').onclick = applyUpdate;
  document.addEventListener('click', (e) => { if (e.target.id === 'barUpd') applyUpdate(); });
  $('#btnQuitClose').onclick = () => post('/api/settings', { quitOnClose: !(status.quitOnClose) }).then(poll);
  $('#btnAutoUpd').onclick = () => post('/api/settings', { autoUpdate: !(status.autoUpdate) }).then(poll);
  $('#btnQuit').onclick = async () => {
    if (!confirm('Stop the overlay? Your stream overlay and the Dota connection will stop until you open the exe again.')) return;
    try { await post('/api/quit'); } catch (e) { /* the app may already be gone */ }
    document.body.innerHTML = '<div style="display:grid;place-items:center;height:100vh;font:600 20px system-ui;color:#cfd6e6;text-align:center">The overlay has stopped.<br><span style="font-weight:400;font-size:14px;opacity:.7">You can close this window. Double-click the exe to start it again.</span></div>';
  };
  $('#btnUpdCheck').onclick = async () => { $('#updMsg').textContent = 'Checking...'; showUpdate(await getJson('/api/update/check')); };
  $('#btnWizard').onclick = () => (location.href = '/setup');

  // ---------- sections (one at a time, slide between them) ----------
  const secs = [...document.querySelectorAll('.sec')], navs = [...document.querySelectorAll('.navb')];
  let cur = null;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  function showSec(id) {
    const idx = secs.findIndex((s) => s.dataset.sec === id); if (idx < 0) return;
    const prev = cur == null ? -1 : secs.findIndex((s) => s.dataset.sec === cur);
    secs.forEach((s, n) => { if (n === idx) { s.hidden = false; s.classList.remove('in-r', 'in-l'); void s.offsetWidth; if (!reduced && prev !== idx) s.classList.add(prev < 0 || idx > prev ? 'in-r' : 'in-l'); } else s.hidden = true; });
    navs.forEach((b) => b.classList.toggle('on', b.dataset.sec === id));
    cur = id; history.replaceState(null, '', '#' + id);
    if (id === 'layout') { sizePreview(); drawWidgets(); }
  }
  navs.forEach((b) => (b.onclick = () => showSec(b.dataset.sec)));
  window.addEventListener('resize', () => { if (cur === 'layout') sizePreview(); });

  loadPreview();
  showSec(secs.some((s) => s.dataset.sec === location.hash.slice(1)) ? location.hash.slice(1) : 'connect');
  poll();
  setInterval(poll, 2500);
})();
