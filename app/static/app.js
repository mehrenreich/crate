'use strict';

/* ================= helpers ================= */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const keyOf = it => `${it.type}:${it.id}`;

function fmtBytes(b) {
  if (b == null) return '–';
  if (b >= 1e9) return (b / 1e9).toLocaleString('de-DE', { maximumFractionDigits: 1 }) + ' GB';
  if (b >= 1e6) return Math.round(b / 1e6).toLocaleString('de-DE') + ' MB';
  return Math.max(0, Math.round(b / 1e3)) + ' KB';
}
function fmtDur(s) {
  s = Math.round(s || 0);
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}
function fmtLong(s) {
  const h = Math.floor(s / 3600), m = Math.round(s % 3600 / 60);
  return h ? `${h} Std. ${m} Min.` : `${m} Min.`;
}
const estBytes = (dur, kbps) => dur * kbps * 125 * 1.02;

async function api(path, opts = {}) {
  const r = await fetch('/api' + path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (r.status === 401) { showLogin(); throw new Error('Nicht bei TIDAL angemeldet'); }
  if (!r.ok) {
    let msg = r.statusText;
    try { const d = (await r.json()).detail; msg = typeof d === 'string' ? d : (d?.[0]?.msg || msg); } catch { }
    throw new Error(msg || 'Fehler');
  }
  return r.json();
}

function toast(msg, err = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (err ? ' err' : '');
  t.textContent = msg;
  $('#toasts').append(t);
  setTimeout(() => { t.style.transition = 'opacity .3s'; t.style.opacity = 0; setTimeout(() => t.remove(), 300); }, err ? 6000 : 3200);
}

/* ================= state ================= */
const S = {
  lib: {},                 // kind -> items
  items: new Map(),        // key -> item (everything rendered so far)
  sel: new Map(),          // key -> item
  buckets: [], disk: null,
  bucketKeys: {},          // item key -> [bucket names]
  jobs: [],
  settings: null,
  search: '', sort: localStorage.sort || 'added',
  detail: null,
};

const LIB = {
  albums: { title: 'Alben', empty: 'Keine Alben in deiner Sammlung.' },
  playlists: { title: 'Playlists', empty: 'Keine Playlists gefunden.' },
  artists: { title: 'Künstler', empty: 'Du folgst noch keinen Künstlern.' },
  tracks: { title: 'Titel', empty: 'Keine Lieblingstitel gespeichert.' },
};

/* ================= rendering primitives ================= */
function initials(t) { return esc((t || '?').trim().charAt(0).toUpperCase()); }
function coverHtml(it, cls = '') {
  return `<div class="cover ${it.type === 'artist' ? 'round' : ''} ${cls}">
    ${it.cover ? `<img loading="lazy" src="${esc(it.cover)}" alt="">` : `<div class="ph">${initials(it.title)}</div>`}
    ${inBucketBadge(it)}
  </div>`;
}
function inBucketBadge(it) {
  const names = S.bucketKeys[keyOf(it)];
  if (!names) return '';
  return `<span class="in-bucket" title="Bereits in: ${esc(names.join(', '))}"><i class="ic ic-bucket"></i>${names.length > 1 ? names.length : ''}</span>`;
}
function remember(it) { S.items.set(keyOf(it), it); return it; }

function subtitleOf(it) {
  if (it.type === 'album') return [it.subtitle, it.year].filter(Boolean).join(' · ');
  if (it.type === 'playlist') return `${it.tracks ?? '?'} Titel · ${it.subtitle}`;
  return it.subtitle || '';
}
function card(it) {
  remember(it);
  const k = keyOf(it);
  return `<div class="card ${S.sel.has(k) ? 'selected' : ''}" data-key="${esc(k)}">
    <div class="check" data-act="toggle" title="Auswählen"></div>
    ${coverHtml(it)}
    <div class="meta"><div class="t ellipsis" title="${esc(it.title)}">${esc(it.title)}</div>
    <div class="s ellipsis">${esc(subtitleOf(it))}</div></div>
  </div>`;
}
function trackTable(tracks, { showAlbum = true, numbered = false } = {}) {
  if (!tracks.length) return `<div class="empty">Keine Titel.</div>`;
  return `<table class="tracks"><thead><tr><th style="width:36px"></th><th class="num">#</th><th>Titel</th>
    ${showAlbum ? '<th>Album</th>' : ''}<th class="dur">Dauer</th></tr></thead><tbody>
    ${tracks.map((t, i) => {
      remember(t);
      const k = keyOf(t);
      return `<tr class="row ${S.sel.has(k) ? 'selected' : ''} ${t.available === false ? 'na' : ''}" data-key="${esc(k)}" data-act="toggle">
        <td><span class="cb"></span></td>
        <td class="num">${numbered ? t.track_num : i + 1}</td>
        <td><div class="title-cell">${showAlbum ? (t.cover ? `<img class="thumb" loading="lazy" src="${esc(t.cover)}">` : '<span class="thumb"></span>') : ''}
          <div><div class="ellipsis">${esc(t.title)} ${S.bucketKeys[k] ? '<span class="chip accent">im Bucket</span>' : ''}</div>
          <div class="muted ellipsis" style="font-size:13px">${esc(t.subtitle)}</div></div></div></td>
        ${showAlbum ? `<td class="muted ellipsis" style="max-width:260px">${esc(t.album)}</td>` : ''}
        <td class="dur">${fmtDur(t.duration)}</td></tr>`;
    }).join('')}</tbody></table>`;
}
const loader = () => `<div class="loader"></div>`;
const skeletonGrid = () => `<div class="grid">${Array(12).fill('<div><div class="cover skel"></div><div class="skel" style="height:12px;margin-top:12px;border-radius:4px;width:80%"></div></div>').join('')}</div>`;

/* ================= router ================= */
function currentRoute() {
  const [view = 'albums', id] = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  return { view: view || 'albums', id };
}
window.addEventListener('hashchange', () => { S.search = ''; $('#search').value = ''; render(); $('#view').scrollTop = 0; });

async function render() {
  const { view, id } = currentRoute();
  $$('nav a').forEach(a => a.classList.toggle('active', a.dataset.nav === view));
  const isLib = view in LIB;
  $('#search-wrap').classList.toggle('hidden', !isLib);
  $('#sort').classList.toggle('hidden', !isLib);
  $('#refresh-btn').classList.toggle('hidden', !isLib);
  $('#back-btn').classList.toggle('hidden', !id);
  const v = $('#view');
  try {
    if (isLib) return await renderLibrary(view);
    if (['album', 'playlist', 'artist'].includes(view)) return await renderDetail(view, id);
    if (view === 'buckets') return renderBuckets();
    if (view === 'bucket') return await renderBucket(id);
    if (view === 'downloads') return renderJobs();
    if (view === 'settings') return renderSettings();
    if (view === 'ai') return await renderAI();
    location.hash = '#/albums';
  } catch (e) {
    v.innerHTML = `<div class="empty"><h3>Das hat nicht geklappt</h3>${esc(e.message)}</div>`;
  }
}
function setTitle(t) { $('#view-title').textContent = t; document.title = `${t} · Crate`; }

/* ================= library ================= */
async function loadLib(kind, refresh = false) {
  const data = await api(`/library/${kind}${refresh ? '?refresh=true' : ''}`);
  data.forEach((it, i) => { it._i = i; remember(it); });
  S.lib[kind] = data;
  const c = $(`[data-count="${kind}"]`); if (c) c.textContent = data.length;
  return data;
}
async function renderLibrary(kind, refresh = false) {
  setTitle(LIB[kind].title);
  const v = $('#view');
  if (!S.lib[kind] || refresh) {
    v.innerHTML = kind === 'tracks' ? loader() : skeletonGrid();
    await loadLib(kind, refresh);
    if (currentRoute().view !== kind) return;
  }
  let items = S.lib[kind];
  const q = S.search.trim().toLowerCase();
  if (q) items = items.filter(it => `${it.title} ${it.subtitle} ${it.album || ''}`.toLowerCase().includes(q));
  const cmp = new Intl.Collator('de').compare;
  if (S.sort === 'title') items = [...items].sort((a, b) => cmp(a.title, b.title));
  else if (S.sort === 'artist') items = [...items].sort((a, b) => cmp(a.subtitle || '', b.subtitle || '') || cmp(a.title, b.title));
  if (!items.length) { v.innerHTML = `<div class="empty"><h3>Nichts gefunden</h3>${q ? 'Keine Treffer für deine Suche.' : LIB[kind].empty}</div>`; return; }
  v.innerHTML = kind === 'tracks' ? trackTable(items) : `<div class="grid">${items.map(card).join('')}</div>`;
}

/* ================= detail ================= */
async function renderDetail(type, id) {
  const v = $('#view');
  v.innerHTML = loader();
  setTitle({ album: 'Album', playlist: 'Playlist', artist: 'Künstler' }[type]);
  const d = await api(`/${type}/${encodeURIComponent(id)}`);
  if (currentRoute().id !== id) return;
  S.detail = d;
  const self = remember({ ...(S.items.get(`${type}:${id}`) || {}), ...d, items: undefined, albums: undefined, singles: undefined, top_tracks: undefined });
  const k = keyOf(self);
  const selected = S.sel.has(k);
  const kindLabel = { album: 'Album', playlist: 'Playlist', artist: 'Künstler' }[type];
  let meta = '';
  if (type !== 'artist') meta = `${esc(d.subtitle)}${d.year ? ' · ' + d.year : ''} · ${d.items.length} Titel · ${fmtLong(d.duration)}`;
  else meta = `${d.albums.length} Alben · ${d.singles.length} EPs & Singles`;
  const selLabel = type === 'artist' ? 'Alle Alben auswählen' : (type === 'album' ? 'Ganzes Album auswählen' : 'Ganze Playlist auswählen');

  let body = '';
  if (type === 'artist') {
    body += d.top_tracks.length ? `<div class="section-title">Beliebte Titel</div>${trackTable(d.top_tracks)}` : '';
    body += d.albums.length ? `<div class="section-title">Alben</div><div class="grid">${d.albums.map(card).join('')}</div>` : '';
    body += d.singles.length ? `<div class="section-title">EPs & Singles</div><div class="grid">${d.singles.map(card).join('')}</div>` : '';
  } else {
    body = `<div class="section-title">Titel <span class="muted" style="font-size:13px;font-weight:500">oder einzelne Titel auswählen</span></div>
      ${trackTable(d.items, { showAlbum: type === 'playlist', numbered: type === 'album' })}`;
  }
  v.innerHTML = `<div class="hero">
      ${coverHtml(self)}
      <div style="min-width:0"><div class="kind">${kindLabel}</div><h2>${esc(d.title)}</h2>
        <div class="muted">${meta}</div>
        <div class="actions"><button class="btn ${selected ? '' : 'primary'}" data-act="toggle-self" data-key="${esc(k)}">
          ${selected ? '✓ Ausgewählt' : selLabel}</button>
          ${S.bucketKeys[k] ? `<span class="chip accent" style="align-self:center">In: ${esc(S.bucketKeys[k].join(', '))}</span>` : ''}
        </div></div></div>${body}`;
}

/* ================= selection & tray ================= */
function toggleSel(key) {
  const it = S.items.get(key);
  if (!it) return;
  if (S.sel.has(key)) S.sel.delete(key); else S.sel.set(key, it);
  $$(`[data-key="${CSS.escape(key)}"]`).forEach(el => {
    el.classList.toggle('selected', S.sel.has(key));
    if (el.dataset.act === 'toggle-self') {
      el.classList.toggle('primary', !S.sel.has(key));
      el.textContent = S.sel.has(key) ? '✓ Ausgewählt' : 'Auswählen';
    }
  });
  updateTray();
}
function updateTray() {
  const n = S.sel.size;
  $('#tray').classList.toggle('open', n > 0);
  if (!n) return;
  const items = [...S.sel.values()];
  const counts = {};
  items.forEach(i => counts[i.type] = (counts[i.type] || 0) + 1);
  const label = { album: ['Album', 'Alben'], playlist: ['Playlist', 'Playlists'], artist: ['Künstler', 'Künstler'], track: ['Titel', 'Titel'] };
  $('#tray-count').textContent = Object.entries(counts).map(([t, c]) => `${c} ${label[t][c > 1 ? 1 : 0]}`).join(' · ') + ' ausgewählt';
  const sel = $('#tray-bucket');
  const prev = sel.value || localStorage.lastBucket;
  sel.innerHTML = S.buckets.length
    ? S.buckets.map(b => `<option value="${b.id}">${esc(b.name)} · ${fmtBytes(b.size_bytes - b.used_bytes)} frei</option>`).join('')
    : '<option value="">Kein Bucket – erst anlegen</option>';
  if (S.buckets.some(b => b.id === prev)) sel.value = prev;
  const b = S.buckets.find(x => x.id === sel.value);
  const dur = items.reduce((s, i) => s + (i.type === 'artist' ? 0 : (i.duration || 0)), 0);
  const est = b ? estBytes(dur, b.bitrate) : 0;
  const free = b ? b.size_bytes - b.used_bytes : 0;
  const unknown = counts.artist ? ' + Künstler (Größe vorab unbekannt)' : '';
  $('#tray-est').innerHTML = b
    ? `≈ ${fmtBytes(est)}${unknown} · <span class="${est > free ? 'over' : ''}">${fmtBytes(free)} frei in „${esc(b.name)}“</span>`
    : 'Lege zuerst einen Bucket an.';
  $('#tray-go').textContent = b ? 'In Bucket laden' : 'Bucket anlegen';
}
async function submitSelection() {
  const bid = $('#tray-bucket').value;
  if (!bid) return bucketModal();
  localStorage.lastBucket = bid;
  const items = [...S.sel.values()].map(({ type, id, title, subtitle, cover }) => ({ type, id, title, subtitle: subtitle || '', cover }));
  try {
    await api('/jobs', { method: 'POST', body: { bucket_id: bid, items } });
    toast(`${items.length} ${items.length > 1 ? 'Einträge' : 'Eintrag'} zur Download-Warteschlange hinzugefügt`);
    S.sel.clear();
    $$('.selected').forEach(el => el.classList.remove('selected'));
    updateTray();
    if (currentRoute().id) render();
    pollJobs();
  } catch (e) { toast(e.message, true); }
}

/* ================= buckets ================= */
async function loadBuckets() {
  const d = await api('/buckets');
  S.buckets = d.buckets; S.disk = d.disk;
  const map = {};
  await Promise.all(S.buckets.map(async b => {
    try {
      const det = await api(`/buckets/${b.id}`);
      det.items.forEach(it => (map[it.key] ||= []).push(b.name));
    } catch { }
  }));
  S.bucketKeys = map;
  renderMiniBuckets();
  updateTray();
}
function meterCls(b) { const r = b.used_bytes / b.size_bytes; return r >= .98 ? 'full' : r >= .85 ? 'warn' : ''; }
function meter(b, cls = '') {
  return `<div class="meter ${cls} ${meterCls(b)}"><div style="width:${Math.min(100, b.used_bytes / b.size_bytes * 100).toFixed(1)}%"></div></div>`;
}
function renderMiniBuckets() {
  $('#mini-buckets').innerHTML = S.buckets.slice(0, 3).map(b => `<a class="mini-bucket" href="#/bucket/${b.id}">
    <div class="row"><b class="ellipsis">${esc(b.name)}</b><span>${fmtBytes(b.used_bytes)} / ${fmtBytes(b.size_bytes)}</span></div>${meter(b)}</a>`).join('<div style="height:10px"></div>');
}
function renderBuckets() {
  setTitle('Buckets');
  const v = $('#view');
  v.innerHTML = `<p class="muted" style="margin:-6px 0 22px;max-width:720px">Ein Bucket ist ein Ordner mit Größenlimit – z. B. passend zu deinem USB-Stick.
    Ausgewählte Musik wird als MP3 hineingeladen. Den Ordner kopierst du anschließend auf den Stick (oder lädst ihn als ZIP herunter).</p>
    <div class="bucket-grid">${S.buckets.map(b => `
      <div class="panel bucket-card" data-act="open-bucket" data-id="${b.id}">
        <h3><span class="stick"><i class="ic ic-bucket"></i></span><span class="ellipsis">${esc(b.name)}</span>
          ${b.busy ? '<span class="status running" style="margin-left:auto">lädt …</span>' : ''}</h3>
        ${meter(b, 'lg')}
        <div class="stats"><span><b>${fmtBytes(b.used_bytes)}</b> von ${fmtBytes(b.size_bytes)}</span><span>${fmtBytes(Math.max(0, b.size_bytes - b.used_bytes))} frei</span></div>
        <div class="chips"><span class="chip">${b.item_count} Einträge</span><span class="chip">${b.file_count} MP3s</span><span class="chip accent">${b.bitrate} kbit/s</span>${b.ai ? '<span class="chip new">✦ KI</span>' : ''}</div>
      </div>`).join('')}
      <div class="panel bucket-card new" data-act="new-bucket"><div class="plus">+</div>Neuer Bucket</div>
    </div>
    ${S.disk ? `<p class="hint" style="margin-top:22px">Speicherplatz auf dem Server: ${fmtBytes(S.disk.free)} frei von ${fmtBytes(S.disk.total)}</p>` : ''}`;
}
async function renderBucket(id) {
  const v = $('#view');
  if (!v.querySelector('.bucket-detail')) v.innerHTML = loader();
  const b = await api(`/buckets/${id}`);
  if (currentRoute().id !== id) return;
  setTitle(b.name);
  const icon = { album: 'ic-album', playlist: 'ic-playlist', artist: 'ic-artist', track: 'ic-track' };
  const label = { album: 'Album', playlist: 'Playlist', artist: 'Künstler', track: 'Titel' };
  v.innerHTML = `<div class="bucket-detail">
    <div class="panel" style="display:flex;flex-direction:column;gap:14px;margin-bottom:26px">
      <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap">
        <div style="flex:1;min-width:220px"><div class="stats" style="margin-bottom:8px"><span><b style="font-size:20px">${fmtBytes(b.used_bytes)}</b> von ${fmtBytes(b.size_bytes)} belegt</span>
          <span>${fmtBytes(Math.max(0, b.size_bytes - b.used_bytes))} frei</span></div>${meter(b, 'lg')}</div>
      </div>
      <div class="chips"><span class="chip">${b.item_count} Einträge</span><span class="chip">${b.file_count} MP3s</span>
        <span class="chip accent">MP3 ${b.bitrate} kbit/s</span>${b.ai ? '<span class="chip new">✦ KI</span>' : ''}${b.busy ? '<span class="status running">Downloads laufen …</span>' : ''}</div>
      <div><div class="hint" style="margin-bottom:6px">Ordner (im Container) – liegt auf dem Host unter <code>./data/buckets/${esc(b.folder)}</code></div>
        <div class="path">${esc(b.path)}</div></div>
      <div style="display:flex;gap:10px;flex-wrap:wrap">
        <button class="btn primary" data-act="usb-sync" data-id="${b.id}" ${b.file_count && !b.busy ? '' : 'disabled'} title="${b.busy ? 'Erst wenn die Downloads fertig sind' : ''}">⇢ Auf USB-Stick übertragen</button>
        <button class="btn" data-act="tidal-playlist" data-id="${b.id}" ${b.file_count && !b.busy ? '' : 'disabled'}>♫ ${b.tidal_playlist_id ? 'TIDAL-Playlist aktualisieren' : 'Als TIDAL-Playlist speichern'}</button>
        ${b.tidal_playlist_id ? `<a class="btn ghost" href="https://tidal.com/playlist/${esc(b.tidal_playlist_id)}" target="_blank" rel="noopener">In TIDAL öffnen ↗</a>` : ''}
        <a class="btn" href="/api/buckets/${b.id}/zip" ${b.file_count ? '' : 'onclick="return false" style="opacity:.5;pointer-events:none"'}>ZIP herunterladen</a>
        <button class="btn" data-act="edit-bucket" data-id="${b.id}">Bearbeiten</button>
        <div class="spacer"></div>
        <button class="btn danger" data-act="delete-bucket" data-id="${b.id}">Bucket löschen</button>
      </div>
    </div>
    ${b.ai?.intro ? `<p class="muted" style="max-width:760px;margin:-8px 0 0"><span style="color:#a78bfa">✦</span> ${esc(b.ai.intro)}</p>` : ''}
    <div class="section-title">Inhalt</div>
    ${b.items.length ? `<div class="item-list">${b.items.map(it => `
      <div class="item-row ${it.type}">
        ${it.cover ? `<img src="${esc(it.cover)}" loading="lazy">` : '<span class="ph-sm"></span>'}
        <div class="grow"><div class="t ellipsis">${esc(it.title)}</div>
          <div class="muted ellipsis" style="font-size:13px"><i class="ic ${icon[it.type]}" style="display:inline-block;width:12px;height:12px;vertical-align:-1px"></i>
          ${label[it.type]} · ${esc(it.subtitle || '')} · ${it.file_count} Titel · ${fmtBytes(it.size)}</div></div>
        <div class="row-actions">
          ${it.type !== 'track' ? `<button class="btn sm" data-act="resync" data-bucket="${b.id}" data-type="${it.type}" data-id="${esc(it.id)}" title="Neue Titel nachladen, entfernte löschen">Aktualisieren</button>` : ''}
          <button class="btn sm danger" data-act="remove-item" data-bucket="${b.id}" data-key="${esc(it.key)}" data-title="${esc(it.title)}">Entfernen</button>
        </div>
      </div>`).join('')}</div>`
      : `<div class="empty"><h3>Noch leer</h3>Wähle in deiner Bibliothek Alben, Playlists oder Künstler aus und lade sie in diesen Bucket.</div>`}
  </div>`;
}

function bucketModal(b = null) {
  const sticks = [8, 16, 32, 64, 128, 256];
  const sizeGB = b ? +(b.size_bytes / 1e9).toFixed(1) : 14.5;
  const br = b ? b.bitrate : 320;
  openModal(`<h2>${b ? 'Bucket bearbeiten' : 'Neuer Bucket'}</h2>
    <div class="field"><label>Name</label><input type="text" id="m-name" maxlength="60" value="${esc(b?.name || 'Auto')}" placeholder="z. B. Auto"></div>
    <div class="field"><label>Größe (GB)</label><input type="number" id="m-size" min="0.1" step="0.1" value="${sizeGB}">
      <div class="presets">${sticks.map(s => `<button class="preset" data-stick="${s}">${s} GB Stick</button>`).join('')}</div>
      <div class="hint">Preset nutzt ~92 % der Stick-Kapazität (Dateisystem & Reserve).</div></div>
    <div class="field"><label>MP3-Qualität</label><div class="seg" id="m-br">${[128, 192, 256, 320].map(x => `<button data-br="${x}" class="${x === br ? 'on' : ''}">${x} kbit/s</button>`).join('')}</div>
      <div class="hint" id="m-br-hint"></div></div>
    <div class="foot"><button class="btn ghost" data-close>Abbrechen</button><button class="btn primary" id="m-save">${b ? 'Speichern' : 'Anlegen'}</button></div>`,
    m => {
      const hint = () => {
        const bits = +$('.seg button.on', m).dataset.br;
        const hours = (+$('#m-size', m).value * 1e9) / (bits * 125 * 3600);
        $('#m-br-hint', m).textContent = `Passt ca. ${Math.round(hours)} Stunden Musik (≈ ${Math.round(hours * 15)} Titel).`;
      };
      $$('.preset', m).forEach(p => p.onclick = () => { $('#m-size', m).value = (p.dataset.stick * 0.92).toFixed(1); hint(); });
      $$('.seg button', m).forEach(x => x.onclick = () => { $$('.seg button', m).forEach(y => y.classList.remove('on')); x.classList.add('on'); hint(); });
      $('#m-size', m).oninput = hint; hint();
      $('#m-save', m).onclick = async () => {
        const body = { name: $('#m-name', m).value.trim(), size_bytes: Math.round(+$('#m-size', m).value * 1e9), bitrate: +$('.seg button.on', m).dataset.br };
        if (!body.name || !(body.size_bytes > 0)) return toast('Bitte Name und Größe angeben', true);
        try {
          const res = b ? await api(`/buckets/${b.id}`, { method: 'PATCH', body }) : await api('/buckets', { method: 'POST', body });
          closeModal();
          if (!b) localStorage.lastBucket = res.id;
          await loadBuckets();
          toast(b ? 'Bucket gespeichert' : `Bucket „${res.name}“ angelegt`);
          render();
        } catch (e) { toast(e.message, true); }
      };
      setTimeout(() => $('#m-name', m).select(), 50);
    });
}

function playlistModal(b) {
  const again = !!b.tidal_playlist_id;
  const title = b.ai?.headline || b.name;
  const desc = b.ai?.intro || `Für unterwegs – ${b.file_count} Titel, zusammengestellt mit Crate.`;
  openModal(`<h2>${again ? 'TIDAL-Playlist aktualisieren' : 'Als TIDAL-Playlist speichern'}</h2>
    <p class="muted" style="margin-top:-6px">${again
      ? 'Die bereits gespeicherte Playlist bekommt den aktuellen Inhalt des Buckets.'
      : `Legt in deinem TIDAL-Konto eine Playlist mit den ${b.file_count} Titeln dieses Buckets an – so hast du die Auswahl auch in der TIDAL-App.`}</p>
    <div class="field"><label>Name</label><input type="text" id="pl-title" maxlength="100" value="${esc(title)}"></div>
    <div class="field"><label>Beschreibung</label><textarea id="pl-desc" maxlength="500" rows="3" class="ta">${esc(desc.slice(0, 500))}</textarea></div>
    <div class="foot"><button class="btn ghost" data-close>Abbrechen</button><button class="btn primary" id="pl-save">${again ? 'Aktualisieren' : 'Speichern'}</button></div>`, m => {
    $('#pl-save', m).onclick = async () => {
      const btn = $('#pl-save', m); btn.disabled = true; btn.textContent = 'Speichere …';
      try {
        const r = await api(`/buckets/${b.id}/tidal-playlist`, { method: 'POST', body: { title: $('#pl-title', m).value.trim(), description: $('#pl-desc', m).value.trim() } });
        await loadBuckets();
        delete S.lib.playlists;
        openModal(`<h2>${r.updated ? 'Playlist aktualisiert' : 'Playlist gespeichert'} ✓</h2>
          <p class="muted">${r.added} von ${r.total} Titeln sind jetzt in deiner TIDAL-Playlist${r.added < r.total ? ' (einige Titel sind bei TIDAL nicht mehr verfügbar)' : ''}.</p>
          <div class="foot"><button class="btn ghost" data-close>Schließen</button><a class="btn primary" href="${esc(r.url)}" target="_blank" rel="noopener">In TIDAL öffnen ↗</a></div>`);
        if (currentRoute().view === 'bucket') renderBucket(b.id);
      } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = again ? 'Aktualisieren' : 'Speichern'; }
    };
  });
}

