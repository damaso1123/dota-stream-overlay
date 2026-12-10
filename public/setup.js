/* setup.js - first-run wizard: ONE small question per screen, so nothing is overwhelming.
 * Every answer is saved to the server straight away (settings), so closing the tab loses nothing and the panel shows the same choices.
 * A step is an object { id, section, skip?(), render(el, ctx) }. Moving between steps only swaps panes; the slide animation lives in setup.css. */
(() => {
  const { esc, screenOf, designSize, rankName, api, WIDGETS, obsInfo } = window.DO;
  const $ = (s, r) => (r || document).querySelector(s);
  const get = (u) => fetch(u).then((r) => r.json());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let status = {}, i = 0, layout = 'portrait', hooks = [], busy = false;

  // ---------- tiny icon set (outline, inherits colour) ----------
  const IC = {
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
    video: '<rect x="3" y="5.5" width="13" height="13" rx="3"/><path d="M16 10l5-3v10l-5-3"/>',
    both: '<rect x="3" y="4" width="11" height="8" rx="2"/><rect x="12" y="10" width="9" height="10" rx="2"/>',
    portrait: '<rect x="7" y="3" width="10" height="18" rx="2.5"/>',
    landscape: '<rect x="3" y="7" width="18" height="10" rx="2.5"/>',
    monitor: '<rect x="3" y="4" width="18" height="12" rx="2.5"/><path d="M9 20h6M12 16v4"/>',
    eye: '<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/>',
    eyeoff: '<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.8"/><path d="M3 3l18 18"/>',
    bell: '<path d="M6 16V11a6 6 0 0112 0v5l1.5 2h-15z"/><path d="M10 21h4"/>',
    user: '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20c.8-4 4-5.5 7.5-5.5s6.7 1.5 7.5 5.5"/>',
    chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    shield: '<path d="M12 3l7 3v5c0 5-3 8.5-7 10-4-1.5-7-5-7-10V6z"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    spark: '<path d="M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/>',
    minus: '<path d="M6 12h12"/>',
    list: '<path d="M5 7h14M5 12h14M5 17h9"/>',
    expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    zoom: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5M11 8v6M8 11h6"/>',
    crop: '<path d="M6 2v14a2 2 0 002 2h14M2 6h14a2 2 0 012 2v14"/>',
    hand: '<path d="M8 13V6a1.5 1.5 0 013 0v5M11 11V4.5a1.5 1.5 0 013 0V11M14 11V6a1.5 1.5 0 013 0v7a6 6 0 01-6 6 5 5 0 01-4-2l-3-4a1.5 1.5 0 012.3-1.8L8 14"/>',
  };
  const icon = (n) => `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${IC[n] || ''}</svg>`;

  // ---------- helpers ----------
  const layouts = () => (status.platform === 'tiktok' ? ['portrait'] : status.platform === 'both' ? ['portrait', 'landscape'] : [layout]);
  const post = (obj) => api.post('/api/settings', obj).then(poll);
  const widgetOn = (id, l) => {
    const w = status.widgets && status.widgets[l] && status.widgets[l][id];
    if (w && typeof w.on === 'boolean') return w.on;
    const d = WIDGETS.find((x) => x.id === id);
    return !!(d && d.on[l]);
  };
  /** turn a list of widgets on/off for every layout that is being set up */
  const setWidgets = (ids, on) => {
    const patch = { landscape: {}, portrait: {} };
    for (const l of ['landscape', 'portrait']) for (const id of ids) patch[l][id] = { on };
    return post({ widgets: patch });
  };
  const allOn = (ids) => ids.every((id) => layouts().every((l) => widgetOn(id, l)));

  const tiles = (items, cur, cls) => `<div class="tiles ${cls || ''}">${items.map(([v, ic, t, s]) => `<button class="tile ${String(v) === String(cur) ? 'on' : ''}" data-v="${esc(v)}">${ic ? icon(ic) : ''}${esc(t)}${s ? `<small>${esc(s)}</small>` : ''}</button>`).join('')}</div>`;
  function bindTiles(el, pick, auto) {
    el.querySelectorAll('.tile').forEach((b) => (b.onclick = async () => {
      if (busy) return;
      el.querySelectorAll('.tile').forEach((x) => x.classList.toggle('on', x === b));
      await pick(b.dataset.v);
      if (auto) { await sleep(420); next(); }
    }));
  }
  const yesNo = (yes, no) => [['yes', 'check', yes[0], yes[1]], ['no', 'x', no[0], no[1]]];

  /** a scaled live preview of the real overlay (demo data); it updates by itself when settings change */
  function preview(el, l, q) {
    const box = $('.pvBox', el), f = $('iframe', box);
    if (!f.getAttribute('src')) f.src = `/overlay/${l}?${q || 'edit=1'}`;
    const fit = () => { const sc = screenOf(status.screen, l), S = designSize(sc.w, sc.h), k = Math.min(310 / S.w, 520 / S.h); box.style.width = S.w * k + 'px'; box.style.height = S.h * k + 'px'; f.style.width = S.w + 'px'; f.style.height = S.h + 'px'; f.style.transform = `scale(${k})`; };
    fit(); let last = '';
    hooks.push(() => { const sig = JSON.stringify(status.screen && status.screen[l]); if (sig !== last) { last = sig; fit(); } });
  }
  const pvHtml = '<div class="side"><div id="pvBox" class="pvBox"><iframe title="live preview" style="pointer-events:none" tabindex="-1"></iframe></div><p class="hint" style="text-align:center">Live preview with demo data</p></div>';

  const PALETTES = [
    ['gold', 'Dota gold', '#d4a84b', '#66c0f4'], ['ocean', 'Ocean', '#5ac8fa', '#8b8cff'], ['radiant', 'Radiant', '#8bd450', '#4fd1c5'],
    ['dire', 'Dire', '#ff6b57', '#ffb347'], ['violet', 'Violet', '#b48cff', '#6cc4ff'], ['mono', 'Clean white', '#e8ecf3', '#9aa4b2'],
  ];
  const CLARITY = [['1', 'Solid', 'No see-through'], ['0.9', 'Soft', 'Default'], ['0.7', 'Glass', 'See a bit through'], ['0.5', 'Very clear', 'Mostly the game']];
  const MATCH = {
    basic: ['clock'], balanced: ['clock', 'timers', 'hero', 'stats', 'items'], all: ['clock', 'timers', 'hero', 'stats', 'items', 'abilities'],
  };
  const MATCH_IDS = MATCH.all;

  // ---------- the steps ----------
  const STEPS = [
    { id: 'welcome', section: 'Start', render(el) {
      el.innerHTML = `<div class="eyebrow">Welcome</div><h2>Let's get your overlay ready.</h2>
        <p class="lead">About three minutes. Each screen asks one simple thing, and you can change every answer later in the control panel.</p>
        <ul class="how"><li>Tell me how you stream</li><li>Connect Dota 2 with one file and one Steam setting</li><li>Choose what viewers see, and how it looks</li></ul>`;
      el.nextLabel = "Let's go";
    } },

    { id: 'platform', section: 'Stream', render(el) {
      el.innerHTML = `<div class="eyebrow">Question 1</div><h2>Where do you stream?</h2><p class="lead">This decides which screen shape and instructions I show you.</p>
        ${tiles([['tiktok', 'phone', 'TikTok LIVE Studio', 'Vertical, phone-style'], ['obs', 'video', 'OBS', 'Wide or vertical'], ['both', 'both', 'Both', 'I use both or switch']], status.platform)}`;
      bindTiles(el, async (v) => { await post({ platform: v }); if (v === 'tiktok') layout = 'portrait'; }, true);
    } },

    { id: 'shape', section: 'Stream', skip: () => status.platform !== 'obs', render(el) {
      el.innerHTML = `<div class="eyebrow">Question 2</div><h2>What shape is your stream?</h2><p class="lead">In OBS this is Settings → Video. Pick the one you use most; you can add the other later.</p>
        ${tiles([['landscape', 'landscape', 'Wide', '1920 × 1080 · normal PC viewers'], ['portrait', 'portrait', 'Vertical', '1080 × 1920 · phone viewers']], layout)}`;
      bindTiles(el, (v) => { layout = v; }, true);
    } },

    { id: 'src', section: 'Stream', render(el) {
      const cur = `${(status.screen && status.screen.src && status.screen.src.w) || 1920}x${(status.screen && status.screen.src && status.screen.src.h) || 1080}`;
      el.innerHTML = `<div class="eyebrow">Question 3</div><h2>What is your game's screen size?</h2><p class="lead">The resolution Dota runs at on your PC. Not sure? Windows: right-click the desktop → Display settings → Display resolution.</p>
        ${tiles([['1920x1080', 'monitor', '1920 × 1080', 'Most common'], ['2560x1440', 'monitor', '2560 × 1440', '1440p'], ['3840x2160', 'monitor', '3840 × 2160', '4K'], ['1280x720', 'monitor', '1280 × 720', 'Small / laptop']], cur, 'compact')}`;
      bindTiles(el, (v) => { const [w, h] = v.split('x').map(Number); return post({ screen: { src: { w, h } } }); }, true);
    } },

    { id: 'install', section: 'Dota', render(el) {
      el.innerHTML = `<div class="eyebrow">Connect Dota 2 · 1 of 3</div><h2>Install the connection file.</h2><p class="lead">Dota needs one small file to share live match info (gold, items, Roshan) with this app. I can put it in the right folder for you.</p>
        <div class="btns"><button class="primary" id="inst">Install it for me</button><a class="btn" href="/api/cfg" download>I'll do it by hand</a></div><div id="instMsg"></div>`;
      $('#inst', el).onclick = async () => {
        const b = $('#inst', el); b.textContent = 'Installing…'; b.disabled = true;
        const r = await api.post('/api/install-gsi', {}), n = $('#instMsg', el);
        b.disabled = false; b.textContent = r.ok ? 'Installed ✓' : 'Try again';
        n.innerHTML = r.ok ? `<div class="note">Done. Saved in <code>${esc(r.file)}</code></div>` : `<div class="note bad">I could not find your Dota 2 folder by myself. Press "I'll do it by hand" and put the file in <code>dota 2 beta\\game\\dota\\cfg\\gamestate_integration\\</code> (make the last folder if it is missing).</div>`;
      };
    } },

    { id: 'launch', section: 'Dota', render(el) {
      el.innerHTML = `<div class="eyebrow">Connect Dota 2 · 2 of 3</div><h2>One Steam setting.</h2><p class="lead">Tell Steam to start Dota with the connection turned on.</p>
        <ol class="how"><li><span>Open Steam → <b>Library</b>, right-click <b>Dota 2</b> → <b>Properties</b>.</span></li><li><span>In <b>General</b>, find <b>Launch Options</b> and paste this:</span></li></ol>
        <div class="linkcard"><code id="opt">-gamestateintegration</code><button class="primary" id="cp">Copy</button></div>`;
      $('#cp', el).onclick = () => { navigator.clipboard.writeText('-gamestateintegration'); $('#cp', el).textContent = 'Copied ✓'; };
    } },

    { id: 'test', section: 'Dota', render(el, ctx) {
      el.innerHTML = `<div class="eyebrow">Connect Dota 2 · 3 of 3</div><h2>Start Dota and test it.</h2><p class="lead">Restart Dota 2, then open any match or a <b>hero demo</b>. Dota only talks to apps inside a match, not in the main menu.</p>
        <div class="live" id="lv"><span class="pulse"></span><span id="lvt">Waiting for Dota…</span></div><p class="hint">No rush: you can skip this and it will connect the next time you play.</p>`;
      const upd = () => { const ok = status.gsiConnected; $('#lv', el).classList.toggle('ok', !!ok); $('#lvt', el).textContent = ok ? 'Dota detected. Data is coming in!' : 'Waiting for Dota…'; ctx.setNext(ok ? 'Continue' : 'Skip for now'); };
      hooks.push(upd); upd();
    } },

    { id: 'account', section: 'You', render(el, ctx) {
      el.innerHTML = `<div class="eyebrow">About you</div><h2>Which Dota account is yours?</h2><p class="lead">This fills in your rank, wins and losses, recent matches and top heroes. Use your Friend ID (the number in Dota's profile) or your Steam ID.</p>
        <div id="found"></div><div class="row"><input id="accId" placeholder="Friend ID or Steam ID"><button class="primary" id="go">Connect</button></div>
        <div id="accCard"></div><div id="accErr"></div>
        <p class="hint">Tip: in Dota → Settings → Options → Social, turn on <b>Expose Public Match Data</b>, or your match history stays hidden.</p>`;
      const connect = async () => { const id = $('#accId', el).value.trim(); if (!id) return; const b = $('#go', el); b.textContent = 'Connecting…'; const r = await api.post('/api/connect', { id }); b.textContent = 'Connect'; if (!r.ok && r.error) $('#accErr', el).innerHTML = `<div class="note bad">${esc(r.error)}</div>`; await poll(); };
      $('#go', el).onclick = connect; $('#accId', el).onkeydown = (e) => { if (e.key === 'Enter') { e.stopPropagation(); connect(); } };
      const upd = () => {
        const a = status.state && status.state.account;
        $('#accCard', el).innerHTML = a ? `<div class="acc"><div class="av">${esc((a.profile.name[0] || '?').toUpperCase())}</div><div><b>${esc(a.profile.name)}</b><div class="muted small">${esc(rankName(a.profile.rankTier, a.profile.leaderboard))}${a.wl ? ` · ${a.wl.win}W ${a.wl.lose}L` : ''}</div></div></div>` : '';
        const f = $('#found', el), show = status.gsiAccountId && !status.accountId;
        f.innerHTML = show ? `<div class="note">Dota says you are account <b>${esc(status.gsiAccountId)}</b>. <button class="mini primary" id="use">That's me</button></div>` : '';
        if (show) $('#use', el).onclick = () => { $('#accId', el).value = status.gsiAccountId; connect(); };
        if (!status.accountError) $('#accErr', el).innerHTML = '';
        ctx.setNext(a ? 'Continue' : 'Skip for now');
      };
      hooks.push(upd); upd();
    } },

    { id: 'mmr', section: 'You', render(el) {
      const m = status.mmr || {};
      el.innerHTML = `<div class="eyebrow">About you</div><h2>Show your MMR and its +/- on stream?</h2><p class="lead">Dota never shares your MMR with apps, so you type it once and the overlay tracks the change after each match.</p>
        ${tiles([['yes', 'chart', 'Yes, show it', 'I will type my MMR'], ['no', 'minus', 'No thanks', 'Just show my rank']], m.current != null ? 'yes' : '', 'compact')}
        <div id="mmrBox" ${m.current != null ? '' : 'hidden'}><div class="row"><input id="mmrVal" type="number" placeholder="Your MMR, e.g. 3200" value="${m.current != null ? esc(m.current) : ''}"><button class="primary" id="setM">Save</button><span id="mmrOk"></span></div>
        <label class="chk"><input type="checkbox" id="mmrAuto" ${m.auto ? 'checked' : ''}> Change it automatically after each match, by <input id="mmrStep" type="number" value="${esc(m.perMatch || 25)}" style="width:70px;flex:none"> MMR</label></div>`;
      bindTiles(el, (v) => { $('#mmrBox', el).hidden = v !== 'yes'; });
      $('#setM', el).onclick = async () => { const v = Number($('#mmrVal', el).value); if (!v) return; await api.post('/api/mmr', { set: v }); await poll(); $('#mmrOk', el).innerHTML = '<span class="toastmini">Saved ✓</span>'; };
      $('#mmrAuto', el).onchange = () => post({ mmr: { auto: $('#mmrAuto', el).checked } });
      $('#mmrStep', el).onchange = () => post({ mmr: { perMatch: Number($('#mmrStep', el).value) || 25 } });
    } },

    { id: 'profile', section: 'Overlay', render(el) {
      const on = allOn(['profile', 'session']);
      el.innerHTML = `<div class="eyebrow">What viewers see</div><h2>Show your name, rank and this stream's wins and losses?</h2><p class="lead">A small card in the corner. Viewers love a running W/L counter.</p>
        ${tiles(yesNo(['Yes, show it', 'Name, rank medal, W/L'], ['No, keep it clean', 'Hide both cards']), on ? 'yes' : 'no', 'compact')}`;
      bindTiles(el, (v) => setWidgets(['profile', 'session'], v === 'yes'), true);
    } },

    { id: 'match', section: 'Overlay', render(el) {
      const cur = allOn(MATCH.all) ? 'all' : allOn(MATCH.balanced) && !layouts().some((l) => widgetOn('abilities', l)) ? 'balanced' : allOn(MATCH.basic) && !layouts().some((l) => widgetOn('timers', l)) ? 'basic' : '';
      el.innerHTML = `<div class="eyebrow">What viewers see</div><h2>How much info during a match?</h2><p class="lead">Live panels fed by Dota: clock, Roshan and rune timers, your hero, K/D/A, items. You can fine-tune each one later.</p>
        ${tiles([['basic', 'minus', 'Just the basics', 'Score and game clock'], ['balanced', 'list', 'Balanced', 'Timers, hero, stats, items'], ['all', 'spark', 'Everything', 'Plus ability cooldowns']], cur)}`;
      bindTiles(el, async (v) => { await setWidgets(MATCH_IDS, false); await setWidgets(MATCH[v], true); }, true);
    } },

    { id: 'idle', section: 'Overlay', render(el) {
      el.innerHTML = `<div class="eyebrow">What viewers see</div><h2>Fill the quiet moments?</h2><p class="lead">Between games (lobby, queue, break) I can show your recent matches and your most-played heroes.</p>
        ${tiles(yesNo(['Yes, show them', 'Recent matches and top heroes'], ['No', 'Nothing between games']), allOn(['form', 'topheroes']) ? 'yes' : 'no', 'compact')}`;
      bindTiles(el, (v) => setWidgets(['form', 'topheroes'], v === 'yes'), true);
    } },

    { id: 'alerts', section: 'Overlay', render(el) {
      el.innerHTML = `<div class="eyebrow">What viewers see</div><h2>Pop-up alerts for the big moments?</h2><p class="lead">Multi-kills, deaths, Roshan, victory or defeat, plus a result card after each game. You can test them at the end.</p>
        ${tiles(yesNo(['Yes, hype me up', 'Alerts and result card'], ['No', 'Keep the screen calm']), allOn(['alerts', 'postgame']) ? 'yes' : 'no', 'compact')}`;
      bindTiles(el, (v) => setWidgets(['alerts', 'postgame'], v === 'yes'), true);
    } },

    { id: 'minimap', section: 'Overlay', render(el) {
      el.innerHTML = `<div class="eyebrow">Protect yourself</div><h2>Hide your minimap from stream snipers?</h2><p class="lead">Viewers can use your minimap to find you in a match. I can cover it with a solid box on stream only; you still see it on your own screen.</p>
        ${tiles(yesNo(['Yes, cover it', 'Recommended'], ['No', 'Show it']), allOn(['minimap']) ? 'yes' : 'no', 'compact')}`;
      bindTiles(el, (v) => setWidgets(['minimap'], v === 'yes'), true);
    } },

    { id: 'draft', section: 'Overlay', render(el) {
      el.innerHTML = `<div class="eyebrow">Protect yourself</div><h2>Hide the hero pick screen while drafting?</h2><p class="lead">Stops viewers (and snipers) from seeing what you are about to pick. The cover only shows during the draft.</p>
        ${tiles(yesNo(['Yes, cover it', 'Recommended'], ['No', 'Show the draft']), allOn(['draft']) ? 'yes' : 'no', 'compact')}`;
      bindTiles(el, (v) => setWidgets(['draft'], v === 'yes'), true);
    } },

    { id: 'look', section: 'Look', wide: true, render(el) {
      el.classList.add('split');
      const t = status.theme || {}, pal = (PALETTES.find((p) => p[2].toLowerCase() === String(t.accent).toLowerCase()) || [])[0];
      const clar = CLARITY.find((c) => Math.abs(Number(c[0]) - Number(t.opacity)) < .06);
      el.innerHTML = `<div><div class="eyebrow">Make it yours</div><h2>Pick a colour and style.</h2><p class="lead">Watch the preview change. Calm colours are easier on viewers' eyes.</p>
        <div class="pal">${PALETTES.map(([k, n, a, b]) => `<button class="tile ${k === pal ? 'on' : ''}" data-pal="${k}"><div class="sw"><i style="background:${a}"></i><i style="background:${b}"></i></div>${n}</button>`).join('')}</div>
        <h3>How see-through?</h3>
        <div class="tiles compact">${CLARITY.map(([v, n, s]) => `<button class="tile ${clar && clar[0] === v ? 'on' : ''}" data-op="${v}">${n}<small>${s}</small></button>`).join('')}</div></div>${pvHtml}`;
      el.querySelectorAll('[data-pal]').forEach((b) => (b.onclick = () => { el.querySelectorAll('[data-pal]').forEach((x) => x.classList.toggle('on', x === b)); const p = PALETTES.find((q) => q[0] === b.dataset.pal); post({ theme: { accent: p[2], accent2: p[3] } }); }));
      el.querySelectorAll('[data-op]').forEach((b) => (b.onclick = () => { el.querySelectorAll('[data-op]').forEach((x) => x.classList.toggle('on', x === b)); post({ theme: { opacity: Number(b.dataset.op) } }); }));
      preview(el, layouts()[0], 'demo=game&bg=1');
    } },

    { id: 'place', section: 'Place', wide: true, render(el) {
      el.classList.add('split');
      const l = layouts().length > 1 ? (layout = layout || 'portrait') : layouts()[0];
      const portrait = l === 'portrait';
      const opts = portrait ? [['fit', 'expand', 'Fit the width', 'Simple: game across the top'], ['zoom2', 'zoom', '2× zoom', 'Bigger on phones'], ['tall', 'crop', 'Tall', 'Taller box, sides cropped']] : [['full', 'monitor', 'Full screen', 'Game fills the screen']];
      el.innerHTML = `<div><div class="eyebrow">Place your game</div><h2>${portrait ? 'How big should your game be?' : 'Your game fills the screen.'}</h2><p class="lead">${portrait ? 'This is where your game capture goes inside the vertical frame. Widgets arrange themselves around it.' : 'In wide mode the game takes the whole screen and the panels sit in the corners.'}</p>
        ${layouts().length > 1 ? `<div class="seg" id="seg">${layouts().map((x) => `<button data-l="${x}" class="${x === l ? 'on' : ''}">${x === 'portrait' ? 'Vertical' : 'Wide'}</button>`).join('')}</div>` : ''}
        ${tiles(opts, '')}
        <details><summary>Fine-tune by hand</summary><div id="fine"></div></details></div>${pvHtml}`;
      const cur = () => screenOf(status.screen, l);
      bindTiles(el, async (v) => { await api.post('/api/settings', { screen: { [l]: Object.assign({ auto: true }, { game: ScreenUI.preset(v === 'full' ? 'fit' : v, l, cur()) }) } }); await poll(); });
      const seg = $('#seg', el);
      if (seg) seg.querySelectorAll('button').forEach((b) => (b.onclick = () => { layout = b.dataset.l; show(i, 0, true); }));
      let ui; $('details', el).addEventListener('toggle', () => { if (!ui && $('details', el).open) { ui = ScreenUI.mount($('#fine', el), { layout: l, getStatus: () => status, onChange: poll }); hooks.push(() => ui.refresh(l)); } });
      preview(el, l);
    } },

    { id: 'add', section: 'Go live', render(el) {
      const ls = layouts(), l = ls.length > 1 ? layout || 'portrait' : ls[0];
      const sc = screenOf(status.screen, l), url = `${location.origin.replace('//localhost:', '//127.0.0.1:')}/overlay/${l}`, g = obsInfo(sc, { w: sc.w, h: sc.h }).game;
      let app = status.platform === 'tiktok' ? 'tiktok' : 'obs';
      const draw = () => {
        el.innerHTML = `<div class="eyebrow">Almost there</div><h2>Add the overlay to ${app === 'obs' ? 'OBS' : 'TikTok LIVE Studio'}.</h2>
          ${status.platform === 'both' ? `<div class="seg" id="seg">${[['obs', 'OBS'], ['tiktok', 'TikTok']].map(([k, n]) => `<button data-a="${k}" class="${k === app ? 'on' : ''}">${n}</button>`).join('')}</div>` : ''}
          ${ls.length > 1 ? `<div class="seg" id="seg2" style="margin-left:8px">${ls.map((x) => `<button data-l="${x}" class="${x === l ? 'on' : ''}">${x === 'portrait' ? 'Vertical' : 'Wide'}</button>`).join('')}</div>` : ''}
          <div class="linkcard"><div style="flex:1;min-width:0"><span class="meta">${l === 'portrait' ? 'Vertical' : 'Wide'} overlay link · ${sc.w} × ${sc.h}</span><code>${esc(url)}</code></div><button class="primary" id="cpu">Copy link</button></div>
          ${app === 'obs' ? `<ol class="how"><li><span>Settings → Video: set Base and Output size to <b>${sc.w} × ${sc.h}</b>.</span></li>
            <li><span>Add your <b>Game Capture</b>. Right-click it → Transform → Edit Transform: Position <b>${g.x}, ${g.y}</b>, Size <b>${g.w} × ${g.h}</b>${g.cropL || g.cropT || g.cropR || g.cropB ? `, Crop L${g.cropL} R${g.cropR} T${g.cropT} B${g.cropB}` : ''}.</span></li>
            <li><span>Sources → <b>+</b> → <b>Browser</b>. Paste the link, Width <b>${sc.w}</b>, Height <b>${sc.h}</b>. Put it above the game.</span></li></ol>`
            : `<p class="lead">Newer TikTok LIVE Studio versions only accept <b>https</b> links in the Link box, so they reject this local link ("Enter correct URL"). Use OBS as a bridge. It takes two minutes and is the more reliable way anyway:</p>
            <ol class="how"><li><span>In <b>OBS</b>: Sources → <b>+</b> → <b>Browser</b>. Paste the link, Width <b>${sc.w}</b>, Height <b>${sc.h}</b>. Add your game capture under it.</span></li>
            <li><span>In OBS press <b>Start Virtual Camera</b>.</span></li>
            <li><span>In TikTok LIVE Studio: Sources → <b>+</b> → <b>Camera</b> → pick <b>OBS Virtual Camera</b>.</span></li>
            <li><span>Turn on the guides below to see TikTok's no-go zones while you place things.</span></li></ol>`}
          <label class="chk"><input type="checkbox" id="cal" ${status.calibrate ? 'checked' : ''}> Show setup guides on my stream for now (blue game frame, TikTok no-go zones)</label>`;
        $('#cpu', el).onclick = () => { navigator.clipboard.writeText(url); $('#cpu', el).textContent = 'Copied ✓'; };
        $('#cal', el).onchange = () => post({ calibrate: $('#cal', el).checked });
        el.querySelectorAll('[data-a]').forEach((b) => (b.onclick = () => { app = b.dataset.a; draw(); }));
        el.querySelectorAll('#seg2 [data-l]').forEach((b) => (b.onclick = () => { layout = b.dataset.l; show(i, 0, true); }));
      };
      draw();
    } },

    { id: 'try', section: 'Go live', render(el) {
      const A = [['multi', 'TRIPLE KILL', 'Killing Spree', 'Triple kill'], ['rosh', 'ROSHAN SLAIN', 'Respawn window 8:00 - 11:00', 'Roshan'], ['win', 'VICTORY', 'GG', 'Victory']];
      el.innerHTML = `<div class="eyebrow">Try it</div><h2>See an alert on your stream.</h2><p class="lead">Press a button and watch your OBS or TikTok scene. Nothing there yet? Check the link from the last step.</p>
        <div class="btns">${A.map(([k, t, s, n]) => `<button data-k="${k}" data-t="${esc(t)}" data-s="${esc(s)}">${n}</button>`).join('')}</div><div id="sent"></div>`;
      el.querySelectorAll('[data-k]').forEach((b) => (b.onclick = async () => { await api.post('/api/alert', { kind: b.dataset.k, title: b.dataset.t, sub: b.dataset.s }); $('#sent', el).innerHTML = '<span class="toastmini">Sent ✓ check your stream</span>'; }));
    } },

    { id: 'done', section: 'Go live', render(el, ctx) {
      const sc = screenOf(status.screen, layouts()[0]);
      el.innerHTML = `<div class="confetti">${Array.from({ length: 26 }, (_, n) => `<i style="left:${(n * 37) % 100}%;background:${['#6cc4ff', '#8b8cff', '#e0b95a', '#7ee0a0', '#ff8f8f'][n % 5]};--d:${(n % 9) * 0.12}s"></i>`).join('')}</div>
        <div class="eyebrow">All set</div><h2>You're ready to go live.</h2><p class="lead">Here is what's connected. Anything can be changed later in the control panel.</p>
        <div class="check ${status.gsiConnected ? 'ok' : ''}"><span class="dot"></span>Dota 2 ${status.gsiConnected ? 'connected' : 'will connect when you start a match'}</div>
        <div class="check ${status.accountId ? 'ok' : ''}"><span class="dot"></span>Account ${status.accountId ? 'connected' : 'not connected (optional)'}</div>
        <div class="check ok"><span class="dot"></span>Stream size ${sc.w} × ${sc.h}</div>
        <p class="hint">Before going live: turn off "Show setup guides". The overlay keeps running in the background, even after you close this window. Stop it with the Quit button in the control panel.</p>`;
      ctx.setNext('Open control panel');
    } },
  ];

  const SECTIONS = ['Start', 'Stream', 'Dota', 'You', 'Overlay', 'Look', 'Place', 'Go live'];

  // ---------- engine ----------
  const poll = async () => { try { status = await get('/api/status'); status.state = await get('/api/state'); } catch (_) { return; } for (const f of hooks.slice()) f(); };
  const visible = () => STEPS.map((s, n) => n).filter((n) => !(STEPS[n].skip && STEPS[n].skip()));

  function chrome() {
    const vis = visible(), pos = vis.indexOf(i), cur = STEPS[i].section;
    $('#bar').style.width = Math.round(((pos + 1) / vis.length) * 100) + '%';
    $('#count').textContent = `Step ${pos + 1} of ${vis.length}`;
    const seen = new Set(vis.slice(0, pos).map((n) => STEPS[n].section));
    $('#sections').innerHTML = SECTIONS.filter((s) => vis.some((n) => STEPS[n].section === s)).map((s) => `<span class="${s === cur ? 'on' : seen.has(s) && s !== cur ? 'done' : ''}">${seen.has(s) && s !== cur ? '✓ ' : ''}${s}</span>`).join('');
    $('#back').style.visibility = pos > 0 ? 'visible' : 'hidden';
    $('#card').classList.toggle('wide', !!STEPS[i].wide);
  }

  /** dir: +1 forward, -1 back, 0 redraw in place */
  function show(n, dir, soft) {
    i = n; hooks = [];
    const view = $('#view'), old = view.querySelector('.pane:not(.out-l):not(.out-r)');
    const pane = document.createElement('div'); pane.className = 'pane' + (dir && !matchMedia('(prefers-reduced-motion: reduce)').matches ? (dir > 0 ? ' in-r' : ' in-l') : '');
    const ctx = { setNext: (t) => { $('#next').textContent = t; } };
    $('#next').textContent = i === STEPS.length - 1 ? 'Open control panel' : i === 0 ? "Let's go" : 'Next';
    if (old) { old.classList.add(dir >= 0 ? 'out-l' : 'out-r'); const kill = () => old.remove(); old.addEventListener('animationend', kill, { once: true }); setTimeout(kill, 700); }
    view.append(pane);
    STEPS[i].render(pane, ctx);
    chrome();
    history.replaceState(null, '', '#' + STEPS[i].id);
    for (const f of hooks.slice()) f();
    const first = pane.querySelector('input:not([type=checkbox])'); if (first && STEPS[i].id !== 'account') setTimeout(() => first.focus({ preventScroll: true }), 650);
  }

  async function next() {
    if (busy) return; busy = true; setTimeout(() => (busy = false), 450);
    if (i === STEPS.length - 1) { await api.post('/api/settings', { setupDone: true, calibrate: false }); location.href = '/panel'; return; }
    const vis = visible(), p = vis.indexOf(i); show(vis[p + 1], 1);
  }
  function back() { if (busy) return; busy = true; setTimeout(() => (busy = false), 450); const vis = visible(), p = vis.indexOf(i); if (p > 0) show(vis[p - 1], -1); }

  $('#next').onclick = next; $('#back').onclick = back;
  $('#skip').onclick = async () => { await api.post('/api/settings', { setupDone: true }); location.href = '/panel'; };
  document.addEventListener('keydown', (e) => {
    const t = e.target.tagName; if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Enter' && t !== 'INPUT' && t !== 'BUTTON' && t !== 'A' && t !== 'SELECT') next();
    if ((e.key === 'ArrowRight') && t !== 'INPUT' && t !== 'SELECT') next();
    if ((e.key === 'ArrowLeft') && t !== 'INPUT' && t !== 'SELECT') back();
  });

  (async () => {
    await poll();
    layout = status.platform === 'obs' ? 'landscape' : 'portrait';
    const h = location.hash.slice(1), at = STEPS.findIndex((s) => s.id === h);
    show(at > 0 ? at : 0, 0);
    setInterval(poll, 2000);
  })();
})();
