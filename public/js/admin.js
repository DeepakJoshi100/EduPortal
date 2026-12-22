// ==========================================================================
// EduPortal — Admin Portal (shell, authentication, dashboard, courses, PDFs)
// ==========================================================================
import {
  CFG, isConfigured, SITE_NAME, supabaseClient, api, adminApi,
  initTheme, toggleTheme, toast, openModal, confirmDialog, askAdminPassword,
  setLoading, escapeHtml, fmtDate, fmtNum, pct, timeAgo, downloadText, downloadUrl,
  icon, barChart, lineChart, hbars, statusBadge, emptyState, el, clear, debounce,
  saveAdminToken, clearAdminToken
} from './common.js';
import { state, NAV_LABELS, NAV_ICONS } from './state.js';
import { extraViews, changePasswordModal } from './admin2.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const TITLES = {
  dashboard: 'Dashboard', courses: 'Manage Courses', pdfs: 'Manage PDFs', ai: 'AI PDF Processing',
  students: 'Manage Students', requests: 'Registration Requests', assignments: 'Assign Courses',
  tests: 'Test Management', results: 'Student Results', analytics: 'Performance Analytics',
  downloads: 'Download Centre', settings: 'Settings'
};
const CRUMBS = {
  dashboard: 'Overview of your institute', courses: 'Create, edit and organise courses',
  pdfs: 'Upload, sequence and protect course documents', ai: 'Automatic AI knowledge extraction from PDFs',
  students: 'All approved students and their access', requests: 'Approve or reject registration requests',
  assignments: 'Give students access to courses', tests: 'Generate, assign and manage examinations',
  results: 'Submitted attempts and evaluation', analytics: 'Institute and student performance',
  downloads: 'Export records, papers and documents', settings: 'Security, administrators and preferences'
};

// --------------------------------------------------------------------------
// Views registry (admin2.js supplies the remaining views)
// --------------------------------------------------------------------------
const views = {};
let rendering = false;

async function go(view, opts = {}) {
  if (view === 'logout') return doLogout();
  if (!views[view] && !extraViews[view]) view = 'dashboard';
  state.currentView = view;
  if (!opts.fromHash) location.hash = `#/${view}`;
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $('#page-title').textContent = TITLES[view] || view;
  $('#page-crumb').textContent = CRUMBS[view] || '';
  $('#sidebar').classList.remove('open');
  const root = $('#view');
  clear(root);
  root.scrollTop = 0;
  window.scrollTo(0, 0);
  if (rendering) return;
  rendering = true;
  try {
    const fn = views[view] || extraViews[view];
    await fn(root);
  } catch (e) {
    console.error(e);
    root.innerHTML = `<div class="card">${emptyState('Could not load this page', e.message)}</div>`;
  } finally {
    rendering = false;
  }
}