/* ================= jobs ================= */
const STATUS = { queued: 'Wartet', resolving: 'Wird vorbereitet', running: 'Lädt', done: 'Fertig', partial: 'Teilweise', full: 'Bucket voll', cancelled: 'Abgebrochen', error: 'Fehler' };
let pollTimer = null, lastActive = 0;
async function pollJobs() {
  clearTimeout(pollTimer);
  try {
    const jobs = await api('/jobs');
    const active = jobs.filter(j => !j.finished).length;
    const finishedNow = S.jobs.some(o => !o.finished && jobs.find(j => j.id === o.id)?.finished);
    S.jobs = jobs;
    const badge = $('#jobs-badge');
    badge.textContent = active; badge.classList.toggle('hidden', !active);
    const { view, id } = currentRoute();
    if (view === 'downloads') renderJobs();
    if (finishedNow || (active && Date.now() - lastActive > 8000)) {
      lastActive = Date.now();
      await loadBuckets();
      if (view === 'buckets') renderBuckets();
      if (view === 'bucket') renderBucket(id);
    }
    pollTimer = setTimeout(pollJobs, active ? 1500 : 6000);
  } catch { pollTimer = setTimeout(pollJobs, 8000); }
}
function renderJobs() {
  setTitle('Downloads');
  const v = $('#view');
  if (!S.jobs.length) { v.innerHTML = `<div class="empty"><h3>Keine Downloads</h3>Wähle Musik aus und lade sie in einen Bucket.</div>`; return; }
  const bname = id => S.buckets.find(b => b.id === id)?.name || '?';
  const anyDone = S.jobs.some(j => j.finished);
  v.innerHTML = `<div style="display:flex;justify-content:flex-end;margin:-8px 0 14px">${anyDone ? '<button class="btn sm ghost" data-act="clear-jobs">Erledigte ausblenden</button>' : ''}</div>
  ${S.jobs.map(j => {
    const pct = j.total ? j.done / j.total * 100 : (j.status === 'done' ? 100 : 0);
    const sub = j.finished
      ? [j.total && `${j.done - j.skipped - j.failed} neu geladen`, j.skipped && `${j.skipped} schon vorhanden`, j.failed && `${j.failed} fehlgeschlagen`, j.message].filter(Boolean).join(' · ')
      : j.status === 'running' ? `${j.done} / ${j.total} · ${j.current}` : j.status === 'resolving' ? 'Titelliste wird geladen …' : 'In der Warteschlange';
    return `<div class="job">
      ${j.cover ? `<img src="${esc(j.cover)}">` : '<span class="ph-sm"></span>'}
      <div class="grow">
        <div class="head"><div class="ellipsis"><span class="t">${esc(j.title || j.item_id)}</span> <span class="muted">· ${esc(j.subtitle)} → ${esc(bname(j.bucket_id))}</span></div>
          <span class="status ${j.status}">${STATUS[j.status] || j.status}</span></div>
        <div class="meter ${j.status === 'full' || j.status === 'partial' ? 'warn' : ''}"><div style="width:${pct}%"></div></div>
        <div class="sub ellipsis">${esc(sub)}</div>
        ${j.errors.length ? `<details><summary>${j.errors.length} Fehler anzeigen</summary><ul class="errors">${j.errors.map(e => `<li>${esc(e.track)}: ${esc(e.error)}</li>`).join('')}</ul></details>` : ''}
      </div>
      ${!j.finished ? `<button class="btn sm ghost" data-act="cancel-job" data-id="${j.id}">Abbrechen</button>` : ''}
    </div>`;
  }).join('')}`;
}

