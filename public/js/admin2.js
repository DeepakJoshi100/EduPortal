// ==========================================================================
// EduPortal — Admin views part 2: students, requests, assignments, AI,
// tests, results, analytics, downloads, settings.
// ==========================================================================
import {
  supabaseClient, adminApi, api,
  toast, openModal, confirmDialog, askAdminPassword, setLoading,
  escapeHtml, fmtDate, fmtNum, pct, timeAgo, downloadText, downloadUrl,
  icon, barChart, lineChart, donut, hbars, statusBadge, emptyState, clear, first
} from './common.js';
import { state } from './state.js';
import { go, loadCourses, loadStudents, signPdf, csvDownload, processPdfLoop, aiPdfStatus, aiPdfReprocess } from './admin.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

// ==========================================================================
// STUDENTS
// ==========================================================================
async function viewStudents(root) {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  await loadStudents();
  renderStudents(root, { search: '', status: '' });
}

function renderStudents(root, filters) {
  let items = state.students.slice();
  if (filters.status) items = items.filter((s) => s.status === filters.status);
  if (filters.search) {
    const q = filters.search.toUpperCase();
    items = items.filter((s) => s.fullName.includes(q) || s.studentId.toUpperCase().includes(q));
  }
  clear(root);
  root.innerHTML = `
    <div class="page-head">
      <div><h2>Manage Students</h2><div class="sub">${state.students.length} approved student account(s)</div></div>
      <button class="btn btn-primary" id="add-stu">${icon('plus', 16)} Add Student</button>
    </div>
    <div class="card tight">
      <div class="row wrap" style="padding:14px 16px;border-bottom:1px solid var(--border)">
        <div class="row grow" style="max-width:320px">
          ${icon('search', 16)}
          <input type="text" id="st-search" placeholder="Search by name or student ID…" value="${escapeHtml(filters.search)}" style="border:none;background:transparent;padding:6px">
        </div>
        <div class="tabs" id="st-filter">
          <button data-s="" class="${!filters.status ? 'active' : ''}">All</button>
          <button data-s="ACTIVE" class="${filters.status === 'ACTIVE' ? 'active' : ''}">Active</button>
          <button data-s="INACTIVE" class="${filters.status === 'INACTIVE' ? 'active' : ''}">Inactive</button>
        </div>
      </div>
      ${items.length ? `<div class="table-wrap"><table class="data">
        <thead><tr><th>Student ID</th><th>Name</th><th>Status</th><th>Courses</th><th>Tests</th><th>Avg</th><th>Progress</th><th style="width:250px">Actions</th></tr></thead>
        <tbody>${items.map((s) => `
          <tr>
            <td class="mono bold">${escapeHtml(s.studentId)}</td>
            <td><div class="bold">${escapeHtml(s.fullName)}</div><div class="muted small">DOB ${fmtDate(s.dob)} · joined ${fmtDate(s.createdAt)}</div></td>
            <td>${statusBadge(s.status)}${s.mustChangePassword ? ' <span class="badge amber" title="Must change password on first login">1st login</span>' : ''}</td>
            <td>${s.courseCount}</td>
            <td>${s.testsAttempted}</td>
            <td>${s.avgScore === null ? '—' : pct(s.avgScore)}</td>
            <td style="min-width:110px"><div class="progress"><i style="width:${Math.round(s.progressPercent)}%"></i></div><span class="muted small">${pct(s.progressPercent)}</span></td>
            <td>
              <button class="btn btn-ghost btn-sm" data-a="view">${icon('eye', 15)} View</button>
              <button class="btn btn-ghost btn-sm" data-a="edit" title="Edit">${icon('edit', 15)}</button>
              <button class="btn btn-ghost btn-sm" data-a="assign" title="Assign courses">${icon('link', 15)}</button>
              <button class="btn btn-ghost btn-sm" data-a="pw" title="Reset password">${icon('refresh', 15)}</button>
              <button class="btn btn-ghost btn-sm" data-a="status" title="Activate/Deactivate" style="color:${s.status === 'ACTIVE' ? 'var(--danger)' : 'var(--success)'}">${s.status === 'ACTIVE' ? icon('x', 15) : icon('check', 15)}</button>
            </td>
          </tr>`).join('')}</tbody></table></div>`
      : emptyState('No students match', 'Approved students appear here automatically.')}
    </div>`;

  $('#add-stu', root).onclick = addStudentModal;
  const search = $('#st-search', root);
  search.oninput = debounceRender(() => renderStudents(root, { search: search.value, status: filters.status }));
  $$('#st-filter button', root).forEach((b) => (b.onclick = () => renderStudents(root, { search: filters.search, status: b.dataset.s })));
  $$('tbody [data-a]', root).forEach((btn) => {
    const sid = btn.closest('tr').querySelector('.mono').textContent.trim();
    const s = state.students.find((x) => x.studentId === sid);
    btn.onclick = () => studentAction(btn.dataset.a, s, root, filters);
  });
}
function debounceRender(fn) {
  let t; return () => { clearTimeout(t); t = setTimeout(fn, 350); };
}

async function studentAction(act, s, root, filters) {
  try {
    if (act === 'view') {
      const d = await adminApi('student-get', { studentId: s.studentId });
      openModal({
        title: `${escapeHtml(d.student.fullName)} · ${s.studentId}`, xwide: true,
        body: `
          <div class="grid grid-3 mb-2">
            <div class="stat"><div class="ic">${icon('shield')}</div><div><div class="val" style="font-size:15px">${escapeHtml(s.studentId)}</div><div class="lbl">Login ID</div></div></div>
            <div class="stat ${s.status === 'ACTIVE' ? 'good' : 'bad'}"><div class="ic">${icon('check')}</div><div><div class="val" style="font-size:15px">${s.status}</div><div class="lbl">Account</div></div></div>
            <div class="stat info"><div class="ic">${icon('clipboard')}</div><div><div class="val" style="font-size:15px">${d.attempts.length}</div><div class="lbl">Test attempts</div></div></div>
          </div>
          <div class="grid grid-2">
            <div>
              <div class="card-title">Assigned courses</div>
              ${d.courses.length ? d.courses.map((c) => `<div class="tl-item"><div class="ic">${escapeHtml(first(c.courses)?.icon || '📘')}</div>
                <div class="grow"><b>${escapeHtml(first(c.courses)?.name || '')}</b><div class="when">Assigned ${fmtDate(c.assigned_at)}</div></div>
                <button class="btn btn-ghost btn-sm" data-unassign="${c.course_id}">Remove</button></div>`).join('')
                : '<div class="muted small mb-2">No courses assigned yet.</div>'}
              <button class="btn btn-outline btn-sm mt-1" data-assign>+ Assign course</button>
              <div class="card-title mt-3">Reading progress</div>
              ${d.progress.slice(0, 6).map((p) => `<div class="small" style="margin:5px 0">
                <div class="row-between"><span class="truncate">${escapeHtml(first(p.pdf_documents)?.title || 'PDF')}</span><b>${pct(p.percent)}</b></div>
                <div class="progress" style="height:5px"><i style="width:${Number(p.percent)}%"></i></div></div>`).join('') || '<div class="muted small">Nothing read yet.</div>'}
            </div>
            <div>
              <div class="card-title">Test history</div>
              ${d.attempts.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Test</th><th>Status</th><th>Score</th></tr></thead><tbody>
                ${d.attempts.slice(0, 8).map((a) => {
                  const t = Array.isArray(a.tests) ? a.tests[0] : a.tests;
                  const r = Array.isArray(a.test_results) ? a.test_results[0] : a.test_results;
                  return `<tr><td>${escapeHtml(t?.title || '')}<div class="muted small">${escapeHtml(first(t?.courses)?.name || '')}</div></td>
                    <td>${statusBadge(a.status)}</td>
                    <td class="bold">${r ? `${r.obtained_marks}/${r.total_marks} (${pct(r.percent)})` : '—'}</td></tr>`;
                }).join('')}</tbody></table></div>` : '<div class="muted small">No tests attempted yet.</div>'}
              <div class="card-title mt-3">Course analytics</div>
              ${d.performance.length ? d.performance.map((p) => `<div class="small" style="margin:6px 0">
                <div class="row-between"><span>${escapeHtml(first(p.courses)?.name || '')}</span><b>${pct(p.percent)} read · ${p.tests_attempted} tests</b></div>
                <div class="progress" style="height:5px"><i style="width:${Number(p.percent)}%"></i></div></div>`).join('')
                : '<div class="muted small">No performance data yet.</div>'}
            </div>
          </div>`,
        foot: `<button class="btn btn-outline" data-close>Close</button>
               <button class="btn btn-primary" data-analytics>Full analytics</button>`
      }).el; // attach handlers below
      const back = $$('.modal-backdrop').pop();
      back.querySelector('[data-close]').onclick = () => back.remove();
      back.querySelector('[data-analytics]').onclick = () => { back.remove(); state.currentStudentForAnalytics = s.studentId; go('analytics'); };
      back.querySelectorAll('[data-unassign]').forEach((b) => (b.onclick = async () => {
        try { await adminApi('unassign-course', { studentId: s.studentId, courseId: b.dataset.unassign }); toast('Course removed'); back.remove(); studentAction('view', s, root, filters); }
        catch (e) { toast(e.message, 'error'); }
      }));
      const assignBtn = back.querySelector('[data-assign]');
      if (assignBtn) assignBtn.onclick = () => { back.remove(); assignCourseModal(s); };
      return;
    }
    if (act === 'edit') {
      const m = openModal({
        title: `Edit ${s.studentId}`,
        body: `<label class="field"><span>Full name</span><input type="text" id="e-name" value="${escapeHtml(s.fullName)}"></label>
               <label class="field"><span>Date of birth</span><input type="date" id="e-dob" value="${escapeHtml(s.dob || '')}"></label>
               <div class="hint">Names are stored in CAPITAL LETTERS with single spaces (backend-enforced).</div>`,
        foot: `<button class="btn btn-outline" data-cancel>Cancel</button><button class="btn btn-primary" data-ok>Save</button>`
      });
      m.el.querySelector('[data-cancel]').onclick = m.close;
      m.el.querySelector('[data-ok]').onclick = async (e) => {
        setLoading(e.currentTarget, true, 'Saving…');
        try {
          await adminApi('student-update', { studentId: s.studentId, fullName: m.el.querySelector('#e-name').value, dob: m.el.querySelector('#e-dob').value });
          toast('Student updated', 'success'); m.close(); await loadStudents(); renderStudents(root, filters);
        } catch (err) { toast(err.message, 'error'); setLoading(e.currentTarget, false); }
      };
      return;
    }
    if (act === 'assign') return assignCourseModal(s);
    if (act === 'pw') {
      const ok = await confirmDialog({
        title: 'Reset password?',
        message: `This sets ${s.studentId}'s password back to their Date of Birth (DDMMYYYY) and forces a change on next login. The current password is never revealed.`,
        okLabel: 'Reset password'
      });
      if (!ok) return;
      const r = await adminApi('student-reset-password', { studentId: s.studentId });
      toast(r.message, 'success', 6000);
      return;
    }
    if (act === 'status') {
      const next = s.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
      const ok = await confirmDialog({
        title: `${next === 'INACTIVE' ? 'Deactivate' : 'Activate'} ${s.studentId}?`,
        message: next === 'INACTIVE'
          ? 'The student will be signed out everywhere and blocked from logging in until reactivated.'
          : 'The student will be able to log in again with their existing password.',
        okLabel: next === 'INACTIVE' ? 'Deactivate' : 'Activate', danger: next === 'INACTIVE'
      });
      if (!ok) return;
      const r = await adminApi('student-set-status', { studentId: s.studentId, status: next });
      toast(r.message, 'success');
      await loadStudents(); renderStudents(root, filters);
    }
  } catch (e) { toast(e.message, 'error'); }
}

