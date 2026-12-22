// ============================================================================
// EduPortal — full end-to-end test suite.
// Runs against a LIVE netlify dev server with real Supabase credentials.
//   node scripts/e2e.mjs
// Covers: admin auth, courses, settings, registration/approval, students,
// assignments, PDF upload/signing/progress, tests + exams + evaluation,
// analytics, exports, downloads, AI graceful-degradation, security negatives.
// ============================================================================
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import ws from 'ws'; // Node 20 has no global WebSocket (same fix as lib/supabase.js)

const BASE = process.env.E2E_BASE || 'http://localhost:3999';
const RUN = Date.now().toString(36).toUpperCase();

// ---- load .env ------------------------------------------------------------
const env = {};
for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
  const l = line.trim();
  if (!l || l.startsWith('#')) continue;
  const i = l.indexOf('=');
  if (i > 0) env[l.slice(0, i)] = l.slice(i + 1);
}
const ADMIN_USER = env.ADMIN_BOOTSTRAP_USER_ID;
const ADMIN_PASS = env.ADMIN_BOOTSTRAP_PASSWORD;
if (!ADMIN_USER?.trim() || !ADMIN_PASS?.trim()) {
  throw new Error('Set ADMIN_BOOTSTRAP_USER_ID and ADMIN_BOOTSTRAP_PASSWORD in .env before running E2E tests.');
}
const DOMAIN = env.AUTH_EMAIL_DOMAIN || 'eduportal.local';

// ---- test hygiene: reset rate-limit windows so the suite is repeatable ----
{
  const hyg = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false }, realtime: { transport: ws } });
  const adminId = ADMIN_USER.toLowerCase();
  await hyg.from('login_attempts').delete().eq('identifier', `admin:${adminId}`);
  await hyg.from('login_attempts').delete().like('identifier', 'register:%');
}

// ---- assertion helpers ----------------------------------------------------
let pass = 0, fail = 0;
const failures = [];
const T = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(`${name}${detail ? ' :: ' + String(detail).slice(0, 300) : ''}`); console.log(`  FAIL  ${name}${detail ? ' :: ' + String(detail).slice(0, 300) : ''}`); }
};
const S = (t) => console.log(`\n=== ${t} ===`);

async function post(path, body, { cookie, token, raw } = {}) {
  const headers = {};
  if (!raw) headers['content-type'] = 'application/json';
  else headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(BASE + path, { method: 'POST', headers, body: raw ?? JSON.stringify(body) });
  } catch (e) { return { status: 0, json: null, err: String(e) }; }
  let json = null; try { json = await res.json(); } catch { /* non-json */ }
  const sc = res.headers.get('set-cookie');
  return { status: res.status, json, cookie: sc ? sc.split(';')[0] : null, setCookie: sc || '' };
}
const J = (r) => JSON.stringify(r.json ?? {}).slice(0, 260);
async function get(url, headers = {}) {
  try {
    const res = await fetch(url, { headers });
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, buf, type: res.headers.get('content-type') || '' };
  } catch (e) { return { status: 0, buf: Buffer.alloc(0), type: '', err: String(e) }; }
}
const pick = (o, ...keys) => { for (const k of keys) { const p = k.split('.'); let v = o; for (const seg of p) v = v?.[seg]; if (v !== undefined && v !== null) return v; } return undefined; };

// ---- supabase (student login path — same as the browser does) --------------
const sbAnon = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: false }, realtime: { transport: ws } });
async function sLogin(email, password) {
  const { data, error } = await sbAnon.auth.signInWithPassword({ email, password });
  if (error) return { error: error.message };
  return { token: data.session.access_token };
}

// ============================================================================
// S1 — ADMIN AUTH (login, logout, verify, password change)
// ============================================================================
S('S1 · Admin authentication');

let r = await post('/api/auth-admin', { action: 'login', userId: ADMIN_USER, password: 'definitely-wrong-1!' });
T('wrong password rejected (401)', r.status === 401, `status=${r.status} ${J(r)}`);

r = await post('/api/auth-admin', { action: 'login', userId: ADMIN_USER, password: ADMIN_PASS });
T('login succeeds with configured credentials', r.status === 200 && r.json?.ok === true, `status=${r.status} ${J(r)}`);
T('login sets an HttpOnly session cookie', Boolean(r.cookie && r.cookie.startsWith('eduportal_admin=')), r.setCookie);
let ADMIN_COOKIE = r.cookie;
const LOGIN_TOKEN = r.json?.token;
T('login response carries admin profile', Boolean(r.json?.admin?.admin_user_id), J(r));
T('login returns fallback session token (for cookie-blocked contexts)', Boolean(LOGIN_TOKEN), J(r));
if (!ADMIN_COOKIE && !LOGIN_TOKEN) { console.error('\nABORT: admin login failed — cannot continue without a session.'); process.exit(1); }
ADMIN_COOKIE = ADMIN_COOKIE || 'header-only';

r = await post('/api/auth-admin', { action: 'verify' });
T('verify without cookie → 401', r.status === 401, `status=${r.status}`);
r = await post('/api/auth-admin', { action: 'verify' }, { cookie: ADMIN_COOKIE === 'header-only' ? undefined : ADMIN_COOKIE });
T('verify with cookie → admin ok', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/auth-admin', { action: 'verify' }, { token: LOGIN_TOKEN });
T('verify via Authorization header only (no cookie)', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'requests-list', status: 'PENDING' }, { token: LOGIN_TOKEN });
T('admin data via header token only — preview-iframe fallback', r.status === 200 && r.json?.ok === true, J(r));