// --------------------------------------------------------------------------
// Boot
// --------------------------------------------------------------------------
async function boot() {
  initTheme();
  $$('[data-theme-toggle]').forEach((b) => {
    b.innerHTML = icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon');
    b.onclick = toggleTheme;
  });
  document.querySelectorAll('[data-site-name]').forEach((n) => { n.textContent = SITE_NAME; });
  document.title = `Admin — ${SITE_NAME}`;

  // populate sidebar labels
  $$('#nav button').forEach((b) => {
    const v = b.dataset.view;
    b.innerHTML = `${icon(NAV_ICONS[v])}<span>${NAV_LABELS[v]}</span>`;
    b.onclick = () => go(v);
  });
  $('#menu-btn').innerHTML = icon('menu');
  $('#menu-btn').onclick = () => $('#sidebar').classList.add('open');
  $('#sb-close').onclick = () => $('#sidebar').classList.remove('open');
  $('#logout-btn').onclick = doLogout;
  $('#top-requests').onclick = () => go('requests');

  window.addEventListener('hashchange', () => {
    const v = (location.hash || '').replace('#/', '');
    if (v && v !== state.currentView) go(v, { fromHash: true });
  });

  // Session lost while inside the app (cookie expired/revoked): reload once,
  // boot() re-verifies and lands on the login screen. Login/verify 401s never
  // reach this listener (they're excluded in api()), so no reload loop.
  window.addEventListener('auth-expired', () => {
    if ($('#login-screen').classList.contains('hidden')) location.reload();
  });

  if (!isConfigured()) { $('#setup-screen').classList.remove('hidden'); return; }

  // validate existing session (cookie and/or stored fallback token)
  try {
    const r = await api('/api/auth-admin', { action: 'verify' });
    if (!r.ok || !r.admin) throw new Error('no session');
    state.admin = r.admin;
    return enterApp();
  } catch {
    $('#login-screen').classList.remove('hidden');
    $('#lg-id').focus();
  }
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#lg-btn');
  const errBox = $('#login-error');
  errBox.classList.add('hidden');
  setLoading(btn, true, 'Signing in…');
  try {
    const r = await api('/api/auth-admin', { action: 'login', userId: $('#lg-id').value, password: $('#lg-pw').value });
    if (!r.ok || !r.admin) throw new Error(r.error || 'Login failed — please try again.');
    if (r.token) saveAdminToken(r.token);
    state.admin = r.admin;
    $('#login-screen').classList.add('hidden');
    enterApp();
    toast(`Welcome back, ${r.admin.display_name}`, 'success');
    if (r.mustChangePassword) setTimeout(() => changePasswordModal(true), 400);
  } catch (err) {
    errBox.className = 'demo-note';
    errBox.textContent = err.message;
  } finally {
    setLoading(btn, false);
  }
});

function enterApp() {
  $('#login-screen').classList.add('hidden');
  $('#setup-screen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#admin-name').textContent = `${state.admin.display_name} · ${state.admin.admin_user_id}`;
  const v = (location.hash || '').replace('#/', '') || 'dashboard';
  go(v, { fromHash: true });
  refreshRequestCount();
}

async function doLogout() {
  try { await api('/api/auth-admin', { action: 'logout' }); } catch { /* ignore */ }
  clearAdminToken();
  state.admin = null;
  location.hash = '';
  location.reload();
}

async function refreshRequestCount() {
  try {
    const r = await adminApi('requests-list', { status: 'PENDING' });
    const n = (r.items || []).length;
    $('#req-count').textContent = n;
    $('#req-count').style.display = n ? '' : 'none';
  } catch { /* ignore */ }
}

// --------------------------------------------------------------------------
// Shared helpers used by admin2.js
// --------------------------------------------------------------------------
export async function loadCourses() {
  const r = await adminApi('courses-list');
  state.courses = r.items || [];
  return state.courses;
}
export async function loadStudents() {
  const r = await adminApi('students-list', {});
  state.students = r.items || [];
  return state.students;
}
export { go };

/** Get a signed download/preview URL (handles password re-confirmation). */
export async function signPdf(pdfId, { confirm = true } = {}) {
  try {
    const r = await adminApi('pdf-sign', { pdfId });
    return r.items[0].url;
  } catch (e) {
    if (confirm && /password/i.test(e.message || '')) {
      const pw = await askAdminPassword();
      if (pw === null) return null;
      const r = await adminApi('pdf-sign', { pdfId, password: pw });
      return r.items[0].url;
    }
    throw e;
  }
}

export function csvDownload(res) {
  downloadText(res.filename, res.csv, 'text/csv');
  toast(`Downloaded ${res.filename}`, 'success');
}

export { icon, escapeHtml, fmtDate, fmtNum, pct, timeAgo, statusBadge, emptyState, toast,
  openModal, confirmDialog, setLoading, barChart, lineChart, hbars, downloadText, downloadUrl,
  askAdminPassword, debounce, el, clear };