async function assignCourseModal(s) {
  await loadCourses();
  const assigned = new Set(s.courseIds);
  const m = openModal({
    title: `Assign courses — ${s.studentId}`,
    wide: true,
    body: state.courses.length ? `<div id="clist">${state.courses.map((c) => `
      <label class="check" style="padding:10px 12px;border:1px solid var(--border);border-radius:10px;margin-bottom:8px">
        <input type="checkbox" value="${c.id}" ${assigned.has(c.id) ? 'checked' : ''}>
        <div class="grow"><b>${escapeHtml(c.icon)} ${escapeHtml(c.name)}</b>
          <div class="muted small">${c.pdfCount} PDFs · ${c.studentCount} students · ${c.status}</div></div>
      </label>`).join('')}</div>` : '<div class="muted">No courses exist yet.</div>',
    foot: `<button class="btn btn-outline" data-cancel>Close</button><button class="btn btn-primary" data-ok>Save assignments</button>`
  });
  m.el.querySelector('[data-cancel]').onclick = m.close;
  m.el.querySelector('[data-ok]').onclick = async (e) => {
    setLoading(e.currentTarget, true, 'Saving…');
    try {
      const chosen = $$('#clist input:checked', m.el).map((i) => i.value);
      for (const cid of state.courses.map((c) => c.id)) {
        if (chosen.includes(cid) && !assigned.has(cid)) await adminApi('assign-course', { studentId: s.studentId, courseId: cid });
        if (!chosen.includes(cid) && assigned.has(cid)) await adminApi('unassign-course', { studentId: s.studentId, courseId: cid });
      }
      toast('Assignments saved', 'success'); m.close();
      await loadStudents();
      if (state.currentView === 'students') renderStudents($('#view'), { search: '', status: '' });
    } catch (err) { toast(err.message, 'error'); }
    finally { setLoading(e.currentTarget, false); }
  };
}

function addStudentModal() {
  loadCourses().then(() => {
    const m = openModal({
      title: 'Add Student directly',
      body: `<label class="field"><span>Full name *</span><input type="text" id="a-name" placeholder="RAHUL KUMAR SHARMA"></label>
             <label class="field"><span>Date of birth *</span><input type="date" id="a-dob"></label>
             <div class="hint">The initial password will be the DOB in DDMMYYYY format; the student must change it on first login.</div>
             <span class="field"><span>Courses (optional)</span></span>
             <div id="a-courses">${state.courses.map((c) => `<label class="check"><input type="checkbox" value="${c.id}"><span>${escapeHtml(c.icon)} ${escapeHtml(c.name)}</span></label>`).join('') || '<div class="muted small">No courses yet</div>'}</div>`,
      foot: `<button class="btn btn-outline" data-cancel>Cancel</button><button class="btn btn-primary" data-ok>Create student</button>`
    });
    m.el.querySelector('[data-cancel]').onclick = m.close;
    m.el.querySelector('[data-ok]').onclick = async (e) => {
      setLoading(e.currentTarget, true, 'Creating…');
      try {
        const r = await adminApi('student-create', {
          fullName: m.el.querySelector('#a-name').value,
          dob: m.el.querySelector('#a-dob').value,
          courseIds: $$('#a-courses input:checked', m.el).map((i) => i.value)
        });
        toast(r.message, 'success', 7000);
        m.close(); await loadStudents();
        if (state.currentView === 'students') renderStudents($('#view'), { search: '', status: '' });
      } catch (err) { toast(err.message, 'error'); }
      finally { setLoading(e.currentTarget, false); }
    };
  });
}

// ==========================================================================
// REGISTRATION REQUESTS
// ==========================================================================
async function viewRequests(root, status = 'PENDING') {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const r = await adminApi('requests-list', { status });
  const items = r.items || [];
  clear(root);
  root.innerHTML = `
    <div class="page-head">
      <div><h2>Student Registration Requests</h2><div class="sub">Accounts activate only after your approval</div></div>
      <div class="tabs" id="rq-tabs">
        <button data-s="PENDING" class="${status === 'PENDING' ? 'active' : ''}">Pending</button>
        <button data-s="APPROVED" class="${status === 'APPROVED' ? 'active' : ''}">Approved</button>
        <button data-s="REJECTED" class="${status === 'REJECTED' ? 'active' : ''}">Rejected</button>
        <button data-s="" class="${!status ? 'active' : ''}">All</button>
      </div>
    </div>
    <div class="card tight">
      ${items.length ? `<div class="table-wrap"><table class="data">
        <thead><tr><th>Application</th><th>Student name</th><th>DOB</th><th>Submitted</th><th>Status</th><th style="width:260px">Actions</th></tr></thead>
        <tbody>${items.map((q) => `
          <tr data-id="${q.id}">
            <td class="mono">${escapeHtml(q.application_no)}</td>
            <td class="bold">${escapeHtml(q.full_name)}${q.student_id ? `<div class="muted small mono">${escapeHtml(q.student_id)}</div>` : ''}</td>
            <td>${fmtDate(q.dob)}</td>
            <td class="small">${fmtDate(q.created_at, { time: true })}</td>
            <td>${statusBadge(q.status)}${q.status === 'REJECTED' && q.rejection_reason ? `<div class="muted small">${escapeHtml(q.rejection_reason)}</div>` : ''}</td>
            <td>
              <button class="btn btn-ghost btn-sm" data-a="view">${icon('eye', 15)} View</button>
              ${q.status === 'PENDING' ? `
                <button class="btn btn-success btn-sm" data-a="approve">${icon('check', 14)} Approve</button>
                <button class="btn btn-ghost btn-sm" data-a="reject" style="color:var(--danger)">${icon('x', 14)} Reject</button>` : ''}
            </td>
          </tr>`).join('')}</tbody></table></div>`
      : emptyState(`No ${status ? status.toLowerCase() : ''} requests`, 'Student registrations appear here in real time.')}
    </div>`;

  $$('#rq-tabs button', root).forEach((b) => (b.onclick = () => viewRequests(root, b.dataset.s)));
  $$('tbody tr', root).forEach((tr) => {
    const q = items.find((x) => x.id === tr.dataset.id);
    tr.querySelectorAll('[data-a]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          if (btn.dataset.a === 'view') {
            openModal({
              title: `Registration — ${q.application_no}`,
              body: `<dl class="kv">
                <dt>Full name</dt><dd>${escapeHtml(q.full_name)}</dd>
                <dt>Date of birth</dt><dd>${fmtDate(q.dob)}</dd>
                <dt>Initial password</dt><dd class="mono">${escapeHtml(String(q.dob).split('-').reverse().join(''))} (DDMMYYYY)</dd>
                <dt>Applied on</dt><dd>${fmtDate(q.created_at, { time: true })}</dd>
                <dt>Status</dt><dd>${statusBadge(q.status)}</dd>
                ${q.student_id ? `<dt>Student ID</dt><dd class="mono">${escapeHtml(q.student_id)}</dd>` : ''}
                ${q.rejection_reason ? `<dt>Rejection reason</dt><dd>${escapeHtml(q.rejection_reason)}</dd>` : ''}
              </dl>
              <div class="hint mt-2">Passwords are never stored in readable form and never revealed after the student changes it.</div>`,
              foot: `<button class="btn btn-outline" data-close>Close</button>`
            }).el.querySelector('[data-close]').onclick = function () { this.closest('.modal-backdrop').remove(); };
          }
          if (btn.dataset.a === 'approve') {
            btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
            const res = await adminApi('request-approve', { requestId: q.id });
            toast(res.message, 'success', 8000);
            viewRequests(root, status);
            const badge = $('#req-count');
            if (badge) { const n = Math.max(0, Number(badge.textContent) - 1); badge.textContent = n; badge.style.display = n ? '' : 'none'; }
          }
          if (btn.dataset.a === 'reject') {
            const m = openModal({
              title: 'Reject registration',
              body: `<p class="muted small">Rejecting ${escapeHtml(q.full_name)} (${q.application_no}). Optionally record a reason.</p>
                     <label class="field"><span>Reason</span><textarea id="rj" placeholder="e.g. Incomplete details / duplicate application" maxlength="500"></textarea></label>`,
              foot: `<button class="btn btn-outline" data-cancel>Cancel</button><button class="btn btn-danger" data-ok>Reject request</button>`
            });
            m.el.querySelector('[data-cancel]').onclick = m.close;
            m.el.querySelector('[data-ok]').onclick = async (e) => {
              setLoading(e.currentTarget, true, 'Rejecting…');
              try {
                await adminApi('request-reject', { requestId: q.id, reason: m.el.querySelector('#rj').value });
                toast('Request rejected', 'success'); m.close(); viewRequests(root, status);
              } catch (err) { toast(err.message, 'error'); setLoading(e.currentTarget, false); }
            };
          }
        } catch (e) { toast(e.message, 'error'); btn.disabled = false; }
      };
    });
  });
}

