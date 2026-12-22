// ==========================================================================
// EduPortal — Student Portal (auth, dashboard, courses, tests, assistant)
// ==========================================================================
import {
  CFG, isConfigured, SITE_NAME, supabaseClient, getToken, api, studentApi, aiTestApi,
  initTheme, toggleTheme, toast, openModal, confirmDialog, setLoading,
  escapeHtml, fmtDate, fmtNum, pct, timeAgo, icon, donut, hbars, barChart,
  statusBadge, emptyState, clear, debounce, el
} from './common.js';
import { startReader, disposeReader } from './reader.js';
import { startExam, showResult } from './exam.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const NAV = [
  ['dashboard', 'Home', 'dashboard'],
  ['courses', 'My Courses', 'book'],
  ['tests', 'Tests', 'clipboard'],
  ['results', 'Results', 'trophy'],
  ['assistant', 'AI Assistant', 'bot'],
  ['profile', 'Profile', 'settings']
];
const TITLES = {
  dashboard: 'Dashboard', courses: 'My Courses', course: 'Course', reader: 'Reading',
  tests: 'Tests', exam: 'Examination', results: 'Results', result: 'Result',
  assistant: 'AI Study Assistant', profile: 'Profile'
};

let ME = null;
const views = {};

// ==========================================================================
// BOOT / AUTH
// ==========================================================================
let booted = false;
async function boot() {
  initTheme();
  $$('[data-theme-toggle]').forEach((b) => {
    b.innerHTML = icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon');
    b.onclick = toggleTheme;
  });
  document.querySelectorAll('[data-site-name]').forEach((n) => { n.textContent = SITE_NAME; });
  document.title = `Student Portal — ${SITE_NAME}`;
  $('#menu-btn').innerHTML = icon('menu');
  $('#menu-btn').onclick = () => { $('#mobile-nav').style.display = $('#mobile-nav').style.display === 'none' ? 'flex' : 'none'; };

  buildNav();
  $('#logout-btn').onclick = logout;

  if (!isConfigured()) { $('#setup-screen').classList.remove('hidden'); return; }

  // auth tab switching
  $$('#auth-tabs button').forEach((b) => (b.onclick = () => showPane(b.dataset.tab)));
  $$('[data-goto]').forEach((b) => (b.onclick = () => showPane(b.dataset.goto)));
  $('#login-form').onsubmit = doLogin;
  $('#reg-form').onsubmit = doRegister;
  $('#status-form').onsubmit = doStatus;
  $('#cp-form').onsubmit = doChangePassword;

  // live name normalisation (CAPS + single spaces) while typing
  $('#rg-name').addEventListener('input', (e) => {
    const v = e.target.value;
    const n = v.replace(/\s+/g, ' ').toUpperCase();
    if (n !== v) e.target.value = n;
  });

  // restore session
  try {
    const t = await getToken();
    if (t) {
      const me = await studentApi('me');
      ME = me.student;
      if (ME.mustChangePassword) return showScreen('pw');
      return enterApp();
    }
  } catch { /* fall through to auth */ }
  showScreen('auth');
}

function showPane(tab) {
  $$('#auth-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('[data-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== tab));
}
function showScreen(name) {
  ['setup', 'auth', 'pw', 'app'].forEach((s) => $(`#${s}-screen`)?.classList.add('hidden'));
  $(`#${name}-screen`).classList.remove('hidden');
  if (name === 'auth') showPane('login');
}

async function doLogin(e) {
  e.preventDefault();
  const errBox = $('#login-error');
  errBox.classList.add('hidden');
  const btn = $('#lg-btn');
  setLoading(btn, true, 'Signing in…');
  try {
    const studentId = $('#lg-id').value.trim().toUpperCase();
    if (!/^STU-\d{4}-\d{3,6}$/.test(studentId) && !/^[A-Z0-9-]{4,40}$/.test(studentId)) {
      throw new Error('Enter a valid Student ID (e.g. STU-2026-0001).');
    }
    const email = `${studentId.toLowerCase()}@${CFG.AUTH_EMAIL_DOMAIN || 'eduportal.local'}`;
    const sb = supabaseClient();
    const { error } = await sb.auth.signInWithPassword({ email, password: $('#lg-pw').value });
    if (error) {
      if (/invalid login credentials/i.test(error.message)) {
        throw new Error('Invalid Student ID or Password. If you have not been approved yet, your account does not exist yet.');
      }
      if (/banned/i.test(error.message)) throw new Error('Your account has been deactivated. Contact the administrator.');
      throw new Error(error.message);
    }
    const me = await studentApi('me');
    ME = me.student;
    if (ME.mustChangePassword) { showScreen('pw'); toast('Please set a new password to continue.', 'warn'); return; }
    enterApp();
    toast(`Welcome, ${ME.fullName}!`, 'success');
  } catch (err) {
    errBox.className = 'demo-note';
    errBox.textContent = err.message;
    try { await supabaseClient().auth.signOut(); } catch { /* ignore */ }
  } finally {
    setLoading(btn, false);
  }
}

