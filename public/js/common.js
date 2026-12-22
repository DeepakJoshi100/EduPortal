// ==========================================================================
// EduPortal shared frontend helpers: config, API client, UI primitives,
// theme, icons, charts, formatting. No external CDN dependencies.
// ==========================================================================
export const CFG = window.APP_CONFIG || {};
export const isConfigured = () =>
  Boolean(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && !String(CFG.SUPABASE_URL).includes('YOUR-PROJECT'));

export const SITE_NAME = CFG.SITE_NAME || 'EduPortal';

// --------------------------------------------------------------------------
// Supabase browser client (auth only — all data goes through /api/*)
// --------------------------------------------------------------------------
let _sb = null;
export function supabaseClient() {
  if (_sb) return _sb;
  if (!window.supabase) throw new Error('Supabase library failed to load');
  _sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  });
  return _sb;
}

export async function getToken() {
  const sb = supabaseClient();
  const { data } = await sb.auth.getSession();
  return data?.session?.access_token || null;
}

// --------------------------------------------------------------------------
// HTTP API helper (admin uses the HttpOnly session cookie; students send JWT)
// --------------------------------------------------------------------------
export async function api(path, body = {}, { auth = false } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) {
    const t = await getToken();
    if (t) headers.authorization = `Bearer ${t}`;
  } else if (path === '/api/admin' || path === '/api/auth-admin' || path === '/api/ai-pdf') {
    // Admin session: cookie (sent automatically) + header fallback token.
    const t = getAdminToken();
    if (t) headers.authorization = `Bearer ${t}`;
  }
  let res;
  try {
    res = await fetch(path, { method: 'POST', headers, credentials: 'same-origin', body: JSON.stringify(body) });
  } catch {
    throw new Error('Network error — check your connection and try again.');
  }
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    // Session lost on a data endpoint (not on the login/verify endpoints
    // themselves, where 401 just means "wrong password / not signed in yet").
    if (res.status === 401 && path !== '/api/auth-admin') {
      window.dispatchEvent(new CustomEvent('auth-expired', { detail: { path } }));
    }
    throw err;
  }
  return data;
}
// ---- admin session token fallback -----------------------------------------
// The HttpOnly cookie is primary. In embedded preview frames browsers may
// block third-party cookies, so the same signed token returned by login is
// kept in sessionStorage (per-tab, never localStorage) and sent as an
// Authorization header — the server accepts either channel.
const ADMIN_TOKEN_KEY = 'eduportal_admin_token';
let _adminMemToken = null; // in-memory copy: survives even when storage is blocked
export function saveAdminToken(t) {
  _adminMemToken = t || null;
  try { t ? sessionStorage.setItem(ADMIN_TOKEN_KEY, t) : sessionStorage.removeItem(ADMIN_TOKEN_KEY); } catch { /* storage blocked — memory still works */ }
}
export function clearAdminToken() {
  _adminMemToken = null;
  try { sessionStorage.removeItem(ADMIN_TOKEN_KEY); } catch { /* ignore */ }
}
export function getAdminToken() {
  if (_adminMemToken) return _adminMemToken;
  try { return sessionStorage.getItem(ADMIN_TOKEN_KEY); } catch { return null; }
}

export const adminApi = (action, payload = {}) => api('/api/admin', { action, ...payload });
export const studentApi = (action, payload = {}) => api('/api/student', { action, ...payload }, { auth: true });
export const aiTestApi = (action, payload = {}) => api('/api/ai-test', { action, ...payload }, { auth: true });
export const aiPdfApi = (action, payload = {}) => api('/api/ai-pdf', { action, ...payload });

// --------------------------------------------------------------------------
// Theme (UI preference only — never used as data storage)
// --------------------------------------------------------------------------
export function initTheme() {
  const saved = localStorage.getItem('edu-theme');
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  return theme;
}
export function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('edu-theme', next);
  document.querySelectorAll('[data-theme-toggle]').forEach((b) => { b.innerHTML = icon(next === 'dark' ? 'sun' : 'moon'); });
  return next;
}

