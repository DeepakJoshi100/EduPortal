// Admin session handling: scrypt password hashing + HMAC-signed HttpOnly cookie.
// The admin identity is validated server-side on EVERY admin request — the
// frontend never carries a trusted role claim.
import { createHmac, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http.js';

const COOKIE = 'eduportal_admin';
const TTL_SECONDS = 12 * 3600; // 12 hours

function secret() {
  if (process.env.ADMIN_SESSION_SECRET) return process.env.ADMIN_SESSION_SECRET;
  if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return createHmac('sha256', process.env.SUPABASE_SERVICE_ROLE_KEY)
      .update('eduportal-admin-session-v1').digest('hex');
  }
  throw new HttpError(500, 'Server session secret is not configured');
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  try {
    const [scheme, salt, hash] = String(stored).split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const calc = scryptSync(String(password), salt, 64);
    const expected = Buffer.from(hash, 'hex');
    return calc.length === expected.length && timingSafeEqual(calc, expected);
  } catch {
    return false;
  }
}

export function signToken(payload) {
  const body = b64u(JSON.stringify({ ...payload, exp: Date.now() + TTL_SECONDS * 1000 }));
  const sig = createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expect = createHmac('sha256', secret()).update(body).digest('base64url');
  try {
    const a = Buffer.from(sig), b = Buffer.from(expect);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  } catch { return null; }
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch { return null; }
}

export function parseCookies(req) {
  const out = {};
  const raw = req.headers.get('cookie');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(token, clear = false) {
  // SameSite=None + Secure is required: the admin SPA is often served inside
  // a cross-origin preview iframe, where Lax cookies are never sent.
  // Partitioned (CHIPS) keeps the cookie working under third-party-cookie
  // blocking; browsers that don't support it ignore the attribute.
  const attrs = '; Path=/; HttpOnly; SameSite=None; Secure; Partitioned';
  if (clear) return `${COOKIE}=${attrs}; Max-Age=0`;
  return `${COOKIE}=${token}${attrs}; Max-Age=${TTL_SECONDS}`;
}

/**
 * Candidate session tokens for a request, in priority order:
 *   1. HttpOnly cookie (primary, spec)
 *   2. Authorization: Bearer header carrying the SAME signed token — the
 *      fallback keeps the portal working inside embedded/cross-site preview
 *      frames where browsers block (or mangle) third-party cookies.
 * Both are tried: a corrupt/blocked cookie must not shadow a valid header.
 */
export function sessionTokenCandidates(req) {
  const out = [];
  const fromCookie = parseCookies(req)[COOKIE];
  if (fromCookie) out.push(fromCookie);
  const m = (req.headers.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (m) out.push(m[1].trim());
  return out;
}

/** Resolve the authenticated admin for a request (DB-checked, revocable). */
export async function requireAdmin(req, sb) {
  let payload = null;
  for (const token of sessionTokenCandidates(req)) {
    payload = verifyToken(token);
    if (payload) break;
  }
  if (!payload) throw new HttpError(401, 'Admin session expired. Please sign in again.');
  const { data, error } = await sb
    .from('admin_accounts')
    .select('id, admin_user_id, display_name, role, is_active')
    .eq('admin_user_id', payload.adm)
    .maybeSingle();
  if (error) throw new HttpError(500, 'Session lookup failed');
  if (!data || !data.is_active) throw new HttpError(401, 'Admin account is disabled');
  return data;
}