// ==========================================================================
// ASSIGN COURSES (course-centric bulk)
// ==========================================================================
async function viewAssignments(root) {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const [courses, studentsR] = await Promise.all([loadCourses(), adminApi('students-list', {})]);
  const students = studentsR.items || [];
  if (!courses.length) {
    root.innerHTML = `<div class="card">${emptyState('No courses yet', 'Create a course first, then assign students to it.')}</div>`;
    return;
  }
  let currentCourse = state.currentCourseId && courses.some((c) => c.id === state.currentCourseId)
    ? state.currentCourseId : courses[0].id;
  state.currentCourseId = currentCourse;

  const render = () => {
    const course = courses.find((c) => c.id === currentCourse);
    const assigned = new Set(students.filter((s) => s.courseIds.includes(currentCourse)).map((s) => s.studentId));
    clear(root);
    root.innerHTML = `
      <div class="page-head">
        <div><h2>Assign Courses</h2><div class="sub">Give students access to course material and tests</div></div>
        <div class="row">
          <select id="as-course" style="min-width:230px">${courses.map((c) => `<option value="${c.id}" ${c.id === currentCourse ? 'selected' : ''}>${escapeHtml(c.icon)} ${escapeHtml(c.name)}</option>`).join('')}</select>
          <button class="btn btn-outline" id="as-all">Select all</button>
          <button class="btn btn-outline" id="as-none">Clear</button>
        </div>
      </div>
      <div class="card tight">
        <div class="row-between" style="padding:14px 16px;border-bottom:1px solid var(--border)">
          <div><b>${escapeHtml(course.name)}</b> <span class="muted small">· ${assigned.size} of ${students.length} students assigned</span></div>
          <button class="btn btn-primary btn-sm" id="as-save">${icon('check', 14)} Save assignments</button>
        </div>
        ${students.length ? `<div class="table-wrap"><table class="data">
          <thead><tr><th style="width:44px"></th><th>Student ID</th><th>Name</th><th>Status</th><th>Other courses</th></tr></thead>
          <tbody>${students.map((s) => `
            <tr>
              <td><input type="checkbox" data-sid="${s.studentId}" ${assigned.has(s.studentId) ? 'checked' : ''} style="accent-color:var(--primary);width:17px;height:17px"></td>
              <td class="mono">${escapeHtml(s.studentId)}</td>
              <td class="bold">${escapeHtml(s.fullName)}</td>
              <td>${statusBadge(s.status)}</td>
              <td class="muted small">${s.courseCount} course(s)</td>
            </tr>`).join('')}</tbody></table></div>`
        : `<div class="empty">No students approved yet — approve registration requests first.</div>`}
      </div>`;
    $('#as-course', root).onchange = (e) => { currentCourse = e.target.value; state.currentCourseId = currentCourse; render(); };
    $('#as-all', root).onclick = () => $$('tbody input[type=checkbox]', root).forEach((c) => (c.checked = true));
    $('#as-none', root).onclick = () => $$('tbody input[type=checkbox]', root).forEach((c) => (c.checked = false));
    $('#as-save', root).onclick = async (e) => {
      setLoading(e.currentTarget, true, 'Saving…');
      try {
        const wanted = new Set($$('tbody input:checked', root).map((c) => c.dataset.sid));
        let n = 0;
        for (const s of students) {
          const has = assigned.has(s.studentId);
          if (wanted.has(s.studentId) && !has) { await adminApi('assign-course', { studentId: s.studentId, courseId: currentCourse }); n++; }
          if (!wanted.has(s.studentId) && has) { await adminApi('unassign-course', { studentId: s.studentId, courseId: currentCourse }); n++; }
        }
        toast(`${n} change(s) saved`, 'success');
        await loadCourses();
        render();
      } catch (err) { toast(err.message, 'error'); }
      finally { setLoading(e.currentTarget, false); }
    };
  };
  render();
}

// ==========================================================================
// AI PDF PROCESSING
// ==========================================================================
async function viewAi(root) {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const [courses, st] = await Promise.all([loadCourses(), aiPdfStatus({})]);
  const courseById = new Map(courses.map((c) => [c.id, c]));
  const items = (st.items || []).sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
  const done = items.filter((i) => i.status === 'COMPLETED').length;

  clear(root);
  root.innerHTML = `
    <div class="page-head">
      <div><h2>AI PDF Processing</h2><div class="sub">Extracts text, structures topics/definitions and builds the knowledge index used by the AI assistant and test generator</div></div>
      <div class="row">
        <span class="badge green"><span class="dot"></span>${st.aiConfigured ? 'OpenAI configured' : 'Offline AI engine (no key needed)'}</span>
        <button class="btn btn-outline" id="ai-refresh">${icon('refresh', 15)} Refresh</button>
      </div>
    </div>
    ${st.aiConfigured ? '' : `<div class="admin-banner mb-2">Running on the built-in <b>offline engine</b> — analysis, assistant and question generation work without any API key. Optionally add <code>OPENAI_API_KEY</code> for generative-quality output.</div>`}
    <div class="grid grid-4 mb-2">
      <div class="stat"><div class="ic">${icon('file')}</div><div><div class="val">${items.length}</div><div class="lbl">PDFs in pipeline</div></div></div>
      <div class="stat good"><div class="ic">${icon('check')}</div><div><div class="val">${done}</div><div class="lbl">Completed</div></div></div>
      <div class="stat warn"><div class="ic">${icon('clock')}</div><div><div class="val">${items.filter((i) => ['PENDING', 'EXTRACTING', 'ANALYZING'].includes(i.status)).length}</div><div class="lbl">In progress</div></div></div>
      <div class="stat bad"><div class="ic">${icon('alert')}</div><div><div class="val">${items.filter((i) => i.status === 'FAILED').length}</div><div class="lbl">Failed</div></div></div>
    </div>
    <div class="card tight" id="ai-table">
      ${items.length ? `<div class="table-wrap"><table class="data">
        <thead><tr><th>PDF</th><th>Course</th><th>Pages</th><th>Chunks analysed</th><th>Status</th><th style="width:230px">Actions</th></tr></thead>
        <tbody>${items.map((i) => {
          const p = Array.isArray(i.pdf_documents) ? i.pdf_documents[0] : i.pdf_documents;
          const course = p ? courseById.get(p.course_id) : null;
          return `<tr data-pdf="${i.pdf_id}">
            <td class="bold">${escapeHtml(p?.title || '—')}</td>
            <td class="small">${escapeHtml(course?.name || '—')}</td>
            <td class="small">${i.pages_extracted}/${i.pages_total || '?'}</td>
            <td style="min-width:140px"><div class="progress" style="height:6px"><i style="width:${i.chunks_total ? Math.round((i.chunks_done / i.chunks_total) * 100) : 0}%"></i></div>
              <span class="muted small">${i.chunks_done}/${i.chunks_total || 0}</span></td>
            <td>${statusBadge(i.status)}${i.error ? `<div class="muted small" title="${escapeHtml(i.error)}">${escapeHtml(i.error.slice(0, 60))}</div>` : ''}</td>
            <td>
              ${['PENDING', 'FAILED', 'SKIPPED'].includes(i.status) || (i.status === 'COMPLETED')
                ? `<button class="btn btn-outline btn-sm" data-a="run">${i.status === 'COMPLETED' ? icon('refresh', 14) + ' Re-run' : icon('play', 14) + ' Process'}</button>`
                : `<button class="btn btn-outline btn-sm" data-a="run" disabled><span class="spinner"></span> Working…</button>`}
            </td>
          </tr>`;
        }).join('')}</tbody></table></div>`
      : emptyState('No PDFs uploaded yet', 'Upload PDFs from Manage PDFs — processing starts automatically.')}
    </div>`;

  $('#ai-refresh', root).onclick = () => viewAi(root);
  $$('#ai-table [data-a="run"]', root).forEach((btn) => {
    btn.onclick = async () => {
      const tr = btn.closest('tr');
      const pdfId = tr.dataset.pdf;
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span> Processing…';
      try {
        if (tr.querySelector('.badge')?.textContent.includes('COMPLETED')) await aiPdfReprocess(pdfId);
        const fin = await processPdfLoop(pdfId, (r) => {
          const cell = tr.children[4];
          if (cell) cell.innerHTML = `${statusBadge(r.status)}<div class="muted small">${r.chunksDone}/${r.chunksTotal} chunks</div>`;
          const bar = tr.querySelector('.progress i');
          if (bar && r.chunksTotal) bar.style.width = `${Math.round((r.chunksDone / r.chunksTotal) * 100)}%`;
        });
        toast(fin.status === 'COMPLETED' ? 'AI processing complete ✓' : `Finished: ${fin.status}${fin.error ? ' — ' + fin.error : ''}`,
          fin.status === 'COMPLETED' ? 'success' : fin.status === 'FAILED' ? 'error' : 'info', 5000);
      } catch (e) { toast(e.message, 'error'); }
      viewAi(root);
    };
  });
}