// ==========================================================================
// DASHBOARD
// ==========================================================================
views.dashboard = async (root) => {
  root.innerHTML = `<div class="grid grid-4">${'<div class="skeleton" style="height:84px"></div>'.repeat(8)}</div>`;
  const d = await adminApi('dashboard');
  const s = d.stats;
  clear(root);

  const stat = (val, lbl, ic, cls = '') => `
    <div class="stat ${cls}"><div class="ic">${icon(ic)}</div>
      <div><div class="val">${typeof val === 'number' ? fmtNum(val) : escapeHtml(String(val))}</div><div class="lbl">${lbl}</div></div></div>`;

  const quick = (label, ic, view) =>
    `<button class="btn btn-outline btn-sm" data-go="${view}">${icon(ic, 15)} ${label}</button>`;

  root.innerHTML = `
    <div class="page-head">
      <div><h2>Welcome back, ${escapeHtml(state.admin.display_name)} 👋</h2>
        <div class="sub">Here is what is happening in ${escapeHtml(SITE_NAME)} today.</div></div>
      <div class="row wrap">
        ${quick('Create Course', 'plus', 'courses')}${quick('Upload PDF', 'upload', 'pdfs')}
        ${quick('Approve Student', 'inbox', 'requests')}${quick('Add Student', 'users', 'students')}
        ${quick('Generate Test', 'spark', 'tests')}${quick('View Results', 'trophy', 'results')}
      </div>
    </div>

    ${d.aiConfigured ? '' : `<div class="admin-banner mb-2">ℹ AI is running on the built-in <b>offline engine</b> (no API key needed). Optionally add <code>OPENAI_API_KEY</code> for generative answers.</div>`}

    <div class="grid grid-4 mb-2">
      ${stat(s.studentsTotal, 'Total Students', 'users')}
      ${stat(s.studentsActive, 'Active Students', 'check', 'good')}
      ${stat(s.requestsPending, 'Pending Requests', 'inbox', s.requestsPending ? 'warn' : '')}
      ${stat(s.requestsRejected, 'Rejected', 'x', s.requestsRejected ? 'bad' : '')}
      ${stat(s.coursesTotal, 'Courses', 'book')}
      ${stat(s.pdfsTotal, 'PDF Documents', 'file', 'info')}
      ${stat(s.testsTotal, 'Tests Conducted', 'clipboard')}
      ${stat(`${s.averagePerformance}%`, 'Avg Performance', 'target', 'good')}
    </div>

    <div class="grid grid-2 mb-2">
      <div class="card chart-card">
        <h4>Test submissions — last 14 days</h4>
        ${lineChart((d.attemptsTrend || []).map((x) => ({ label: x.day, v: x.count })))}
        <div class="muted small">Live attempt submissions across all courses</div>
      </div>
      <div class="card">
        <div class="row-between mb-1">
          <div class="card-title" style="margin:0">Pending registration requests</div>
          <button class="link-btn small" data-go="requests">View all →</button>
        </div>
        ${d.pendingRequests.length ? d.pendingRequests.map((r) => `
          <div class="tl-item">
            <div class="ic">${icon('inbox', 15)}</div>
            <div class="grow">
              <div><b>${escapeHtml(r.full_name)}</b> <span class="muted small">${escapeHtml(r.application_no)}</span></div>
              <div class="when">Submitted ${timeAgo(r.created_at)} · DOB ${fmtDate(r.dob)}</div>
            </div>
            <button class="btn btn-primary btn-sm" data-approve="${r.id}">Approve</button>
          </div>`).join('') : emptyState('No pending requests', 'New student registrations will appear here.')}
      </div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <div class="card-title">Recent activity</div>
        <div class="card-sub">Audit trail of administrator and system actions</div>
        <div class="timeline">
          ${(d.activities || []).slice(0, 8).map((a) => `
            <div class="tl-item">
              <div class="ic">${icon(activityIcon(a.action), 14)}</div>
              <div class="grow">
                <div><b>${escapeHtml(a.action)}</b> <span class="muted small">${escapeHtml(a.actor_id || '')}</span></div>
                <div class="when">${timeAgo(a.created_at)}${Object.keys(a.detail || {}).length ? ' · ' + escapeHtml(JSON.stringify(a.detail).slice(0, 90)) : ''}</div>
              </div>
            </div>`).join('') || emptyState('No activity yet')}
        </div>
      </div>
      <div class="card">
        <div class="card-title">Quick figures</div>
        <div class="card-sub">Documents, uploads and engagement</div>
        <div class="kv mb-2">
          <dt>Approved students</dt><dd>${fmtNum(s.requestsApproved)}</dd>
          <dt>Uploaded documents</dt><dd>${fmtNum(s.documentsTotal)}</dd>
          <dt>Test attempts</dt><dd>${fmtNum(s.attemptsTotal)}</dd>
          <dt>Active courses</dt><dd>${fmtNum(s.coursesActive)} / ${fmtNum(s.coursesTotal)}</dd>
          <dt>AI pipeline</dt><dd>${d.aiConfigured ? '<span class="badge green"><span class="dot"></span>OpenAI configured</span>' : '<span class="badge green"><span class="dot"></span>Offline engine</span>'}</dd>
        </div>
        <div class="progress"><i style="width:${Math.min(100, s.coursesTotal ? (s.coursesActive / s.coursesTotal) * 100 : 0)}%"></i></div>
        <div class="muted small mt-1">${pct(s.coursesTotal ? (s.coursesActive / s.coursesTotal) * 100 : 0)} of courses are active</div>
      </div>
    </div>`;

  root.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => go(b.dataset.go)));
  root.querySelectorAll('[data-approve]').forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try {
      const r = await adminApi('request-approve', { requestId: b.dataset.approve });
      toast(r.message, 'success');
      refreshRequestCount();
      go('dashboard');
    } catch (e) { toast(e.message, 'error'); b.disabled = false; }
  }));
};

