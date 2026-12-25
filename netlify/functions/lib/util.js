// Shared helpers for all Netlify Functions.
import { json, HttpError } from './http.js';

export { json, HttpError };

export const readBody = async (req) => {
  try { return await req.json(); } catch { return {}; }
};

/** Admin/student name normalisation: CAPS + trim + single spaces (backend rule). */
export const normaliseName = (s) =>
  String(s ?? '').replace(/\s+/g, ' ').trim().toUpperCase();

/** DOB -> initial password in DDMMYYYY format. Accepts YYYY-MM-DD or DD/MM/YYYY. */
export function dobToPassword(dob) {
  if (!dob) return '';
  const s = String(dob).trim();
  let d, m, y;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { [y, m, d] = s.split('-'); }
  else if (/^\d{2}[/-]\d{2}[/-]\d{4}$/.test(s)) { [d, m, y] = s.split(/[/-]/); }
  else return '';
  return `${d}${m}${y}`;
}

export function validDob(dob) {
  const pw = dobToPassword(dob);
  if (!pw || !/^\d{8}$/.test(pw)) return false;
  const dt = new Date(String(dob).length === 10 && /^\d{4}/.test(dob) ? dob : `${pw.slice(4)}-${pw.slice(2, 4)}-${pw.slice(0, 2)}`);
  if (Number.isNaN(dt.getTime())) return false;
  const now = new Date();
  if (dt > now) return false;
  const age = (now - dt) / (365.25 * 24 * 3600 * 1000);
  return age >= 8 && age < 100;
}

export const clientIp = (req) =>
  (req.headers.get('x-nf-client-connection-ip') ||
   (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
   'unknown');

/** Simple DB-backed rate limiter. Returns true when allowed. */
export async function rateLimit(sb, identifier, { max = 10, windowMinutes = 15, onlyFailed = false } = {}) {
  const since = new Date(Date.now() - windowMinutes * 60 * 1000).toISOString();
  let q = sb
    .from('login_attempts')
    .select('id', { count: 'exact', head: true })
    .eq('identifier', identifier)
    .gte('created_at', since);
  if (onlyFailed) q = q.eq('success', false);
  const { count, error } = await q;
  if (error) { console.warn('rateLimit', error.message); return true; } // fail open on DB glitch
  return (count || 0) < max;
}

export async function recordAttempt(sb, identifier, ip, success) {
  await sb.from('login_attempts').insert({ identifier, ip, success });
}

export async function logActivity(sb, actorType, actorId, action, detail = {}) {
  await sb.from('activity_logs').insert({ actor_type: actorType, actor_id: actorId, action, detail });
}

export function requireFields(body, fields) {
  const missing = fields.filter((f) => body[f] === undefined || body[f] === null || String(body[f]).trim() === '');
  if (missing.length) throw new HttpError(400, `Missing required field(s): ${missing.join(', ')}`);
}

export const isUuid = (s) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || ''));

/**
 * Normalise an embedded PostgREST relation: to-one embeds come back as an
 * object, to-many as an array — this handles either shape safely.
 */
export const first = (x) => (Array.isArray(x) ? x[0] : x);

/** Admin password policy: >= 10 chars, at least one letter and one digit. */
export function strongPassword(p) {
  return typeof p === 'string' && p.length >= 10 && /[A-Za-z]/.test(p) && /\d/.test(p);
}

/** CSV helper (used by the Download Centre). */
export function toCsv(rows, columns) {
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = columns.map((c) => esc(c.label)).join(',');
  const body = rows.map((r) => columns.map((c) => esc(typeof c.value === 'function' ? c.value(r) : r[c.value])).join(',')).join('\n');
  return `${head}\n${body}`;
}

export function downloadHeaders(filename, type = 'text/csv') {
  return {
    'content-type': `${type}; charset=utf-8`,
    'content-disposition': `attachment; filename="${filename.replace(/["\\]/g, '')}"`
  };
}

/** Wrap a route table into a Netlify Functions v2 handler. */
export function makeHandler(routes) {
  return async (req) => {
    try {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
      if (req.method !== 'POST') return json({ error: 'Method not allowed. Use POST.' }, 405);
      const body = await readBody(req);
      const fn = routes[body.action];
      if (!fn) return json({ error: `Unknown action: ${body.action || '(none)'}` }, 404);
      const result = await fn(body, req);
      // Routes may return a ready Response (e.g. login/logout attach Set-Cookie
      // headers). Pass it through untouched — wrapping it in json() would
      // serialize the Response object as {} and drop the cookie.
      if (result instanceof Response) return result;
      return json(result ?? { ok: true });
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error('function error:', e);
      return json({ error: 'Internal server error' }, 500);
    }
  };
}