/* ================= AI recommendations ================= */
const AI_CHIPS = ['Pendeln am Morgen', 'Lange Autobahnfahrt', 'Nachtfahrt, eher ruhig', 'Gute-Laune-Roadtrip im Sommer',
  'Mit Kindern im Auto', 'Regen und Melancholie', 'Vergessene Schätze aus meiner Sammlung', 'Ähnlich wie meine Lieblingskünstler', 'Überrasch mich'];
S.ai = { status: null, result: null, loading: false, prompt: '', hours: '', bucket: null, off: new Set(), newStick: 16, newBr: 320, mode: localStorage.aiMode || 'library' };
const AI_MODES = [['library', 'Aus meiner Sammlung'], ['mix', 'Mix'], ['discover', 'Neues entdecken']];
const NEW = '__new';

async function renderAI() {
  setTitle('KI-Tipps');
  const v = $('#view');
  if (!S.ai.status) S.ai.status = await api('/ai/status');
  if (!S.ai.status.enabled) {
    v.innerHTML = `<div class="ai-hero"><h2>KI-Tipps einrichten</h2>
      <p class="muted" style="max-width:640px">Für die KI-Empfehlungen braucht die App einen Anthropic-API-Key.</p>
      ${keyFormHtml()}</div>`;
    bindKeyForm(renderAI);
    return;
  }
  const a = S.ai;
  if (a.bucket !== NEW && !S.buckets.some(b => b.id === a.bucket))
    a.bucket = S.buckets.some(b => b.id === localStorage.lastBucket) ? localStorage.lastBucket : (S.buckets[0]?.id || NEW);
  const bucketOpts = S.buckets.map(b => `<option value="${b.id}" ${b.id === a.bucket ? 'selected' : ''}>${esc(b.name)} · ${fmtBytes(b.size_bytes - b.used_bytes)} frei</option>`).join('')
    + `<option value="${NEW}" ${a.bucket === NEW ? 'selected' : ''}>＋ Neuer Bucket nur aus Tipps</option>`;
  const newOpts = a.bucket !== NEW ? '' : `Stick <select id="ai-stick">${[8, 16, 32, 64, 128].map(g => `<option value="${g}" ${a.newStick === g ? 'selected' : ''}>${g} GB</option>`).join('')}</select>
    MP3 <select id="ai-br">${[128, 192, 256, 320].map(x => `<option value="${x}" ${a.newBr === x ? 'selected' : ''}>${x} kbit/s</option>`).join('')}</select>`;
  const hoursOpts = [['', 'so viel wie reinpasst'], ['1', '≈ 1 Stunde'], ['2', '≈ 2 Stunden'], ['4', '≈ 4 Stunden'], ['8', '≈ 8 Stunden'], ['24', '≈ 24 Stunden']]
    .map(([h, l]) => `<option value="${h}" ${String(a.hours) === h ? 'selected' : ''}>${l}</option>`).join('');
  let body = '';
  if (a.loading) body = `<div class="ai-thinking"><div class="ai-orb"></div>Stöbert in deiner Sammlung …<div class="hint" style="margin-top:6px">Das dauert meist 10–30 Sekunden.</div></div>`;
  else if (a.result) body = aiResultHtml(a.result);
  v.innerHTML = `<div class="ai-hero">
      <h2>Was soll heute auf den Stick?</h2>
      <div class="muted">Beschreib die Fahrt oder deine Stimmung – die KI wählt aus deiner Sammlung oder entdeckt Neues auf TIDAL, passend zu deinem Geschmack und zum freien Platz.</div>
      <form class="ai-prompt" id="ai-form">
        <input type="text" id="ai-input" maxlength="1000" placeholder="z. B. Freitagabend nach Hamburg, 3 Stunden, gerne was zum Mitsingen" value="${esc(a.prompt)}">
        <button class="btn primary" type="submit" ${a.loading ? 'disabled' : ''}>✦ Vorschläge holen</button>
      </form>
      <div class="seg ai-mode" style="margin-top:16px;max-width:520px">${AI_MODES.map(([m, l]) => `<button type="button" data-act="ai-mode" data-mode="${m}" class="${a.mode === m ? 'on' : ''}">${l}</button>`).join('')}</div>
      <div class="ai-opts">Ziel <select id="ai-bucket">${bucketOpts}</select> ${newOpts} Menge <select id="ai-hours">${hoursOpts}</select></div>
      <div class="ai-chips">${AI_CHIPS.map(c => `<span class="ai-chip" data-act="ai-chip">${esc(c)}</span>`).join('')}</div>
    </div>${body}`;
  $('#ai-form').onsubmit = e => { e.preventDefault(); aiAsk(); };
  $('#ai-bucket').onchange = e => { a.bucket = e.target.value; renderAI(); };
  if ($('#ai-stick')) $('#ai-stick').onchange = e => { a.newStick = +e.target.value; };
  if ($('#ai-br')) $('#ai-br').onchange = e => { a.newBr = +e.target.value; };
  $('#ai-hours').onchange = e => { a.hours = e.target.value; };
  $('#ai-input').oninput = e => { a.prompt = e.target.value; };
}