function activityIcon(action = '') {
  if (action.includes('course')) return 'book';
  if (action.includes('pdf') || action.includes('download')) return 'file';
  if (action.includes('registration') || action.includes('student')) return 'users';
  if (action.includes('test')) return 'clipboard';
  if (action.includes('login')) return 'shield';
  if (action.includes('export')) return 'download';
  if (action.includes('settings') || action.includes('password')) return 'settings';
  return 'zap';
}

// ==========================================================================
// COURSES
// ==========================================================================
views.courses = async (root) => {
  root.innerHTML = `<div class="course-grid">${'<div class="skeleton" style="height:150px"></div>'.repeat(4)}</div>`;
  await loadCourses();
  renderCourseGrid(root);
};

function renderCourseGrid(root) {
  clear(root);
  root.innerHTML = `
    <div class="page-head">
      <div><h2>Manage Courses</h2><div class="sub">${state.courses.length} course(s) · unlimited creation</div></div>
      <button class="btn btn-primary" id="new-course">${icon('plus', 16)} Create New Course</button>
    </div>
    ${state.courses.length ? `<div class="course-grid">${state.courses.map((c) => `
      <div class="course-card" data-id="${c.id}">
        <div class="top">
          <span class="emoji">${escapeHtml(c.icon || '📘')}</span>
          ${statusBadge(c.status)}
        </div>
        <h3>${escapeHtml(c.name)}</h3>
        <p>${escapeHtml((c.description || 'No description yet.').slice(0, 110))}</p>
        <div class="meta"><span>${icon('file', 13)} ${c.pdfCount} PDFs</span><span>${icon('users', 13)} ${c.studentCount} students</span></div>
        <div class="row" style="gap:6px">
          <button class="btn btn-outline btn-sm grow" data-act="pdfs">PDFs</button>
          <button class="btn btn-ghost btn-sm" data-act="edit" title="Edit">${icon('edit', 15)}</button>
          <button class="btn btn-ghost btn-sm" data-act="toggle" title="Activate/Deactivate">${icon('refresh', 15)}</button>
          <button class="btn btn-ghost btn-sm" data-act="delete" title="Delete" style="color:var(--danger)">${icon('trash', 15)}</button>
        </div>
      </div>`).join('')}</div>`
      : `<div class="card">${emptyState('No courses yet', 'Create your first course to start uploading PDFs.')}</div>`}`;

  $('#new-course', root).onclick = () => courseModal();
  $$('.course-card', root).forEach((card) => {
    const id = card.dataset.id;
    const c = state.courses.find((x) => x.id === id);
    card.querySelector('[data-act="pdfs"]').onclick = (e) => { e.stopPropagation(); state.currentCourseId = id; go('pdfs'); };
    card.querySelector('[data-act="edit"]').onclick = (e) => { e.stopPropagation(); courseModal(c); };
    card.querySelector('[data-act="toggle"]').onclick = async (e) => {
      e.stopPropagation();
      try {
        await adminApi('course-update', { courseId: id, status: c.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' });
        toast(`Course ${c.status === 'ACTIVE' ? 'deactivated' : 'activated'}`, 'success');
        await loadCourses(); renderCourseGrid(root);
      } catch (err) { toast(err.message, 'error'); }
    };
    card.querySelector('[data-act="delete"]').onclick = async (e) => {
      e.stopPropagation();
      const ok = await confirmDialog({
        title: `Delete "${c.name}"?`,
        message: 'This permanently removes the course, its PDFs, student progress and test records. This cannot be undone.',
        okLabel: 'Delete course', danger: true
      });
      if (!ok) return;
      try {
        const r = await adminApi('course-delete', { courseId: id });
        toast(r.message, 'success');
        await loadCourses(); renderCourseGrid(root);
      } catch (err) { toast(err.message, 'error'); }
    };
    card.onclick = () => { state.currentCourseId = id; go('pdfs'); };
  });
}

function courseModal(course = null) {
  const m = openModal({
    title: course ? 'Edit Course' : 'Create New Course',
    body: `
      <label class="field"><span>Course name *</span>
        <input type="text" id="c-name" value="${escapeHtml(course?.name || '')}" placeholder="e.g. C Programming" maxlength="120"></label>
      <label class="field"><span>Description</span>
        <textarea id="c-desc" placeholder="What does this course cover?" maxlength="2000">${escapeHtml(course?.description || '')}</textarea></label>
      <div class="form-row">
        <label class="field"><span>Icon (emoji)</span>
          <input type="text" id="c-icon" value="${escapeHtml(course?.icon || '📘')}" maxlength="4" placeholder="📘"></label>
        <label class="field"><span>Status</span>
          <select id="c-status">
            <option value="ACTIVE" ${course?.status !== 'INACTIVE' ? 'selected' : ''}>Active</option>
            <option value="INACTIVE" ${course?.status === 'INACTIVE' ? 'selected' : ''}>Inactive</option>
          </select></label>
      </div>`,
    foot: `<button class="btn btn-outline" data-cancel>Cancel</button>
           <button class="btn btn-primary" data-save>${course ? 'Save changes' : 'Create course'}</button>`
  });
  m.el.querySelector('[data-cancel]').onclick = m.close;
  m.el.querySelector('[data-save]').onclick = async (e) => {
    const btn = e.currentTarget;
    setLoading(btn, true, 'Saving…');
    try {
      const payload = {
        name: $('#c-name', m.el).value.trim(),
        description: $('#c-desc', m.el).value.trim(),
        icon: $('#c-icon', m.el).value.trim() || '📘',
        status: $('#c-status', m.el).value
      };
      if (course) await adminApi('course-update', { courseId: course.id, ...payload });
      else await adminApi('course-create', payload);
      toast(course ? 'Course updated' : 'Course created', 'success');
      m.close();
      await loadCourses();
      if (state.currentView === 'courses') renderCourseGrid($('#view'));
    } catch (err) { toast(err.message, 'error'); }
    finally { setLoading(btn, false); }
  };
}

// ==========================================================================
// PDF MANAGEMENT
// ==========================================================================
views.pdfs = async (root) => {
  await loadCourses();
  if (!state.courses.length) {
    root.innerHTML = `<div class="card">${emptyState('Create a course first', 'PDFs are organised inside courses.')}</div>
      <div class="center mt-2"><button class="btn btn-primary" id="go-courses">${icon('plus', 16)} Create Course</button></div>`;
    $('#go-courses', root).onclick = () => go('courses');
    return;
  }
  if (!state.currentCourseId || !state.courses.some((c) => c.id === state.currentCourseId)) {
    state.currentCourseId = state.courses[0].id;
  }
  root.innerHTML = `
    <div class="page-head">
      <div><h2>Manage PDFs</h2><div class="sub">Upload unlimited PDFs, set their order, preview, replace or delete</div></div>
      <div class="row">
        <select id="course-pick" style="min-width:220px">
          ${state.courses.map((c) => `<option value="${c.id}" ${c.id === state.currentCourseId ? 'selected' : ''}>${escapeHtml(c.icon)} ${escapeHtml(c.name)}</option>`).join('')}
        </select>
        <button class="btn btn-outline" id="go-ai">${icon('spark', 15)} AI Processing</button>
      </div>
    </div>
    <div class="drop-zone mb-2" id="drop">
      ${icon('upload', 26)}
      <div class="bold mt-1">Drop PDF files here, or click to browse</div>
      <div class="small">Multiple files supported · Max size per file: Netlify function-free direct upload to secure cloud storage</div>
      <input type="file" id="file-input" accept="application/pdf,.pdf" multiple hidden>
    </div>
    <div id="upload-queue" class="mb-2"></div>
    <div class="card tight" id="pdf-table"><div class="empty"><span class="spinner"></span></div></div>`;

  $('#course-pick', root).onchange = (e) => { state.currentCourseId = e.target.value; renderPdfTable(); };
  $('#go-ai', root).onclick = () => go('ai');

  const drop = $('#drop', root);
  const input = $('#file-input', root);
  drop.onclick = () => input.click();
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); handleFiles(e.dataTransfer.files); };
  input.onchange = (e) => { handleFiles(e.target.files); input.value = ''; };

  renderPdfTable();
};

