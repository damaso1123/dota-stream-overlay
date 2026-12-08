/* setup.js - first-run wizard. Each step is a small render function; state lives on the server (settings) so it is safe to reload. */
(() => {
  const { esc, screenOf, designSize, rankName, api } = window.DO;
  const $ = (s) => document.querySelector(s);
  const get = (u) => fetch(u).then((r) => r.json());
  let status = {}, i = 0, layout = 'portrait', poller, screenUi;

  const STEPS = [
    ['Welcome', welcome], ['Connect Dota', dota], ['Your account', account], ['Screen size', size],
    ['Place your game', place], ['Add to OBS / TikTok', add], ['Finish', finish],
  ];

  const poll = async () => { status = await get('/api/status'); status.state = await get('/api/state'); live(); };
  const live = () => { for (const f of liveHooks) f(); };
  let liveHooks = [];

  // ---------- steps ----------
  function welcome(el) {
    el.innerHTML = `<h2>Set up your overlay</h2>
      <p class="muted">You will connect Dota 2, pick your screen size, place your game on screen, and copy one link into your streaming app. You can change everything later in the control panel.</p>
      <h3>Where do you stream?</h3>
      <div class="big">
        <button data-pf="tiktok">TikTok LIVE Studio<small>Portrait 9:16 phone-style streams</small></button>
        <button data-pf="obs">OBS<small>Landscape or portrait</small></button>
        <button data-pf="both">Both<small>I use TikTok through OBS or switch around</small></button>
      </div>`;
    const mark = () => el.querySelectorAll('[data-pf]').forEach((b) => b.classList.toggle('on', b.dataset.pf === status.platform));
    mark();
    el.querySelectorAll('[data-pf]').forEach((b) => (b.onclick = async () => {
      const pf = b.dataset.pf; layout = pf === 'obs' ? layout : 'portrait';
      const sc = pf === 'obs' ? {} : { auto: true };
      await api.post('/api/settings', { platform: pf }); status.platform = pf; mark();
    }));
  }

  function dota(el) {
    el.innerHTML = `<h2>Connect Dota 2</h2>
      <p class="muted">Dota sends live match info (gold, items, Roshan) to this app. It needs one small config file and one Steam launch option.</p>
      <div class="btns"><button class="primary" id="inst">1. Install config automatically</button><a class="btn" href="/api/cfg" download>or download it manually</a></div>
      <div id="instMsg" class="note" hidden></div>
      <ol class="big-steps"><li>In Steam: right-click <b>Dota 2</b> &gt; Properties &gt; General &gt; Launch Options, paste <code>-gamestateintegration</code> <button class="mini" id="cp">copy</button></li>
      <li>Start Dota 2 (or restart it if it was open) and enter any match or a hero demo.</li></ol>
      <div class="check" id="chkG"><span class="dot"></span><span id="chkGt">Waiting for Dota...</span></div>
      <p class="muted small">You can skip the check and finish later; the overlay just stays idle until Dota connects.</p>`;
    $('#cp').onclick = () => { navigator.clipboard.writeText('-gamestateintegration'); $('#cp').textContent = 'copied'; };
    $('#inst').onclick = async () => {
      const r = await api.post('/api/install-gsi', {}), n = $('#instMsg'); n.hidden = false; n.className = 'note' + (r.ok ? '' : ' bad');
      n.innerHTML = r.ok ? `Done. Config saved in <code>${esc(r.file)}</code>` : `${esc(r.error || 'Could not find Dota')}. Use "download it manually" and put the file in <code>dota 2 beta\\game\\dota\\cfg\\gamestate_integration\\</code>.`;
    };
    liveHooks = [() => { const ok = status.gsiConnected; $('#chkG').classList.toggle('ok', ok); $('#chkGt').textContent = ok ? 'Dota detected! Data is coming in.' : 'Waiting for Dota...'; }];
  }

  function account(el) {
    el.innerHTML = `<h2>Connect your account</h2>
      <p class="muted">Used for your rank, win/loss and top heroes. If Dota is already connected, it will find your account by itself.</p>
      <div id="gsiHint" class="note" hidden></div>
      <div class="row"><input id="accId" placeholder="Friend ID (the number in Dota) or Steam ID"><button class="primary" id="go">Connect</button></div>
      <div id="accCard" class="acc" hidden></div><div id="accErr" class="note bad" hidden></div>
      <h3>Optional: your MMR</h3>
      <p class="muted small">Dota never tells apps your MMR, so type it once and the overlay tracks the +/- after that.</p>
      <div class="row"><input id="mmr" type="number" placeholder="e.g. 3200" style="max-width:160px"><button id="setMmr">Set MMR</button></div>
      <p class="muted small">Tip: in Dota &gt; Settings &gt; Options &gt; Social turn on <b>Expose Public Match Data</b> or your match history stays hidden.</p>`;
    $('#go').onclick = async () => { const id = $('#accId').value.trim(); if (!id) return; $('#go').textContent = 'Connecting...'; const r = await api.post('/api/connect', { id }); $('#go').textContent = 'Connect'; if (!r.ok && r.error) { $('#accErr').hidden = false; $('#accErr').textContent = r.error; } poll(); };
    $('#setMmr').onclick = () => { const v = Number($('#mmr').value); if (v) api.post('/api/mmr', { set: v }).then(() => ($('#setMmr').textContent = 'Saved')); };
    liveHooks = [() => {
      const a = status.state && status.state.account;
      $('#accCard').hidden = !a;
      if (a) $('#accCard').innerHTML = `<div class="av">${esc((a.profile.name[0] || '?').toUpperCase())}</div><div><b>${esc(a.profile.name)}</b><div class="muted small">${esc(rankName(a.profile.rankTier, a.profile.leaderboard))}${a.wl ? ` · ${a.wl.win}W ${a.wl.lose}L` : ''}</div></div>`;
      const h = $('#gsiHint'); h.hidden = !(status.gsiAccountId && !status.accountId);
      if (!h.hidden) { h.innerHTML = `Dota says you are account <b>${esc(status.gsiAccountId)}</b>. <button class="mini" id="use">Use it</button>`; $('#use').onclick = () => { $('#accId').value = status.gsiAccountId; $('#go').click(); }; }
      const e = $('#accErr'); if (status.accountError) { e.hidden = false; e.textContent = status.accountError; }
    }];
  }

  function size(el) {
    const portrait = layout === 'portrait';
    el.innerHTML = `<h2>What shape is your stream?</h2>
      <div class="big">
        <button data-l="portrait" class="${portrait ? 'on' : ''}">Portrait (vertical)<small>1080 x 1920. TikTok / phone viewers.</small></button>
        <button data-l="landscape" class="${portrait ? '' : 'on'}">Landscape (wide)<small>1920 x 1080. Normal OBS / PC viewers.</small></button>
      </div>
      <p class="muted">You can build both and switch later. In OBS set it under <b>Settings &gt; Video</b>; in TikTok LIVE Studio pick Portrait or Landscape when you start.</p>`;
    el.querySelectorAll('[data-l]').forEach((b) => (b.onclick = () => { layout = b.dataset.l; size(el); }));
  }

  function place(el) {
    el.innerHTML = `<h2>Place your game on screen</h2>
      <div class="split"><div><p class="muted">The blue dashed box is where your <b>game capture</b> goes. Drag it, drag its corner to resize, or tap a preset. Widgets arrange themselves around it. For portrait, <b>2x zoom</b> doubles the game inside the box so it stays readable on a phone, and the <b>minimap close-up</b> gives you a second box that shows only the minimap.</p>
        <div id="scr"></div></div>
        <div class="pv"><div id="pvBox"><iframe id="pv"></iframe></div><p class="muted small" style="text-align:center">Live preview (demo data)</p></div></div>`;
    screenUi = ScreenUI.mount($('#scr'), { layout, getStatus: () => status, onChange: poll });
    const f = $('#pv'), box = $('#pvBox');
    f.src = `/overlay/${layout}?edit=1`;
    let last = '';
    const fit = () => { const sc = screenOf(status.screen, layout), S = designSize(sc.w, sc.h), k = Math.min(340 / S.w, 620 / S.h); box.style.width = S.w * k + 'px'; box.style.height = S.h * k + 'px'; f.style.width = S.w + 'px'; f.style.height = S.h + 'px'; f.style.transform = `scale(${k})`; };
    liveHooks = [() => { const sig = JSON.stringify(status.screen && status.screen[layout]); if (sig !== last) { last = sig; fit(); } screenUi.refresh(layout); }];
    fit(); screenUi.refresh(layout);
  }

  function add(el) {
    const sc = screenOf(status.screen, layout), url = `${location.origin}/overlay/${layout}`, tt = status.platform !== 'obs';
    el.innerHTML = `<h2>Add the overlay to your stream</h2>
      <div class="urlrow"><div><b>${layout === 'portrait' ? 'Portrait' : 'Landscape'} overlay link</b> <span class="muted">${sc.w} x ${sc.h}</span><code id="u">${esc(url)}</code></div><button class="mini primary" data-copy-el="u">copy</button></div>
      <h3>OBS</h3>
      <ol class="big-steps"><li>Settings &gt; Video: Base and Output = <b>${sc.w} x ${sc.h}</b>.</li>
      <li>Add your <b>Game Capture</b> (or Display Capture) source. Right-click &gt; Transform &gt; Edit Transform and type the numbers from the previous step.</li>
      <li>Sources &gt; + &gt; <b>Browser</b>, paste the link, Width <b>${sc.w}</b> Height <b>${sc.h}</b>. Put it above the game capture.</li></ol>
      ${tt ? `<h3>TikTok LIVE Studio</h3>
      <ol class="big-steps"><li>Sources &gt; + &gt; <b>Link</b> &gt; paste the link. Drag the game source until it fills the blue dashed frame (turn on guides below to see it).</li>
      <li>If the link looks tiny or disappears in battles: do the OBS steps, press <b>Start Virtual Camera</b>, then in TikTok add a <b>Camera</b> source = OBS Virtual Camera.</li></ol>` : ''}
      <label class="chk"><input type="checkbox" id="cal"> Show setup guides on my stream (blue game frame + TikTok no-go zones). Turn off before going live.</label>`;
    el.querySelector('[data-copy-el]').onclick = (e) => { navigator.clipboard.writeText(url); e.target.textContent = 'copied'; };
    $('#cal').checked = !!status.calibrate; $('#cal').onchange = () => api.post('/api/settings', { calibrate: $('#cal').checked });
    liveHooks = [];
  }

  function finish(el) {
    el.innerHTML = `<h2>Done</h2>
      <div class="check ${status.gsiConnected ? 'ok' : ''}"><span class="dot"></span>Dota 2 ${status.gsiConnected ? 'connected' : 'not detected yet (it connects when you start a match)'}</div>
      <div class="check ${status.accountId ? 'ok' : ''}"><span class="dot"></span>Account ${status.accountId ? 'connected' : 'not connected (optional)'}</div>
      <div class="check ok"><span class="dot"></span>Screen ${screenOf(status.screen, layout).w} x ${screenOf(status.screen, layout).h}</div>
      <h3>Try it</h3>
      <div class="btns"><button data-a='{"kind":"multi","title":"TRIPLE KILL","sub":"Killing Spree"}'>Test: triple kill</button><button data-a='{"kind":"rosh","title":"ROSHAN SLAIN","sub":"Respawn window 8:00 - 11:00"}'>Test: Roshan</button><button data-a='{"kind":"win","title":"VICTORY","sub":"GG"}'>Test: victory</button></div>
      <h3>Before you go live</h3>
      <ol class="big-steps"><li>Turn off "Show setup guides" in the control panel.</li><li>Keep the black app window open while streaming.</li><li>Changed something later? The control panel updates your stream instantly.</li></ol>`;
    el.querySelectorAll('[data-a]').forEach((b) => (b.onclick = () => api.post('/api/alert', JSON.parse(b.dataset.a))));
    liveHooks = [];
  }

  // ---------- chrome ----------
  function show() {
    $('#dots').innerHTML = STEPS.map((s, n) => `<span class="${n === i ? 'on' : n < i ? 'done' : ''}">${n < i ? '✓ ' : ''}${n + 1}. ${s[0]}</span>`).join('');
    $('#back').style.visibility = i ? 'visible' : 'hidden';
    $('#next').textContent = i === STEPS.length - 1 ? 'Open control panel' : 'Next';
    liveHooks = []; STEPS[i][1]($('#step')); live();
    history.replaceState(null, '', '#' + i);
  }
  $('#back').onclick = () => { if (i) { i--; show(); } };
  $('#next').onclick = async () => { if (i < STEPS.length - 1) { i++; show(); } else { await api.post('/api/settings', { setupDone: true, calibrate: false }); location.href = '/panel'; } };
  $('#skip').onclick = async () => { await api.post('/api/settings', { setupDone: true }); location.href = '/panel'; };
  document.addEventListener('click', (e) => { const t = e.target.closest('[data-copy-el]'); if (t && t.dataset.copyEl !== 'u') { navigator.clipboard.writeText(document.getElementById(t.dataset.copyEl).textContent); } });

  (async () => { await poll(); const h = parseInt(location.hash.slice(1), 10); if (h >= 0 && h < STEPS.length) i = h; layout = status.platform === 'obs' ? layout : 'portrait'; show(); poller = setInterval(poll, 2000); })();
})();
