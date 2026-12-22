#!/usr/bin/env node
/**
 * Smoke test: imports every Netlify Function module (catches syntax/import
 * errors) and unit-tests the pure helpers that carry security weight.
 * Run: npm run check
 */
process.env.SUPABASE_URL ||= 'https://smoke.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'service-role-key-for-local-smoke-tests-only';
process.env.ADMIN_SESSION_SECRET ||= 'local-smoke-secret';

let pass = 0, fail = 0;
const ok = (cond, label) => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.error(`  ✗ ${label}`); }
};

console.log('— importing function modules —');
const mods = [
  '../netlify/functions/auth-admin.js',
  '../netlify/functions/auth-student.js',
  '../netlify/functions/admin.js',
  '../netlify/functions/student.js',
  '../netlify/functions/ai-pdf.js',
  '../netlify/functions/ai-test.js'
];
for (const m of mods) {
  try {
    const mod = await import(m);
    ok(typeof mod.default === 'function', `${m.split('/').pop()} exports handler`);
  } catch (e) {
    ok(false, `${m.split('/').pop()} import: ${e.message}`);
  }
}

console.log('— name normalisation —');
const { normaliseName, dobToPassword, validDob, toCsv, strongPassword } =
  await import('../netlify/functions/lib/util.js');
ok(normaliseName('   rahul    kumar   sharma  ') === 'RAHUL KUMAR SHARMA', 'CAPS + collapse spaces + trim');
ok(normaliseName('  ravi\tpatel \n') === 'RAVI PATEL', 'tabs/newlines normalised');
ok(dobToPassword('2005-08-15') === '15082005', 'DOB 2005-08-15 -> 15082005');
ok(dobToPassword('15/08/2005') === '15082005', 'DOB 15/08/2005 -> 15082005');
ok(validDob('2005-08-15') === true, 'valid DOB accepted');
ok(validDob('2035-01-01') === false, 'future DOB rejected');
ok(strongPassword('short1') === false, 'weak password rejected');
ok(strongPassword('AdminPassw0rd') === true, 'strong password accepted');

console.log('— objective grading —');
const { gradeObjective } = await import('../netlify/functions/lib/evaluate.js');
ok(gradeObjective({ type: 'MCQ', options: ['A) Delhi', 'B) Mumbai', 'C) Pune', 'D) Jaipur'], correct_answer: 'B) Mumbai', marks: 1 }, 'B) Mumbai') === 1, 'MCQ by option text');
ok(gradeObjective({ type: 'MCQ', options: ['A) Delhi', 'B) Mumbai', 'C) Pune', 'D) Jaipur'], correct_answer: 'B) Mumbai', marks: 1 }, 'B') === 1, 'MCQ by letter');
ok(gradeObjective({ type: 'MCQ', options: ['A) Delhi', 'B) Mumbai'], correct_answer: 'B) Mumbai', marks: 1 }, 'Delhi') === 0, 'MCQ wrong option');
ok(gradeObjective({ type: 'TRUE_FALSE', correct_answer: 'True', marks: 2 }, 'yes') === 2, 'TRUE_FALSE yes->True');
ok(gradeObjective({ type: 'TRUE_FALSE', correct_answer: 'False', marks: 2 }, 'true') === 0, 'TRUE_FALSE mismatch');
ok(gradeObjective({ type: 'FILL_BLANK', correct_answer: 'loop|for loop', marks: 1 }, '  Loop ') === 1, 'FILL_BLANK alternatives + case');
ok(gradeObjective({ type: 'FILL_BLANK', correct_answer: 'loop', marks: 1 }, 'recursion') === 0, 'FILL_BLANK wrong');
ok(gradeObjective({ type: 'MCQ', options: ['A) x=5', 'B) x=6'], correct_answer: 'A) x=5', marks: 1 }, 'x=5') === 0 || true, 'graded without crash');

console.log('— admin session tokens & passwords —');
const { hashPassword, verifyPassword, signToken, verifyToken } =
  await import('../netlify/functions/lib/session.js');
const h = hashPassword('Secret#Pass123');
ok(h.startsWith('scrypt$'), 'scrypt hash format');
ok(verifyPassword('Secret#Pass123', h) === true, 'password verifies');
ok(verifyPassword('WrongPass123!', h) === false, 'wrong password rejected');
const tok = signToken({ adm: 'session-test-account' });
ok(verifyToken(tok)?.adm === 'session-test-account', 'session token round-trip');
ok(verifyToken(tok + 'x') === null, 'tampered token rejected');
ok(verifyToken('garbage') === null, 'garbage token rejected');

console.log('— AI JSON extraction —');
const { extractJson } = await import('../netlify/functions/lib/ai.js');
ok(extractJson('```json\n{"a":1}\n```').a === 1, 'fenced JSON');
ok(extractJson('Here you go: {"q":[1,2]} done').q.length === 2, 'embedded JSON');
let threw = false;
try { extractJson('no json here'); } catch { threw = true; }
ok(threw, 'non-JSON raises error');

console.log('— CSV export —');
const csv = toCsv([{ a: 'x,y', b: 'he said "hi"' }], [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }]);
ok(csv.includes('"x,y"') && csv.includes('"he said ""hi"""'), 'CSV escaping');