// --------------------------------------------------------------------------
// Toasts + modals
// --------------------------------------------------------------------------
export function toast(message, type = 'info', ms = 3800) {
  let host = document.getElementById('toasts');
  if (!host) { host = document.createElement('div'); host.id = 'toasts'; document.body.appendChild(host); }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(type === 'success' ? 'check' : type === 'error' ? 'x' : type === 'warn' ? 'alert' : 'info')}<div>${escapeHtml(message)}</div>`;
  host.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = '.3s'; setTimeout(() => el.remove(), 320); }, ms);
}

let modalStack = 0;
export function openModal({ title, body = '', foot = '', wide = false, xwide = false, onClose } = {}) {
  const id = `modal-${++modalStack}`;
  const back = document.createElement('div');
  back.className = 'modal-backdrop';
  back.id = id;
  back.innerHTML = `
    <div class="modal ${wide ? 'wide' : ''} ${xwide ? 'xwide' : ''}" role="dialog" aria-modal="true">
      <div class="modal-head"><h3>${title}</h3><button class="modal-x" aria-label="Close">&times;</button></div>
      <div class="modal-body">${body}</div>
      ${foot ? `<div class="modal-foot">${foot}</div>` : ''}
    </div>`;
  document.body.appendChild(back);
  const close = () => { back.remove(); onClose?.(); };
  back.querySelector('.modal-x').onclick = close;
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  return {
    el: back,
    close,
    setBody(html) { back.querySelector('.modal-body').innerHTML = html; },
    setFoot(html) { let f = back.querySelector('.modal-foot'); if (!f) { f = document.createElement('div'); f.className = 'modal-foot'; back.querySelector('.modal').appendChild(f); } f.innerHTML = html; }
  };
}

export function confirmDialog({ title = 'Are you sure?', message = '', okLabel = 'Confirm', danger = false } = {}) {
  return new Promise((resolve) => {
    // Settle the promise BEFORE m.close(): close() fires onClose, and a
    // later resolve() would be ignored (first resolve wins). Without this
    // guard the OK button resolved false — confirmations always cancelled.
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const m = openModal({
      title,
      body: `<p style="margin:4px 0 8px;color:var(--text-2)">${escapeHtml(message)}</p>`,
      foot: `<button class="btn btn-outline" data-no>Cancel</button>
             <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-yes>${okLabel}</button>`,
      onClose: () => done(false)
    });
    m.el.querySelector('[data-no]').onclick = () => { done(false); m.close(); };
    m.el.querySelector('[data-yes]').onclick = () => { done(true); m.close(); };
  });
}

/** Ask the admin to re-enter their password (sensitive downloads). */
export function askAdminPassword({ title = 'Confirm your password', message = 'Re-enter your admin password to continue.' } = {}) {
  return new Promise((resolve) => {
    const m = openModal({
      title,
      body: `<p class="muted small mb-2">${escapeHtml(message)}</p>
             <label class="field"><span>Admin password</span>
             <input type="password" id="pw-confirm" autocomplete="current-password" placeholder="••••••••"></label>`,
      foot: `<button class="btn btn-outline" data-no>Cancel</button>
             <button class="btn btn-primary" data-ok>Confirm</button>`
    });
    const input = m.el.querySelector('#pw-confirm');
    setTimeout(() => input.focus(), 50);
    const submit = () => { const v = input.value; m.close(); resolve(v || null); };
    m.el.querySelector('[data-no]').onclick = () => { m.close(); resolve(null); };
    m.el.querySelector('[data-ok]').onclick = submit;
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  });
}

export function setLoading(btn, on, label = 'Please wait…') {
  if (on) {
    btn.dataset.html = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> ${label}`;
  } else {
    btn.disabled = false;
    if (btn.dataset.html) btn.innerHTML = btn.dataset.html;
  }
}

