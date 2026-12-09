'use strict';
/* Sync a bucket straight onto a USB stick from the browser (File System Access API, Chrome/Edge; Brave has it off by default).
 *
 * Safety: only files Crate itself wrote are ever deleted. They are recorded in a marker file
 * (.crate-sync.json) on the stick; anything else on the stick stays untouched. */

const USB_MARKER = '.crate-sync.json';
const usbSupported = () => 'showDirectoryPicker' in window && window.isSecureContext;

/* ---------- tiny IndexedDB key/value store (remembers the chosen stick folder per bucket) ---------- */
function usbDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('crate', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kvGet(k) {
  try {
    const db = await usbDb();
    return await new Promise(res => { const r = db.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result); r.onerror = () => res(undefined); });
  } catch { return undefined; }
}
async function kvSet(k, v) {
  try {
    const db = await usbDb();
    await new Promise(res => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = res; });
  } catch { }
}

/* ---------- filesystem helpers ---------- */
async function usbDir(root, parts, create, cache) {
  let d = root, path = '';
  for (const p of parts) {
    path += '/' + p;
    if (cache?.has(path)) { d = cache.get(path); continue; }
    d = await d.getDirectoryHandle(p, { create });
    cache?.set(path, d);
  }
  return d;
}
async function usbFileSize(root, rel, cache) {
  const parts = rel.split('/'), name = parts.pop();
  try {
    const d = await usbDir(root, parts, false, cache);
    return (await (await d.getFileHandle(name)).getFile()).size;
  } catch { return -1; }
}
async function usbReadMarker(root) {
  try {
    const f = await (await root.getFileHandle(USB_MARKER)).getFile();
    const m = JSON.parse(await f.text());
    return { bucket_id: m.bucket_id || null, bucket_name: m.bucket_name || '', files: m.files || {} };
  } catch { return null; }
}
async function usbWriteMarker(root, marker) {
  const w = await (await root.getFileHandle(USB_MARKER, { create: true })).createWritable();
  await w.write(JSON.stringify({ ...marker, updated: new Date().toISOString() }));
  await w.close();
}
async function usbRemove(root, rel, cache) {
  const parts = rel.split('/'), name = parts.pop();
  try { await (await usbDir(root, parts, false, cache)).removeEntry(name); } catch { }
}
async function usbPruneDirs(root, rels) {
  // remove folders that became empty, deepest first; never touches the stick root itself
  const dirs = new Set();
  rels.forEach(r => { const p = r.split('/'); p.pop(); while (p.length) { dirs.add(p.join('/')); p.pop(); } });
  for (const d of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length)) {
    const parts = d.split('/'), name = parts.pop();
    try {
      const parent = await usbDir(root, parts, false);
      const h = await parent.getDirectoryHandle(name);
      let empty = true;
      for await (const _ of h.keys()) { empty = false; break; }
      if (empty) await parent.removeEntry(name);
    } catch { }
  }
}
async function usbPermission(h) {
  const opts = { mode: 'readwrite' };
  if ((await h.queryPermission(opts)) === 'granted') return true;
  return (await h.requestPermission(opts)) === 'granted';
}