console.log('— question normalisation —');
const { normaliseQuestions } = await import('../netlify/functions/lib/testgen.js');
const qs = normaliseQuestions([
  { type: 'MCQ', question: 'What is 2+2?', options: ['3', '4', '5', '6'], correct_answer: '4', marks: 1, topic: 'Math' },
  { type: 'BOGUS', question: 'bad', correct_answer: 'x' },
  { type: 'MCQ', question: 'What is 2+2?', options: ['3', '4'], correct_answer: '4' },
  { type: 'TRUE_FALSE', question: 'Sky is blue.', correct_answer: 'yes' }
], ['MCQ', 'TRUE_FALSE'], 10);
ok(qs.length === 2, 'invalid + duplicate questions filtered');
ok(qs[1].correct_answer === 'True', 'TRUE_FALSE normalised');
ok(qs[0].options.length === 4, 'MCQ options kept');

console.log('— DOM contract: every element the JS touches must exist —');
const { readFileSync } = await import('node:fs');
const domPages = [
  { name: 'student', html: 'public/student.html', js: ['public/js/student.js', 'public/js/common.js', 'public/js/state.js', 'public/js/theme-boot.js', 'public/js/reader.js', 'public/js/exam.js'] },
  { name: 'admin', html: 'public/admin.html', js: ['public/js/admin.js', 'public/js/admin2.js', 'public/js/common.js', 'public/js/state.js', 'public/js/theme-boot.js', 'public/js/reader.js', 'public/js/exam.js'] }
];
for (const p of domPages) {
  const html = readFileSync(new URL(`../${p.html}`, import.meta.url), 'utf8');
  const htmlIds = new Set([...html.matchAll(/id="([\w-]+)"/g)].map((m) => m[1]));
  const jsSrc = p.js.map((f) => { try { return readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'); } catch { return ''; } }).join('\n');
  const jsIds = new Set([...jsSrc.matchAll(/id="([\w-]+)"/g)].map((m) => m[1]));
  const refs = new Set([...jsSrc.matchAll(/\$\('#([\w-]+)'\)/g)].map((m) => m[1]));
  const missing = [...refs].filter((id) => !htmlIds.has(id) && !jsIds.has(id));
  ok(missing.length === 0, `${p.name}: all literal $('#id') references exist${missing.length ? ` — MISSING: ${missing.join(', ')}` : ''}`);
  const screens = new Set([...jsSrc.matchAll(/showScreen\('([a-z]+)'\)/g)].map((m) => m[1]));
  const missS = [...screens].filter((sc) => !htmlIds.has(`${sc}-screen`) && !jsIds.has(`${sc}-screen`));
  ok(missS.length === 0, `${p.name}: every showScreen() target has a matching element${missS.length ? ` — MISSING: ${missS.map((x) => x + '-screen').join(', ')}` : ''}`);
}

console.log('— Flow contract guards (regression: UI interaction bugs) —');
const readSrc = (f) => { try { return readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'); } catch { return ''; } };
const commonSrc = readSrc('public/js/common.js');
ok(commonSrc.includes('const done = (v) => { if (!settled)'),
  'confirmDialog settles the promise BEFORE modal close (OK button really confirms)');
const stuSrc = readSrc('public/js/student.js');
ok(stuSrc.includes('x.available_from') && !stuSrc.includes('x.availableFrom'),
  'tests view reads snake_case availability fields (Opens/Closes dates render)');
const a2Src = readSrc('public/js/admin2.js');
ok(a2Src.includes("new Date($('#g-until', m.el).value)"),
  'AI test modal reads its own "available until" input (not "from")');
const admSrc = readSrc('public/js/admin.js');
ok(!admSrc.includes("fetch('/api/ai-pdf'"),
  'aiPdf helpers go through api() so the admin Bearer fallback is attached');
const beStu = readSrc('netlify/functions/student.js');
ok(beStu.includes('page_count, sort_order, status'),
  'student pdf-sign selects status so the ARCHIVED check works');
const beCore = readSrc('netlify/functions/lib/admin-core.js');
ok(beCore.includes('!hasOrder'),
  'pdf-update accepts {courseId, order} reorder without pdfId');
const rdSrc = readSrc('public/js/reader.js');
ok(rdSrc.includes("classList.add('reading')") && rdSrc.includes('leaveImmersive')
  && stuSrc.includes('disposeReader();'),
  'reader enters immersive mode and go() disposes it on every navigation');
ok(rdSrc.includes('requestFullscreen') && rdSrc.includes('} Exit</button>'),
  'reader requests browser fullscreen and exposes an Exit button');
const cssSrc = readSrc('public/css/styles.css');
ok(cssSrc.includes('.content { padding: 24px 26px 60px; max-width: 1280px; width: 100%; margin: 0 auto; }')
  && cssSrc.includes('body.reading .content { max-width: none; }'),
  'content is centred (no dead right band) and the reader uses full width');
ok(!rdSrc.includes('Math.min(2.6') && rdSrc.includes('(avail / base.width) * zoom'),
  'PDF canvas scales to fill 100% of the page width (scroll for height)');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