async function doRegister(e) {
  e.preventDefault();
  const errBox = $('#reg-error'), okBox = $('#reg-success');
  errBox.classList.add('hidden'); okBox.classList.add('hidden');
  const btn = $('#rg-btn');
  setLoading(btn, true, 'Submitting…');
  try {
    const r = await api('/api/auth-student', {
      action: 'register',
      fullName: $('#rg-name').value,
      dob: $('#rg-dob').value,
      password: $('#rg-pw').value,
      confirmPassword: $('#rg-cfm').value
    });
    $('#reg-form').classList.add('hidden');
    okBox.className = 'card';
    okBox.style.borderLeft = '4px solid var(--success)';
    okBox.innerHTML = `
      <div class="row" style="gap:10px;margin-bottom:8px"><span class="badge green"><span class="dot"></span>Submitted</span>
      <b class="mono">${escapeHtml(r.applicationNo)}</b></div>
      <p style="margin:0;color:var(--text-2)">${escapeHtml(r.message)}</p>
      <p class="muted small">Save this application number to check your status. Your initial password will be your DOB (DDMMYYYY) once approved.</p>
      <button class="btn btn-outline btn-sm mt-1" id="reg-again">Register another student</button>`;
    $('#reg-again').onclick = () => {
      $('#reg-form').classList.remove('hidden');
      okBox.classList.add('hidden');
      $('#reg-form').reset();
    };
    toast(r.message, 'success', 6000);
  } catch (err) {
    errBox.className = 'demo-note';
    errBox.textContent = err.message;
  } finally {
    setLoading(btn, false);
  }
}

async function doStatus(e) {
  e.preventDefault();
  const btn = $('#st-btn');
  const out = $('#st-result');
  setLoading(btn, true, 'Checking…');
  try {
    const r = await api('/api/auth-student', { action: 'status', applicationNo: $('#st-app').value });
    const badge = r.status === 'APPROVED' ? 'green' : r.status === 'REJECTED' ? 'red' : 'amber';
    out.innerHTML = `
      <div class="card mb-2" style="border-left:4px solid var(--${r.status === 'APPROVED' ? 'success' : r.status === 'REJECTED' ? 'danger' : 'warning'})">
        <div class="row-between"><b class="mono">${escapeHtml(r.applicationNo)}</b>
          <span class="badge ${badge}"><span class="dot"></span>${r.status}</span></div>
        <div class="small muted mt-1">Submitted ${fmtDate(r.submittedAt)}${r.reviewedAt ? ` · reviewed ${fmtDate(r.reviewedAt)}` : ''}</div>
        ${r.status === 'APPROVED' ? `<div class="mt-1">Your Student ID is <b class="mono">${escapeHtml(r.studentId)}</b> — use it to sign in.</div>` : ''}
        ${r.status === 'REJECTED' ? `<div class="mt-1">Reason: ${escapeHtml(r.rejectionReason || 'Not specified')}</div>` : ''}
        ${r.status === 'PENDING' ? `<div class="mt-1 muted">Your account will be activated after admin approval.</div>` : ''}
      </div>`;
  } catch (err) {
    out.innerHTML = `<div class="demo-note">${escapeHtml(err.message)}</div>`;
  } finally {
    setLoading(btn, false);
  }
}

async function doChangePassword(e) {
  e.preventDefault();
  const errBox = $('#cp-error');
  errBox.classList.add('hidden');
  const pw = $('#cp-new').value;
  if (pw !== $('#cp-cfm').value) { errBox.className = 'demo-note'; errBox.textContent = 'Passwords do not match.'; return; }
  if (pw.length < 8) { errBox.className = 'demo-note'; errBox.textContent = 'Use at least 8 characters.'; return; }
  const btn = $('#cp-btn');
  setLoading(btn, true, 'Updating…');
  try {
    const sb = supabaseClient();
    const { error } = await sb.auth.updateUser({ password: pw });
    if (error) throw new Error(error.message);
    await studentApi('complete-password-change');
    ME.mustChangePassword = false;
    toast('Password updated successfully', 'success');
    enterApp();
  } catch (err) {
    errBox.className = 'demo-note';
    errBox.textContent = err.message;
  } finally {
    setLoading(btn, false);
  }
}

async function logout() {
  try { await supabaseClient().auth.signOut(); } catch { /* ignore */ }
  location.hash = '';
  location.reload();
}

// ==========================================================================
// APP SHELL
// ==========================================================================
function buildNav() {
  const html = NAV.map(([v, label, ic]) =>
    `<button class="btn btn-ghost btn-sm" data-nav="${v}">${icon(ic, 15)} ${label}</button>`).join('');
  $('#nav').innerHTML = html;
  $('#mobile-nav').innerHTML = html;
  $$('[data-nav]').forEach((b) => (b.onclick = () => go(b.dataset.nav)));
}

function markNav(view) {
  const key = view === 'course' || view === 'reader' ? 'courses'
    : view === 'exam' ? 'tests' : view === 'result' ? 'results' : view;
  $$('[data-nav]').forEach((b) => {
    const on = b.dataset.nav === key;
    b.classList.toggle('btn-primary', on);
    b.classList.toggle('btn-ghost', !on);
  });
}

async function go(view, params = {}) {
  if (view === 'logout') return logout();
  disposeReader(); // leaving any view must always undo immersive reading state
  markNav(view);
  document.title = `${TITLES[view] || 'Portal'} — ${SITE_NAME}`;
  const root = $('#view');
  clear(root);
  window.scrollTo(0, 0);
  try {
    if (typeof views[view] !== 'function') {
      console.error('Unknown view:', view);
      root.innerHTML = `<div class="card">${emptyState('Not found', `Unknown screen "${escapeHtml(String(view))}"`)}</div>`;
      return;
    }
    await views[view](root, params);
  } catch (e) {
    console.error(e);
    if (e.status === 401) { toast('Session expired — please sign in again', 'error'); return logout(); }
    root.innerHTML = `<div class="card">${emptyState('Something went wrong', e.message)}</div>`;
  }
}