/* ---------- dialog ---------- */
async function usbSyncDialog(b) {
  if (!usbSupported()) {
    openModal(`<h2>Browser unterstützt das nicht</h2>
      <p class="muted">Direkt auf den USB-Stick schreiben geht nur in Chrome oder Edge (am Desktop) und nur über
      <code>http://localhost</code> oder HTTPS. Alternativ: ZIP herunterladen und auf den Stick entpacken.</p>
      <div class="foot"><button class="btn primary" data-close>OK</button></div>`);
    return;
  }
  const last = await kvGet('usb:' + b.id);
  openModal(`<h2>Auf USB-Stick übertragen</h2>
    <p class="muted" style="margin-top:-6px">Wähle den USB-Stick (oder einen Ordner darauf). Crate kopiert neue und geänderte MP3s
    und lässt schon vorhandene aus – auch ein Abbruch ist kein Problem.</p>
    <label class="radio on" style="margin:14px 0 6px;cursor:pointer" id="usb-del-wrap">
      <input type="checkbox" id="usb-del" checked style="accent-color:var(--accent)">
      <span>Titel vom Stick löschen, die nicht mehr im Bucket sind<br><span class="hint">Betrifft nur Dateien, die Crate selbst dorthin kopiert hat.</span></span>
    </label>
    <div class="foot" style="flex-wrap:wrap">
      <button class="btn ghost" data-close>Abbrechen</button>
      ${last ? `<button class="btn" id="usb-last">Wieder auf „${esc(last.name)}“</button>` : ''}
      <button class="btn primary" id="usb-pick">Stick auswählen …</button>
    </div>`, m => {
    const go = async handle => {
      const del = $('#usb-del', m).checked;
      try {
        if (!await usbPermission(handle)) return toast('Ohne Schreibrecht kann Crate nichts auf den Stick kopieren.', true);
      } catch (e) { return toast('Stick nicht erreichbar – ist er noch eingesteckt? Wähle ihn neu aus.', true); }
      await kvSet('usb:' + b.id, handle);
      usbRun(b, handle, del);
    };
    $('#usb-pick', m).onclick = async () => {
      try { await go(await window.showDirectoryPicker({ id: 'crate-usb', mode: 'readwrite', startIn: last || 'desktop' })); }
      catch (e) {
        if (e.name === 'AbortError') return;
        toast(e.name === 'SecurityError' || e.name === 'NotAllowedError'
          ? 'Dieser Ordner ist vom Browser gesperrt. Lege auf dem Stick einen Ordner an (z. B. „Musik“) und wähle diesen.'
          : e.message, true);
      }
    };
    if (last) $('#usb-last', m).onclick = () => go(last);
  });
}