async function handleFiles(fileList) {
  const files = [...fileList].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  if (!files.length) return toast('Only PDF files are allowed', 'warn');
  const queue = $('#upload-queue');
  for (const file of files) {
    const row = el(`<div class="card mb-1" style="padding:12px 16px">
      <div class="row-between"><div class="row"><span class="spinner"></span>
        <div><div class="bold small">${escapeHtml(file.name)}</div>
        <div class="muted small up-status">Starting upload…</div></div></div>
        <span class="badge gray" style="text-transform:none">${(file.size / 1024 / 1024).toFixed(1)} MB</span></div>
      <div class="progress mt-1" style="height:5px"><i style="width:5%"></i></div></div>`);
    queue.appendChild(row);
    const setP = (p, txt) => {
      row.querySelector('.progress i').style.width = `${p}%`;
      if (txt) row.querySelector('.up-status').textContent = txt;
    };
    try {
      setP(15, 'Requesting secure upload slot…');
      const up = await adminApi('pdf-create-upload', { courseId: state.currentCourseId, filename: file.name });
      setP(40, 'Uploading to secure storage…');
      const { error } = await supabaseClient().storage.from('course-pdfs')
        .uploadToSignedUrl(up.storagePath, up.token, file, { contentType: 'application/pdf' });
      if (error) throw new Error(error.message);
      setP(80, 'Registering document…');
      const title = file.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim();
      const created = await adminApi('pdf-create', {
        courseId: state.currentCourseId, title, storagePath: up.storagePath, fileSize: file.size
      });
      setP(100, 'Uploaded ✓ — starting AI analysis');
      row.querySelector('.spinner')?.remove();
      toast(`Uploaded "${title}"`, 'success');
      // background AI processing (non-blocking)
      processPdfLoop(created.pdf.id, null).catch(() => {});
    } catch (e) {
      row.querySelector('.spinner')?.remove();
      row.querySelector('.up-status').textContent = `Failed: ${e.message}`;
      row.style.borderLeft = '4px solid var(--danger)';
      toast(`${file.name}: ${e.message}`, 'error');
    }
  }
  renderPdfTable();
  refreshRequestCount();
}