function enterApp() {
  showScreen('app');
  $('#me-name').textContent = `${ME.studentId} · ${ME.fullName}`;
  $('#me-name').title = `Signed in as ${ME.fullName} (${ME.studentId})`;
  const v = (location.hash || '').replace('#/', '') || 'dashboard';
  go(views[v] ? v : 'dashboard');
}
window.addEventListener('hashchange', () => {
  const v = (location.hash || '').replace('#/', '');
  if (v && views[v]) go(v);
});

// ==========================================================================
// DASHBOARD
// ==========================================================================
views.dashboard = async (root) => {
  root.innerHTML = `<div class="grid grid-4">${'<div class="skeleton" style="height:110px"></div>'.repeat(4)}</div>`;
  const d = await studentApi('dashboard');
  clear(root);
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  root.innerHTML = `
    <div class="page-head">
      <div><h2>${greet}, ${escapeHtml(d.student.fullName.split(' ')[0])} 👋</h2>
        <div class="sub">Student ID <span class="mono">${escapeHtml(d.student.studentId)}</span> · ${fmtDate(new Date())}</div></div>
      <button class="btn btn-primary" data-go="assistant">${icon('bot', 16)} Ask the AI assistant</button>
    </div>

    <div class="grid grid-4 mb-2">
      <div class="stat"><div class="ic">${icon('book')}</div><div><div class="val">${d.courses.length}</div><div class="lbl">Assigned courses</div></div></div>
      <div class="stat info"><div class="ic">${icon('clipboard')}</div><div><div class="val">${d.stats.testsAttempted}</div><div class="lbl">Tests attempted</div></div></div>
      <div class="stat good"><div class="ic">${icon('target')}</div><div><div class="val">${d.stats.averageScore ? pct(d.stats.averageScore) : '—'}</div><div class="lbl">Average score</div></div></div>
      <div class="stat warn"><div class="ic">${icon('inbox')}</div><div><div class="val">${d.stats.assignedTests}</div><div class="lbl">Assigned tests waiting</div></div></div>
    </div>

    <div class="row-between mb-1"><h3 style="font-size:16px">My courses</h3>
      <button class="link-btn small" data-go="courses">View all →</button></div>
    ${d.courses.length ? `<div class="course-grid mb-3">${d.courses.map((c) => courseCard(c)).join('')}</div>`
      : `<div class="card mb-3">${emptyState('No courses assigned yet', 'The administrator will assign courses to you after approval.')}</div>`}

    <div class="grid grid-2">
      <div class="card">
        <div class="card-title">Recent learning activity</div>
        <div class="card-sub">Where you left off</div>
        ${d.recent.length ? d.recent.map((r) => `
          <div class="tl-item" data-pdf="${r.pdfId}" style="cursor:pointer">
            <div class="ic">${icon('file', 14)}</div>
            <div class="grow"><b>${escapeHtml(r.title)}</b>
              <div class="when">${escapeHtml(r.courseName)} · ${r.status.replace('_', ' ')} · page ${r.lastPage}</div></div>
            <div style="width:90px"><div class="progress" style="height:6px"><i style="width:${Math.round(r.percent)}%"></i></div>
              <div class="muted small right">${pct(r.percent)}</div></div>
          </div>`).join('') : emptyState('Nothing read yet', 'Open a course to start reading.')}
      </div>
      <div class="card">
        <div class="card-title">Quick start</div>
        <div class="card-sub">Continue where you stopped</div>
        <div class="grid" style="gap:10px">
          <button class="btn btn-outline btn-block" data-go="tests">${icon('spark', 16)} Generate a practice test</button>
          <button class="btn btn-outline btn-block" data-go="results">${icon('trophy', 16)} View my results</button>
          <button class="btn btn-outline btn-block" data-go="assistant">${icon('bot', 16)} Ask a study question</button>
        </div>
        ${d.courses.some((c) => c.percent < 100) ? `
          <div class="mt-3">
            <div class="small bold mb-1">Overall reading progress</div>
            ${hbars(d.courses.map((c) => ({ label: c.name, value: c.percent, display: `${c.pdfsCompleted}/${c.pdfsTotal} PDFs` })))}
          </div>` : ''}
      </div>
    </div>`;

  root.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => go(b.dataset.go)));
  root.querySelectorAll('.course-card').forEach((c) => (c.onclick = () => go('course', { courseId: c.dataset.id })));
  root.querySelectorAll('[data-pdf]').forEach((r) => (r.onclick = () => go('reader', {
    pdfId: r.dataset.pdf,
    onExit: (v, p) => go(v || 'courses', p || {})
  })));
};

function courseCard(c) {
  return `
    <div class="course-card" data-id="${c.id}">
      <div class="top"><span class="emoji">${escapeHtml(c.icon || '📘')}</span>
        <span class="badge ${c.percent >= 100 ? 'green' : 'indigo'}">${pct(c.percent)}</span></div>
      <h3>${escapeHtml(c.name)}</h3>
      <p>${escapeHtml((c.description || '').slice(0, 90))}</p>
      <div class="progress"><i style="width:${Math.round(c.percent)}%" class="${c.percent >= 100 ? '' : ''}"></i></div>
      <div class="meta"><span>${icon('file', 13)} ${c.pdfsCompleted}/${c.pdfsTotal} PDFs</span><span>${icon('clipboard', 13)} ${c.testsAttempted} tests</span></div>
    </div>`;
}

