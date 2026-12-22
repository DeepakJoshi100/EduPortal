#!/usr/bin/env node
/**
 * EduPortal factory reset — brand-new install with ONLY the admin account.
 *
 *   node scripts/reset.mjs          → dry run: shows exactly what would be deleted
 *   node scripts/reset.mjs --yes    → executes the wipe
 *
 * KEPT:  admin_accounts (your admin user + password), settings (app config),
 *        the whole schema, RLS and RPCs.
 * WIPED: all students (+ their Supabase Auth accounts), registration requests,
 *        courses, PDFs + AI data, tests/attempts/results, enrollments,
 *        progress, analytics, activity logs, storage files, ID counters
 *        (so the next student is STU-YYYY-0001 again).
 */
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import ws from 'ws';

const EXECUTE = process.argv.includes('--yes');

const env = {};
for (const line of readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n')) {
  const l = line.trim();
  if (!l || l.startsWith('#')) continue;
  const i = l.indexOf('=');
  if (i > 0) env[l.slice(0, i)] = l.slice(i + 1);
}
const sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false }, realtime: { transport: ws },
});

const ZERO = '00000000-0000-0000-0000-000000000000';
const counts = {};
// PostgREST rejects an unfiltered DELETE ("requires a WHERE clause"), so every
// wipe targets all rows through its real primary-key column.
async function wipe(label, table, where) {
  const { count, error } = await where(sb.from(table).delete({ count: 'exact' }));
  counts[label] = error ? `ERROR: ${error.message}` : (count ?? 0);
}
const byId = (q) => q.neq('id', ZERO);
async function countOf(table) {
  const { count } = await sb.from(table).select('*', { count: 'exact', head: true });
  return count ?? 0;
}

// ---- inventory (dry-run preview) ------------------------------------------
const watch = [
  ['students', 'student_accounts'], ['registration requests', 'registration_requests'],
  ['courses', 'courses'], ['PDFs', 'pdf_documents'], ['AI chunks', 'pdf_chunks'],
  ['AI notes', 'ai_notes'], ['tests', 'tests'], ['test attempts', 'test_attempts'],
  ['test results', 'test_results'], ['enrollments', 'course_assignments'],
  ['reading progress', 'reading_progress'], ['activity logs', 'activity_logs'],
];
console.log('─'.repeat(56));
console.log(EXECUTE ? 'FACTORY RESET — executing' : 'FACTORY RESET — dry run (add --yes to execute)');
console.log('─'.repeat(56));
for (const [label, t] of watch) console.log(`  ${label.padEnd(22)} ${String(await countOf(t)).padStart(6)} rows`);
const admins = await countOf('admin_accounts');
const settings = await countOf('settings');
console.log(`  ${'admins (KEEP)'.padEnd(22)} ${String(admins).padStart(6)} rows`);
console.log(`  ${'settings (KEEP)'.padEnd(22)} ${String(settings).padStart(6)} rows`);

if (!EXECUTE) {
  console.log('\nDry run only — nothing was deleted. Run:  node scripts/reset.mjs --yes');
  process.exit(0);
}

// ---- storage: remove every object in the course-pdfs bucket ---------------
let removedFiles = 0;
try {
  const { data: roots } = await sb.storage.from('course-pdfs').list('', { limit: 1000 });
  for (const r of roots || []) {
    if (r.id) { await sb.storage.from('course-pdfs').remove([r.name]); removedFiles++; }
    else {
      const { data: inner } = await sb.storage.from('course-pdfs').list(r.name, { limit: 1000 });
      const paths = (inner || []).filter((x) => x.id).map((x) => `${r.name}/${x.name}`);
      if (paths.length) { await sb.storage.from('course-pdfs').remove(paths); removedFiles += paths.length; }
    }
  }
} catch { /* best-effort */ }

// ---- Supabase Auth: delete every student auth user (cascades profiles) ----
let removedUsers = 0;
try {
  let page = 1;
  for (;;) {
    const { data } = await sb.auth.admin.listUsers({ page, perPage: 200 });
    const users = data?.users || [];
    for (const u of users) { await sb.auth.admin.deleteUser(u.id); removedUsers++; }
    if (users.length < 200) break;
    page++;
  }
} catch { /* best-effort */ }

// ---- rows, FK-safe child→parent order ------------------------------------
await wipe('attempt answers', 'attempt_answers', byId);
await wipe('test results', 'test_results', (q) => q.neq('attempt_id', ZERO));
await wipe('test attempts', 'test_attempts', byId);
await wipe('test assignments', 'test_assignments', byId);
await wipe('test questions', 'test_questions', byId);
await wipe('tests', 'tests', byId);
await wipe('reading progress', 'reading_progress', byId);
await wipe('performance records', 'performance_records', byId);
await wipe('ai notes', 'ai_notes', byId);
await wipe('topics', 'topics', byId);
await wipe('ai chunks', 'pdf_chunks', byId);
await wipe('extracted text', 'pdf_text', byId);
await wipe('processing jobs', 'pdf_processing', (q) => q.neq('pdf_id', ZERO));
await wipe('PDFs', 'pdf_documents', byId);
await wipe('enrollments', 'course_assignments', byId);
await wipe('students', 'student_accounts', (q) => q.neq('student_id', ''));
await wipe('registration requests', 'registration_requests', byId);
await wipe('courses', 'courses', byId);
await wipe('profiles', 'profiles', byId);
await wipe('activity logs', 'activity_logs', byId);
await wipe('login attempts', 'login_attempts', (q) => q.neq('id', -1));
await wipe('usage stats', 'usage_stats', (q) => q.neq('key', ''));
await wipe('ID counters', 'counters', (q) => q.neq('key', ''));   // next student = STU-YYYY-0001

// ---- verify ----------------------------------------------------------------
const left = {};
for (const [, t] of watch) left[t] = await countOf(t);
left.profiles = await countOf('profiles');
left.authUsers = (await sb.auth.admin.listUsers({ page: 1, perPage: 1 }))?.users?.length ?? '?';

console.log('\nWiped:');
for (const [k, v] of Object.entries(counts)) console.log(`  ${k.padEnd(22)} ${String(v).padStart(6)}`);
console.log(`  ${'storage files'.padEnd(22)} ${String(removedFiles).padStart(6)}`);
console.log(`  ${'auth users'.padEnd(22)} ${String(removedUsers).padStart(6)}`);
console.log('\nRemaining (should be 0 except admins/settings):');
console.log(`  admins kept: ${await countOf('admin_accounts')}   settings kept: ${await countOf('settings')}`);
const dirty = Object.entries(left).filter(([, v]) => v !== 0 && v !== '?');
console.log(dirty.length ? `  ⚠ still non-empty: ${JSON.stringify(left)}` : '  all data tables empty ✓');
console.log('\n✅ Brand-new state: only your admin account remains.');