function aiResultHtml(r) {
  if (!r.picks.length) return `<div class="empty"><h3>${esc(r.headline)}</h3>${esc(r.intro) || 'Keine passenden Vorschläge gefunden.'}</div>`;
  const b = r.newBucket ? { name: r.headline, bitrate: r.newBucket.bitrate } : S.buckets.find(x => x.id === r.bucket_id);
  const on = r.picks.filter(p => !S.ai.off.has(keyOf(p)));
  const dur = on.reduce((s, p) => s + (p.duration || 0), 0);
  const label = { album: 'Album', playlist: 'Playlist', track: 'Titel' };
  return `<div class="ai-result">
    <h3>${esc(r.headline)}</h3><p class="intro">${esc(r.intro)}</p>
    <div class="ai-bar">
      <button class="btn primary" data-act="ai-load" ${on.length ? '' : 'disabled'}>${r.newBucket
        ? `Neuen Bucket „${esc(r.headline)}“ anlegen & laden`
        : `${on.length} ${on.length === 1 ? 'Eintrag' : 'Einträge'} in „${esc(b?.name || '?')}“ laden`}</button>
      <button class="btn" data-act="ai-select" ${on.length ? '' : 'disabled'}>Zur Auswahl hinzufügen</button>
      <button class="btn ghost" data-act="ai-again">↻ Andere Vorschläge</button>
      <span class="muted" style="margin-left:auto">${fmtLong(dur)} · ≈ ${fmtBytes(estBytes(dur, b?.bitrate || 320))}${r.newBucket ? ` von ${fmtBytes(r.newBucket.size_bytes)}` : ''}</span>
    </div>
    ${r.picks.map(p => {
      remember(p);
      const k = keyOf(p);
      return `<div class="pick ${S.ai.off.has(k) ? 'off' : ''}" data-act="ai-toggle" data-key="${esc(k)}">
        <span class="cb ${S.ai.off.has(k) ? '' : 'on'}"></span>
        ${p.cover ? `<img src="${esc(p.cover)}" loading="lazy">` : '<span class="ph-sm"></span>'}
        <div class="grow"><div class="t ellipsis">${p.new ? '<span class="chip new">Neu</span> ' : ''}${esc(p.title)}</div>
          <div class="muted ellipsis" style="font-size:13px">${label[p.type]} · ${esc(p.subtitle)}${p.album ? ' · ' + esc(p.album) : ''}</div>
          <div class="why">${esc(p.reason)}</div></div>
        <div class="side">${fmtDur(p.duration)}</div>
      </div>`;
    }).join('')}
    ${r.not_found?.length ? `<p class="hint">${r.not_found.length} Vorschlag${r.not_found.length > 1 ? 'e' : ''} nicht auf TIDAL gefunden: ${esc(r.not_found.join(', '))}</p>` : ''}
    <p class="hint">Vorgeschlagen von ${esc(r.model)} · ${r.usage.input + r.usage.cache_read + r.usage.cache_write} Eingabe- / ${r.usage.output} Ausgabe-Tokens${r.usage.cache_read ? ' (Bibliothek aus dem Cache)' : ''}</p>
  </div>`;
}

