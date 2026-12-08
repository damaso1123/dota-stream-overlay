/* screen-ui.js - the "Screen setup" controls, shared by the control panel and the setup wizard.
 * Everything here only edits settings.screen through the API; the overlay (iframe preview, OBS, TikTok)
 * re-lays itself out live because DO.arrange() in shared.js does the maths from those settings. */
window.ScreenUI = (() => {
  const { esc, designSize, safeZone, screenOf, minZoom, obsInfo, api } = window.DO;

  const SIZES = [
    ['1080x1920', 'Portrait 1080 x 1920 (TikTok, recommended)'], ['720x1280', 'Portrait 720 x 1280'],
    ['1920x1080', 'Landscape 1920 x 1080'], ['1280x720', 'Landscape 1280 x 720'], ['custom', 'Custom size...'],
  ];
  const SOURCES = [['1920x1080', '1920 x 1080 (most common)'], ['2560x1440', '2560 x 1440'], ['3840x2160', '3840 x 2160 (4K)'], ['1280x720', '1280 x 720']];

  /** Ready-made game-capture boxes for portrait. Returns the settings patch. */
  function preset(name, layout, sc) {
    const d = designSize(sc.w, sc.h), sz = safeZone(d.w, d.h, layout), top = sz.top + 246, src = sc.src;
    const base = { x: 0, y: top, w: d.w, h: Math.round(d.w * 9 / 16), zoom: 1, fx: .5, fy: .5 };
    if (layout !== 'portrait') return { x: 0, y: 0, w: d.w, h: d.h, zoom: 1, fx: .5, fy: .5 };
    switch (name) {
      case 'fit': return base;
      case 'zoom2': return Object.assign(base, { zoom: 2 });
      case 'tall': { const g = Object.assign(base, { h: Math.round(d.h * .46) }); g.zoom = minZoom(g, src); return g; }
      case 'full': { const g = { x: 0, y: 0, w: d.w, h: d.h, fx: .5, fy: .5 }; g.zoom = minZoom(g, src); return g; }
      case 'map': return Object.assign(base, { zoom: 3.2, fx: .04, fy: .98 });
    }
    return base;
  }

  function mount(root, opt) {
    let { layout, getStatus } = opt, lastSig = '';
    const patch = (obj) => api.post('/api/settings', { screen: { [layout]: obj } }).then(() => opt.onChange && opt.onChange());
    const cur = () => screenOf((getStatus().screen), layout);

    function build() {
      const sc = cur(), g = sc.game, portrait = layout === 'portrait';
      const sizeKey = `${sc.w}x${sc.h}`, known = SIZES.some(([k]) => k === sizeKey);
      const srcKey = `${sc.src.w}x${sc.src.h}`;
      const info = obsInfo(sc, { w: sc.w, h: sc.h });
      const mz = minZoom(g, sc.src);
      const o = info.game, m = info.map;
      root.innerHTML = `
        <h3>1. Output size</h3>
        <div class="row"><select data-k="size">${SIZES.map(([k, l]) => `<option value="${k}" ${(known ? sizeKey : 'custom') === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <span class="${known ? 'hide' : ''}" data-k="custom"><input data-k="w" type="number" value="${sc.w}" style="width:84px"> x <input data-k="h" type="number" value="${sc.h}" style="width:84px"></span></div>
        <p class="muted small">Set the same size in <b>OBS</b> (Settings &gt; Video &gt; Base and Output resolution) or pick <b>${portrait ? 'Portrait' : 'Landscape'}</b> in TikTok LIVE Studio.
        The overlay browser source size must match: <b>${sc.w} x ${sc.h}</b>.</p>
        ${portrait ? `
        <h3>2. Game capture box <span class="muted small">(drag the blue box in the preview, drag its corner to resize)</span></h3>
        <div class="btns presets">
          <button data-p="fit">Fit width</button><button data-p="zoom2">2x zoom</button><button data-p="tall">Tall (crop sides)</button><button data-p="full">Full screen</button><button data-p="map">Minimap close-up</button>
        </div>
        <label class="sl">Zoom <input data-k="zoom" type="range" min="${mz.toFixed(2)}" max="4" step="0.05" value="${Math.max(mz, g.zoom || 1)}"><b>${(Math.max(mz, g.zoom || 1)).toFixed(2)}x</b></label>
        <label class="sl">Look at (left / right) <input data-k="fx" type="range" min="0" max="1" step="0.01" value="${g.fx}"><b>${Math.round(g.fx * 100)}%</b></label>
        <label class="sl">Look at (top / bottom) <input data-k="fy" type="range" min="0" max="1" step="0.01" value="${g.fy}"><b>${Math.round(g.fy * 100)}%</b></label>
        <p class="muted small">Zoom 2x doubles the game inside the same box (cropped around the "look at" point). Bottom-left (0% / 100%) is where Dota's minimap lives.</p>` : `
        <h3>2. Game capture</h3><p class="muted small">In landscape your game fills the whole screen; widgets sit in the corners.</p>`}
        <label class="sl">Your game capture resolution <select data-k="src">${SOURCES.map(([k, l]) => `<option value="${k}" ${srcKey === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="chk"><input type="checkbox" data-k="auto" ${sc.auto !== false ? 'checked' : ''}> Auto-arrange widgets around the game capture ${sc.auto === false ? '<span class="pill warn">manual layout</span>' : ''}</label>
        ${portrait ? `<label class="chk"><input type="checkbox" data-k="mv" ${sc.mapView.on ? 'checked' : ''}> Show a second box for a minimap close-up (picture-in-picture)</label>` : ''}
        <details open><summary>Exact numbers for OBS (right-click your game source &gt; Transform &gt; Edit Transform)</summary>
<pre class="obs">GAME CAPTURE
  Crop     Left ${o.cropL}   Right ${o.cropR}   Top ${o.cropT}   Bottom ${o.cropB}
  Size     ${o.w} x ${o.h}      (after crop; Bounding Box Type: No bounds)
  Position X ${o.x}   Y ${o.y}${o.zoom > 1.01 ? `\n  (that is a ${o.zoom}x zoom of the centre area you chose)` : ''}${sc.mapView.on && portrait ? `

MINIMAP CLOSE-UP  (add your game capture a 2nd time)
  Crop     Left ${m.cropL}   Right ${m.cropR}   Top ${m.cropT}   Bottom ${m.cropB}
  Size     ${m.w} x ${m.h}
  Position X ${m.x}   Y ${m.y}` : ''}</pre>
          <button class="mini" data-copy-obs>copy numbers</button>
          <p class="muted small"><b>TikTok LIVE Studio</b> has no numeric crop: turn on <i>Show guides on stream</i>, then drag your game source until it fills the blue dashed frame. Or set it up in OBS and send OBS Virtual Camera to TikTok.</p>
        </details>`;
      wire(sc);
    }

    function wire(sc) {
      const q = (k) => root.querySelector(`[data-k="${k}"]`);
      const g = sc.game;
      let t;
      const later = (fn) => { clearTimeout(t); t = setTimeout(fn, 200); };
      q('size').onchange = (e) => {
        if (e.target.value === 'custom') { root.querySelector('[data-k="custom"]').classList.remove('hide'); return; }
        const [w, h] = e.target.value.split('x').map(Number);
        const sameAspect = designSize(w, h).h === designSize(sc.w, sc.h).h;
        const next = Object.assign({}, sc, { w, h });
        patch(Object.assign({ w, h }, sameAspect ? {} : { game: preset('fit', layout, next), auto: true }));
      };
      ['w', 'h'].forEach((k) => { const el = q(k); if (el) el.onchange = () => { const w = Number(q('w').value), h = Number(q('h').value); if (w > 100 && h > 100) patch({ w, h, game: preset('fit', layout, Object.assign({}, sc, { w, h })), auto: true }); }; });
      q('src').onchange = (e) => { const [w, h] = e.target.value.split('x').map(Number); api.post('/api/settings', { screen: { src: { w, h } } }).then(() => opt.onChange && opt.onChange()); };
      q('auto').onchange = (e) => patch({ auto: e.target.checked });
      const mv = q('mv'); if (mv) mv.onchange = (e) => patch({ mapView: { on: e.target.checked } });
      root.querySelectorAll('[data-p]').forEach((b) => (b.onclick = () => patch({ game: preset(b.dataset.p, layout, sc), auto: true })));
      ['zoom', 'fx', 'fy'].forEach((k) => { const el = q(k); if (el) el.oninput = () => { el.nextElementSibling.textContent = k === 'zoom' ? Number(el.value).toFixed(2) + 'x' : Math.round(el.value * 100) + '%'; later(() => patch({ game: { [k]: Number(el.value) } })); }; });
      const cp = root.querySelector('[data-copy-obs]'); if (cp) cp.onclick = () => { navigator.clipboard.writeText(root.querySelector('.obs').textContent); cp.textContent = 'copied'; setTimeout(() => (cp.textContent = 'copy numbers'), 1200); };
    }

    // re-render only when the saved screen settings changed and the user is not mid-edit
    function refresh(newLayout) {
      if (newLayout) layout = newLayout;
      const sig = layout + JSON.stringify(getStatus().screen);
      if (sig === lastSig) return;
      if (root.contains(document.activeElement) && document.activeElement.matches('input[type=range],input[type=number]')) return;
      lastSig = sig; build();
    }
    return { refresh, setLayout: (l) => { layout = l; lastSig = ''; refresh(); } };
  }

  return { mount, preset };
})();