// ==========================================================================
// TEST MANAGEMENT
// ==========================================================================
async function viewTests(root) {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const r = await adminApi('tests-list', {});
  const items = r.items || [];
  clear(root);
  root.innerHTML = `
    <div class="page-head">
      <div><h2>Test Management</h2><div class="sub">${items.length} test(s) · AI-generated or manual, practice or assigned</div></div>
      <div class="row wrap">
        <button class="btn btn-primary" id="t-ai">${icon('spark', 16)} AI Generate Test</button>
        <button class="btn btn-outline" id="t-manual">${icon('plus', 16)} Manual Test</button>
      </div>
    </div>
    <div class="card tight">
      ${items.length ? `<div class="table-wrap"><table class="data">
        <thead><tr><th>Test</th><th>Course</th><th>Mode</th><th>Status</th><th>Qs / Marks</th><th>Duration</th><th>Attempts</th><th style="width:210px">Actions</th></tr></thead>
        <tbody>${items.map((t) => `
          <tr data-id="${t.id}">
            <td><div class="bold">${escapeHtml(t.title)}</div><div class="muted small">${fmtDate(t.createdAt)} · ${escapeHtml(t.difficulty)}</div></td>
            <td>${escapeHtml(t.courseIcon)} ${escapeHtml(t.courseName)}</td>
            <td>${statusBadge(t.mode)}${t.assignedToCourse ? ' <span class="badge gray">whole course</span>' : t.mode === 'ASSIGNED' ? ` <span class="badge gray">${t.assignedCount} students</span>` : ''}</td>
            <td>${statusBadge(t.status)}</td>
            <td>${t.questionCount} / ${t.totalMarks}</td>
            <td>${t.durationMinutes} min</td>
            <td>${t.attempts}</td>
            <td>
              <button class="btn btn-ghost btn-sm" data-a="view" title="View questions & attempts">${icon('eye', 15)}</button>
              <button class="btn btn-ghost btn-sm" data-a="paper" title="Download question paper">${icon('file', 15)}</button>
              <button class="btn btn-ghost btn-sm" data-a="key" title="Download answer key">${icon('download', 15)}</button>
              <button class="btn btn-ghost btn-sm" data-a="assign" title="Assign / availability">${icon('link', 15)}</button>
              ${t.status !== 'CLOSED' ? `<button class="btn btn-ghost btn-sm" data-a="close" title="Close test">${icon('x', 15)}</button>` : ''}
              <button class="btn btn-ghost btn-sm" data-a="delete" title="Delete" style="color:var(--danger)">${icon('trash', 15)}</button>
            </td>
          </tr>`).join('')}</tbody></table></div>`
      : emptyState('No tests yet', 'Generate an AI test from a course\'s PDFs, or build one manually.')}
    </div>`;

  $('#t-ai', root).onclick = aiTestModal;
  $('#t-manual', root).onclick = manualTestModal;
  $$('#view tbody tr', root).forEach((tr) => {
    const t = items.find((x) => x.id === tr.dataset.id);
    tr.querySelectorAll('[data-a]').forEach((btn) => (btn.onclick = () => testAction(btn.dataset.a, t, root)));
  });
}

async function testAction(act, t, root) {
  try {
    if (act === 'view') {
      const d = await adminApi('test-get', { testId: t.id });
      openModal({
        title: escapeHtml(d.test.title), xwide: true,
        body: `
          <div class="row wrap mb-2">
            ${statusBadge(d.test.status)} ${statusBadge(d.test.mode)}
            <span class="badge gray">${d.test.question_count} questions</span>
            <span class="badge gray">${d.test.total_marks} marks</span>
            <span class="badge gray">${d.test.duration_minutes} min</span>
            <span class="badge gray">${escapeHtml(d.test.difficulty)}</span>
            ${d.test.available_from ? `<span class="badge blue">from ${fmtDate(d.test.available_from, { time: true })}</span>` : ''}
            ${d.test.available_until ? `<span class="badge amber">until ${fmtDate(d.test.available_until, { time: true })}</span>` : ''}
          </div>
          <div class="tabs mb-2" id="tg-tabs"><button class="active" data-t="q">Questions (${d.questions.length})</button><button data-t="a">Attempts (${d.attempts.length})</button></div>
          <div id="tg-body" style="max-height:52vh;overflow:auto"></div>`,
        foot: `<button class="btn btn-outline" data-close>Close</button>
               <button class="btn btn-outline" data-paper>${icon('file', 14)} Question paper</button>
               <button class="btn btn-primary" data-key>${icon('download', 14)} Answer key</button>`
      });
      const back = $$('.modal-backdrop').pop();
      back.querySelector('[data-close]').onclick = () => back.remove();
      back.querySelector('[data-paper]').onclick = () => testAction('paper', t, root);
      back.querySelector('[data-key]').onclick = () => testAction('key', t, root);
      const body = back.querySelector('#tg-body');
      const showQ = () => {
        body.innerHTML = d.questions.map((q) => `
          <div class="ans-card">
            <div class="q"><span class="badge gray">${q.type}</span> ${escapeHtml(q.question)}</div>
            ${q.options ? `<ol type="A" style="margin:6px 0 6px 20px;font-size:13.5px">${q.options.map((o) => `<li>${escapeHtml(o)}</li>`).join('')}</ol>` : ''}
            <div class="ans-line"><b>Answer:</b> ${escapeHtml(q.correct_answer)}</div>
            ${q.explanation ? `<div class="ans-line muted"><b>Explanation:</b> ${escapeHtml(q.explanation)}</div>` : ''}
            <div class="muted small">${q.marks} mark(s) · ${escapeHtml(q.topic || 'General')}${q.source_page ? ` · page ${q.source_page}` : ''}</div>
          </div>`).join('') || '<div class="muted small">No questions</div>';
      };
      const showA = () => {
        body.innerHTML = d.attempts.length ? `<div class="table-wrap"><table class="data">
          <thead><tr><th>Student</th><th>Status</th><th>Submitted</th><th>Score</th><th></th></tr></thead>
          <tbody>${d.attempts.map((a) => `<tr>
            <td><b>${escapeHtml(a.studentName)}</b><div class="muted small mono">${escapeHtml(a.studentId)}</div></td>
            <td>${statusBadge(a.status)}${a.autoSubmitted ? ' <span class="badge amber">auto</span>' : ''}</td>
            <td class="small">${fmtDate(a.submittedAt, { time: true })}</td>
            <td class="bold">${a.percent === null ? '—' : `${a.obtained}/${a.total} (${pct(a.percent)})`}</td>
            <td><button class="btn btn-ghost btn-sm" data-attempt="${a.attemptId}">${icon('eye', 15)} Detail</button></td>
          </tr>`).join('')}</tbody></table></div>`
          : '<div class="muted small">No attempts yet.</div>';
        body.querySelectorAll('[data-attempt]').forEach((b) => (b.onclick = () => attemptDetailModal(b.dataset.attempt)));
      };
      showQ();
      back.querySelectorAll('#tg-tabs button').forEach((b) => (b.onclick = () => {
        back.querySelectorAll('#tg-tabs button').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        b.dataset.t === 'q' ? showQ() : showA();
      }));
      return;
    }
    if (act === 'paper' || act === 'key') {
      const res = await adminApi(act === 'paper' ? 'test-paper' : 'test-key', { testId: t.id });
      downloadText(res.filename, res.html, 'text/html');
      toast(`Downloaded ${res.filename}`, 'success');
      return;
    }
    if (act === 'assign') {
      const m = openModal({
        title: `Assign & availability — ${escapeHtml(t.title)}`,
        body: `
          <label class="field"><span>Who can take this test?</span>
            <select id="asg-mode">
              <option value="course" ${t.assignedToCourse ? 'selected' : ''}>Everyone enrolled in the course</option>
              <option value="students" ${!t.assignedToCourse ? 'selected' : ''}>Only selected students</option>
            </select></label>
          <div id="asg-students" class="${t.assignedToCourse ? 'hidden' : ''}" style="max-height:220px;overflow:auto;border:1px solid var(--border);border-radius:10px;padding:10px"></div>
          <div class="form-row mt-1">
            <label class="field"><span>Available from</span><input type="datetime-local" id="asg-from" value="${t.availableFrom ? toLocalInput(t.availableFrom) : ''}"></label>
            <label class="field"><span>Available until</span><input type="datetime-local" id="asg-until" value="${t.availableUntil ? toLocalInput(t.availableUntil) : ''}"></label>
          </div>
          <label class="field"><span>Status</span>
            <select id="asg-status">
              <option value="ACTIVE" ${t.status === 'ACTIVE' ? 'selected' : ''}>Active (open for attempts)</option>
              <option value="CLOSED" ${t.status === 'CLOSED' ? 'selected' : ''}>Closed</option>
            </select></label>`,
        foot: `<button class="btn btn-outline" data-cancel>Cancel</button><button class="btn btn-primary" data-ok>Save</button>`
      });
      loadStudents().then((students) => {
        m.el.querySelector('#asg-students').innerHTML = students.map((s) => `
          <label class="check"><input type="checkbox" value="${s.studentId}"><span>${escapeHtml(s.studentId)} — ${escapeHtml(s.fullName)}</span></label>`).join('')
          || '<div class="muted small">No students</div>';
      });
      m.el.querySelector('#asg-mode').onchange = (e) => m.el.querySelector('#asg-students').classList.toggle('hidden', e.target.value === 'course');
      m.el.querySelector('[data-cancel]').onclick = m.close;
      m.el.querySelector('[data-ok]').onclick = async (e) => {
        setLoading(e.currentTarget, true, 'Saving…');
        try {
          await adminApi('test-assign', {
            testId: t.id,
            mode: m.el.querySelector('#asg-mode').value,
            studentIds: $$('#asg-students input:checked', m.el).map((i) => i.value),
            availableFrom: m.el.querySelector('#asg-from').value ? new Date(m.el.querySelector('#asg-from').value).toISOString() : null,
            availableUntil: m.el.querySelector('#asg-until').value ? new Date(m.el.querySelector('#asg-until').value).toISOString() : null,
            status: m.el.querySelector('#asg-status').value
          });
          toast('Test updated', 'success'); m.close(); viewTests(root);
        } catch (err) { toast(err.message, 'error'); }
        finally { setLoading(e.currentTarget, false); }
      };
      return;
    }
    if (act === 'close') {
      const ok = await confirmDialog({ title: 'Close this test?', message: 'Students will no longer be able to start new attempts.', okLabel: 'Close test' });
      if (!ok) return;
      await adminApi('test-close', { testId: t.id });
      toast('Test closed', 'success'); viewTests(root);
      return;
    }
    if (act === 'delete') {
      const ok = await confirmDialog({ title: `Delete "${t.title}"?`, message: 'All questions, attempts and results for this test are permanently removed.', okLabel: 'Delete', danger: true });
      if (!ok) return;
      await adminApi('test-delete', { testId: t.id });
      toast('Test deleted', 'success'); viewTests(root);
    }
  } catch (e) { toast(e.message, 'error'); }
}