async function aiAsk() {
  const a = S.ai;
  if (a.loading || !a.bucket) return;
  const isNew = a.bucket === NEW;
  const newBucket = isNew ? { size_bytes: Math.round(a.newStick * 0.92 * 1e9), bitrate: a.newBr } : null;
  a.loading = true; a.result = null; a.off = new Set();
  if (currentRoute().view === 'ai') renderAI();
  try {
    const body = { prompt: a.prompt, hours: a.hours ? +a.hours : null, mode: a.mode };
    if (isNew) Object.assign(body, { new_size_bytes: newBucket.size_bytes, new_bitrate: newBucket.bitrate });
    else body.bucket_id = a.bucket;
    const r = await api('/ai/recommend', { method: 'POST', body });
    a.result = { ...r, bucket_id: isNew ? null : a.bucket, newBucket };
  } catch (e) { toast(e.message, true); }
  a.loading = false;
  if (currentRoute().view === 'ai') renderAI();
  else if (a.result) toast('Deine KI-Vorschläge sind fertig ✦');
}

function aiChosen() { return S.ai.result.picks.filter(p => !S.ai.off.has(keyOf(p))); }

function keyFormHtml() {
  const st = S.ai.status || {};
  const state = st.source === 'ui' ? `<span class="chip accent">✓ Key hinterlegt ${esc(st.hint || '')}</span>`
    : st.source === 'env' ? `<span class="chip accent">✓ Key aus .env ${esc(st.hint || '')}</span>` : '<span class="chip">Kein Key hinterlegt</span>';
  return `<div class="key-form">
    <div style="margin-bottom:10px">${state}</div>
    <form class="ai-prompt" id="key-form" style="margin-top:0" autocomplete="off">
      <input type="password" id="ai-key" placeholder="${st.enabled ? 'Neuen Key eintragen, um ihn zu ersetzen' : 'sk-ant-…'}" autocomplete="off" spellcheck="false">
      <button class="btn primary" type="submit" id="key-save">Prüfen & speichern</button>
      ${st.source === 'ui' ? '<button class="btn danger" type="button" data-act="ai-del-key">Entfernen</button>' : ''}
    </form>
    <div class="hint" style="margin-top:8px">Den Key bekommst du in der Claude Console (platform.claude.com → API Keys); die Nutzung wird dort abgerechnet.
      Er wird nur auf deinem Server gespeichert (<code>data/secrets.json</code>) und nie wieder angezeigt.</div>
  </div>`;
}
function bindKeyForm(after) {
  const f = $('#key-form');
  if (!f) return;
  f.onsubmit = async e => {
    e.preventDefault();
    const key = $('#ai-key').value.trim();
    if (!key) return;
    const btn = $('#key-save'); btn.disabled = true; btn.textContent = 'Prüfe …';
    try {
      S.ai.status = await api('/ai/key', { method: 'PUT', body: { key } });
      toast('API-Key gespeichert – KI-Tipps sind bereit ✦');
      after();
    } catch (err) { toast(err.message, true); btn.disabled = false; btn.textContent = 'Prüfen & speichern'; }
  };
}

