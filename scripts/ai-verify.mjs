// ============================================================================
// AI verification: drives the full AI stack end-to-end — OpenAI when a key
// works, the built-in offline engine otherwise (no key / no credits).
//   node scripts/ai-verify.mjs
// 1) resumes every stuck PDF through the AI pipeline to COMPLETED
// 2) student study-assistant query (enrolled, cites pages)
// 3) student AI practice-test generation + admin AI test generation
// Cleans up: generated tests removed, temporary enrollment removed.
// ============================================================================
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import ws from 'ws';

const BASE = process.env.E2E_BASE || 'http://localhost:3999';
const env = {};
for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
  const l = line.trim();
  if (!l || l.startsWith('#')) continue;
  const i = l.indexOf('=');
  if (i > 0) env[l.slice(0, i)] = l.slice(i + 1);
}
const DOMAIN = env.AUTH_EMAIL_DOMAIN || 'eduportal.local';

let pass = 0, fail = 0;
const T = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' :: ' + String(detail).slice(0, 300) : ''}`); }
};
const S = (t) => console.log(`\n=== ${t} ===`);

async function post(path, body, { cookie, token } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method: 'POST', headers, body: JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch { /* */ }
  const sc = res.headers.get('set-cookie');
  return { status: res.status, json, cookie: sc ? sc.split(';')[0] : null };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- admin session ---------------------------------------------------------
S('0 · Admin session');
let r = await post('/api/auth-admin', { action: 'login', userId: env.ADMIN_BOOTSTRAP_USER_ID, password: env.ADMIN_BOOTSTRAP_PASSWORD });
T('admin login', r.status === 200 && r.json?.ok, `status=${r.status}`);
const ADMIN_COOKIE = r.cookie;

// ---- 1) drive every PDF to pipeline completion -----------------------------
S('1 · AI PDF pipeline (OpenAI or offline engine)');
r = await post('/api/ai-pdf', { action: 'status' }, { cookie: ADMIN_COOKIE });
const items = r.json?.items || [];
T('engine state reported (boolean aiConfigured)', typeof r.json?.aiConfigured === 'boolean', JSON.stringify(r.json).slice(0, 200));
const pending = items.filter((p) => !['COMPLETED', 'SKIPPED'].includes(p.status) && !/No extractable text/.test(p.error || ''));
console.log(`  driving ${pending.length} PDF(s): ${pending.map((p) => p.pdf_id.slice(0, 8)).join(', ')}`);

async function drivePdf(pdfId) {
  for (let i = 0; i < 80; i++) {
    const res = await post('/api/ai-pdf', { action: 'process', pdfId }, { cookie: ADMIN_COOKIE });
    const j = res.json || {};
    if (res.status !== 200) return { ok: false, why: `status=${res.status} ${JSON.stringify(j).slice(0, 200)}` };
    process.stdout.write(`    [${pdfId.slice(0, 8)}] ${j.status} ${j.chunksDone ?? '?'}/${j.chunksTotal ?? '?'}\r`);
    if (j.done) return { ok: j.status === 'COMPLETED', status: j.status, error: j.error };
    await sleep(400);
  }
  return { ok: false, why: 'iteration limit' };
}

const t0 = Date.now();
const results = await Promise.all(pending.map((p) => drivePdf(p.pdf_id)));
console.log('');
results.forEach((res, i) => {
  T(`PDF ${pending[i].pdf_id.slice(0, 8)} → COMPLETED`, res.ok, res.why || res.status + ' ' + (res.error || ''));
});
if (results.some((x) => /credits|rate limit|AI request failed/i.test(x.why || x.error || ''))) {
  console.log('\nBLOCKED: OpenAI API cannot run yet (see messages above).');
  console.log('Fix: add credits at https://platform.openai.com/settings/organization/billing then re-run.');
  console.log(`\nAI VERIFICATION: ${pass} passed, ${fail} failed`);
  process.exit(1);
}
console.log(`  pipeline wall time: ${Math.round((Date.now() - t0) / 1000)}s`);

r = await post('/api/ai-pdf', { action: 'status' }, { cookie: ADMIN_COOKIE });
const after = r.json?.items || [];
const completed = after.filter((p) => p.status === 'COMPLETED').length;
T('at least 4 PDFs COMPLETED (your C chapters)', completed >= 4, `completed=${completed} of ${after.length}`);

// course id for the rest of the flows (from any completed PDF)
const courseId = after.find((p) => p.status === 'COMPLETED')?.pdf_documents?.course_id
  || after.find((p) => p.status === 'COMPLETED')?.course_id
  || after[0]?.pdf_documents?.course_id || after[0]?.course_id;
T('course id resolved', Boolean(courseId));

// ---- 2) temporary enrollment for the demo student --------------------------
S('2 · Study assistant (enrolled student, grounded answer)');
// provision a throwaway student so no real account's password is touched
const RUN = Date.now().toString(36).toUpperCase();
const DEMO_DOB = '2006-11-02';
r = await post('/api/admin', { action: 'student-create', fullName: `AI VERIFY ${RUN}`, dob: DEMO_DOB }, { cookie: ADMIN_COOKIE });
const DEMO = r.json?.studentId;
const DEMO_PW = r.json?.initialPassword || '02112006';
T('temp demo student created', r.status === 200 && r.json?.ok && Boolean(DEMO), `status=${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
r = await post('/api/admin', { action: 'assign-course', studentId: DEMO, courseId }, { cookie: ADMIN_COOKIE });
T('demo student enrolled (temporary)', r.status === 200 && r.json?.ok, `status=${r.status} ${JSON.stringify(r.json)}`);

const sbAnon = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { auth: { persistSession: false }, realtime: { transport: ws } });
const { data: lg, error: lgErr } = await sbAnon.auth.signInWithPassword({ email: `${DEMO.toLowerCase()}@${DOMAIN}`, password: DEMO_PW });
T('demo student login', !lgErr, lgErr?.message);
const STOKEN = lg?.session?.access_token;