/** Run the AI pipeline to completion, optionally updating a callback. */
export async function processPdfLoop(pdfId, onUpdate) {
  let guard = 0;
  for (;;) {
    const r = await aiPdfProcess(pdfId);
    onUpdate?.(r);
    if (r.done || ++guard > 400) return r;
    await new Promise((res) => setTimeout(res, 350));
  }
}
// All three go through api() so the admin Bearer-token fallback (embedded
// previews where cookies are blocked) is attached, exactly like adminApi().
async function aiPdfProcess(pdfId) {
  return api('/api/ai-pdf', { action: 'process', pdfId });
}
export async function aiPdfStatus(payload) {
  return api('/api/ai-pdf', { action: 'status', ...payload });
}
export async function aiPdfReprocess(pdfId) {
  return api('/api/ai-pdf', { action: 'reprocess', pdfId });
}

async function renderPdfTable() {
  const host = $('#pdf-table');
  if (!host) return;
  host.innerHTML = '<div class="empty"><span class="spinner"></span></div>';
  try {
    const r = await adminApi('pdfs-list', { courseId: state.currentCourseId });
    const items = r.items || [];
    if (!items.length) {
      host.innerHTML = emptyState('No PDFs in this course yet', 'Drop files above to upload your first document.');
      return;
    }
    host.innerHTML = `<div class="table-wrap"><table class="data">
      <thead><tr><th style="width:40px">#</th><th>Title</th><th>Size</th><th>AI processing</th><th>Status</th><th style="width:300px">Actions</th></tr></thead>
      <tbody>${items.map((p, i) => `
        <tr data-id="${p.id}">
          <td><b>${i + 1}</b></td>
          <td><div class="bold">${escapeHtml(p.title)}</div>
              <div class="muted small">${p.page_count ? `${p.page_count} pages · ` : ''}${fmtDate(p.created_at)}</div></td>
          <td class="small">${p.file_size ? (p.file_size / 1024 / 1024).toFixed(2) + ' MB' : '—'}</td>
          <td>${procBadge(p.processing)}</td>
          <td>${statusBadge(p.status)}</td>
          <td>
            <button class="btn btn-ghost btn-sm" data-a="preview" title="Preview">${icon('eye', 15)}</button>
            <button class="btn btn-ghost btn-sm" data-a="download" title="Download">${icon('download', 15)}</button>
            <button class="btn btn-ghost btn-sm" data-a="rename" title="Rename">${icon('edit', 15)}</button>
            <button class="btn btn-ghost btn-sm" data-a="up" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
            <button class="btn btn-ghost btn-sm" data-a="down" title="Move down" ${i === items.length - 1 ? 'disabled' : ''}>↓</button>
            <button class="btn btn-ghost btn-sm" data-a="replace" title="Replace file">${icon('refresh', 15)}</button>
            <button class="btn btn-ghost btn-sm" data-a="ai" title="Re-run AI processing">${icon('spark', 15)}</button>
            <button class="btn btn-ghost btn-sm" data-a="delete" title="Delete" style="color:var(--danger)">${icon('trash', 15)}</button>
          </td>
        </tr>`).join('')}</tbody></table></div>`;

    host.querySelectorAll('tr[data-id]').forEach((tr) => {
      const id = tr.dataset.id;
      const item = items.find((x) => x.id === id);
      tr.querySelectorAll('[data-a]').forEach((btn) => {
        btn.onclick = () => pdfAction(btn.dataset.a, item, items, host);
      });
    });
  } catch (e) {
    host.innerHTML = emptyState('Could not load PDFs', e.message);
  }
}