/* ================= settings ================= */
async function renderSettings() {
  setTitle('Einstellungen');
  if (!S.settings) S.settings = await api('/settings');
  if (!S.ai.status) S.ai.status = await api('/ai/status');
  const s = S.settings;
  $('#view').innerHTML = `<div class="settings">
    <div class="panel"><div class="section-title" style="margin-top:0">Download-Quelle</div>
      <p class="muted" style="margin-top:-6px">In welcher Qualität die Titel von TIDAL geladen werden, bevor sie zu MP3 konvertiert werden.
      Verlustfrei (FLAC) liefert die besten MP3s.</p>
      <div class="radio-list">${Object.entries(s.qualities).map(([k, l]) => `<div class="radio ${s.quality === k ? 'on' : ''}" data-act="quality" data-q="${k}"><span class="dot"></span>${esc(l)}</div>`).join('')}</div>
    </div>
    <div class="panel"><div class="section-title" style="margin-top:0">KI-Tipps (Claude)</div>${keyFormHtml()}</div>
    <div class="panel"><div class="section-title" style="margin-top:0">TIDAL-Konto</div>
      <div style="display:flex;align-items:center;gap:12px"><span class="avatar">${initials($('#user-name').textContent)}</span>
      <div class="grow" style="flex:1">${esc($('#user-name').textContent)}</div>
      <button class="btn danger" data-act="logout">Abmelden</button></div>
    </div>
    <p class="hint">Nur für deine persönliche Nutzung mit deinem eigenen TIDAL-Abo.</p></div>`;
  bindKeyForm(renderSettings);
}