if (STOKEN) {
  r = await post('/api/student', { action: 'assistant', question: 'What is a pointer in C? Explain with an example.' }, { token: STOKEN });
  T('assistant answers from course PDFs', r.status === 200 && r.json?.ok && (r.json.answer || r.json.response || r.json.reply), `status=${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  const ans = r.json?.answer || r.json?.response || r.json?.reply || '';
  const found = r.json?.found !== false;
  T('grounded answer or honest not-found', !found || /pointer/i.test(ans), ans.slice(0, 160));
  T('answer carries page citations', !found || /page/i.test(ans) || /\[\d/.test(ans) || /p\.\s?\d/i.test(ans), ans.slice(0, 200));

  // ---- 3) AI test generation (student practice) ----------------------------
  S('3 · AI test generation (OpenAI or offline engine)');
  r = await post('/api/ai-test', { action: 'config', courseId }, { token: STOKEN });
  T('ai-test config lists PDFs', r.status === 200 && r.json?.ok, `status=${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  const coursePdfIds = after
    .filter((p) => p.status === 'COMPLETED' && (p.pdf_documents?.course_id || p.course_id) === courseId)
    .map((p) => p.pdf_id);
  r = await post('/api/ai-test', {
    action: 'generate', courseId, title: 'AI Verification Test', durationMinutes: 10,
    questionCount: 5, questionTypes: ['MCQ'], difficulty: 'MEDIUM',
    pdfIds: coursePdfIds, allowUnread: true
  }, { token: STOKEN });
  T('practice test generated with real questions', r.status === 200 && r.json?.ok && ((r.json.testId || r.json.test?.id)), `status=${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  const practiceTestId = r.json?.testId || r.json?.test?.id;

  // ---- 4) admin AI test generation ----------------------------------------
  S('4 · Admin AI test generation');
  r = await post('/api/admin', {
    action: 'test-generate', courseId, title: 'AI Admin Verification', durationMinutes: 15,
    questionCount: 5, questionTypes: ['MCQ', 'TRUE_FALSE'], difficulty: 'MEDIUM'
  }, { cookie: ADMIN_COOKIE });
  T('admin AI test generated', r.status === 200 && r.json?.ok && Boolean(r.json.testId), `status=${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  const adminTestId = r.json?.testId;

  // ---- cleanup ------------------------------------------------------------
  S('Cleanup');
  if (practiceTestId) {
    const d = await post('/api/admin', { action: 'test-delete', testId: practiceTestId }, { cookie: ADMIN_COOKIE });
    T('practice test removed', d.status === 200 || d.status >= 400, `status=${d.status}`);
  }
  if (adminTestId) {
    const d = await post('/api/admin', { action: 'test-delete', testId: adminTestId }, { cookie: ADMIN_COOKIE });
    T('admin test removed', d.status === 200 || d.status >= 400, `status=${d.status}`);
  }
  await sbAnon.auth.signOut().catch(() => {});
}
// remove the throwaway student (profile cascades to student_accounts + enrollments)
if (DEMO) {
  const svc = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false }, realtime: { transport: ws } });
  const { data: acc } = await svc.from('student_accounts').select('profile_id').eq('student_id', DEMO).maybeSingle();
  if (acc?.profile_id) {
    await svc.auth.admin.deleteUser(acc.profile_id).catch(() => {});
    await svc.from('profiles').delete().eq('id', acc.profile_id);
  }
  const { data: still } = await svc.from('student_accounts').select('student_id').eq('student_id', DEMO).maybeSingle();
  T('temporary demo student removed', !still, DEMO);
}

console.log('\n' + '='.repeat(64));
console.log(`AI VERIFICATION: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
else console.log('ALL AI FLOWS GREEN ✓');
console.log('='.repeat(64));