function toLocalInput(iso) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function attemptDetailModal(attemptId) {
  try {
    const d = await adminApi('attempt-detail', { attemptId });
    openModal({
      title: `Attempt — ${escapeHtml(d.attempt.studentName)}`, xwide: true,
      body: `
        <div class="row wrap mb-2">
          ${statusBadge(d.attempt.status)}
          <span class="badge gray">${escapeHtml(d.attempt.test?.title || '')}</span>
          ${d.attempt.autoSubmitted ? '<span class="badge amber">auto-submitted</span>' : ''}
          ${d.result ? `<span class="badge indigo">${d.result.obtained_marks}/${d.result.total_marks} (${pct(d.result.percent)})</span>` : ''}
          <span class="muted small">Submitted ${fmtDate(d.attempt.submittedAt, { time: true })}</span>
        </div>
        <div style="max-height:56vh;overflow:auto">
        ${d.questions.map((q) => `
          <div class="ans-card ${q.isCorrect === true ? 'ok' : q.studentAnswer ? 'bad' : 'skip'}">
            <div class="q"><span class="badge gray">${q.seq}. ${q.type}</span> ${escapeHtml(q.question)}</div>
            <div class="ans-line"><b>Student:</b> ${q.studentAnswer ? escapeHtml(q.studentAnswer.slice(0, 500)) : '<i>not attempted</i>'}</div>
            <div class="ans-line"><b>Correct:</b> ${escapeHtml(q.correct_answer)}</div>
            ${q.marksAwarded !== null ? `<div class="ans-line"><b>Marks:</b> ${q.marks_awarded}/${q.marks}</div>` : ''}
            ${q.aiFeedback ? `<div class="ans-line muted">${escapeHtml(q.aiFeedback)}</div>` : ''}
          </div>`).join('')}
        </div>`,
      foot: `<button class="btn btn-outline" data-close>Close</button>`
    }).el.querySelector('[data-close]').onclick = function () { this.closest('.modal-backdrop').remove(); };
  } catch (e) { toast(e.message, 'error'); }
}

// ---- AI test generation modal (admin) ----
async function aiTestModal() {
  await loadCourses();
  if (!state.courses.length) return toast('Create a course first', 'warn');
  const m = openModal({
    title: `${icon('spark', 16)} AI Generate Assigned Test`, wide: true,
    body: `<div id="ait-body"><div class="empty"><span class="spinner"></span> Loading course PDFs…</div></div>`,
    foot: `<button class="btn btn-outline" data-cancel>Cancel</button>
           <button class="btn btn-primary" data-ok>${icon('spark', 14)} Generate test</button>`
  });
  m.el.querySelector('[data-cancel]').onclick = m.close;
  const body = m.el.querySelector('#ait-body');

  const fill = async () => {
    const cid = state.courses[0].id;
    const pdfs = await adminApi('pdfs-list', { courseId: cid });
    body.innerHTML = `
      <div class="form-row">
        <label class="field"><span>Course *</span><select id="g-course">${state.courses.map((c) => `<option value="${c.id}">${escapeHtml(c.icon)} ${escapeHtml(c.name)}</option>`).join('')}</select></label>
        <label class="field"><span>Test title *</span><input type="text" id="g-title" placeholder="e.g. Unit Test 1 — Basics"></label>
      </div>
      <span class="field"><span>Source PDFs (default: all course PDFs)</span></span>
      <div id="g-pdfs" style="max-height:150px;overflow:auto;border:1px solid var(--border);border-radius:10px;padding:10px;margin-bottom:14px">
        ${pdfs.items.map((p) => `<label class="check"><input type="checkbox" value="${p.id}" checked><span>${escapeHtml(p.title)}</span></label>`).join('') || '<div class="muted small">No PDFs in this course</div>'}
      </div>
      <div class="form-row">
        <label class="field"><span>Questions</span><select id="g-count">${[5, 10, 15, 20, 30].map((n) => `<option ${n === 10 ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label class="field"><span>Duration (minutes)</span>
          <select id="g-dur">${[15, 30, 45, 60, 90, 120].map((n) => `<option ${n === 30 ? 'selected' : ''}>${n}</option>`).join('')}<option value="45">Custom…</option></select>
          <input type="number" id="g-dur-custom" placeholder="Custom minutes" min="5" max="240" class="hidden mt-1"></label>
      </div>
      <div class="form-row">
        <label class="field"><span>Difficulty</span><select id="g-diff"><option>MIXED</option><option>EASY</option><option>MEDIUM</option><option>HARD</option></select></label>
        <label class="field"><span>Assign to</span><select id="g-who"><option value="course">Whole course</option><option value="students">Selected students</option></select></label>
      </div>
      <div id="g-students" class="hidden" style="max-height:150px;overflow:auto;border:1px solid var(--border);border-radius:10px;padding:10px;margin-bottom:14px"></div>
      <span class="field"><span>Question types</span></span>
      <div class="row wrap mb-2" id="g-types">
        ${[['MCQ', 'MCQ'], ['TRUE_FALSE', 'True/False'], ['FILL_BLANK', 'Fill blank'], ['VSHORT', 'Very short'], ['SHORT', 'Short'], ['LONG', 'Long'], ['PROGRAMMING', 'Programming'], ['OUTPUT', 'Output'], ['ERROR_FIND', 'Find error'], ['NUMERICAL', 'Numerical']]
          .map(([v, l]) => `<label class="check" style="margin:0 14px 8px 0"><input type="checkbox" value="${v}" ${['MCQ', 'TRUE_FALSE', 'FILL_BLANK', 'SHORT'].includes(v) ? 'checked' : ''}><span>${l}</span></label>`).join('')}
      </div>
      <div class="form-row">
        <label class="field"><span>Available from</span><input type="datetime-local" id="g-from"></label>
        <label class="field"><span>Available until (optional)</span><input type="datetime-local" id="g-until"></label>
      </div>
      <div class="hint">The AI writes questions strictly from the selected PDFs' extracted content. Processing usually takes 15–45 seconds.</div>`;

    $('#g-course', m.el).onchange = async (e) => {
      const p = await adminApi('pdfs-list', { courseId: e.target.value });
      $('#g-pdfs', m.el).innerHTML = p.items.map((x) => `<label class="check"><input type="checkbox" value="${x.id}" checked><span>${escapeHtml(x.title)}</span></label>`).join('')
        || '<div class="muted small">No PDFs in this course</div>';
    };
    $('#g-who', m.el).onchange = async (e) => {
      const box = $('#g-students', m.el);
      box.classList.toggle('hidden', e.target.value === 'course');
      if (e.target.value === 'students' && !box.dataset.loaded) {
        const st = await loadStudents();
        box.innerHTML = st.map((s) => `<label class="check"><input type="checkbox" value="${s.studentId}"><span>${escapeHtml(s.studentId)} — ${escapeHtml(s.fullName)}</span></label>`).join('') || '<div class="muted small">No students</div>';
        box.dataset.loaded = '1';
      }
    };
    $('#g-dur', m.el).onchange = (e) => {
      const custom = $('#g-dur-custom', m.el);
      const isCustom = e.target.selectedOptions[0]?.textContent.includes('Custom');
      custom.classList.toggle('hidden', !isCustom);
      if (isCustom) custom.focus();
    };
  };
  await fill();

  m.el.querySelector('[data-ok]').onclick = async (e) => {
    const btn = e.currentTarget;
    try {
      const duration = $('#g-dur', m.el).selectedOptions[0]?.textContent.includes('Custom')
        ? Number($('#g-dur-custom', m.el).value) : Number($('#g-dur', m.el).value);
      const payload = {
        courseId: $('#g-course', m.el).value,
        title: $('#g-title', m.el).value.trim() || undefined,
        pdfIds: $$('#g-pdfs input:checked', m.el).map((i) => i.value),
        questionCount: Number($('#g-count', m.el).value),
        durationMinutes: duration || 30,
        difficulty: $('#g-diff', m.el).value,
        questionTypes: $$('#g-types input:checked', m.el).map((i) => i.value),
        assignedTo: $('#g-who', m.el).value,
        studentIds: $$('#g-students input:checked', m.el).map((i) => i.value),
        availableFrom: $('#g-from', m.el).value ? new Date($('#g-from', m.el).value).toISOString() : undefined,
        availableUntil: $('#g-until', m.el).value ? new Date($('#g-until', m.el).value).toISOString() : undefined
      };
      if (!payload.pdfIds.length) throw new Error('Select at least one source PDF');
      if (!payload.title) throw new Error('Enter a test title');
      setLoading(btn, true, 'AI is writing questions (15–45s)…');
      const r = await adminApi('test-generate', payload);
      toast(`${r.message} (${r.questionCount} questions)`, 'success', 6000);
      m.close();
      if (state.currentView === 'tests') viewTests($('#view'));
    } catch (err) { toast(err.message, 'error'); setLoading(btn, false); }
  };
}

// ---- manual test builder ----
async function manualTestModal() {
  await loadCourses();
  if (!state.courses.length) return toast('Create a course first', 'warn');
  let qRows = [];
  const m = openModal({
    title: 'Create Manual Test', xwide: true,
    body: `
      <div class="form-row">
        <label class="field"><span>Course *</span><select id="m-course">${state.courses.map((c) => `<option value="${c.id}">${escapeHtml(c.icon)} ${escapeHtml(c.name)}</option>`).join('')}</select></label>
        <label class="field"><span>Title *</span><input type="text" id="m-title" placeholder="e.g. Weekly Test 3"></label>
      </div>
      <div class="form-row">
        <label class="field"><span>Duration (min)</span><input type="number" id="m-dur" value="30" min="5"></label>
        <label class="field"><span>Difficulty</span><select id="m-diff"><option>MIXED</option><option>EASY</option><option>MEDIUM</option><option>HARD</option></select></label>
      </div>
      <div class="form-row">
        <label class="field"><span>Assign to</span><select id="m-who"><option value="course">Whole course</option><option value="students">Selected students</option></select></label>
        <label class="field"><span>Available until (optional)</span><input type="datetime-local" id="m-until"></label>
      </div>
      <div id="m-students" class="hidden" style="max-height:140px;overflow:auto;border:1px solid var(--border);border-radius:10px;padding:10px"></div>
      <div class="row-between mb-1"><b class="small">Questions</b><button class="btn btn-outline btn-sm" id="m-add">${icon('plus', 14)} Add question</button></div>
      <div id="m-qs"></div>`,
    foot: `<button class="btn btn-outline" data-cancel>Cancel</button><button class="btn btn-primary" data-ok>Create test</button>`
  });
  m.el.querySelector('[data-cancel]').onclick = m.close;
  $('#m-who', m.el).onchange = async (e) => {
    const box = $('#m-students', m.el);
    box.classList.toggle('hidden', e.target.value === 'course');
    if (e.target.value === 'students' && !box.dataset.loaded) {
      const st = await loadStudents();
      box.innerHTML = st.map((s) => `<label class="check"><input type="checkbox" value="${s.studentId}"><span>${escapeHtml(s.studentId)} — ${escapeHtml(s.fullName)}</span></label>`).join('');
      box.dataset.loaded = '1';
    }
  };
  const types = ['MCQ', 'TRUE_FALSE', 'FILL_BLANK', 'VSHORT', 'SHORT', 'LONG', 'PROGRAMMING', 'OUTPUT', 'ERROR_FIND', 'NUMERICAL'];
  const renderRows = () => {
    $('#m-qs', m.el).innerHTML = qRows.map((q, i) => `
      <div class="card mb-1" style="padding:12px" data-i="${i}">
        <div class="row-between mb-1">
          <select data-f="type" style="max-width:170px">${types.map((t) => `<option ${t === q.type ? 'selected' : ''}>${t}</option>`).join('')}</select>
          <button class="btn btn-ghost btn-sm" data-del style="color:var(--danger)">${icon('trash', 14)}</button>
        </div>
        <textarea data-f="question" placeholder="Question text *" style="margin-bottom:8px">${escapeHtml(q.question || '')}</textarea>
        <div data-optwrap class="${q.type === 'MCQ' ? '' : 'hidden'}">
          <textarea data-f="options" placeholder="Options — one per line (MCQ)" style="margin-bottom:8px">${escapeHtml((q.options || []).join('\n'))}</textarea>
        </div>
        <div class="form-row">
          <input data-f="correct" placeholder="Correct answer / model answer *" value="${escapeHtml(q.correct || '')}">
          <div class="form-row">
            <input data-f="marks" type="number" step="0.5" min="0.5" placeholder="Marks" value="${q.marks ?? 1}">
            <input data-f="topic" placeholder="Topic" value="${escapeHtml(q.topic || '')}">
          </div>
        </div>
        <input data-f="explanation" placeholder="Explanation (optional)" value="${escapeHtml(q.explanation || '')}" style="margin-top:8px">
      </div>`).join('');
    $$('#m-qs [data-i]', m.el).forEach((card) => {
      const i = Number(card.dataset.i);
      card.querySelector('[data-f="type"]').onchange = (e) => { qRows[i].type = e.target.value; renderRows(); };
      card.querySelector('[data-del]').onclick = () => { qRows.splice(i, 1); renderRows(); };
      card.querySelectorAll('[data-f]').forEach((inp) => {
        inp.oninput = inp.onchange = (e) => {
          const f = inp.dataset.f;
          qRows[i][f] = f === 'marks' ? Number(e.target.value) : f === 'options' ? e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) : e.target.value;
        };
      });
    });
  };
  $('#m-add', m.el).onclick = () => { qRows.push({ type: 'MCQ', question: '', options: ['', '', '', ''], correct: '', marks: 1, topic: '', explanation: '' }); renderRows(); };
  renderRows();

  m.el.querySelector('[data-ok]').onclick = async (e) => {
    const btn = e.currentTarget;
    try {
      const clean = qRows.filter((q) => q.question && q.correct);
      if (!clean.length) throw new Error('Add at least one question with a question text and answer');
      setLoading(btn, true, 'Creating…');
      const r = await adminApi('test-create-manual', {
        courseId: $('#m-course', m.el).value,
        title: $('#m-title', m.el).value.trim(),
        durationMinutes: Number($('#m-dur', m.el).value) || 30,
        difficulty: $('#m-diff', m.el).value,
        assignedTo: $('#m-who', m.el).value,
        studentIds: $$('#m-students input:checked', m.el).map((i) => i.value),
        availableUntil: $('#m-until', m.el).value ? new Date($('#m-until', m.el).value).toISOString() : null,
        questions: clean
      });
      toast(r.message, 'success');
      m.close();
      if (state.currentView === 'tests') viewTests($('#view'));
    } catch (err) { toast(err.message, 'error'); }
    finally { setLoading(btn, false); }
  };
}