// --------------------------------------------------------------------------
// Formatting
// --------------------------------------------------------------------------
export const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Normalise an embedded relation that may arrive as object OR array. */
export const first = (x) => (Array.isArray(x) ? x[0] : x);

export function fmtDate(d, { time = false } = {}) {
  if (!d) return '—';
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return '—';
  const opts = time
    ? { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { day: '2-digit', month: 'short', year: 'numeric' };
  return dt.toLocaleString(undefined, opts);
}
export const fmtNum = (n) => (n === null || n === undefined || n === '' ? '—' : Number(n).toLocaleString());
export const pct = (n) => `${Math.round(Number(n) || 0)}%`;
export function timeAgo(d) {
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 604800) return `${Math.floor(s / 86400)}d ago`;
  return fmtDate(d);
}
export const debounce = (fn, ms = 800) => {
  let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
};
export function downloadText(filename, text, mime = 'text/plain') {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
export function downloadUrl(url, filename) {
  const a = document.createElement('a');
  a.href = url; a.download = filename || '';
  document.body.appendChild(a); a.click(); a.remove();
}

// --------------------------------------------------------------------------
// Icons (inline SVG — no icon font / CDN)
// --------------------------------------------------------------------------
const P = {
  dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  spark: '<path d="M12 2l1.9 5.7L19.6 9.6l-5.7 1.9L12 17.2l-1.9-5.7L4.4 9.6l5.7-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  clipboard: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><line x1="9" y1="12" x2="15" y2="12"/><line x1="9" y1="16" x2="13" y2="16"/>',
  chart: '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  play: '<polygon points="5 3 19 12 5 21 5 3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/>',
  trophy: '<path d="M6 4h12v6a6 6 0 0 1-12 0z"/><path d="M6 6H4a2 2 0 0 0 2 4M18 6h2a2 2 0 0 1-2 4"/><line x1="12" y1="16" x2="12" y2="20"/><line x1="8" y1="20" x2="16" y2="20"/>',
  bot: '<rect x="4" y="8" width="16" height="12" rx="2"/><circle cx="9" cy="14" r="1.4"/><circle cx="15" cy="14" r="1.4"/><line x1="12" y1="4" x2="12" y2="8"/><circle cx="12" cy="3" r="1"/><line x1="2" y1="13" x2="4" y2="13"/><line x1="20" y1="13" x2="22" y2="13"/>',
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
  eye: '<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/>',
  arrowLeft: '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
  arrowRight: '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>',
  menu: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
  info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  alert: '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>'
};
export function icon(name, size = 18) {
  const d = P[name] || P.info;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
}

// --------------------------------------------------------------------------
// Pure-SVG charts (work offline, no libraries)
// --------------------------------------------------------------------------
export function barChart(labels, values, { color = 'var(--primary)', height = 170, max: forcedMax } = {}) {
  const w = 560, h = height, pad = 30;
  const max = forcedMax || Math.max(1, ...values);
  const bw = (w - pad * 2) / values.length;
  const bars = values.map((v, i) => {
    const bh = Math.max(2, ((h - pad * 2) * v) / max);
    const x = pad + i * bw + bw * 0.18;
    const y = h - pad - bh;
    return `<rect x="${x}" y="${y}" width="${bw * 0.64}" height="${bh}" rx="4" fill="${color}" opacity="${0.55 + 0.45 * (v / max)}"><title>${labels[i]}: ${v}</title></rect>
      <text x="${x + bw * 0.32}" y="${h - 10}" text-anchor="middle" font-size="10" fill="var(--muted)">${escapeHtml(String(labels[i]))}</text>
      ${v > 0 ? `<text x="${x + bw * 0.32}" y="${y - 5}" text-anchor="middle" font-size="10.5" font-weight="700" fill="var(--text-2)">${v}</text>` : ''}`;
  }).join('');
  return `<svg class="chart-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet">
    <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="var(--border)"/>${bars}</svg>`;
}

export function lineChart(points, { color = 'var(--primary)', height = 170, unit = '' } = {}) {
  const w = 560, h = height, pad = 30;
  if (!points.length) return '<div class="muted small">No data yet</div>';
  const max = Math.max(1, ...points.map((p) => p.v));
  const step = (w - pad * 2) / Math.max(1, points.length - 1);
  const xy = points.map((p, i) => [pad + i * step, h - pad - ((h - pad * 2) * p.v) / max]);
  const path = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${path} L${xy[xy.length - 1][0]},${h - pad} L${pad},${h - pad} Z`;
  const dots = xy.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="3.5" fill="${color}"><title>${points[i].label}: ${points[i].v}${unit}</title></circle>`).join('');
  const labels = points.map((p, i) => (points.length <= 8 || i % 2 === 0
    ? `<text x="${xy[i][0]}" y="${h - 10}" text-anchor="middle" font-size="10" fill="var(--muted)">${escapeHtml(String(p.label))}</text>` : '')).join('');
  return `<svg class="chart-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet">
    <path d="${area}" fill="${color}" opacity=".12"/>
    <path d="${path}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
    ${dots}${labels}
    <text x="${pad}" y="${pad - 8}" font-size="10.5" font-weight="700" fill="var(--muted)">max ${max}${unit}</text>
  </svg>`;
}