r = await post('/api/auth-admin', { action: 'changePassword', currentPassword: 'nope-1', newPassword: 'Xk#9mQ2pLz7v' }, { cookie: ADMIN_COOKIE });
T('change password with wrong current → 401', r.status === 401 && /current password/i.test(r.json?.error || ''), `status=${r.status} ${J(r)}`);
r = await post('/api/auth-admin', { action: 'changePassword', currentPassword: ADMIN_PASS, newPassword: 'weak' }, { cookie: ADMIN_COOKIE });
T('change password to weak value → 400', r.status === 400, `status=${r.status} ${J(r)}`);

const RUN_PASS = `E2e#Run${RUN.slice(-6)}`;
let CUR_ADMIN_PASS = ADMIN_PASS;
r = await post('/api/auth-admin', { action: 'changePassword', currentPassword: ADMIN_PASS, newPassword: RUN_PASS }, { cookie: ADMIN_COOKIE });
T('change password succeeds', r.status === 200 && r.json?.ok === true, J(r));
CUR_ADMIN_PASS = RUN_PASS;

r = await post('/api/auth-admin', { action: 'login', userId: ADMIN_USER, password: ADMIN_PASS });
T('old password no longer works (401)', r.status === 401, `status=${r.status}`);
r = await post('/api/auth-admin', { action: 'login', userId: ADMIN_USER, password: RUN_PASS });
T('new password works', r.status === 200 && r.json?.ok === true, J(r));
ADMIN_COOKIE = r.cookie;

r = await post('/api/auth-admin', { action: 'logout' }, { cookie: ADMIN_COOKIE });
T('logout succeeds + clears cookie', r.status === 200 && /Max-Age=0/.test(r.setCookie), r.setCookie);
r = await post('/api/admin', { action: 'dashboard' });
T('no cookie after logout → 401', r.status === 401, `status=${r.status}`);

r = await post('/api/auth-admin', { action: 'login', userId: ADMIN_USER, password: RUN_PASS });
T('re-login works', r.status === 200 && r.json?.ok === true, J(r));
ADMIN_COOKIE = r.cookie;
// Cleanup restores the configured test password.

// ============================================================================
// S2 — SETTINGS
// ============================================================================
S('S2 · Settings');
r = await post('/api/admin', { action: 'settings-get' }, { cookie: ADMIN_COOKIE });
T('settings-get', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'settings-update', siteName: 'EduPortal', assistantDailyLimit: 40, requireDownloadPassword: false }, { cookie: ADMIN_COOKIE });
T('settings-update', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'settings-get' }, { cookie: ADMIN_COOKIE });
T('settings persisted (requireDownloadPassword=false)', r.json?.settings?.requireDownloadPassword === false, J(r));

// ============================================================================
// S3 — COURSES CRUD
// ============================================================================
S('S3 · Courses CRUD');
const NAME_A = `E2E Alpha ${RUN}`;
r = await post('/api/admin', { action: 'course-create', name: NAME_A, code: `EA-${RUN}`, description: 'E2E course A' }, { cookie: ADMIN_COOKIE });
T('course A created', r.status === 200 && r.json?.ok === true, J(r));
const COURSE_A = pick(r.json, 'id', 'course.id', 'courseId');
T('course A has id', Boolean(COURSE_A), J(r));

r = await post('/api/admin', { action: 'course-create', name: `E2E Beta ${RUN}`, code: `EB-${RUN}`, description: 'E2E course B' }, { cookie: ADMIN_COOKIE });
const COURSE_B = pick(r.json, 'id', 'course.id', 'courseId');
T('course B created', r.status === 200 && Boolean(COURSE_B), J(r));

r = await post('/api/admin', { action: 'courses-list' }, { cookie: ADMIN_COOKIE });
const courseList = r.json?.items || [];
T('courses-list shows both', courseList.some((c) => c.id === COURSE_A) && courseList.some((c) => c.id === COURSE_B), J(r));

r = await post('/api/admin', { action: 'course-update', courseId: COURSE_A, name: NAME_A + ' v2', description: 'updated' }, { cookie: ADMIN_COOKIE });
T('course update', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'courses-list' }, { cookie: ADMIN_COOKIE });
T('update reflected in list', (r.json?.items || []).find((c) => c.id === COURSE_A)?.name?.endsWith('v2'), J(r));

r = await post('/api/admin', { action: 'course-update', courseId: COURSE_A, status: 'INACTIVE' }, { cookie: ADMIN_COOKIE });
T('course deactivate', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'course-update', courseId: COURSE_A, status: 'ACTIVE' }, { cookie: ADMIN_COOKIE });
T('course un-archive', r.status === 200 && r.json?.ok === true, J(r));

r = await post('/api/admin', { action: 'course-delete', courseId: COURSE_B }, { cookie: ADMIN_COOKIE });
T('course B deleted', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'course-delete', courseId: COURSE_B }, { cookie: ADMIN_COOKIE });
T('double delete rejected', r.status >= 400 && r.status < 500, `status=${r.status} ${J(r)}`);

// ============================================================================
// S4 — REGISTRATION → APPROVAL (public + admin)
// ============================================================================
S('S4 · Registration & approval flow');
const DOB_B = '2005-03-15'; const PW_B_INIT = '15032005'; // DDMMYYYY
const NAME_B_LOWER = `e2e beta ${RUN}`.toLowerCase();

r = await post('/api/auth-student', { action: 'register', fullName: NAME_B_LOWER, dob: DOB_B, password: PW_B_INIT, confirmPassword: PW_B_INIT });
T('register (lowercase name) accepted', r.status === 200 && r.json?.ok === true, J(r));
const APP_NO = r.json?.applicationNo;
T('application number issued', Boolean(APP_NO), J(r));