// ==========================================================================
// RESULTS
// ==========================================================================
async function viewResults(root) {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const [courses, r] = await Promise.all([loadCourses(), adminApi('attempts-list', {})]);
  let items = r.items || [];
  clear(root);
  root.innerHTML = `
    <div class="page-head">
      <div><h2>Student Results</h2><div class="sub">Every submitted attempt with AI evaluation</div></div>
      <div class="row">
        <select id="res-course" style="min-width:200px"><option value="">All courses</option>
          ${courses.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}</select>
        <button class="btn btn-outline" id="res-export">${icon('download', 15)} Export CSV</button>
      </div>
    </div>
    <div class="card tight" id="res-table"></div>`;

  const renderTable = () => {
    const cid = $('#res-course', root).value;
    const cname = cid ? courses.find((c) => c.id === cid)?.name : null;
    const filtered = cname ? items.filter((a) => a.courseName === cname) : items;
    const host = $('#res-table', root);
    host.innerHTML = filtered.length ? `<div class="table-wrap"><table class="data">
      <thead><tr><th>Student</th><th>Test</th><th>Course</th><th>Status</th><th>Submitted</th><th>Score</th><th></th></tr></thead>
      <tbody>${filtered.map((a) => `
        <tr>
          <td><b>${escapeHtml(a.studentName)}</b><div class="muted small mono">${escapeHtml(a.studentId)}</div></td>
          <td>${escapeHtml(a.testTitle)}<div class="muted small">${escapeHtml(a.mode)}</div></td>
          <td class="small">${escapeHtml(a.courseName)}</td>
          <td>${statusBadge(a.status)}${a.autoSubmitted ? ' <span class="badge amber">auto</span>' : ''}</td>
          <td class="small">${fmtDate(a.submittedAt, { time: true })}</td>
          <td class="bold">${a.percent === null ? '—' : `${a.obtained}/${a.total} (${pct(a.percent)})`}</td>
          <td><button class="btn btn-ghost btn-sm" data-detail="${a.attemptId}">${icon('eye', 15)} Detail</button></td>
        </tr>`).join('')}</tbody></table></div>`
      : emptyState('No attempts yet', 'Results appear as students submit tests.');
    host.querySelectorAll('[data-detail]').forEach((b) => (b.onclick = () => attemptDetailModal(b.dataset.detail)));
  };
  $('#res-course', root).onchange = renderTable;
  $('#res-export', root).onclick = async (e) => {
    setLoading(e.currentTarget, true, 'Exporting…');
    try { csvDownload(await adminApi('export-results-csv', { courseId: $('#res-course', root).value || undefined })); }
    catch (err) { toast(err.message, 'error'); }
    finally { setLoading(e.currentTarget, false); }
  };
  renderTable();
}