// ==========================================================================
// COURSES
// ==========================================================================
views.courses = async (root) => {
  root.innerHTML = `<div class="course-grid">${'<div class="skeleton" style="height:160px"></div>'.repeat(3)}</div>`;
  const d = await studentApi('courses-list');
  clear(root);
  root.innerHTML = `
    <div class="page-head"><div><h2>My Courses</h2>
      <div class="sub">Only courses assigned to you appear here</div></div></div>
    ${d.items.length ? `<div class="course-grid">${d.items.map((c) => courseCard(c)).join('')}</div>`
      : `<div class="card">${emptyState('No courses assigned yet', 'Contact your administrator once your registration is approved.')}</div>`}`;
  root.querySelectorAll('.course-card').forEach((c) => (c.onclick = () => go('course', { courseId: c.dataset.id })));
};

views.course = async (root, { courseId }) => {
  if (!courseId) return go('courses');
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const d = await studentApi('course-detail', { courseId });
  clear(root);
  const completed = d.pdfs.filter((p) => p.status === 'COMPLETED').length;

  root.innerHTML = `
    <div class="page-head">
      <div class="row">
        <button class="btn btn-ghost btn-icon" id="c-back">${icon('arrowLeft')}</button>
        <div><h2>${escapeHtml(d.course.icon || '📘')} ${escapeHtml(d.course.name)}</h2>
          <div class="sub">${escapeHtml(d.course.description || '')}</div></div>
      </div>
      <div class="row">
        <div style="text-align:right"><div class="bold">${completed}/${d.pdfs.length} completed</div>
          <div class="muted small">${d.assignedTests.length} assigned test(s)</div></div>
        ${donut(d.progress.percent, { size: 74, sub: 'course' })}
      </div>
    </div>

    <div class="grid course-layout" id="c-grid">
      <div>
        <div class="row-between mb-1"><h3 style="font-size:15.5px">Study material (in order)</h3>
          <span class="muted small">Progress saves automatically</span></div>
        <div class="pdf-list">
          ${d.pdfs.length ? d.pdfs.map((p) => `
            <div class="pdf-item" data-pdf="${p.id}">
              <div class="num">${p.seq}</div>
              <div class="info">
                <h4>${escapeHtml(p.title)}</h4>
                <div class="sub">${p.pages ? `${p.pages} pages · ` : ''}${p.status === 'COMPLETED' ? 'Completed' : p.status === 'IN_PROGRESS' ? `In progress — page ${p.lastPage}` : 'Not started'}</div>
                <div class="progress mt-1" style="height:5px;max-width:280px"><i style="width:${Math.round(p.percent)}%"></i></div>
              </div>
              <div class="act">
                ${statusBadge(p.status)}
                <button class="btn btn-primary btn-sm">${p.status === 'NOT_STARTED' ? 'Start reading' : p.status === 'COMPLETED' ? 'Re-read' : 'Resume'} →</button>
              </div>
            </div>`).join('') : `<div class="card">${emptyState('No PDFs uploaded yet', 'Your administrator will add study material soon.')}</div>`}
        </div>
      </div>
      <div>
        ${d.assignedTests.length ? `
        <div class="card mb-2">
          <div class="card-title">Assigned tests</div>
          ${d.assignedTests.map((t) => `
            <div class="tl-item">
              <div class="ic">${icon('clipboard', 14)}</div>
              <div class="grow"><b class="small">${escapeHtml(t.title)}</b>
                <div class="when">${t.duration_minutes} min · ${t.total_marks} marks${t.available_until ? ` · till ${fmtDate(t.available_until)}` : ''}</div></div>
              <button class="btn btn-primary btn-sm" data-test="${t.id}">${t.attempted ? (t.attemptStatus === 'EVALUATED' ? 'Result' : 'Resume') : 'Start'}</button>
            </div>`).join('')}
        </div>` : ''}
        <div class="card mb-2">
          <div class="card-title">My attempts</div>
          ${d.attempts.length ? d.attempts.slice(0, 6).map((a) => `
            <div class="tl-item">
              <div class="ic">${icon(a.percent >= 60 ? 'trophy' : 'clipboard', 14)}</div>
              <div class="grow"><b class="small">${escapeHtml(a.title)}</b>
                <div class="when">${fmtDate(a.submittedAt || a.createdAt)} · ${a.status.replace('_', ' ')}</div></div>
              <b class="small">${a.percent !== null ? pct(a.percent) : '—'}</b>
            </div>`).join('') : '<div class="muted small">No attempts yet.</div>'}
        </div>
        <div class="card">
          <div class="card-title">Course performance</div>
          <div class="kv small">
            <dt>Reading</dt><dd>${pct(d.progress.percent)} (${completed}/${d.pdfs.length})</dd>
            <dt>Tests</dt><dd>${d.performance?.testsAttempted ?? 0} attempted</dd>
            <dt>Average</dt><dd>${d.performance ? pct(d.performance.avgScore) : '—'}</dd>
            <dt>Best</dt><dd>${d.performance?.bestScore !== null && d.performance ? pct(d.performance.bestScore) : '—'}</dd>
          </div>
          <button class="btn btn-outline btn-block btn-sm mt-2" id="c-gen">${icon('spark', 14)} Generate practice test</button>
        </div>
      </div>
    </div>`;

  $('#c-back', root).onclick = () => go('courses');
  $('#c-gen', root).onclick = () => go('tests', { courseId, tab: 'generate' });
  root.querySelectorAll('[data-pdf]').forEach((p) => (p.onclick = () => go('reader', {
    pdfId: p.dataset.pdf, courseId,
    onExit: (v, p2) => go(v || 'course', { courseId, ...(p2 || {}) })
  })));
  root.querySelectorAll('[data-test]').forEach((b) => (b.onclick = () => {
    const t = d.assignedTests.find((x) => x.id === b.dataset.test);
    if (t?.attemptStatus === 'EVALUATED' && t.attemptId) return go('result', { attemptId: t.attemptId });
    go('exam', { testId: b.dataset.test });
  }));
};