export function donut(percent, { size = 150, color = 'var(--primary)', label = '', sub = '' } = {}) {
  const r = 60, c = 2 * Math.PI * r, off = c * (1 - Math.min(100, Math.max(0, percent)) / 100);
  return `<div class="score-ring" style="width:${size}px;height:${size}px">
    <svg viewBox="0 0 150 150" width="${size}" height="${size}">
      <circle cx="75" cy="75" r="${r}" fill="none" stroke="var(--surface-3)" stroke-width="13"/>
      <circle cx="75" cy="75" r="${r}" fill="none" stroke="${color}" stroke-width="13" stroke-linecap="round"
        stroke-dasharray="${c}" stroke-dashoffset="${off}" transform="rotate(-90 75 75)"/>
    </svg>
    <div class="lbl"><div><b>${label || Math.round(percent) + '%'}</b><span>${sub || 'score'}</span></div></div>
  </div>`;
}

export function hbars(rows, { color = 'var(--primary)' } = {}) {
  if (!rows.length) return '<div class="muted small">No data</div>';
  return rows.map((r) => `
    <div class="hbar-row">
      <div class="truncate" title="${escapeHtml(r.label)}">${escapeHtml(r.label)}</div>
      <div class="bar"><i style="width:${Math.max(2, Math.min(100, r.value))}%;background:${r.color || color}"></i></div>
      <div class="val">${escapeHtml(String(r.display ?? Math.round(r.value) + '%'))}</div>
    </div>`).join('');
}

// --------------------------------------------------------------------------
// misc DOM
// --------------------------------------------------------------------------
export function el(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}
export function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
export function statusBadge(status) {
  const map = {
    ACTIVE: 'green', APPROVED: 'green', COMPLETED: 'green', EVALUATED: 'green', READY: 'green',
    PENDING: 'amber', IN_PROGRESS: 'amber', GENERATING: 'amber', EVALUATING: 'amber', SUBMITTED: 'blue',
    REJECTED: 'red', FAILED: 'red', INACTIVE: 'red', CLOSED: 'gray', ARCHIVED: 'gray',
    NOT_STARTED: 'gray', EXPIRED: 'red', PRACTICE: 'indigo', ASSIGNED: 'blue'
  };
  return `<span class="badge ${map[status] || 'gray'}"><span class="dot"></span>${escapeHtml(String(status).replace('_', ' '))}</span>`;
}
export function emptyState(title, sub = '') {
  return `<div class="empty">${icon('inbox', 46)}<h4>${escapeHtml(title)}</h4>${sub ? `<div class="small">${escapeHtml(sub)}</div>` : ''}</div>`;
}