r = await post('/api/auth-student', { action: 'register', fullName: NAME_B_LOWER, dob: DOB_B, password: PW_B_INIT, confirmPassword: PW_B_INIT });
T('duplicate pending register → alreadyPending', r.status === 200 && r.json?.alreadyPending === true, J(r));

r = await post('/api/auth-student', { action: 'register', fullName: `e2e beta ${RUN}`, dob: '2031-01-01', password: '01012031', confirmPassword: '01012031' });
T('invalid DOB rejected (400)', r.status === 400, `status=${r.status} ${J(r)}`);
r = await post('/api/auth-student', { action: 'register', fullName: `e2e beta ${RUN}`, dob: '2006-11-02', password: 'WrongPass1', confirmPassword: 'WrongPass1' });
T('wrong initial password rejected (400)', r.status === 400, `status=${r.status} ${J(r)}`);
r = await post('/api/auth-student', { action: 'register', dob: '2006-11-02' });
T('missing fields rejected (400)', r.status === 400, `status=${r.status}`);

r = await post('/api/admin', { action: 'requests-list' }, { cookie: ADMIN_COOKIE });
const reqs = r.json?.items || r.json?.requests || [];
const reqB = reqs.find((q) => q.application_no === APP_NO);
T('request visible in admin list as PENDING', reqB?.status === 'PENDING', J(r));
T('stored name is UPPERCASE normalised', reqB?.full_name === `E2E BETA ${RUN}`, `got ${reqB?.full_name}`);

r = await post('/api/admin', { action: 'request-approve', requestId: reqB.id }, { cookie: ADMIN_COOKIE });
T('approve creates student account', r.status === 200 && r.json?.ok === true && Boolean(r.json?.studentId), J(r));
const STU_B = r.json?.studentId;
T('initial password = DOB DDMMYYYY', r.json?.initialPassword === PW_B_INIT, J(r));

r = await post('/api/admin', { action: 'request-approve', requestId: reqB.id }, { cookie: ADMIN_COOKIE });
T('double approve rejected (409)', r.status === 409, `status=${r.status} ${J(r)}`);

// reject flow: a fresh pending request for the same person
r = await post('/api/auth-student', { action: 'register', fullName: NAME_B_LOWER, dob: DOB_B, password: PW_B_INIT, confirmPassword: PW_B_INIT });
const reqC = (await post('/api/admin', { action: 'requests-list' }, { cookie: ADMIN_COOKIE })).json;
const rejRow = (reqC.items || reqC.requests || []).filter((q) => q.status === 'PENDING').pop();
if (!rejRow) { T('reject request', false, 'no pending request found'); }
else {
  r = await post('/api/admin', { action: 'request-reject', requestId: rejRow.id, reason: 'E2E duplicate' }, { cookie: ADMIN_COOKIE });
  T('reject request', r.status === 200 && r.json?.ok === true, J(r));
}

// ============================================================================
// S5 — STUDENT AUTH (initial login → forced change → new password)
// ============================================================================
S('S5 · Student authentication');
let s = await sLogin(`${STU_B.toLowerCase()}@${DOMAIN}`, PW_B_INIT);
T('student login with DOB password', !s.error, s.error);
let STU_B_TOKEN = s.token;

r = await post('/api/student', { action: 'me' }, { token: STU_B_TOKEN });
T('me → mustChangePassword=true', r.status === 200 && r.json?.student?.mustChangePassword === true, J(r));
T('profile name uppercased', r.json?.student?.fullName === `E2E BETA ${RUN}`, J(r));

const STU_B_NEW_PW = 'Student#123';
const { error: upErr } = await sbAnon.auth.updateUser({ password: STU_B_NEW_PW });
T('supabase password update', !upErr, upErr?.message);
r = await post('/api/student', { action: 'complete-password-change' }, { token: STU_B_TOKEN });
T('complete-password-change', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/student', { action: 'me' }, { token: STU_B_TOKEN });
T('mustChangePassword cleared', r.json?.student?.mustChangePassword === false, J(r));

await sbAnon.auth.signOut();
s = await sLogin(`${STU_B.toLowerCase()}@${DOMAIN}`, PW_B_INIT);
T('old DOB password now rejected', Boolean(s.error), s.error);
s = await sLogin(`${STU_B.toLowerCase()}@${DOMAIN}`, STU_B_NEW_PW);
T('new password works', !s.error, s.error);
STU_B_TOKEN = s.token;

// ============================================================================
// S6 — SECOND STUDENT (direct admin creation) + deactivation
// ============================================================================
S('S6 · Students admin');
r = await post('/api/admin', { action: 'student-create', fullName: `e2e gamma ${RUN}`, dob: '2004-07-20' }, { cookie: ADMIN_COOKIE });
T('student-create (admin direct)', r.status === 200 && r.json?.ok === true && Boolean(r.json?.studentId), J(r));
const STU_C = r.json?.studentId; const PW_C_INIT = '20072004';

r = await post('/api/admin', { action: 'students-list' }, { cookie: ADMIN_COOKIE });
T('students-list contains both', (r.json?.items || []).some((x) => x.studentId === STU_B) && (r.json?.items || []).some((x) => x.studentId === STU_C), J(r));

r = await post('/api/admin', { action: 'student-get', studentId: STU_B }, { cookie: ADMIN_COOKIE });
T('student-get detail', r.status === 200 && r.json?.ok === true, J(r));

r = await post('/api/admin', { action: 'student-set-status', studentId: STU_C, status: 'INACTIVE' }, { cookie: ADMIN_COOKIE });
T('deactivate student C', r.status === 200 && r.json?.ok === true, J(r));
let sc = await sLogin(`${STU_C.toLowerCase()}@${DOMAIN}`, PW_C_INIT);
T('deactivated student cannot log in', Boolean(sc.error), sc.error);
r = await post('/api/admin', { action: 'student-set-status', studentId: STU_C, status: 'ACTIVE' }, { cookie: ADMIN_COOKIE });
T('reactivate student C', r.status === 200 && r.json?.ok === true, J(r));
sc = await sLogin(`${STU_C.toLowerCase()}@${DOMAIN}`, PW_C_INIT);
T('reactivated student logs in', !sc.error, sc.error);
let STU_C_TOKEN = sc.token;

// ============================================================================
// S7 — ASSIGNMENTS
// ============================================================================
S('S7 · Course assignments');
r = await post('/api/admin', { action: 'assign-course', studentId: STU_B, courseId: COURSE_A }, { cookie: ADMIN_COOKIE });
T('assign B → course A', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'assign-course', studentId: STU_B, courseId: COURSE_A }, { cookie: ADMIN_COOKIE });
T('re-assign is idempotent/controlled', r.status === 200 || r.status === 409, `status=${r.status} ${J(r)}`);
r = await post('/api/admin', { action: 'unassign-course', studentId: STU_B, courseId: COURSE_A }, { cookie: ADMIN_COOKIE });
T('unassign', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'assign-course', studentId: STU_B, courseId: COURSE_A }, { cookie: ADMIN_COOKIE });
T('re-assign for exam flow', r.status === 200 && r.json?.ok === true, J(r));