function procBadge(pr) {
  if (!pr) return '<span class="badge gray">queued</span>';
  const map = { COMPLETED: 'green', FAILED: 'red', SKIPPED: 'amber', PENDING: 'gray', EXTRACTING: 'amber', ANALYZING: 'amber' };
  const label = pr.status === 'ANALYZING' && pr.chunks_total
    ? `AI ${pr.chunks_done}/${pr.chunks_total}` : pr.status;
  const title = pr.error || `${pr.pages_extracted}/${pr.pages_total} pages · ${pr.chunks_done}/${pr.chunks_total} chunks`;
  return `<span class="badge ${map[pr.status] || 'gray'}" title="${escapeHtml(title)}"><span class="dot"></span>${escapeHtml(label)}</span>`;
}

async function pdfAction(act, item, items, host) {
  try {
    if (act === 'preview') {
      const url = await signPdf(item.id);
      if (!url) return;
      openModal({
        title: `Preview — ${escapeHtml(item.title)}`, wide: true,
        body: `<iframe src="${url}" style="width:100%;height:66vh;border:1px solid var(--border);border-radius:10px;background:#525669"></iframe>
               <div class="muted small mt-1">Signed link expires in 5 minutes. Students cannot download originals from the portal.</div>`,
        foot: `<button class="btn btn-outline" data-close>Close</button>
               <a class="btn btn-primary" href="${url}" download="${escapeHtml(item.title)}.pdf">${icon('download', 15)} Download</a>`
      }).el.querySelector('[data-close]').onclick = function () { this.closest('.modal-backdrop').remove(); };
      return;
    }
    if (act === 'download') {
      const url = await signPdf(item.id);
      if (url) { downloadUrl(url, `${item.title}.pdf`); toast('Download started', 'success'); }
      return;
    }
    if (act === 'rename') {
      const m = openModal({
        title: 'Rename PDF',
        body: `<label class="field"><span>Title</span><input type="text" id="rn" value="${escapeHtml(item.title)}" maxlength="200"></label>`,
        foot: `<button class="btn btn-outline" data-cancel>Cancel</button><button class="btn btn-primary" data-ok>Save</button>`
      });
      m.el.querySelector('[data-cancel]').onclick = m.close;
      m.el.querySelector('[data-ok]').onclick = async () => {
        try {
          await adminApi('pdf-update', { pdfId: item.id, title: m.el.querySelector('#rn').value });
          toast('Renamed', 'success'); m.close(); renderPdfTable();
        } catch (e) { toast(e.message, 'error'); }
      };
      return;
    }
    if (act === 'up' || act === 'down') {
      const idx = items.findIndex((x) => x.id === item.id);
      const swap = act === 'up' ? idx - 1 : idx + 1;
      if (swap < 0 || swap >= items.length) return;
      const order = items.map((x, i) => ({ id: x.id, sort_order: i }));
      [order[idx].sort_order, order[swap].sort_order] = [order[swap].sort_order, order[idx].sort_order];
      await adminApi('pdf-update', { courseId: state.currentCourseId, order });
      renderPdfTable();
      return;
    }
    if (act === 'replace') {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = '.pdf,application/pdf';
      input.onchange = async () => {
        const file = input.files[0];
        if (!file) return;
        try {
          const up = await adminApi('pdf-create-upload', { courseId: item.course_id, filename: file.name, replaceOf: item.id });
          const { error } = await supabaseClient().storage.from('course-pdfs')
            .uploadToSignedUrl(up.storagePath, up.token, file, { contentType: 'application/pdf', upsert: true });
          if (error) throw new Error(error.message);
          await adminApi('pdf-create', { courseId: item.course_id, title: item.title, storagePath: up.storagePath, fileSize: file.size, replaceOf: item.id });
          toast('File replaced — AI reprocessing will restart', 'success');
          renderPdfTable();
          processPdfLoop(item.id, null).catch(() => {});
        } catch (e) { toast(e.message, 'error'); }
      };
      input.click();
      return;
    }
    if (act === 'ai') {
      toast('AI reprocessing started…');
      const st = await aiPdfReprocess(item.id);
      const upd = await processPdfLoop(item.id, null);
      toast(upd.status === 'COMPLETED' ? 'AI processing complete' : `AI processing: ${upd.status}${upd.error ? ' — ' + upd.error : ''}`,
        upd.status === 'COMPLETED' ? 'success' : upd.status === 'FAILED' ? 'error' : 'info');
      renderPdfTable();
      return;
    }
    if (act === 'delete') {
      const ok = await confirmDialog({
        title: `Delete "${item.title}"?`,
        message: 'The PDF, its extracted text, AI knowledge and all student progress on it will be permanently removed.',
        okLabel: 'Delete', danger: true
      });
      if (!ok) return;
      const r = await adminApi('pdf-delete', { pdfId: item.id });
      toast(r.message, 'success');
      renderPdfTable();
    }
  } catch (e) {
    if (/password/i.test(e.message || '')) {
      const pw = await askAdminPassword();
      if (pw !== null) {
        try {
          await adminApi('pdf-sign', { pdfId: item.id, password: pw });
          if (act === 'download') {
            const r = await adminApi('pdf-sign', { pdfId: item.id, password: pw });
            downloadUrl(r.items[0].url, `${item.title}.pdf`);
            toast('Download started', 'success');
          }
        } catch (e2) { toast(e2.message, 'error'); }
      }
      return;
    }
    toast(e.message, 'error');
  }
}

// --------------------------------------------------------------------------
// start
// --------------------------------------------------------------------------
boot();