// ==========================================================================
// TESTS
// ==========================================================================
views.tests = async (root, { courseId, tab } = {}) => {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const d = await studentApi('tests-available');
  clear(root);
  const active = tab || 'assigned';
  root.innerHTML = `
    <div class="page-head"><div><h2>Tests</h2>
      <div class="sub">Assigned examinations and AI practice tests from your reading material</div></div></div>
    <div class="tabs mb-2" id="t-tabs">
      <button data-t="assigned" class="${active === 'assigned' ? 'active' : ''}">Assigned tests (${d.assigned.length})</button>
      <button data-t="generate" class="${active === 'generate' ? 'active' : ''}">Generate practice test</button>
      <button data-t="practice" class="${active === 'practice' ? 'active' : ''}">My practice tests (${d.practice.length})</button>
      <button data-t="history" class="${active === 'history' ? 'active' : ''}">History (${d.history.length})</button>
    </div>
    <div id="t-body"></div>`;

  const body = $('#t-body', root);
  const renderTab = (t) => {
    $$('#t-tabs button', root).forEach((b) => b.classList.toggle('active', b.dataset.t === t));
    clear(body);
    if (t === 'assigned') {
      body.innerHTML = d.assigned.length ? `<div class="pdf-list">${d.assigned.map((x) => `
        <div class="pdf-item">
          <div class="num">${icon('clipboard', 16)}</div>
          <div class="info"><h4>${escapeHtml(x.title)}</h4>
            <div class="sub">${escapeHtml(x.courseName)} · ${x.question_count ?? '?'} questions · ${x.total_marks} marks · ${x.duration_minutes} min · ${escapeHtml(x.difficulty)}</div>
            ${x.available_from || x.available_until ? `<div class="sub">${x.available_from ? `Opens ${fmtDate(x.available_from, { time: true })}` : ''} ${x.available_until ? `· Closes ${fmtDate(x.available_until, { time: true })}` : ''}</div>` : ''}</div>
          <div class="act">
            ${x.attempted ? statusBadge(x.attemptStatus) : (x.available ? '<span class="badge green"><span class="dot"></span>Open</span>' : '<span class="badge amber"><span class="dot"></span>Not yet open</span>')}
            ${!x.attempted && x.available ? `<button class="btn btn-primary btn-sm" data-start="${x.id}">Start test</button>` : ''}
            ${x.attemptStatus === 'EVALUATED' && x.attemptId ? `<button class="btn btn-outline btn-sm" data-res="${x.attemptId}">View result</button>` : ''}
            ${x.attemptStatus === 'IN_PROGRESS' && x.attemptId ? `<button class="btn btn-primary btn-sm" data-resume="${x.id}">Resume</button>` : ''}
            ${['SUBMITTED', 'EVALUATING'].includes(x.attemptStatus) && x.attemptId ? `<button class="btn btn-outline btn-sm" data-res="${x.attemptId}">Result</button>` : ''}
          </div>
        </div>`).join('')}</div>`
        : `<div class="card">${emptyState('No assigned tests', 'Your administrator assigns exams here.')}</div>`;
    }
    if (t === 'practice') {
      body.innerHTML = d.practice.length ? `<div class="pdf-list">${d.practice.map((x) => `
        <div class="pdf-item">
          <div class="num">${icon('spark', 16)}</div>
          <div class="info"><h4>${escapeHtml(x.title)}</h4>
            <div class="sub">${escapeHtml(x.courseName)} · ${x.question_count} questions · ${x.total_marks} marks · ${x.duration_minutes} min · created ${fmtDate(x.created_at)}</div></div>
          <div class="act">
            ${statusBadge(x.status)}
            ${x.status === 'READY' && !x.attempted ? `<button class="btn btn-primary btn-sm" data-start="${x.id}">Start</button>` : ''}
            ${x.attemptStatus === 'EVALUATED' && x.attemptId ? `<button class="btn btn-outline btn-sm" data-res="${x.attemptId}">Result</button>` : ''}
            ${x.attemptStatus === 'IN_PROGRESS' && x.attemptId ? `<button class="btn btn-primary btn-sm" data-resume="${x.id}">Resume</button>` : ''}
            ${x.status === 'GENERATING' ? '<span class="badge amber"><span class="dot"></span>Generating…</span>' : ''}
            ${x.status === 'FAILED' ? '<span class="badge red"><span class="dot"></span>Failed</span>' : ''}
          </div>
        </div>`).join('')}</div>`
        : `<div class="card">${emptyState('No practice tests yet', 'Generate a test from PDFs you have completed reading.')}</div>`;
    }
    if (t === 'history') {
      body.innerHTML = d.history.length ? `<div class="card tight"><div class="table-wrap"><table class="data">
        <thead><tr><th>Attempt</th><th>Status</th><th>Submitted</th><th>Score</th><th></th></tr></thead>
        <tbody>${d.history.map((h) => `<tr>
          <td class="mono small">${escapeHtml(h.attemptId.slice(0, 8))}…</td>
          <td>${statusBadge(h.status)}${h.autoSubmitted ? ' <span class="badge amber">auto</span>' : ''}</td>
          <td class="small">${fmtDate(h.submittedAt || h.createdAt, { time: true })}</td>
          <td class="bold">${h.percent === null ? '—' : `${h.obtained}/${h.total} (${pct(h.percent)})`}</td>
          <td>${h.status === 'EVALUATED' ? `<button class="btn btn-ghost btn-sm" data-res="${h.attemptId}">${icon('eye', 15)} View</button>` : ['SUBMITTED', 'EVALUATING'].includes(h.status) ? `<button class="btn btn-ghost btn-sm" data-res="${h.attemptId}">Processing…</button>` : ''}</td>
        </tr>`).join('')}</tbody></table></div></div>`
        : `<div class="card">${emptyState('No test history', 'Attempted tests appear here.')}</div>`;
    }
    if (t === 'generate') return renderGenerator(body, d, courseId);

    body.querySelectorAll('[data-start]').forEach((b) => (b.onclick = () => go('exam', { testId: b.dataset.start })));
    body.querySelectorAll('[data-resume]').forEach((b) => (b.onclick = () => go('exam', { testId: b.dataset.resume })));
    body.querySelectorAll('[data-res]').forEach((b) => (b.onclick = () => go('result', { attemptId: b.dataset.res })));
  };

  $$('#t-tabs button', root).forEach((b) => (b.onclick = () => renderTab(b.dataset.t)));
  renderTab(active);
};

