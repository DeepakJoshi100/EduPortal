// ==========================================================================
// EduPortal — online PDF reader (PDF.js).
// Students READ only: short-lived signed URL issued by the server, no
// download button, no permanent links. Reading position is saved server-side.
// ==========================================================================
import {
  studentApi, toast, escapeHtml, pct, icon, emptyState, debounce, clear
} from './common.js';

// Immersive reading state. body.reading hides the app chrome (topbar, mobile
// nav) and the reader requests browser fullscreen. activeCleanup is invoked by
// disposeReader() from go() so ANY leave path (nav pill, browser back, hash
// change) restores the UI — not just the reader's own Exit button.
let activeCleanup = null;
export function disposeReader() {
  const c = activeCleanup;
  activeCleanup = null;
  if (c) c();
}

let pdfjsLib = null;
async function loadPdfJs() {
  if (pdfjsLib) return pdfjsLib;
  pdfjsLib = await import('/vendor/pdfjs/pdf.mjs');
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.mjs';
  return pdfjsLib;
}

export async function startReader(root, { pdfId, courseId, onExit }) {
  // Enter immersive mode FIRST, while the opening click is still a user
  // activation, so the fullscreen request is allowed (falls back gracefully).
  document.body.classList.add('reading');
  try {
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    }
  } catch { /* layout below is distraction-free even without fullscreen */ }
  root.innerHTML = `<div class="card">${emptyState('Opening document…', 'Requesting a secure reading link from the server')}</div>`;
  const view = document.getElementById('view');
  const prevPad = view.style.padding;
  view.style.padding = '0';

  let doc = null, pageNum = 1, zoom = 1, rendering = false, pendingPage = null;
  let progress = { lastPage: 1, percent: 0, status: 'NOT_STARTED' };
  let pdfTitle = '';
  let pageCount = 0;
  let cleaned = false;
  // renderPage is assigned inside the try block below; declared here so the
  // key/resize handlers (function scope) can always reach it.
  let renderPage = async () => {};

  const onKeys = (e) => {
    if (e.target.matches('input,textarea')) return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); renderPage(pageNum + 1); }
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); renderPage(pageNum - 1); }
  };
  const onResize = debounce(() => renderPage(pageNum), 350);

  const leaveImmersive = () => {
    document.body.classList.remove('reading');
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    activeCleanup = null;
  };
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    leaveImmersive();
    window.removeEventListener('keydown', onKeys);
    window.removeEventListener('resize', onResize);
    if (doc) { try { await doc.destroy(); } catch { /* ignore */ } }
    view.style.padding = prevPad;
  };
  activeCleanup = cleanup;
  const exit = async (target) => {
    await cleanup();
    if (onExit) onExit(target || undefined);
    else { location.hash = `#/${target || 'courses'}`; }
  };

  try {
    const signed = await studentApi('pdf-sign', { pdfId });
    pdfTitle = signed.pdf.title;
    pageCount = signed.pdf.pageCount || 0;
    progress = signed.progress;

    const lib = await loadPdfJs();
    doc = await lib.getDocument({ url: signed.url, isEvalSupported: false }).promise;
    if (cleaned) return; // user already left while the document was loading
    pageCount = doc.numPages;
    pageNum = Math.min(Math.max(1, progress.lastPage || 1), pageCount);

    root.innerHTML = `
      <div class="reader">
        <div class="reader-bar">
          <button class="btn btn-outline btn-sm" id="rd-back" title="Exit the reader (browser Esc also leaves full screen)">${icon('x', 14)} Exit</button>
          <div class="title truncate">${escapeHtml(pdfTitle)}</div>
          <span class="badge indigo" id="rd-status">${progress.status.replace('_', ' ')}</span>
          <div class="row" style="gap:6px">
            <button class="btn btn-outline btn-sm" id="rd-zout" title="Zoom out">−</button>
            <span class="small bold" id="rd-zoom" style="min-width:44px;text-align:center">100%</span>
            <button class="btn btn-outline btn-sm" id="rd-zin" title="Zoom in">+</button>
            <button class="btn btn-outline btn-sm" id="rd-pages" title="Page list">${icon('file', 14)} Pages</button>
            <button class="btn btn-primary btn-sm" id="rd-ai">${icon('bot', 14)} Ask AI</button>
          </div>
        </div>
        <div class="reader-body">
          <div class="reader-pages" id="rd-canvas-wrap">
            <div class="skeleton" style="width:min(760px,92%);height:70vh"></div>
          </div>
          <aside class="reader-side" id="rd-side">
            <div class="card-title mb-1">Pages</div>
            <div id="rd-pagelist" style="max-height:60vh;overflow:auto"></div>
          </aside>
        </div>
        <div class="reader-foot">
          <div class="row grow" style="min-width:220px;gap:10px">
            <div class="progress grow"><i id="rd-bar" style="width:${progress.percent}%"></i></div>
            <span class="small bold" id="rd-pct">${pct(progress.percent)}</span>
          </div>
          <div class="row" style="gap:8px">
            <button class="btn btn-outline btn-sm" id="rd-prev">${icon('arrowLeft', 14)} Previous</button>
            <span class="small">Page <b id="rd-cur">${pageNum}</b> / <span id="rd-total">${pageCount}</span></span>
            <input type="number" id="rd-jump" min="1" max="${pageCount}" value="${pageNum}"
              style="width:74px;padding:6px 8px;text-align:center">
            <button class="btn btn-primary btn-sm" id="rd-next">Next ${icon('arrowRight', 14)}</button>
          </div>
        </div>
      </div>`;

    // ---------- rendering ----------
    const wrap = root.querySelector('#rd-canvas-wrap');
    let currentCanvas = null;

    renderPage = async function (n) {
      if (!doc) return;
      n = Math.min(Math.max(1, n), pageCount);
      if (rendering) { pendingPage = n; return; }
      rendering = true;
      pageNum = n;
      updateChrome();
      try {
        const page = await doc.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const avail = Math.max(320, wrap.clientWidth - 48);
        // Fill 100% of the available width (the old 2.6× cap left a dead band
        // on wide screens). Height always scrolls; zoom >1 scrolls sideways.
        const scale = Math.max(0.05, (avail / base.width) * zoom);
        const vp = page.getViewport({ scale });
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(vp.width * dpr);
        canvas.height = Math.floor(vp.height * dpr);
        canvas.style.width = `${Math.floor(vp.width)}px`;
        canvas.style.height = `${Math.floor(vp.height)}px`;
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        clear(wrap);
        wrap.appendChild(canvas);
        currentCanvas = canvas;
        saveProgress(n);
      } catch (e) {
        console.error(e);
        wrap.innerHTML = `<div class="empty">${emptyState('Could not render this page', e.message)}</div>`;
      } finally {
        rendering = false;
        if (pendingPage !== null && pendingPage !== pageNum) {
          const p = pendingPage; pendingPage = null; renderPage(p);
        } else pendingPage = null;
      }
    }

    const saveProgress = debounce(async (n) => {
      try {
        const percent = pageCount ? Math.round((n / pageCount) * 10000) / 100 : 0;
        const status = n >= pageCount || percent >= 95 ? 'COMPLETED' : 'IN_PROGRESS';
        const r = await studentApi('progress-save', { pdfId, page: n, pageCount, percent, status });
        progress = r.progress;
        updateChrome();
      } catch { /* progress is best-effort */ }
    }, 700);

    function updateChrome() {
      const cur = root.querySelector('#rd-cur'); if (cur) cur.textContent = pageNum;
      const jump = root.querySelector('#rd-jump'); if (jump && document.activeElement !== jump) jump.value = pageNum;
      const bar = root.querySelector('#rd-bar');
      const p = pageCount ? Math.round((pageNum / pageCount) * 10000) / 100 : 0;
      if (bar) bar.style.width = `${p}%`;
      const pl = root.querySelector('#rd-pct'); if (pl) pl.textContent = pct(p);
      const st = root.querySelector('#rd-status');
      if (st) st.textContent = (p >= 95 || pageNum >= pageCount ? 'COMPLETED' : pageNum > 1 ? 'IN_PROGRESS' : progress.status).replace('_', ' ');
      const prev = root.querySelector('#rd-prev'); if (prev) prev.disabled = pageNum <= 1;
      const next = root.querySelector('#rd-next'); if (next) next.disabled = pageNum >= pageCount;
      root.querySelectorAll('.thumb-item').forEach((b) => b.classList.toggle('active', Number(b.dataset.p) === pageNum));
    }

    function buildPageList() {
      const host = root.querySelector('#rd-pagelist');
      const max = Math.min(pageCount, 500);
      let html = '';
      for (let i = 1; i <= max; i++) {
        html += `<div class="thumb-item" data-p="${i}"><span class="mono">${i}</span></div>`;
      }
      host.innerHTML = html;
      host.querySelectorAll('.thumb-item').forEach((b) => (b.onclick = () => renderPage(Number(b.dataset.p))));
      const active = host.querySelector('.thumb-item.active') || host.children[pageNum - 1];
      active?.scrollIntoView({ block: 'center' });
    }

    // ---------- controls ----------
    root.querySelector('#rd-back').onclick = () => exit();
    root.querySelector('#rd-prev').onclick = () => renderPage(pageNum - 1);
    root.querySelector('#rd-next').onclick = () => renderPage(pageNum + 1);
    root.querySelector('#rd-jump').onchange = (e) => renderPage(Number(e.target.value) || 1);
    root.querySelector('#rd-zin').onclick = () => { zoom = Math.min(2.5, zoom + 0.2); root.querySelector('#rd-zoom').textContent = `${Math.round(zoom * 100)}%`; renderPage(pageNum); };
    root.querySelector('#rd-zout').onclick = () => { zoom = Math.max(0.5, zoom - 0.2); root.querySelector('#rd-zoom').textContent = `${Math.round(zoom * 100)}%`; renderPage(pageNum); };
    root.querySelector('#rd-pages').onclick = () => {
      const side = root.querySelector('#rd-side');
      side.classList.toggle('open');
      if (side.classList.contains('open')) buildPageList();
    };
    root.querySelector('#rd-ai').onclick = () => exit('assistant');

    window.addEventListener('keydown', onKeys);
    window.addEventListener('resize', onResize);

    buildPageList();
    await renderPage(pageNum);
    if (progress.status === 'NOT_STARTED' && pageNum === 1) saveProgress(1);
  } catch (e) {
    console.error(e);
    leaveImmersive(); // never trap the user in immersive/fullscreen on error
    view.style.padding = prevPad;
    root.innerHTML = `<div class="card">${emptyState('Could not open the document', e.message)}
      <div class="center mt-2"><button class="btn btn-outline" id="rd-err-back">← Back to course</button></div></div>`;
    root.querySelector('#rd-err-back').onclick = () => (onExit ? onExit() : (location.hash = '#/courses'));
  }
}