/* ---------- the actual sync ---------- */
async function usbRun(b, root, deleteStale, replaceConfirmed = false) {
  const st = { cancel: false, ctrl: null };
  openModal(`<h2>Übertrage auf „${esc(root.name)}“</h2>
    <div class="muted" id="usb-phase">Vergleiche Dateien …</div>
    <div class="meter lg" style="margin:16px 0 10px"><div id="usb-bar" style="width:0%"></div></div>
    <div class="stats"><span id="usb-count"></span><span id="usb-bytes"></span></div>
    <div class="hint ellipsis" id="usb-file" style="margin-top:8px">&nbsp;</div>
    <div class="foot"><button class="btn" id="usb-cancel">Abbrechen</button></div>`, m => {
    $('#usb-cancel', m).onclick = () => { st.cancel = true; st.ctrl?.abort(); $('#usb-cancel', m).textContent = 'Breche ab …'; };
  }, true);  // sticky: no closing by accident while copying
  const $m = sel => $('#modal-root ' + sel) || document.createElement('div');
  const finish = (title, text, ok = true) => {
    openModal(`<h2>${esc(title)}</h2><p class="muted">${text}</p>
      <div class="foot"><button class="btn ${ok ? 'primary' : ''}" data-close>OK</button></div>`);
  };

  try {
    // 1. who was here before?
    let marker = await usbReadMarker(root);
    if (marker?.bucket_id && marker.bucket_id !== b.id && !replaceConfirmed) {
      const ok = await confirmModal('Anderer Bucket auf dem Stick',
        `Hier liegt bereits der Bucket „${esc(marker.bucket_name || '?')}“. Wenn du fortfährst, werden dessen Titel durch „${esc(b.name)}“ ersetzt.
         Dateien, die nicht von Crate stammen, bleiben erhalten.`, 'Ersetzen');
      if (!ok) return;
      return usbRun(b, root, true, true);  // re-open the progress dialog (confirmModal replaced it)
    }
    marker = marker || { bucket_id: b.id, bucket_name: b.name, files: {} };
    const previous = { ...marker.files };
    marker.bucket_id = b.id; marker.bucket_name = b.name;

    // 2. plan
    const remote = await api(`/buckets/${b.id}/files`);
    const want = new Map(remote.map(f => [f.path, f.size]));
    const cache = new Map();
    const todo = [];
    let i = 0;
    for (const f of remote) {
      if (st.cancel) throw new DOMException('cancel', 'AbortError');
      const have = await usbFileSize(root, f.path, cache);
      if (have === f.size) marker.files[f.path] = f.size; else todo.push(f);
      if (++i % 50 === 0 && $m('#usb-phase')) $m('#usb-phase').textContent = `Vergleiche Dateien … ${i} / ${remote.length}`;
    }
    const stale = deleteStale ? Object.keys(previous).filter(p => !want.has(p)) : [];
    const total = todo.reduce((s, f) => s + f.size, 0);

    // 3. delete first (frees space on the stick)
    if (stale.length) {
      $m('#usb-phase').textContent = `Entferne ${stale.length} alte Titel …`;
      for (const p of stale) { await usbRemove(root, p, cache); delete marker.files[p]; }
      cache.clear();
      await usbPruneDirs(root, stale);
      await usbWriteMarker(root, marker);
    }

    // 4. copy
    let done = 0, bytes = 0;
    const show = (cur = 0) => {
      $m('#usb-bar').style.width = (total ? (bytes + cur) / total * 100 : 100).toFixed(1) + '%';
      $m('#usb-count').textContent = `${done} / ${todo.length} Dateien`;
      $m('#usb-bytes').textContent = `${fmtBytes(bytes + cur)} / ${fmtBytes(total)}`;
    };
    $m('#usb-phase').textContent = todo.length ? 'Kopiere …' : 'Alles schon auf dem Stick.';
    show();
    for (const f of todo) {
      if (st.cancel) throw new DOMException('cancel', 'AbortError');
      $m('#usb-file').textContent = f.path;
      const parts = f.path.split('/'), name = parts.pop();
      const dir = await usbDir(root, parts, true, cache);
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      try {
        st.ctrl = new AbortController();
        const r = await fetch(`/api/buckets/${b.id}/file?path=${encodeURIComponent(f.path)}`, { signal: st.ctrl.signal });
        if (!r.ok) throw new Error(`Download fehlgeschlagen (${r.status}): ${f.path}`);
        let cur = 0;
        const count = new TransformStream({ transform(chunk, c) { cur += chunk.byteLength; show(cur); c.enqueue(chunk); } });
        await r.body.pipeThrough(count).pipeTo(w, { signal: st.ctrl.signal });  // closes (= commits) w on success
      } catch (err) {
        try { await w.abort(); } catch { }  // discard the half-written file
        throw err;
      }
      bytes += f.size; done++;
      marker.files[f.path] = f.size;
      if (done % 10 === 0) await usbWriteMarker(root, marker);
      show();
    }
    await usbWriteMarker(root, marker);
    finish('Fertig ✓', `${done} Titel kopiert${stale.length ? `, ${stale.length} entfernt` : ''} – auf dem Stick liegen jetzt ${want.size} Titel aus „${esc(b.name)}“.<br><br>
      <b>Wichtig:</b> Wirf den Stick vor dem Abziehen im Betriebssystem aus, damit alles sicher geschrieben ist.`);
  } catch (e) {
    if (e.name === 'AbortError') {
      finish('Abgebrochen', 'Bereits kopierte Titel bleiben auf dem Stick; beim nächsten Mal geht es dort weiter.', false);
    } else if (e.name === 'QuotaExceededError') {
      finish('Stick ist voll', 'Auf dem Stick ist nicht genug Platz. Verkleinere den Bucket oder lösche andere Dateien vom Stick.', false);
    } else if (e.name === 'NotFoundError' || e.name === 'NotReadableError' || e.name === 'InvalidStateError') {
      finish('Stick nicht erreichbar', 'Ist der Stick noch eingesteckt? Bereits kopierte Titel bleiben erhalten.', false);
    } else {
      finish('Fehler', esc(e.message || String(e)), false);
    }
  }
}