async function renderGenerator(body, avail, presetCourseId) {
  body.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span> Loading courses…</div></div>`;
  const courses = await studentApi('courses-list');
  if (!courses.items.length) {
    body.innerHTML = `<div class="card">${emptyState('No courses assigned', 'You need an assigned course before generating tests.')}</div>`;
    return;
  }
  const cid = presetCourseId || courses.items[0].id;
  const loadPdfs = async (courseId) => {
    const cfg = await aiTestApi('config', { courseId });
    return cfg;
  };
  let cfg = await loadPdfs(cid);

  body.innerHTML = `
    <div class="card" style="max-width:820px">
      <div class="card-title">${icon('spark', 16)} Generate AI practice test</div>
      <div class="card-sub">Questions are written only from PDFs in this course — by default from PDFs you have <b>completed reading</b>.</div>
      ${cfg.aiConfigured
        ? '<div class="demo-note">AI engine: OpenAI (falls back to the built-in offline engine automatically).</div>'
        : '<div class="demo-note">AI engine: built-in <b>offline mode</b> — questions are created from your PDFs on the server, no API key required.</div>'}
      <div class="form-row">
        <label class="field"><span>Course</span><select id="gen-course">
          ${courses.items.map((c) => `<option value="${c.id}" ${c.id === cid ? 'selected' : ''}>${escapeHtml(c.icon)} ${escapeHtml(c.name)}</option>`).join('')}
        </select></label>
        <label class="field"><span>Test title (optional)</span><input type="text" id="gen-title" placeholder="My practice test"></label>
      </div>
      <div class="row-between"><span class="field" style="margin:0"><span>Source PDFs</span></span>
        <label class="check" style="margin:0"><input type="checkbox" id="gen-unread"><span>Also include PDFs I have not finished</span></label></div>
      <div id="gen-pdfs" style="max-height:190px;overflow:auto;border:1px solid var(--border);border-radius:10px;padding:10px;margin-bottom:14px"></div>
      <div class="form-row">
        <label class="field"><span>Questions</span><select id="gen-count">${[5, 10, 15, 20, 30].map((n) => `<option ${n === 10 ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label class="field"><span>Duration</span><select id="gen-dur">${[15, 30, 45, 60, 90, 120].map((n) => `<option ${n === 30 ? 'selected' : ''}>${n} min</option>`).join('')}</select></label>
      </div>
      <div class="form-row">
        <label class="field"><span>Difficulty</span><select id="gen-diff"><option>MIXED</option><option>EASY</option><option>MEDIUM</option><option>HARD</option></select></label>
        <label class="field"><span>Question types</span>
          <div class="row wrap" id="gen-types" style="gap:6px;margin-top:4px">
            ${[['MCQ', 'MCQ'], ['TRUE_FALSE', 'T/F'], ['FILL_BLANK', 'Blank'], ['VSHORT', 'V.Short'], ['SHORT', 'Short'], ['LONG', 'Long'], ['OUTPUT', 'Output'], ['NUMERICAL', 'Numerical']]
              .map(([v, l]) => `<label class="check" style="margin:0"><input type="checkbox" value="${v}" ${['MCQ', 'TRUE_FALSE', 'FILL_BLANK', 'SHORT'].includes(v) ? 'checked' : ''}><span>${l}</span></label>`).join('')}
          </div></label>
      </div>
      <div class="hint">Encouraged: test yourself on completed reading material first. Daily practice-test limit: ${cfg.dailyLimit}.</div>
      <button class="btn btn-primary btn-lg" id="gen-go">${icon('spark', 16)} Generate test now</button>
      <span id="gen-status" class="muted small" style="margin-left:10px"></span>
    </div>`;

  const renderPdfs = () => {
    const allowUnread = $('#gen-unread', body).checked;
    $('#gen-pdfs', body).innerHTML = cfg.pdfs.map((p) => `
      <label class="check" ${!p.completed && !allowUnread ? 'style="opacity:.55"' : ''}>
        <input type="checkbox" value="${p.id}" ${p.completed ? 'checked' : (!allowUnread ? 'disabled' : 'checked')}>
        <div class="grow"><span>${escapeHtml(p.title)}</span>
          <span class="badge ${p.status === 'COMPLETED' ? 'green' : p.status === 'IN_PROGRESS' ? 'amber' : 'gray'}" style="margin-left:6px">${p.status.replace('_', ' ')}</span>
          <span class="muted small"> · ${p.percent}% read</span></div>
      </label>`).join('') || '<div class="muted small">No PDFs in this course yet.</div>';
  };
  renderPdfs();
  $('#gen-unread', body).onchange = renderPdfs;
  $('#gen-course', body).onchange = async (e) => {
    $('#gen-pdfs', body).innerHTML = '<span class="muted small">Loading…</span>';
    cfg = await loadPdfs(e.target.value);
    renderPdfs();
  };

  $('#gen-go', body).onclick = async (e) => {
    const btn = e.currentTarget;
    const status = $('#gen-status', body);
    try {
      const pdfIds = $$('#gen-pdfs input:checked', body).map((i) => i.value);
      if (!pdfIds.length) throw new Error('Select at least one PDF as your test source.');
      setLoading(btn, true, 'AI is writing your test…');
      status.textContent = 'This takes about 15–45 seconds. Do not close this page.';
      const r = await aiTestApi('generate', {
        courseId: $('#gen-course', body).value,
        title: $('#gen-title', body).value.trim() || undefined,
        pdfIds,
        allowUnread: $('#gen-unread', body).checked,
        questionCount: Number($('#gen-count', body).value),
        durationMinutes: parseInt($('#gen-dur', body).value, 10),
        difficulty: $('#gen-diff', body).value,
        questionTypes: $$('#gen-types input:checked', body).map((i) => i.value)
      });
      toast(`Test ready — ${r.questionCount} questions`, 'success');
      go('exam', { testId: r.testId });
    } catch (err) {
      toast(err.message, 'error', 6000);
      status.textContent = '';
      setLoading(btn, false);
    }
  };
}

// ==========================================================================
// RESULTS LIST
// ==========================================================================
views.results = async (root) => {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const d = await studentApi('attempt-list');
  clear(root);
  const evaluated = d.items.filter((x) => x.percent !== null);
  const avg = evaluated.length ? Math.round((evaluated.reduce((s, x) => s + Number(x.percent), 0) / evaluated.length) * 10) / 10 : null;

  root.innerHTML = `
    <div class="page-head"><div><h2>My Results</h2>
      <div class="sub">Every attempt is saved permanently to your account</div></div></div>
    <div class="grid grid-3 mb-2">
      <div class="stat"><div class="ic">${icon('clipboard')}</div><div><div class="val">${d.items.length}</div><div class="lbl">Total attempts</div></div></div>
      <div class="stat good"><div class="ic">${icon('target')}</div><div><div class="val">${avg === null ? '—' : avg + '%'}</div><div class="lbl">Average score</div></div></div>
      <div class="stat info"><div class="ic">${icon('trophy')}</div><div><div class="val">${evaluated.length ? Math.max(...evaluated.map((x) => Number(x.percent))) + '%' : '—'}</div><div class="lbl">Best score</div></div></div>
    </div>
    <div class="card tight">
      ${d.items.length ? `<div class="table-wrap"><table class="data">
        <thead><tr><th>Test</th><th>Course</th><th>Status</th><th>Date</th><th>Score</th><th></th></tr></thead>
        <tbody>${d.items.map((a) => `<tr>
          <td><b>${escapeHtml(a.title)}</b><div class="muted small">${escapeHtml(a.mode)} · ${a.duration} min</div></td>
          <td class="small">${escapeHtml(a.courseName)}</td>
          <td>${statusBadge(a.status)}${a.autoSubmitted ? ' <span class="badge amber">auto</span>' : ''}</td>
          <td class="small">${fmtDate(a.submittedAt || a.createdAt, { time: true })}</td>
          <td class="bold">${a.percent === null ? '—' : `${a.obtained}/${a.total} (${pct(a.percent)})`}</td>
          <td>${a.status === 'EVALUATED'
            ? `<button class="btn btn-primary btn-sm" data-res="${a.attemptId}">View result</button>`
            : ['SUBMITTED', 'EVALUATING'].includes(a.status)
              ? `<button class="btn btn-outline btn-sm" data-res="${a.attemptId}">Processing…</button>`
              : `<button class="btn btn-outline btn-sm" data-resume="${a.testId}">Resume</button>`}</td>
        </tr>`).join('')}</tbody></table></div>`
      : emptyState('No attempts yet', 'Generate or open an assigned test to begin.')}
    </div>`;
  root.querySelectorAll('[data-res]').forEach((b) => (b.onclick = () => go('result', { attemptId: b.dataset.res })));
  root.querySelectorAll('[data-resume]').forEach((b) => (b.onclick = () => go('exam', { testId: b.dataset.resume })));
};

views.result = (root, { attemptId }) => showResult(root, { attemptId, onExit: (v, p) => go(v, p) });
// Full-screen views driven by their own engines (registered here so go() can
// route to them — missing entries caused "views[view] is not a function").
views.reader = (root, params) => startReader(root, params);
views.exam = (root, params) => startExam(root, params);

// ==========================================================================
// AI ASSISTANT
// ==========================================================================
views.assistant = async (root) => {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const courses = await studentApi('courses-list');
  clear(root);
  root.innerHTML = `
    <div class="page-head"><div><h2>AI Study Assistant</h2>
      <div class="sub">Answers come only from your assigned course PDFs, with page references</div></div></div>
    <div class="card" style="max-width:860px;margin:0 auto;padding:18px 20px">
      <div class="row-between mb-1 wrap">
        <div class="row">
          <span class="badge indigo">${icon('bot', 13)} AI</span>
          <select id="as-scope" style="min-width:230px">
            <option value="">All my courses</option>
            ${courses.items.map((c) => `<option value="${c.id}">${escapeHtml(c.icon)} ${escapeHtml(c.name)}</option>`).join('')}
          </select>
        </div>
        <span class="muted small" id="as-quota"></span>
      </div>
      <div class="chat" style="height:52vh">
        <div class="chat-log" id="as-log">
          <div class="msg ai">Hi! I'm your study assistant. Ask me anything about your assigned course material — e.g. <b>"Explain pointers in C"</b>, <b>"Summarise this PDF"</b>, <b>"Give important questions on loops"</b>.<br><br>I only answer from the PDFs your administrator has shared with you, and I cite the page numbers.</div>
        </div>
        <div class="quick-chips">
          <button>Explain the last topic we studied</button>
          <button>Give me important questions from my PDFs</button>
          <button>Summarise my current course</button>
          <button>Explain a difficult concept in simple language</button>
        </div>
        <div class="chat-input">
          <textarea id="as-in" rows="2" placeholder="Type your question… (Enter to send, Shift+Enter for new line)"></textarea>
          <button class="btn btn-primary" id="as-send">${icon('arrowRight', 16)} Send</button>
        </div>
      </div>
    </div>`;

  const log = $('#as-log', root);
  const input = $('#as-in', root);
  let busy = false;

  const push = (cls, html) => {
    const m = el(`<div class="msg ${cls}">${html}</div>`);
    log.appendChild(m);
    log.scrollTop = log.scrollHeight;
    return m;
  };

  const send = async (preset) => {
    if (busy) return;
    const q = (preset || input.value).trim();
    if (q.length < 3) return;
    busy = true;
    input.value = '';
    push('me', escapeHtml(q));
    const thinking = push('ai', '<span class="spinner"></span> Searching your course material…');
    try {
      const r = await studentApi('assistant', {
        question: q,
        courseId: $('#as-scope', root).value || undefined
      });
      thinking.innerHTML = `${escapeHtml(r.answer)}${
        r.sources?.length ? `<div class="srcs">Sources: ${r.sources.map((s) => `<span>${escapeHtml(s.title)}${s.page ? `, p.${s.page}` : ''}</span>`).join('')}</div>` : ''
      }${r.remainingToday !== undefined ? `<div class="srcs">Questions left today: ${r.remainingToday}</div>` : ''}`;
    } catch (e) {
      thinking.innerHTML = `<span style="color:var(--danger)">${escapeHtml(e.message)}</span>`;
    } finally {
      busy = false;
      log.scrollTop = log.scrollHeight;
      input.focus();
    }
  };

  $('#as-send', root).onclick = () => send();
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  root.querySelectorAll('.quick-chips button').forEach((b) => (b.onclick = () => send(b.textContent)));
};

// ==========================================================================
// PROFILE
// ==========================================================================
views.profile = async (root) => {
  const me = await studentApi('me');
  ME = me.student;
  const prog = await studentApi('progress-list');
  clear(root);
  const totalRead = prog.items.filter((p) => p.status === 'COMPLETED').length;

  root.innerHTML = `
    <div class="page-head"><div><h2>My Profile</h2><div class="sub">Account details and security</div></div></div>
    <div class="grid grid-2">
      <div class="card">
        <div class="card-title">Account</div>
        <dl class="kv mt-1">
          <dt>Student ID</dt><dd class="mono">${escapeHtml(me.student.studentId)}</dd>
          <dt>Full name</dt><dd>${escapeHtml(me.student.fullName)}</dd>
          <dt>Status</dt><dd>${statusBadge(me.student.status)}</dd>
          <dt>Courses</dt><dd>${me.counts.courses}</dd>
          <dt>Tests attempted</dt><dd>${me.counts.tests}</dd>
          <dt>PDFs completed</dt><dd>${totalRead}</dd>
        </dl>
        <div class="hint mt-2">Your name is stored in CAPITAL LETTERS with single spaces — contact the administrator to change it.</div>
      </div>
      <div class="card">
        <div class="card-title">Security</div>
        <div class="card-sub">Change the password you use to sign in</div>
        <form id="pf-pw">
          <label class="field"><span>Current password</span><input type="password" id="pf-cur" autocomplete="current-password" required></label>
          <label class="field"><span>New password</span><input type="password" id="pf-new" minlength="8" autocomplete="new-password" required></label>
          <label class="field"><span>Confirm new password</span><input type="password" id="pf-cfm" minlength="8" autocomplete="new-password" required></label>
          <button class="btn btn-primary" type="submit">Update password</button>
        </form>
        <div class="card-title mt-3">Session</div>
        <button class="btn btn-outline" id="pf-out">${icon('logout', 15)} Log out everywhere</button>
      </div>
    </div>`;

  $('#pf-pw', root).onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    if ($('#pf-new', root).value !== $('#pf-cfm', root).value) return toast('Passwords do not match', 'error');
    setLoading(btn, true, 'Updating…');
    try {
      const sb = supabaseClient();
      // verify current password first
      const { error: signInErr } = await sb.auth.signInWithPassword({
        email: `${me.student.studentId.toLowerCase()}@${CFG.AUTH_EMAIL_DOMAIN || 'eduportal.local'}`,
        password: $('#pf-cur', root).value
      });
      if (signInErr) throw new Error('Current password is incorrect.');
      const { error } = await sb.auth.updateUser({ password: $('#pf-new', root).value });
      if (error) throw new Error(error.message);
      toast('Password updated', 'success');
      e.target.reset();
    } catch (err) { toast(err.message, 'error'); }
    finally { setLoading(btn, false); }
  };
  $('#pf-out', root).onclick = logout;
};

// ==========================================================================
boot().finally(() => { booted = true; });

// A 401 from a data endpoint while inside the app means the session is gone
// (expired JWT, deactivated account). Reload once — boot() then routes to the
// auth screen. `booted` prevents reload loops during boot's own requests.
window.addEventListener('auth-expired', () => { if (booted) location.reload(); });