// ============================================================================
// S8 — PDF UPLOAD → SIGN → READ → PROGRESS
// ============================================================================
S('S8 · PDF lifecycle & secure reading');
r = await post('/api/admin', { action: 'pdf-create-upload', courseId: COURSE_A, filename: 'e2e-spec.pdf' }, { cookie: ADMIN_COOKIE });
T('signed upload URL issued', r.status === 200 && r.json?.ok === true && Boolean(r.json?.signedUrl), J(r));
const up = r.json;
let pdfBytes;
try { pdfBytes = readFileSync('/usr/share/doc/shared-mime-info/shared-mime-info-spec.pdf'); }
catch { pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF'); }
let upRes = await fetch(up.signedUrl, { method: 'POST', headers: { Authorization: `Bearer ${up.token}`, 'x-upsert': 'true', 'content-type': 'application/pdf' }, body: pdfBytes });
if (!upRes.ok) upRes = await fetch(up.signedUrl, { method: 'PUT', headers: { Authorization: `Bearer ${up.token}`, 'content-type': 'application/pdf' }, body: pdfBytes });
T('file bytes uploaded to private bucket', upRes.ok, `status=${upRes.status} ${(await upRes.text()).slice(0, 160)}`);

r = await post('/api/admin', { action: 'pdf-create', courseId: COURSE_A, title: `E2E Spec ${RUN}`, storagePath: up.storagePath, fileSize: pdfBytes.length }, { cookie: ADMIN_COOKIE });
T('pdf-create registers document', r.status === 200 && r.json?.ok === true, J(r));
const PDF_A = pick(r.json, 'id', 'pdf.id', 'pdfId');
T('pdf id returned', Boolean(PDF_A), J(r));

r = await post('/api/admin', { action: 'pdfs-list', courseId: COURSE_A }, { cookie: ADMIN_COOKIE });
T('pdfs-list contains it', (r.json?.items || []).some((p) => p.id === PDF_A), J(r));

r = await post('/api/admin', { action: 'pdf-update', pdfId: PDF_A, title: `E2E Spec ${RUN} v2` }, { cookie: ADMIN_COOKIE });
T('pdf title update', r.status === 200 && r.json?.ok === true, J(r));

// regression: reorder payload {courseId, order} has NO pdfId — must not 400
r = await post('/api/admin', { action: 'pdf-update', courseId: COURSE_A, order: [{ id: PDF_A, sort_order: 0 }] }, { cookie: ADMIN_COOKIE });
T('pdf reorder by order[] (no pdfId)', r.status === 200 && r.json?.ok === true, J(r));

// regression: student pdf-sign must reject ARCHIVED (status now selected)
r = await post('/api/admin', { action: 'pdf-update', pdfId: PDF_A, status: 'ARCHIVED' }, { cookie: ADMIN_COOKIE });
T('pdf archived', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/student', { action: 'pdf-sign', pdfId: PDF_A }, { token: STU_B_TOKEN });
T('archived PDF blocked for student (404)', r.status === 404, `status=${r.status} ${J(r)}`);
r = await post('/api/admin', { action: 'pdf-update', pdfId: PDF_A, status: 'ACTIVE' }, { cookie: ADMIN_COOKIE });
T('pdf restored to ACTIVE', r.status === 200 && r.json?.ok === true, J(r));

// admin download WITHOUT password (setting currently off)
r = await post('/api/admin', { action: 'pdf-sign', pdfId: PDF_A }, { cookie: ADMIN_COOKIE });
T('admin signed URL (password setting off)', r.status === 200 && Boolean(pick(r.json, 'items.0.url', 'url', 'signedUrl')), J(r));
let signedAdmin = pick(r.json, 'items.0.url', 'url', 'signedUrl');
let g = await get(signedAdmin);
T('signed URL serves PDF bytes', g.status === 200 && g.buf.subarray(0, 4).toString() === '%PDF', `status=${g.status}`);

// turn ON password re-confirmation and re-test
r = await post('/api/admin', { action: 'settings-update', requireDownloadPassword: true }, { cookie: ADMIN_COOKIE });
T('enable download password', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'pdf-sign', pdfId: PDF_A }, { cookie: ADMIN_COOKIE });
T('download blocked without password re-entry', r.status >= 400 && r.status < 500, `status=${r.status} ${J(r)}`);
r = await post('/api/admin', { action: 'pdf-sign', pdfId: PDF_A, password: 'wrong-pw-1' }, { cookie: ADMIN_COOKIE });
T('wrong re-entry password rejected', r.status === 401, `status=${r.status} ${J(r)}`);
r = await post('/api/admin', { action: 'pdf-sign', pdfId: PDF_A, password: CUR_ADMIN_PASS }, { cookie: ADMIN_COOKIE });
T('correct re-entry password → signed URL', r.status === 200 && Boolean(pick(r.json, 'items.0.url', 'url', 'signedUrl')), J(r));

// AI processing — works with an OpenAI key OR the built-in offline engine
r = await post('/api/ai-pdf', { action: 'status', pdfId: PDF_A }, { cookie: ADMIN_COOKIE });
T('ai-pdf status readable', r.status === 200 && r.json?.ok === true, J(r));
let st = await post('/api/ai-pdf', { action: 'status', pdfId: PDF_A }, { cookie: ADMIN_COOKIE });
T('AI engine state reported (boolean aiConfigured)', typeof st.json?.aiConfigured === 'boolean', J(st));
r = await post('/api/ai-pdf', { action: 'process', pdfId: PDF_A }, { cookie: ADMIN_COOKIE });
T('process advances pipeline without crashing', r.status === 200 && typeof r.json?.done === 'boolean', `status=${r.status} ${J(r)}`);
{
  let proc = null;
  for (let i = 0; i < 40; i++) {
    r = await post('/api/ai-pdf', { action: 'process', pdfId: PDF_A }, { cookie: ADMIN_COOKIE });
    proc = r.json || {};
    if (proc.done) break;
    await new Promise((res) => setTimeout(res, 400));
  }
  T('analysis completes (OpenAI or offline engine)', r.status === 200 && proc.done === true && proc.status === 'COMPLETED', `status=${proc.status} done=${proc.done} ${J(r)}`);
}
r = await post('/api/ai-pdf', { action: 'reprocess', pdfId: PDF_A }, { cookie: ADMIN_COOKIE });
T('reprocess resets pipeline', r.status === 200 && r.json?.ok === true, J(r));

// ---- student side: reading ----
r = await post('/api/student', { action: 'courses-list' }, { token: STU_B_TOKEN });
T('student sees assigned course', (r.json?.items || r.json?.courses || []).some((c) => c.id === COURSE_A), J(r));

r = await post('/api/student', { action: 'course-detail', courseId: COURSE_A }, { token: STU_B_TOKEN });
T('course-detail includes the PDF', (r.json?.pdfs || r.json?.items || []).some?.((p) => p.id === PDF_A) || JSON.stringify(r.json).includes(PDF_A), J(r));

r = await post('/api/student', { action: 'pdf-sign', pdfId: PDF_A }, { token: STU_B_TOKEN });
T('student signed URL issued (read-only, 600s)', r.status === 200 && Boolean(pick(r.json, 'url', 'signedUrl')), J(r));
let signedStudent = pick(r.json, 'url', 'signedUrl');
g = await get(signedStudent);
T('student URL serves PDF bytes', g.status === 200 && g.buf.subarray(0, 4).toString() === '%PDF', `status=${g.status}`);

r = await post('/api/student', { action: 'progress-save', pdfId: PDF_A, page: 5, pageCount: 19, percent: 26 }, { token: STU_B_TOKEN });
T('progress save page 5', r.status === 200 && r.json?.progress?.lastPage === 5, J(r));
r = await post('/api/student', { action: 'progress-save', pdfId: PDF_A, page: 99, pageCount: 19 }, { token: STU_B_TOKEN });
T('out-of-range page clamped to 19', r.json?.progress?.lastPage === 19, J(r));
T('last page → COMPLETED', r.json?.progress?.status === 'COMPLETED', J(r));
r = await post('/api/student', { action: 'progress-save', pdfId: PDF_A, page: 7, pageCount: 19, percent: 36 }, { token: STU_B_TOKEN });
r = await post('/api/student', { action: 'progress-list' }, { token: STU_B_TOKEN });
T('progress persisted (list shows page 7)', (r.json?.items || r.json?.progress || []).some?.((p) => p.last_page === 7 || p.lastPage === 7) || JSON.stringify(r.json).includes('"last_page":7'), J(r));

// student C is NOT enrolled → must be denied
r = await post('/api/student', { action: 'pdf-sign', pdfId: PDF_A }, { token: STU_C_TOKEN });
T('non-enrolled student denied (403)', r.status === 403, `status=${r.status} ${J(r)}`);

// ============================================================================
// S9 — TESTS: create → attempt → save → resume → submit → evaluate → result
// ============================================================================
S('S9 · Test creation, exam engine & evaluation');
const QUESTIONS = [
  { type: 'MCQ', question: 'Which pigment absorbs light for photosynthesis?', options: ['Chlorophyll', 'Keratin', 'Melanin'], correct_answer: 'Chlorophyll', marks: 2, topic: 'Photosynthesis', explanation: 'Chlorophyll is the primary photosynthetic pigment.' },
  { type: 'MCQ', question: 'What is 2 + 2?', options: ['3', '4', '5'], correct_answer: '4', marks: 1, topic: 'Arithmetic' },
  { type: 'TRUE_FALSE', question: 'The Earth orbits the Sun.', correct_answer: 'True', marks: 1, topic: 'Astronomy' },
  { type: 'FILL_BLANK', question: 'Water is composed of hydrogen and _____.', correct_answer: 'oxygen', marks: 1, topic: 'Chemistry' }
];
r = await post('/api/admin', { action: 'test-create-manual', courseId: COURSE_A, title: `E2E Exam ${RUN}`, durationMinutes: 30, difficulty: 'MIXED', questions: QUESTIONS }, { cookie: ADMIN_COOKIE });
T('manual test created', r.status === 200 && r.json?.ok === true && Boolean(r.json?.testId), J(r));
const TEST_A = r.json?.testId;

r = await post('/api/admin', { action: 'test-create-manual', courseId: COURSE_A, title: 'bad', questions: [{ type: 'MCQ', question: 'x', correct_answer: '' }] }, { cookie: ADMIN_COOKIE });
T('test without answers rejected (400)', r.status === 400, `status=${r.status} ${J(r)}`);
r = await post('/api/admin', { action: 'test-create-manual', courseId: COURSE_A, title: 'bad2', questions: 'nope' }, { cookie: ADMIN_COOKIE });
T('test without questions rejected (400)', r.status === 400, `status=${r.status} ${J(r)}`);

r = await post('/api/admin', { action: 'tests-list', courseId: COURSE_A }, { cookie: ADMIN_COOKIE });
T('tests-list contains test', (r.json?.items || r.json?.tests || []).some((t) => t.id === TEST_A), J(r));

r = await post('/api/student', { action: 'tests-available' }, { token: STU_B_TOKEN });
const avail = [...(r.json?.assigned || []), ...(r.json?.practice || []), ...(r.json?.items || [])];
T('enrolled student sees the test', avail.some((t) => t.id === TEST_A), J(r));

r = await post('/api/student', { action: 'test-start', testId: TEST_A }, { token: STU_B_TOKEN });
T('exam starts', r.status === 200 && r.json?.ok === true && Boolean(r.json?.attemptId), J(r));
const ATTEMPT = r.json?.attemptId;
const qs = r.json?.questions || [];
T('4 questions served', qs.length === 4, `got ${qs.length}`);
T('answers/explanations stripped for students', qs.every((q) => !('correct_answer' in q) && !('explanation' in q)), JSON.stringify(qs[0]).slice(0, 200));
T('no saved answers on fresh start', Array.isArray(r.json?.savedAnswers) && r.json.savedAnswers.length === 0, J(r));

// save 3 answers (2 correct, 1 wrong) + 1 marked for review
const qBySeq = Object.fromEntries(qs.map((q) => [q.seq, q]));
r = await post('/api/student', { action: 'test-save-answer', attemptId: ATTEMPT, questionId: qBySeq[1].id, answer: 'Chlorophyll', markedForReview: false }, { token: STU_B_TOKEN });
T('save answer 1', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/student', { action: 'test-save-answer', attemptId: ATTEMPT, questionId: qBySeq[2].id, answer: '3', markedForReview: true }, { token: STU_B_TOKEN });
T('save answer 2 (wrong, marked)', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/student', { action: 'test-save-answer', attemptId: ATTEMPT, questionId: qBySeq[3].id, answer: 'True' }, { token: STU_B_TOKEN });
T('save answer 3', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/student', { action: 'test-save-answer', attemptId: ATTEMPT, questionId: qBySeq[4].id, answer: 'oxygen' }, { token: STU_B_TOKEN });
T('save answer 4', r.status === 200 && r.json?.ok === true, J(r));

r = await post('/api/student', { action: 'test-start', testId: TEST_A }, { token: STU_B_TOKEN });
T('resume returns saved answers', r.json?.resume === true && (r.json?.savedAnswers || []).length === 4, `count=${r.json?.savedAnswers?.length} ${J(r)}`);

r = await post('/api/student', { action: 'test-evaluate', attemptId: ATTEMPT }, { token: STU_B_TOKEN });
T('evaluate while in-progress is controlled', r.status < 500, `status=${r.status} ${J(r)}`);

r = await post('/api/student', { action: 'test-submit', attemptId: ATTEMPT }, { token: STU_B_TOKEN });
T('submit succeeds', r.status === 200 && r.json?.ok === true, J(r));

let evalStatus = '';
for (let i = 0; i < 30; i++) {
  r = await post('/api/student', { action: 'test-evaluate', attemptId: ATTEMPT }, { token: STU_B_TOKEN });
  evalStatus = pick(r.json, 'status', 'evaluation.status') || '';
  if (evalStatus === 'EVALUATED') break;
  await new Promise((res) => setTimeout(res, 700));
}
T('objective evaluation completes', evalStatus === 'EVALUATED', `status=${evalStatus} ${J(r)}`);

r = await post('/api/student', { action: 'test-result', attemptId: ATTEMPT }, { token: STU_B_TOKEN });
const result = r.json?.result || {};
const resQs = r.json?.questions || [];
T('result delivered', r.status === 200 && r.json?.ok === true, J(r));
T('score = 4/5 (2+0+1+1)', Number(result.obtained_marks) === 4 && Number(result.total_marks) === 5, `obtained=${result.obtained_marks} total=${result.total_marks}`);
T('percent = 80', Number(result.percent) === 80, `percent=${result.percent}`);
T('per-question correctness flags', resQs.length === 4 && resQs[0]?.isCorrect === true && resQs[1]?.isCorrect === false && resQs[2]?.isCorrect === true && resQs[3]?.isCorrect === true, JSON.stringify(resQs.map((q) => q.isCorrect)));
T('model answers visible in review', resQs[0]?.correctAnswer === 'Chlorophyll', J(resQs[0]));
T('topic breakdown present', Boolean(result.topic_breakdown || result.topicBreakdown || r.json?.topics), Object.keys(result).join(','));

r = await post('/api/student', { action: 'attempt-list' }, { token: STU_B_TOKEN });
T('student attempt history', (r.json?.items || r.json?.attempts || []).some((a) => (a.attemptId || a.id) === ATTEMPT), J(r));

// admin side: attempts, detail, analytics, paper/key
r = await post('/api/admin', { action: 'attempts-list' }, { cookie: ADMIN_COOKIE });
T('admin attempts list', (r.json?.items || []).some((a) => (a.attemptId || a.id) === ATTEMPT), J(r));
r = await post('/api/admin', { action: 'attempt-detail', attemptId: ATTEMPT }, { cookie: ADMIN_COOKIE });
T('admin attempt detail', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'analytics-overview' }, { cookie: ADMIN_COOKIE });
T('analytics overview', r.status === 200 && r.json?.ok === true && (r.json?.scoreBuckets !== undefined || r.json?.buckets !== undefined || r.json?.stats !== undefined), J(r));
r = await post('/api/admin', { action: 'analytics-student', studentId: STU_B }, { cookie: ADMIN_COOKIE });
T('analytics per student', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/admin', { action: 'test-paper', testId: TEST_A }, { cookie: ADMIN_COOKIE });
T('printable question paper', r.status === 200 && String(r.json?.html || '').includes('photosynthesis'), `status=${r.status}`);
r = await post('/api/admin', { action: 'test-key', testId: TEST_A }, { cookie: ADMIN_COOKIE });
T('printable answer key', r.status === 200 && String(r.json?.html || '').includes('Chlorophyll'), `status=${r.status}`);

// expired window → cannot start
r = await post('/api/admin', { action: 'test-create-manual', courseId: COURSE_A, title: `E2E Expired ${RUN}`, durationMinutes: 10, availableFrom: new Date(Date.now() - 7200000).toISOString(), availableUntil: new Date(Date.now() - 3600000).toISOString(), questions: [QUESTIONS[0]] }, { cookie: ADMIN_COOKIE });
const TEST_EXPIRED = r.json?.testId;
r = await post('/api/student', { action: 'test-start', testId: TEST_EXPIRED }, { token: STU_B_TOKEN });
T('test outside availability window blocked (4xx)', r.status >= 400 && r.status < 500, `status=${r.status} ${J(r)}`);
r = await post('/api/admin', { action: 'test-delete', testId: TEST_EXPIRED }, { cookie: ADMIN_COOKIE });
T('expired test deleted', r.status === 200 && r.json?.ok === true, J(r));

// closed test → student blocked
r = await post('/api/admin', { action: 'test-close', testId: TEST_A }, { cookie: ADMIN_COOKIE });
T('test close', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/student', { action: 'test-start', testId: TEST_A }, { token: STU_B_TOKEN });
T('closed test blocked for students', r.status >= 400 && r.status < 500, `status=${r.status} ${J(r)}`);

// ============================================================================
// S10 — AI endpoints (graceful without key), assistant, public settings
// ============================================================================
S('S10 · AI & public endpoints');
r = await post('/api/ai-test', { action: 'config', courseId: COURSE_A }, { token: STU_B_TOKEN });
T('ai-test config (PDF picker, student auth)', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/ai-test', { action: 'generate', courseId: COURSE_A, title: 'AI gen', durationMinutes: 20, questionCount: 10, questionTypes: ['MCQ'], difficulty: 'MEDIUM' }, { token: STU_B_TOKEN });
const genOk = r.status === 200 && r.json?.ok === true;
const genPre = r.status === 409 && /Finish reading|analyz|corpus|not finished/i.test(r.json?.error || '');
const genAiErr = r.status >= 400 && r.status !== 500 && /OPENAI|AI key|not configured|AI request|credits|rate limit/i.test(r.json?.error || '');
T('generate per spec (ready / precondition 409 / clear AI error)', genOk || genPre || genAiErr, `status=${r.status} ${J(r)}`);
r = await post('/api/student', { action: 'assistant', question: 'What is photosynthesis?' }, { token: STU_B_TOKEN });
const aOk = r.status === 200 && r.json?.ok === true && typeof r.json.answer === 'string' && r.json.answer.length > 0;
const aAiErr = r.status >= 400 && r.status !== 500 && /OPENAI|AI key|not configured|AI request|credits|rate limit/i.test(r.json?.error || '');
T('assistant responds (grounded / honest not-found / clear AI error)', aOk || aAiErr, `status=${r.status} ${J(r)}`);
r = await post('/api/student', { action: 'public-settings' }, { token: STU_B_TOKEN });
T('public-settings exposes no secrets', r.status === 200 && !JSON.stringify(r.json).includes('sb_secret') && !JSON.stringify(r.json).includes('SERVICE'), J(r));

// ============================================================================
// S11 — EXPORTS, ACTIVITY LOG, SECOND ADMIN
// ============================================================================
S('S11 · Exports, logs, admins');
r = await post('/api/admin', { action: 'export-students-csv' }, { cookie: ADMIN_COOKIE });
T('students CSV export', r.status === 200 && String(r.json?.csv || '').includes(STU_B) && Boolean(r.json?.filename), J(r));
r = await post('/api/admin', { action: 'export-results-csv' }, { cookie: ADMIN_COOKIE });
T('results CSV export', r.status === 200 && String(r.json?.csv || '').length > 20 && Boolean(r.json?.filename), J(r));
r = await post('/api/admin', { action: 'activity-log' }, { cookie: ADMIN_COOKIE });
T('activity log has entries', (r.json?.items || []).length > 0, J(r));

const ADMIN2 = `e2e${RUN.slice(-6)}`.toLowerCase();
const ADMIN2_PW = 'Second#Admin7';
r = await post('/api/admin', { action: 'admin-add', adminUserId: ADMIN2, password: ADMIN2_PW }, { cookie: ADMIN_COOKIE });
T('second admin created', r.status === 200 && r.json?.ok === true && Boolean(r.json?.id), J(r));
const ADMIN2_ID = pick(r.json, 'id', 'admin.id', 'adminId');
r = await post('/api/auth-admin', { action: 'login', userId: ADMIN2, password: ADMIN2_PW });
T('second admin logs in', r.status === 200 && r.json?.ok === true, J(r));
const ADMIN2_COOKIE = r.cookie;
r = await post('/api/admin', { action: 'admin-toggle', adminId: ADMIN2_ID }, { cookie: ADMIN_COOKIE });
T('disable second admin', r.status === 200 && r.json?.ok === true, J(r));
r = await post('/api/auth-admin', { action: 'login', userId: ADMIN2, password: ADMIN2_PW });
T('disabled admin cannot log in', r.status >= 400 && r.status < 500, `status=${r.status} ${J(r)}`);
void ADMIN2_COOKIE;

r = await post('/api/admin', { action: 'student-reset-password', studentId: STU_C }, { cookie: ADMIN_COOKIE });
T('admin reset-password (DOB format restored)', r.status === 200 && r.json?.ok === true && /DDMMYYYY|Date of Birth/i.test(r.json?.message || ''), J(r));

// ============================================================================
// S12 — SECURITY NEGATIVES
// ============================================================================
S('S12 · Security negatives');
r = await post('/api/admin', { action: 'students-list' }, { token: STU_B_TOKEN });
T('student JWT rejected by admin API (401)', r.status === 401, `status=${r.status}`);
r = await post('/api/student', { action: 'me' }, { cookie: ADMIN_COOKIE });
T('admin cookie rejected by student API (401)', r.status === 401, `status=${r.status}`);
let res0 = await fetch(BASE + '/api/admin', { method: 'GET' });
T('GET on API → 405', res0.status === 405, `status=${res0.status}`);
r = await post('/api/admin', { action: 'definitely-not-a-route' }, { cookie: ADMIN_COOKIE });
T('unknown action → 404', r.status === 404, `status=${r.status}`);
r = await post('/api/admin', null, { raw: '{broken json' });
T('malformed JSON → 4xx (no crash)', r.status >= 400 && r.status < 500, `status=${r.status}`);
res0 = await fetch(`${env.SUPABASE_URL}/rest/v1/test_questions?select=id&limit=1`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}` } });
T('anon cannot read questions table (RLS)', res0.status === 200 && (await res0.json()).length === 0, `status=${res0.status}`);
res0 = await fetch(`${env.SUPABASE_URL}/rest/v1/admin_accounts?select=id&limit=1`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}` } });
T('anon cannot read admin accounts (RLS)', res0.status === 200 && (await res0.json()).length === 0, `status=${res0.status}`);
res0 = await fetch(`${env.SUPABASE_URL}/rest/v1/registration_requests?select=id&limit=1`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}` } });
T('anon cannot read registration requests (RLS)', res0.status === 200 && (await res0.json()).length === 0, `status=${res0.status}`);

// ============================================================================
// CLEANUP (best-effort — keeps one demo student + course for manual exploring)
// ============================================================================
S('Cleanup');
r = await post('/api/admin', { action: 'test-delete', testId: TEST_A }, { cookie: ADMIN_COOKIE });
T('test cleaned up (or controlled refusal)', r.status === 200 || (r.status >= 400 && r.status < 500), `status=${r.status} ${J(r)}`);
r = await post('/api/admin', { action: 'pdf-delete', pdfId: PDF_A }, { cookie: ADMIN_COOKIE });
T('pdf cleaned up (or controlled refusal)', r.status === 200 || (r.status >= 400 && r.status < 500), `status=${r.status} ${J(r)}`);
r = await post('/api/admin', { action: 'course-delete', courseId: COURSE_A }, { cookie: ADMIN_COOKIE });
T('course cleaned up (or controlled refusal)', r.status === 200 || (r.status >= 400 && r.status < 500), `status=${r.status} ${J(r)}`);
r = await post('/api/admin', { action: 'settings-update', requireDownloadPassword: true, assistantDailyLimit: 50 }, { cookie: ADMIN_COOKIE });
T('settings restored (password required ON)', r.status === 200 && r.json?.ok === true, J(r));

// restore the documented admin password (direct hash — API rightly refuses weak values)
const svc = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false }, realtime: { transport: ws } });
const { hashPassword } = await import('../netlify/functions/lib/session.js');
await svc.from('admin_accounts').update({ password_hash: hashPassword(ADMIN_PASS), password_changed_at: new Date().toISOString() }).eq('admin_user_id', ADMIN_USER);
await svc.from('admin_accounts').delete().like('admin_user_id', 'E2E%');
await svc.from('registration_requests').delete().like('full_name', 'E2E%');
console.log('  (restored documented admin password, removed E2E admins & requests)');

// ============================================================================
// SUMMARY
// ============================================================================
console.log('\n' + '='.repeat(64));
console.log(`RESULT: ${pass} passed, ${fail} failed  (run ${RUN})`);
if (fail) {
  console.log('\nFailures:');
  failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
  process.exitCode = 1;
} else {
  console.log('ALL GREEN ✓');
}
console.log('='.repeat(64));
console.log(`\nDemo student for manual testing: ${STU_B} / ${STU_B_NEW_PW} (email ${STU_B.toLowerCase()}@${DOMAIN})`);