// ==========================================================================
// ANALYTICS
// ==========================================================================
async function viewAnalytics(root) {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const [ov, studentsR] = await Promise.all([adminApi('analytics-overview', {}), adminApi('students-list', {})]);
  const students = studentsR.items || [];
  clear(root);
  root.innerHTML = `
    <div class="page-head">
      <div><h2>Performance Analytics</h2><div class="sub">Institute-wide overview and per-student deep dives</div></div>
      <select id="an-stu" style="min-width:250px"><option value="">— Select a student for deep dive —</option>
        ${students.map((s) => `<option value="${s.studentId}" ${state.currentStudentForAnalytics === s.studentId ? 'selected' : ''}>${escapeHtml(s.studentId)} — ${escapeHtml(s.fullName)}</option>`).join('')}</select>
    </div>
    <div id="an-overview">
      <div class="grid grid-4 mb-2">
        <div class="stat"><div class="ic">${icon('target')}</div><div><div class="val">${ov.overall.averagePercent}%</div><div class="lbl">Overall average score</div></div></div>
        <div class="stat info"><div class="ic">${icon('clipboard')}</div><div><div class="val">${ov.overall.totalResults}</div><div class="lbl">Evaluated attempts</div></div></div>
        <div class="stat good"><div class="ic">${icon('trophy')}</div><div><div class="val">${ov.topStudents[0] ? pct(ov.topStudents[0].avgScore) : '—'}</div><div class="lbl">Top average</div></div></div>
        <div class="stat warn"><div class="ic">${icon('alert')}</div><div><div class="val">${ov.weakTopics.length}</div><div class="lbl">Weak topics flagged</div></div></div>
      </div>
      <div class="grid grid-2 mb-2">
        <div class="card chart-card"><h4>Score distribution</h4>
          ${barChart(Object.keys(ov.scoreBuckets), Object.values(ov.scoreBuckets), { color: 'var(--primary)' })}
          <div class="muted small">Percent ranges of all evaluated attempts</div></div>
        <div class="card chart-card"><h4>Attempts — last 14 days</h4>
          ${lineChart(ov.attemptsTrend.map((d) => ({ label: d.day, v: d.count })))}
          <div class="muted small">Submitted tests per day</div></div>
      </div>
      <div class="grid grid-2">
        <div class="card"><div class="card-title">Course performance</div><div class="card-sub">Average score and reading progress per course</div>
          <div class="table-wrap"><table class="data"><thead><tr><th>Course</th><th>Students</th><th>Avg score</th><th>Reading</th></tr></thead>
          <tbody>${ov.courseStats.map((c) => `<tr><td>${escapeHtml(c.icon)} ${escapeHtml(c.name)}</td><td>${c.students}</td>
            <td>${c.avgScore === null ? '—' : pct(c.avgScore)}</td>
            <td><div class="progress" style="height:6px"><i style="width:${Math.round(c.avgProgress)}%"></i></div><span class="muted small">${pct(c.avgProgress)}</span></td></tr>`).join('')}</tbody></table></div>
        </div>
        <div class="card"><div class="card-title">Top students</div><div class="card-sub">By average test score</div>
          ${hbars(ov.topStudents.map((s) => ({ label: s.name, value: s.avgScore, display: `${pct(s.avgScore)} · ${s.tests} tests` })))}
          <div class="card-title mt-3">Weak topics (institute-wide)</div>
          ${ov.weakTopics.length ? hbars(ov.weakTopics.map((t) => ({ label: t.topic, value: t.percent, color: 'var(--danger)' }))) : '<div class="muted small">Not enough data yet.</div>'}
        </div>
      </div>
    </div>
    <div id="an-student" class="hidden"></div>`;

  $('#an-stu', root).onchange = async (e) => {
    const sid = e.target.value;
    state.currentStudentForAnalytics = sid;
    const ovBox = $('#an-overview', root);
    const stBox = $('#an-student', root);
    if (!sid) { ovBox.classList.remove('hidden'); stBox.classList.add('hidden'); return; }
    ovBox.classList.add('hidden'); stBox.classList.remove('hidden');
    stBox.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
    try {
      const d = await adminApi('analytics-student', { studentId: sid });
      const strong = new Set(d.strongTopics), weak = new Set(d.weakTopics);
      stBox.innerHTML = `
        <div class="row-between mb-2">
          <div><h3>${escapeHtml(sid)}</h3><div class="muted small">Individual performance report</div></div>
          <button class="btn btn-outline btn-sm" id="an-back">← Institute overview</button>
        </div>
        <div class="grid grid-4 mb-2">
          <div class="stat"><div class="ic">${icon('clipboard')}</div><div><div class="val">${d.summary.testsAttempted}</div><div class="lbl">Tests attempted</div></div></div>
          <div class="stat good"><div class="ic">${icon('target')}</div><div><div class="val">${d.summary.avgScore === null ? '—' : pct(d.summary.avgScore)}</div><div class="lbl">Average score</div></div></div>
          <div class="stat info"><div class="ic">${icon('trophy')}</div><div><div class="val">${d.summary.highest === null ? '—' : pct(d.summary.highest)}</div><div class="lbl">Highest</div></div></div>
          <div class="stat warn"><div class="ic">${icon('chart')}</div><div><div class="val">${pct(d.summary.readingAverage)}</div><div class="lbl">Reading progress</div></div></div>
        </div>
        <div class="grid grid-2 mb-2">
          <div class="card"><div class="card-title">Course completion</div>
            ${d.performance.length ? d.performance.map((p) => `<div style="margin:9px 0">
              <div class="row-between small"><span>${escapeHtml(p.icon)} ${escapeHtml(p.courseName)}</span><b>${p.pdfsCompleted}/${p.pdfsTotal} PDFs · ${pct(p.percent)}</b></div>
              <div class="progress"><i style="width:${Number(p.percent)}%"></i></div></div>`).join('')
              : '<div class="muted small">No courses yet.</div>'}
            <div class="card-title mt-3">Test history</div>
            ${d.history.length ? d.history.slice(0, 8).map((h) => `<div class="tl-item"><div class="ic">${icon('clipboard', 14)}</div>
              <div class="grow"><b>${escapeHtml(h.title)}</b><div class="when">${escapeHtml(h.courseName)} · ${fmtDate(h.date)}</div></div>
              <b>${h.percent === null ? (h.inProgress ? 'in progress' : '—') : pct(h.percent)}</b></div>`).join('')
              : '<div class="muted small">No tests yet.</div>'}
          </div>
          <div class="card"><div class="card-title">Topic mastery</div><div class="card-sub">Across all evaluated attempts</div>
            ${d.topics.length ? hbars(d.topics.slice(0, 12).map((t) => ({
              label: t.topic, value: t.percent,
              color: t.percent < 50 ? 'var(--danger)' : t.percent >= 75 ? 'var(--success)' : 'var(--warning)',
              display: `${t.obtained}/${t.total}`
            }))) : '<div class="muted small">No evaluated attempts yet.</div>'}
            <div class="mt-2">
              <div class="small bold mb-1">Strong topics</div>${[...strong].length ? [...strong].map((t) => `<span class="chip good">${escapeHtml(t)}</span>`).join('') : '<span class="muted small">—</span>'}
              <div class="small bold mb-1 mt-2">Weak topics</div>${[...weak].length ? [...weak].map((t) => `<span class="chip bad">${escapeHtml(t)}</span>`).join('') : '<span class="muted small">—</span>'}
            </div>
          </div>
        </div>
        <div class="card"><div class="card-title">Reading activity</div>
          ${d.progress.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>PDF</th><th>Course</th><th>Status</th><th>Progress</th><th>Last page</th><th>Last opened</th></tr></thead>
          <tbody>${d.progress.slice(0, 15).map((p) => `<tr><td>${escapeHtml(p.title)}</td><td class="small">${escapeHtml(p.courseName)}</td>
            <td>${statusBadge(p.status)}</td><td>${pct(p.percent)}</td><td>${p.lastPage}</td><td class="small">${fmtDate(p.accessedAt, { time: true })}</td></tr>`).join('')}</tbody></table></div>`
            : '<div class="muted small">Nothing read yet.</div>'}
        </div>`;
      $('#an-back', stBox).onclick = () => { $('#an-stu', root).value = ''; $('#an-stu', root).dispatchEvent(new Event('change')); };
    } catch (e) { stBox.innerHTML = `<div class="card">${emptyState('Could not load analytics', e.message)}</div>`; }
  };
  if (state.currentStudentForAnalytics) $('#an-stu', root).dispatchEvent(new Event('change'));
}

// ==========================================================================
// DOWNLOAD CENTRE
// ==========================================================================
async function viewDownloads(root) {
  await loadCourses();
  clear(root);
  root.innerHTML = `
    <div class="page-head"><div><h2>Download Centre</h2>
      <div class="sub">Admin-only exports · permission checks happen on the server · sensitive PDF downloads ask for your password</div></div></div>
    <div class="grid grid-3">
      <div class="card">
        <div class="ic" style="color:var(--primary);margin-bottom:8px">${icon('users', 22)}</div>
        <div class="card-title">Student records</div>
        <div class="card-sub">All approved students with courses, tests and progress as CSV.</div>
        <button class="btn btn-primary" id="dl-stu">${icon('download', 15)} Export students CSV</button>
      </div>
      <div class="card">
        <div class="ic" style="color:var(--success);margin-bottom:8px">${icon('trophy', 22)}</div>
        <div class="card-title">Results report</div>
        <div class="card-sub">Every attempt with scores — optionally filtered to one course.</div>
        <div class="row mb-2"><select id="dl-res-course"><option value="">All courses</option>
          ${state.courses.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}</select></div>
        <button class="btn btn-primary" id="dl-res">${icon('download', 15)} Export results CSV</button>
      </div>
      <div class="card">
        <div class="ic" style="color:var(--warning);margin-bottom:8px">${icon('file', 22)}</div>
        <div class="card-title">Course PDFs (bulk)</div>
        <div class="card-sub">Download every original PDF of a course as individual signed files.</div>
        <div class="row mb-2"><select id="dl-pdf-course">${state.courses.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')}</select></div>
        <button class="btn btn-primary" id="dl-pdfs">${icon('download', 15)} Download all PDFs</button>
      </div>
      <div class="card">
        <div class="ic" style="color:var(--info);margin-bottom:8px">${icon('clipboard', 22)}</div>
        <div class="card-title">Question papers</div>
        <div class="card-sub">Printable HTML papers (open in browser → Print → Save as PDF).</div>
        <div class="row"><select id="dl-paper-test" class="grow"><option value="">Select a test…</option></select>
        <button class="btn btn-outline btn-sm" id="dl-paper">${icon('download', 14)}</button></div>
      </div>
      <div class="card">
        <div class="ic" style="color:var(--danger);margin-bottom:8px">${icon('shield', 22)}</div>
        <div class="card-title">Answer keys</div>
        <div class="card-sub">Keys with model answers and explanations.</div>
        <div class="row"><select id="dl-key-test" class="grow"><option value="">Select a test…</option></select>
        <button class="btn btn-outline btn-sm" id="dl-key">${icon('download', 14)}</button></div>
      </div>
      <div class="card">
        <div class="ic" style="color:var(--muted);margin-bottom:8px">${icon('info', 22)}</div>
        <div class="card-title">Student-facing downloads</div>
        <div class="card-sub">Students can never download original PDFs from the portal — viewing is limited to short-lived, server-issued links. Reports students may keep (their own results) are shown inside their portal.</div>
        <span class="badge green"><span class="dot"></span>Restricted by design</span>
      </div>
    </div>`;

  $('#dl-stu', root).onclick = async (e) => { setLoading(e.currentTarget, true); try { csvDownload(await adminApi('export-students-csv', {})); } catch (err) { toast(err.message, 'error'); } finally { setLoading(e.currentTarget, false); } };
  $('#dl-res', root).onclick = async (e) => { setLoading(e.currentTarget, true); try { csvDownload(await adminApi('export-results-csv', { courseId: $('#dl-res-course', root).value || undefined })); } catch (err) { toast(err.message, 'error'); } finally { setLoading(e.currentTarget, false); } };
  $('#dl-pdfs', root).onclick = async (e) => {
    const courseId = $('#dl-pdf-course', root).value;
    setLoading(e.currentTarget, true, 'Preparing signed links…');
    try {
      const list = await adminApi('pdfs-list', { courseId });
      const ids = list.items.map((p) => p.id);
      if (!ids.length) throw new Error('No PDFs in this course');
      let pw = null, res;
      try { res = await adminApi('pdf-sign', { pdfIds: ids }); }
      catch (err) {
        if (!/password/i.test(err.message || '')) throw err;
        pw = await askAdminPassword({ title: 'Confirm download', message: `Re-enter your admin password to download ${ids.length} PDF file(s).` });
        if (pw === null) return;
        res = await adminApi('pdf-sign', { pdfIds: ids, password: pw });
      }
      for (const item of res.items) {
        downloadUrl(item.url, `${item.title}.pdf`);
        await new Promise((r) => setTimeout(r, 700)); // stagger downloads
      }
      toast(`Downloading ${res.items.length} PDF(s)`, 'success');
    } catch (err) { toast(err.message, 'error'); }
    finally { setLoading(e.currentTarget, false); }
  };
  const tests = await adminApi('tests-list', {});
  const opts = (tests.items || []).map((t) => `<option value="${t.id}">${escapeHtml(t.title)}</option>`).join('');
  $('#dl-paper-test', root).innerHTML = `<option value="">Select a test…</option>${opts}`;
  $('#dl-key-test', root).innerHTML = `<option value="">Select a test…</option>${opts}`;
  const dlTest = async (which, selectId) => {
    const id = $(selectId, root).value;
    if (!id) return toast('Select a test first', 'warn');
    try {
      const r = await adminApi(which === 'paper' ? 'test-paper' : 'test-key', { testId: id });
      downloadText(r.filename, r.html, 'text/html');
      toast(`Downloaded ${r.filename}`, 'success');
    } catch (e) { toast(e.message, 'error'); }
  };
  $('#dl-paper', root).onclick = () => dlTest('paper', '#dl-paper-test');
  $('#dl-key', root).onclick = () => dlTest('key', '#dl-key-test');
}

// ==========================================================================
// SETTINGS
// ==========================================================================
async function viewSettings(root) {
  root.innerHTML = `<div class="card"><div class="empty"><span class="spinner"></span></div></div>`;
  const s = await adminApi('settings-get');
  clear(root);
  const g = s.settings || {};
  root.innerHTML = `
    <div class="page-head"><div><h2>Settings</h2><div class="sub">Security, administrators and platform preferences</div></div></div>
    <div class="grid grid-2">
      <div class="card">
        <div class="card-title">General</div><div class="card-sub">Portal-wide preferences</div>
        <label class="field"><span>Site name</span><input type="text" id="s-name" value="${escapeHtml(g.siteName || 'EduPortal')}"></label>
        <label class="field"><span>AI assistant — daily limit per student</span><input type="number" id="s-limit" min="0" max="500" value="${g.assistantDailyLimit ?? 50}"></label>
        <label class="check"><input type="checkbox" id="s-dlpw" ${g.requireDownloadPassword !== false ? 'checked' : ''}>
          <span>Require admin password confirmation for PDF downloads</span></label>
        <button class="btn btn-primary" id="s-save">Save settings</button>
      </div>
      <div class="card">
        <div class="card-title">Your password</div><div class="card-sub">Administrator sign-in credentials</div>
        <p class="muted small">Passwords are stored only as scrypt hashes. Last changed: <b>${state.admin && s.admins.find((a) => a.admin_user_id === state.admin.admin_user_id)?.password_changed_at ? fmtDate(s.admins.find((a) => a.admin_user_id === state.admin.admin_user_id).password_changed_at) : 'never (bootstrap)'}</b></p>
        <button class="btn btn-outline" id="s-chpw">${icon('shield', 15)} Change admin password</button>
        <div class="card-title mt-3">AI status</div>
        ${s.aiConfigured ? '<span class="badge green"><span class="dot"></span>OpenAI configured</span>' : '<span class="badge green"><span class="dot"></span>Offline AI engine</span>'}
        <p class="muted small mt-1">Runs on the built-in <b>offline engine</b> by default — no API key needed. Adding <code>OPENAI_API_KEY</code> upgrades analysis, assistant and question quality to OpenAI (auto-fallback on any error).</p>
      </div>
      <div class="card" style="grid-column:1/-1">
        <div class="row-between mb-1">
          <div><div class="card-title">Administrators</div><div class="card-sub">Accounts that can sign in to this console</div></div>
          ${state.admin?.role === 'superadmin' ? '<button class="btn btn-primary btn-sm" id="s-addadmin">' + icon('plus', 14) + ' Add administrator</button>' : ''}
        </div>
        <div class="table-wrap"><table class="data">
          <thead><tr><th>Admin ID</th><th>Name</th><th>Role</th><th>Status</th><th>Last login</th><th></th></tr></thead>
          <tbody>${s.admins.map((a) => `<tr>
            <td class="mono bold">${escapeHtml(a.admin_user_id)}</td>
            <td>${escapeHtml(a.display_name)}</td>
            <td>${a.role === 'superadmin' ? '<span class="badge indigo">superadmin</span>' : '<span class="badge gray">admin</span>'}</td>
            <td>${a.is_active ? statusBadge('ACTIVE') : statusBadge('INACTIVE')}</td>
            <td class="small">${fmtDate(a.last_login_at, { time: true })}</td>
            <td>${a.admin_user_id !== state.admin.admin_user_id ? `<button class="btn btn-ghost btn-sm" data-toggle="${a.id}">${a.is_active ? 'Disable' : 'Enable'}</button>` : '<span class="badge indigo">you</span>'}</td>
          </tr>`).join('')}</tbody></table></div>
      </div>
      <div class="card" style="grid-column:1/-1">
        <div class="card-title">Server environment variables</div>
        <div class="card-sub">Configured on Netlify → Site settings → Environment variables (never exposed to the browser)</div>
        <div class="code-block">SUPABASE_URL                 = https://YOUR-PROJECT.supabase.co
SUPABASE_ANON_KEY            = (browser-safe, RLS protected)
SUPABASE_SERVICE_ROLE_KEY    = backend only — powers all admin/student APIs
OPENAI_API_KEY               = sk-...  (AI features)
OPENAI_MODEL                 = gpt-4o-mini (optional)
ADMIN_BOOTSTRAP_USER_ID      = first admin id (used once, then disable)
ADMIN_BOOTSTRAP_PASSWORD     = first admin password (change immediately)
ADMIN_SESSION_SECRET         = openssl rand -hex 32
AUTH_EMAIL_DOMAIN            = eduportal.local</div>
      </div>
    </div>`;

  $('#s-save', root).onclick = async (e) => {
    setLoading(e.currentTarget, true, 'Saving…');
    try {
      await adminApi('settings-update', {
        siteName: $('#s-name', root).value.trim(),
        assistantDailyLimit: Number($('#s-limit', root).value),
        requireDownloadPassword: $('#s-dlpw', root).checked
      });
      toast('Settings saved', 'success');
    } catch (err) { toast(err.message, 'error'); }
    finally { setLoading(e.currentTarget, false); }
  };
  $('#s-chpw', root).onclick = () => changePasswordModal(false);
  const addBtn = $('#s-addadmin', root);
  if (addBtn) addBtn.onclick = async () => {
    const m = openModal({
      title: 'Add administrator',
      body: `<label class="field"><span>Admin User ID *</span><input type="text" id="na-id" placeholder="ADMIN002" style="text-transform:uppercase"></label>
             <label class="field"><span>Display name</span><input type="text" id="na-name" placeholder="Coordinator"></label>
             <label class="field"><span>Password * (min 10 chars, letter + digit)</span><input type="password" id="na-pw"></label>`,
      foot: `<button class="btn btn-outline" data-cancel>Cancel</button><button class="btn btn-primary" data-ok>Create</button>`
    });
    m.el.querySelector('[data-cancel]').onclick = m.close;
    m.el.querySelector('[data-ok]').onclick = async (e) => {
      setLoading(e.currentTarget, true);
      try {
        const r = await adminApi('admin-add', {
          adminUserId: m.el.querySelector('#na-id').value,
          displayName: m.el.querySelector('#na-name').value,
          password: m.el.querySelector('#na-pw').value
        });
        toast(r.message, 'success'); m.close(); viewSettings(root);
      } catch (err) { toast(err.message, 'error'); setLoading(e.currentTarget, false); }
    };
  };
  $$('[data-toggle]', root).forEach((b) => (b.onclick = async () => {
    try { await adminApi('admin-toggle', { adminId: b.dataset.toggle }); toast('Updated', 'success'); viewSettings(root); }
    catch (e) { toast(e.message, 'error'); }
  }));
}

// ---- change password modal (also forced after bootstrap login) ----
export function changePasswordModal(forced = false) {
  const m = openModal({
    title: forced ? 'Set your administrator password' : 'Change password',
    body: `<div class="hint">${forced ? 'You are signing in with the bootstrap password. Choose a new one before continuing.' : 'Choose a strong password (min 10 characters, letter + digit).'}</div>
      <label class="field"><span>Current password</span><input type="password" id="cp-cur" autocomplete="current-password"></label>
      <label class="field"><span>New password</span><input type="password" id="cp-new" autocomplete="new-password"></label>
      <label class="field"><span>Confirm new password</span><input type="password" id="cp-cfm" autocomplete="new-password"></label>`,
    foot: `${forced ? '' : '<button class="btn btn-outline" data-cancel>Cancel</button>'}
           <button class="btn btn-primary" data-ok>Update password</button>`,
    onClose: () => { if (forced) toast('You can change it later from Settings, but do it now for security.', 'warn', 6000); }
  });
  if (!forced) m.el.querySelector('[data-cancel]').onclick = m.close;
  m.el.querySelector('[data-ok]').onclick = async (e) => {
    const nw = m.el.querySelector('#cp-new').value;
    if (nw !== m.el.querySelector('#cp-cfm').value) return toast('New passwords do not match', 'error');
    setLoading(e.currentTarget, true, 'Updating…');
    try {
      const r = await api('/api/auth-admin', {
        action: 'changePassword',
        currentPassword: m.el.querySelector('#cp-cur').value,
        newPassword: nw
      });
      toast(r.message, 'success');
      m.close();
    } catch (err) { toast(err.message, 'error'); setLoading(e.currentTarget, false); }
  };
}

// ==========================================================================
export const extraViews = {
  students: viewStudents,
  requests: viewRequests,
  assignments: viewAssignments,
  ai: viewAi,
  tests: viewTests,
  results: viewResults,
  analytics: viewAnalytics,
  downloads: viewDownloads,
  settings: viewSettings
};