/* ================= modal ================= */
function openModal(html, setup, sticky = false) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-bg ${sticky ? 'sticky' : ''}"><div class="modal">${html}</div></div>`;
  const bg = root.firstChild, m = $('.modal', root);
  if (!sticky) bg.addEventListener('mousedown', e => { if (e.target === bg) closeModal(); });
  $$('[data-close]', m).forEach(x => x.onclick = closeModal);
  setup?.(m);
}
function closeModal() { $('#modal-root').innerHTML = ''; }
function confirmModal(title, text, okLabel = 'Löschen') {
  return new Promise(res => openModal(`<h2>${esc(title)}</h2><p class="muted">${text}</p>
    <div class="foot"><button class="btn ghost" data-close>Abbrechen</button><button class="btn danger" id="m-ok">${esc(okLabel)}</button></div>`,
    m => { $('#m-ok', m).onclick = () => { closeModal(); res(true); }; $$('[data-close]', m).forEach(x => x.addEventListener('click', () => res(false))); }));
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('.modal-bg.sticky')) closeModal(); });

/* ================= events ================= */
$('#view').addEventListener('click', async e => {
  const actEl = e.target.closest('[data-act]');
  const act = actEl?.dataset.act;
  if (act === 'toggle') { e.stopPropagation(); return toggleSel(actEl.dataset.key || actEl.closest('[data-key]').dataset.key); }
  if (act === 'toggle-self') return toggleSel(actEl.dataset.key);
  if (act === 'new-bucket') return bucketModal();
  if (act === 'open-bucket') return location.hash = `#/bucket/${actEl.dataset.id}`;
  if (act === 'tidal-playlist') return playlistModal(S.buckets.find(b => b.id === actEl.dataset.id));
  if (act === 'usb-sync') return usbSyncDialog(S.buckets.find(b => b.id === actEl.dataset.id));
  if (act === 'edit-bucket') return bucketModal(S.buckets.find(b => b.id === actEl.dataset.id));
  if (act === 'delete-bucket') {
    const b = S.buckets.find(x => x.id === actEl.dataset.id);
    if (!await confirmModal('Bucket löschen?', `„${esc(b.name)}“ und alle ${b.file_count} MP3-Dateien darin werden gelöscht.`)) return;
    try { await api(`/buckets/${b.id}`, { method: 'DELETE' }); await loadBuckets(); location.hash = '#/buckets'; toast('Bucket gelöscht'); }
    catch (err) { toast(err.message, true); }
    return;
  }
  if (act === 'remove-item') {
    if (!await confirmModal('Aus Bucket entfernen?', `„${esc(actEl.dataset.title)}“ wird aus dem Bucket entfernt. Titel, die auch zu anderen Einträgen gehören, bleiben erhalten.`, 'Entfernen')) return;
    try { await api(`/buckets/${actEl.dataset.bucket}/items/${encodeURIComponent(actEl.dataset.key)}`, { method: 'DELETE' }); await loadBuckets(); render(); }
    catch (err) { toast(err.message, true); }
    return;
  }
  if (act === 'resync') {
    try {
      await api('/jobs', { method: 'POST', body: { bucket_id: actEl.dataset.bucket, items: [{ type: actEl.dataset.type, id: actEl.dataset.id }] } });
      toast('Aktualisierung gestartet'); pollJobs();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (act === 'ai-del-key') {
    if (!await confirmModal('API-Key entfernen?', 'Die KI-Tipps funktionieren danach erst wieder mit einem neuen Key.', 'Entfernen')) return;
    S.ai.status = await api('/ai/key', { method: 'DELETE' });
    toast('API-Key entfernt'); return render();
  }
  if (act === 'ai-mode') { S.ai.mode = localStorage.aiMode = actEl.dataset.mode; return renderAI(); }
  if (act === 'ai-chip') { S.ai.prompt = actEl.textContent; return aiAsk(); }
  if (act === 'ai-again') return aiAsk();
  if (act === 'ai-toggle') {
    const k = actEl.dataset.key;
    S.ai.off.has(k) ? S.ai.off.delete(k) : S.ai.off.add(k);
    return renderAI();
  }
  if (act === 'ai-select') {
    aiChosen().forEach(p => S.sel.set(keyOf(p), p));
    updateTray(); toast('Zur Auswahl hinzugefügt – unten kannst du den Bucket wählen.'); return;
  }
  if (act === 'ai-load') {
    const items = aiChosen().map(({ type, id, title, subtitle, cover }) => ({ type, id, title, subtitle: subtitle || '', cover }));
    try {
      const r = S.ai.result;
      let bid = r.bucket_id;
      if (r.newBucket) {
        const nb = await api('/buckets', { method: 'POST', body: { name: r.headline.slice(0, 60) || 'KI-Mix', ...r.newBucket,
          ai: { headline: r.headline.slice(0, 200), intro: (r.intro || '').slice(0, 2000), prompt: (S.ai.prompt || '').slice(0, 1000), mode: S.ai.mode } } });
        bid = nb.id; localStorage.lastBucket = bid; S.ai.bucket = bid;
        await loadBuckets();
        toast(`Bucket „${nb.name}“ angelegt`);
      }
      await api('/jobs', { method: 'POST', body: { bucket_id: bid, items } });
      toast(`${items.length} Einträge werden geladen`); S.ai.result = null; pollJobs(); location.hash = '#/downloads';
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (act === 'cancel-job') { await api(`/jobs/${actEl.dataset.id}/cancel`, { method: 'POST' }); return pollJobs(); }
  if (act === 'clear-jobs') { await api('/jobs', { method: 'DELETE' }); return pollJobs(); }
  if (act === 'quality') {
    S.settings = await api('/settings', { method: 'PUT', body: { quality: actEl.dataset.q } });
    toast('Einstellung gespeichert'); return renderSettings();
  }
  if (act === 'logout') {
    if (!await confirmModal('Abmelden?', 'Die gespeicherte TIDAL-Anmeldung wird entfernt. Buckets bleiben erhalten.', 'Abmelden')) return;
    await api('/logout', { method: 'POST' }); location.reload(); return;
  }
  const c = e.target.closest('.card');
  if (c) {
    const it = S.items.get(c.dataset.key);
    if (it.type === 'track') return toggleSel(c.dataset.key);
    location.hash = `#/${it.type}/${encodeURIComponent(it.id)}`;
  }
});

let searchT;
$('#search').addEventListener('input', e => {
  clearTimeout(searchT);
  searchT = setTimeout(() => { S.search = e.target.value; renderLibrary(currentRoute().view); }, 120);
});
$('#sort').value = S.sort;
$('#sort').addEventListener('change', e => { S.sort = localStorage.sort = e.target.value; render(); });
$('#refresh-btn').addEventListener('click', async e => {
  const btn = e.currentTarget; btn.classList.add('spin');
  try { await renderLibrary(currentRoute().view, true); toast('Bibliothek aktualisiert'); }
  catch (err) { toast(err.message, true); }
  btn.classList.remove('spin');
});
$('#back-btn').addEventListener('click', () => history.length > 1 ? history.back() : (location.hash = '#/albums'));
$('#tray-clear').addEventListener('click', () => { S.sel.clear(); $$('.selected').forEach(el => el.classList.remove('selected')); updateTray(); if (currentRoute().id) render(); });
$('#tray-bucket').addEventListener('change', e => { localStorage.lastBucket = e.target.value; updateTray(); });
$('#tray-go').addEventListener('click', submitSelection);

/* ================= login & boot ================= */
let loginPoll = null;
function showLogin() {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
}
$('#login-btn').addEventListener('click', async () => {
  try {
    const l = await api('/login', { method: 'POST' });
    $('#login-body').innerHTML = `<p class="muted" style="margin:0">Öffne den Link und bestätige diesen Code:</p>
      <div class="code">${esc(l.code)}</div>
      <a class="btn primary lg" href="${esc(l.url)}" target="_blank" rel="noopener">TIDAL-Anmeldung öffnen ↗</a>
      <div><span class="pulse">Warte auf Bestätigung …</span></div>`;
    clearInterval(loginPoll);
    loginPoll = setInterval(async () => {
      const s = await api('/status');
      if (s.logged_in) { clearInterval(loginPoll); boot(); }
      else if (s.login?.status === 'error') {
        clearInterval(loginPoll);
        $('#login-body').innerHTML = `<p style="color:var(--danger)">${esc(s.login.error)}</p><button class="btn primary lg" onclick="location.reload()">Nochmal versuchen</button>`;
      }
    }, 2000);
  } catch (e) { toast(e.message, true); }
});

async function boot() {
  const s = await api('/status');
  if (!s.logged_in) return showLogin();
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  const name = s.user?.name || 'TIDAL';
  $('#user-name').textContent = name;
  $('#user-avatar').textContent = name.charAt(0).toUpperCase();
  await loadBuckets().catch(() => { });
  pollJobs();
  render();
  // fill sidebar counts in the background
  ['albums', 'playlists', 'artists', 'tracks'].forEach(k => { if (!S.lib[k]) loadLib(k).catch(() => { }); });
}
boot().catch(e => { document.body.innerHTML = `<div class="empty"><h3>Server nicht erreichbar</h3>${esc(e.message)}</div>`; });
