// Admin API route table — part 1: dashboard, courses, PDFs, students,
// registration approvals, course assignments, settings, download centre.
import {
  HttpError, normaliseName, dobToPassword, validDob, logActivity,
  requireFields, isUuid, toCsv, strongPassword, first
} from './util.js';
import { serviceClient } from './supabase.js';
import { requireAdmin, hashPassword, verifyPassword } from './session.js';
import { aiConfigured } from './ai.js';

const BUCKET = 'course-pdfs';
const PDF_RE = /\.pdf$/i;

async function getSetting(sb, key, fallback) {
  const { data } = await sb.from('settings').select('value').eq('key', key).maybeSingle();
  return data?.value ?? fallback;
}

async function needDownloadPassword(sb) {
  const s = await getSetting(sb, 'general', {});
  return s.requireDownloadPassword !== false;
}

async function confirmAdminPassword(sb, admin, password) {
  if (!password) throw new HttpError(400, 'Admin password confirmation is required.');
  const { data } = await sb.from('admin_accounts').select('password_hash').eq('id', admin.id).single();
  if (!data || !verifyPassword(password, data.password_hash)) {
    await logActivity(sb, 'admin', admin.admin_user_id, 'download.password_failed', {});
    throw new HttpError(401, 'Incorrect admin password.');
  }
}

export const adminCoreRoutes = {
  // ------------------------------------------------------------------ dashboard
  async dashboard(body, req) {
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);

    const [
      students, activeStudents, pending, rejected, approved, courses, activeCourses,
      pdfs, docs, tests, attempts, avgRows, activities, recentRequests, perf, attemptRows
    ] = await Promise.all([
      sb.from('student_accounts').select('student_id', { count: 'exact', head: true }),
      sb.from('student_accounts').select('student_id', { count: 'exact', head: true }).eq('status', 'ACTIVE'),
      sb.from('registration_requests').select('id', { count: 'exact', head: true }).eq('status', 'PENDING'),
      sb.from('registration_requests').select('id', { count: 'exact', head: true }).eq('status', 'REJECTED'),
      sb.from('registration_requests').select('id', { count: 'exact', head: true }).eq('status', 'APPROVED'),
      sb.from('courses').select('id', { count: 'exact', head: true }),
      sb.from('courses').select('id', { count: 'exact', head: true }).eq('status', 'ACTIVE'),
      sb.from('pdf_documents').select('id', { count: 'exact', head: true }),
      sb.from('pdf_documents').select('id', { count: 'exact', head: true }).eq('status', 'ACTIVE'),
      sb.from('tests').select('id', { count: 'exact', head: true }),
      sb.from('test_attempts').select('id', { count: 'exact', head: true }).in('status', ['SUBMITTED', 'EVALUATING', 'EVALUATED']),
      sb.from('performance_records').select('avg_score').gt('tests_attempted', 0),
      sb.from('activity_logs').select('*').order('created_at', { ascending: false }).limit(12),
      sb.from('registration_requests').select('*').eq('status', 'PENDING').order('created_at', { ascending: false }).limit(6),
      sb.from('performance_records').select('percent, avg_score, tests_attempted'),
      sb.from('test_attempts').select('created_at, submitted_at, status').limit(2000)
    ]);

    // 14-day submission trend
    const attemptsTrend = [];
    const dayIdx = new Map();
    for (let i = 13; i >= 0; i--) {
      const dte = new Date(Date.now() - i * 86400000);
      const key = dte.toISOString().slice(5, 10);
      dayIdx.set(key, attemptsTrend.length);
      attemptsTrend.push({ day: key, count: 0 });
    }
    for (const a of attemptRows.data || []) {
      const when = a.submitted_at || a.created_at;
      if (!when || a.status === 'IN_PROGRESS') continue;
      const idx = dayIdx.get(String(when).slice(5, 10));
      if (idx !== undefined) attemptsTrend[idx].count++;
    }

    const scores = (perf.data || []).map((p) => Number(p.avg_score)).filter((n) => Number.isFinite(n));
    const avgPerformance = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) / 100 : 0;

    return {
      ok: true,
      admin,
      stats: {
        studentsTotal: students.count || 0,
        studentsActive: activeStudents.count || 0,
        requestsPending: pending.count || 0,
        requestsRejected: rejected.count || 0,
        requestsApproved: approved.count || 0,
        coursesTotal: courses.count || 0,
        coursesActive: activeCourses.count || 0,
        pdfsTotal: pdfs.count || 0,
        documentsTotal: docs.count || 0,
        testsTotal: tests.count || 0,
        attemptsTotal: attempts.count || 0,
        averagePerformance: avgPerformance
      },
      activities: activities.data || [],
      pendingRequests: recentRequests.data || [],
      attemptsTrend,
      aiConfigured: aiConfigured()
    };
  },

  async 'activity-log'(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const limit = Math.min(200, Number(body.limit) || 50);
    const { data, error } = await sb.from('activity_logs').select('*')
      .order('created_at', { ascending: false }).limit(limit);
    if (error) throw new HttpError(500, 'Could not load activity log');
    return { ok: true, items: data };
  },

  // ------------------------------------------------------------------ courses
  async 'courses-list'(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const [courses, pdfs, assigns] = await Promise.all([
      sb.from('courses').select('*').order('created_at', { ascending: false }),
      sb.from('pdf_documents').select('course_id').eq('status', 'ACTIVE'),
      sb.from('course_assignments').select('course_id')
    ]);
    const pdfCount = {}, stuCount = {};
    for (const p of pdfs.data || []) pdfCount[p.course_id] = (pdfCount[p.course_id] || 0) + 1;
    for (const a of assigns.data || []) stuCount[a.course_id] = (stuCount[a.course_id] || 0) + 1;
    return {
      ok: true,
      items: (courses.data || []).map((c) => ({ ...c, pdfCount: pdfCount[c.id] || 0, studentCount: stuCount[c.id] || 0 }))
    };
  },

  async 'course-create'(body, req) {
    requireFields(body, ['name']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const name = normaliseName(body.name) === body.name.trim() ? String(body.name).trim() : String(body.name).trim();
    if (name.length < 2) throw new HttpError(400, 'Course name is too short');
    const { data, error } = await sb.from('courses').insert({
      name: name.slice(0, 120),
      description: String(body.description || '').slice(0, 2000),
      icon: String(body.icon || '📘').slice(0, 8),
      created_by: admin.id
    }).select('*').single();
    if (error) throw new HttpError(500, `Could not create course: ${error.message}`);
    await logActivity(sb, 'admin', admin.admin_user_id, 'course.created', { courseId: data.id, name: data.name });
    return { ok: true, course: data };
  },

  async 'course-update'(body, req) {
    requireFields(body, ['courseId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const patch = {};
    if (body.name !== undefined) {
      const n = String(body.name).trim();
      if (n.length < 2) throw new HttpError(400, 'Course name is too short');
      patch.name = n.slice(0, 120);
    }
    if (body.description !== undefined) patch.description = String(body.description).slice(0, 2000);
    if (body.icon !== undefined) patch.icon = String(body.icon || '📘').slice(0, 8);
    if (body.status !== undefined) {
      if (!['ACTIVE', 'INACTIVE'].includes(body.status)) throw new HttpError(400, 'Invalid status');
      patch.status = body.status;
    }
    const { data, error } = await sb.from('courses').update(patch).eq('id', body.courseId).select('*').single();
    if (error || !data) throw new HttpError(404, 'Course not found');
    await logActivity(sb, 'admin', admin.admin_user_id, 'course.updated', { courseId: body.courseId, fields: Object.keys(patch) });
    return { ok: true, course: data };
  },

  async 'course-delete'(body, req) {
    requireFields(body, ['courseId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const { data: course } = await sb.from('courses').select('name').eq('id', body.courseId).maybeSingle();
    if (!course) throw new HttpError(404, 'Course not found');
    const { data: files } = await sb.from('pdf_documents').select('storage_path').eq('course_id', body.courseId);
    const { error } = await sb.from('courses').delete().eq('id', body.courseId);
    if (error) throw new HttpError(500, `Could not delete course: ${error.message}`);
    // best-effort cleanup of stored files
    const paths = (files || []).map((f) => f.storage_path);
    if (paths.length) await sb.storage.from(BUCKET).remove(paths).catch(() => {});
    await logActivity(sb, 'admin', admin.admin_user_id, 'course.deleted', { courseId: body.courseId, name: course.name });
    return { ok: true, message: `Course "${course.name}" deleted.` };
  },

  // ------------------------------------------------------------------ PDFs
  /**
   * Step 1 of upload: create a short-lived SIGNED UPLOAD URL so large PDFs
   * never pass through the function payload limit.
   * body: { courseId, filename, replaceOf? }
   */
  async 'pdf-create-upload'(body, req) {
    requireFields(body, ['courseId', 'filename']);
    const sb = serviceClient();
    await requireAdmin(req, sb);
    if (!isUuid(body.courseId)) throw new HttpError(400, 'Invalid course id');
    if (!PDF_RE.test(String(body.filename))) throw new HttpError(400, 'Only .pdf files can be uploaded');

    let storagePath;
    if (body.replaceOf) {
      const { data: existing } = await sb.from('pdf_documents').select('storage_path, course_id').eq('id', body.replaceOf).maybeSingle();
      if (!existing) throw new HttpError(404, 'PDF not found');
      storagePath = existing.storage_path; // overwrite the same object
    } else {
      storagePath = `${body.courseId}/${crypto.randomUUID()}.pdf`;
    }
    const { data, error } = await sb.storage.from(BUCKET).createSignedUploadUrl(storagePath);
    if (error) throw new HttpError(500, `Could not create upload URL: ${error.message}`);
    return { ok: true, storagePath: data.path, token: data.token, signedUrl: data.signedUrl };
  },

  /**
   * Step 2: register the uploaded file as a course PDF (or finish a replace).
   * body: { courseId, title, storagePath, fileSize?, replaceOf? }
   */
  async 'pdf-create'(body, req) {
    requireFields(body, ['courseId', 'title', 'storagePath']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    if (!isUuid(body.courseId)) throw new HttpError(400, 'Invalid course id');
    if (!String(body.storagePath).startsWith(`${body.courseId}/`)) throw new HttpError(400, 'Invalid storage path');
    const title = String(body.title).trim().slice(0, 200);
    if (!title) throw new HttpError(400, 'Title is required');

    if (body.replaceOf) {
      const { data: pdf, error } = await sb.from('pdf_documents').update({
        storage_path: body.storagePath,
        file_size: Number(body.fileSize) || null,
        page_count: null,
        updated_at: new Date().toISOString()
      }).eq('id', body.replaceOf).eq('course_id', body.courseId).select('*').single();
      if (error || !pdf) throw new HttpError(404, 'PDF not found');
      // reset AI artefacts — pipeline will re-run
      await sb.from('pdf_chunks').delete().eq('pdf_id', pdf.id);
      await sb.from('pdf_text').delete().eq('pdf_id', pdf.id);
      await sb.from('topics').delete().eq('pdf_id', pdf.id);
      await sb.from('ai_notes').delete().eq('pdf_id', pdf.id);
      await sb.from('pdf_processing').delete().eq('pdf_id', pdf.id);
      await sb.from('pdf_processing').insert({ pdf_id: pdf.id, status: 'PENDING' });
      await logActivity(sb, 'admin', admin.admin_user_id, 'pdf.replaced', { pdfId: pdf.id, title });
      return { ok: true, pdf, replaced: true };
    }

    const { data: maxRow } = await sb.from('pdf_documents').select('sort_order')
      .eq('course_id', body.courseId).order('sort_order', { ascending: false }).limit(1).maybeSingle();
    const sortOrder = (maxRow?.sort_order ?? -1) + 1;

    const { data: pdf, error } = await sb.from('pdf_documents').insert({
      course_id: body.courseId,
      title,
      storage_path: body.storagePath,
      file_size: Number(body.fileSize) || null,
      sort_order: sortOrder,
      uploaded_by: admin.id
    }).select('*').single();
    if (error) {
      if (String(error.message).includes('duplicate')) throw new HttpError(409, 'This file is already registered.');
      throw new HttpError(500, `Could not save PDF: ${error.message}`);
    }
    await sb.from('pdf_processing').insert({ pdf_id: pdf.id, status: 'PENDING' });
    await logActivity(sb, 'admin', admin.admin_user_id, 'pdf.uploaded', { pdfId: pdf.id, courseId: body.courseId, title });
    return { ok: true, pdf };
  },

  async 'pdfs-list'(body, req) {
    requireFields(body, ['courseId']);
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const { data, error } = await sb
      .from('pdf_documents')
      .select('*, pdf_processing(status, error, pages_total, pages_extracted, chunks_total, chunks_done, completed_at)')
      .eq('course_id', body.courseId)
      .order('sort_order', { ascending: true });
    if (error) throw new HttpError(500, 'Could not load PDFs');
    return {
      ok: true,
      items: (data || []).map((r) => ({ ...r, processing: Array.isArray(r.pdf_processing) ? r.pdf_processing[0] || null : r.pdf_processing })),
      aiConfigured: aiConfigured()
    };
  },

  async 'pdf-update'(body, req) {
    // title/status edits operate on pdfId; reorder operates on {courseId, order}
    const hasOrder = Array.isArray(body.order);
    if (body.title === undefined && body.status === undefined && !hasOrder) {
      requireFields(body, ['pdfId']);
    }
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    if (body.title !== undefined) {
      requireFields(body, ['pdfId']);
      const t = String(body.title).trim().slice(0, 200);
      if (!t) throw new HttpError(400, 'Title cannot be empty');
      const { error } = await sb.from('pdf_documents').update({ title: t }).eq('id', body.pdfId);
      if (error) throw new HttpError(500, 'Rename failed');
      await logActivity(sb, 'admin', admin.admin_user_id, 'pdf.renamed', { pdfId: body.pdfId, title: t });
    }
    if (Array.isArray(body.order)) {
      for (const item of body.order.slice(0, 500)) {
        if (!isUuid(item.id)) continue;
        let q = sb.from('pdf_documents').update({ sort_order: Number(item.sort_order) || 0 }).eq('id', item.id);
        if (body.courseId) q = q.eq('course_id', body.courseId);
        await q;
      }
      await logActivity(sb, 'admin', admin.admin_user_id, 'pdf.reordered', { courseId: body.courseId, count: body.order.length });
    }
    if (body.status !== undefined) {
      requireFields(body, ['pdfId']);
      if (!['ACTIVE', 'ARCHIVED'].includes(body.status)) throw new HttpError(400, 'Invalid status');
      await sb.from('pdf_documents').update({ status: body.status }).eq('id', body.pdfId);
    }
    return { ok: true };
  },

  async 'pdf-delete'(body, req) {
    requireFields(body, ['pdfId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const { data: pdf } = await sb.from('pdf_documents').select('id, title, storage_path').eq('id', body.pdfId).maybeSingle();
    if (!pdf) throw new HttpError(404, 'PDF not found');
    const { error } = await sb.from('pdf_documents').delete().eq('id', body.pdfId);
    if (error) throw new HttpError(500, 'Delete failed');
    await sb.storage.from(BUCKET).remove([pdf.storage_path]).catch(() => {});
    await logActivity(sb, 'admin', admin.admin_user_id, 'pdf.deleted', { pdfId: pdf.id, title: pdf.title });
    return { ok: true, message: `Deleted "${pdf.title}".` };
  },

  /**
   * Admin download: server-side permission check + optional password
   * re-confirmation, then a short-lived signed URL (300 s).
   * body: { pdfId, password? } | { pdfIds: [], password? }
   */
  async 'pdf-sign'(body, req) {
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const ids = Array.isArray(body.pdfIds) && body.pdfIds.length ? body.pdfIds.slice(0, 50) : [body.pdfId];
    if (!ids[0]) throw new HttpError(400, 'pdfId is required');

    if (await needDownloadPassword(sb)) await confirmAdminPassword(sb, admin, body.password);

    const { data: rows, error } = await sb.from('pdf_documents').select('id, title, storage_path, course_id').in('id', ids);
    if (error || !rows?.length) throw new HttpError(404, 'PDF not found');

    const items = [];
    for (const row of rows) {
      const { data: signed, error: sErr } = await sb.storage.from(BUCKET).createSignedUrl(row.storage_path, 300);
      if (sErr) throw new HttpError(500, `Signed URL failed for "${row.title}"`);
      items.push({ id: row.id, title: row.title, url: signed.signedUrl });
    }
    await logActivity(sb, 'admin', admin.admin_user_id, 'pdf.downloaded', { count: items.length, ids });
    return { ok: true, items, expiresIn: 300 };
  },

  // ------------------------------------------------------------------ students
  async 'students-list'(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const search = String(body.search || '').trim().toUpperCase();
    const status = ['ACTIVE', 'INACTIVE'].includes(body.status) ? body.status : null;
    let q = sb.from('student_accounts').select(`
      student_id, status, must_change_password, approved_at, created_at, application_id,
      profiles(full_name, dob),
      course_assignments(course_id),
      performance_records(course_id, percent, tests_attempted, avg_score, best_score)
    `).order('created_at', { ascending: false }).limit(500);
    if (status) q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw new HttpError(500, `Could not load students: ${error.message}`);

    let items = (data || []).map((s) => {
      const profile = Array.isArray(s.profiles) ? s.profiles[0] : s.profiles;
      const perf = s.performance_records || [];
      const tested = perf.filter((p) => p.tests_attempted > 0);
      return {
        studentId: s.student_id,
        fullName: profile?.full_name || '',
        dob: profile?.dob || null,
        status: s.status,
        mustChangePassword: s.must_change_password,
        approvedAt: s.approved_at,
        createdAt: s.created_at,
        courseIds: (s.course_assignments || []).map((a) => a.course_id),
        courseCount: (s.course_assignments || []).length,
        testsAttempted: perf.reduce((a, p) => a + (p.tests_attempted || 0), 0),
        avgScore: tested.length ? Math.round((tested.reduce((a, p) => a + Number(p.avg_score || 0), 0) / tested.length) * 100) / 100 : null,
        progressPercent: perf.length ? Math.round((perf.reduce((a, p) => a + Number(p.percent || 0), 0) / perf.length) * 100) / 100 : 0
      };
    });
    if (search) items = items.filter((s) => s.fullName.includes(search) || s.studentId.toUpperCase().includes(search));
    return { ok: true, items };
  },

  async 'student-get'(body, req) {
    requireFields(body, ['studentId']);
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const { data: acct, error } = await sb.from('student_accounts')
      .select('student_id, status, must_change_password, approved_at, created_at, application_id, profiles(full_name, dob, created_at)')
      .eq('student_id', body.studentId).maybeSingle();
    if (!acct) throw new HttpError(404, 'Student not found');
    const profile = Array.isArray(acct.profiles) ? acct.profiles[0] : acct.profiles;

    const [assignments, perf, progress, attempts] = await Promise.all([
      sb.from('course_assignments').select('course_id, assigned_at, courses(name, status, icon)').eq('student_id', body.studentId),
      sb.from('performance_records').select('*, courses(name)').eq('student_id', body.studentId),
      sb.from('reading_progress').select('pdf_id, course_id, status, percent, last_page, last_accessed_at, pdf_documents(title, sort_order)').eq('student_id', body.studentId).order('last_accessed_at', { ascending: false }).limit(100),
      sb.from('test_attempts').select('id, test_id, status, started_at, submitted_at, auto_submitted, tests(title, course_id, mode, total_marks, courses(name)), test_results(obtained_marks, total_marks, percent)').eq('student_id', body.studentId).order('created_at', { ascending: false }).limit(50)
    ]);

    return {
      ok: true,
      student: {
        studentId: acct.student_id,
        fullName: profile?.full_name || '',
        dob: profile?.dob || null,
        status: acct.status,
        mustChangePassword: acct.must_change_password,
        approvedAt: acct.approved_at,
        createdAt: acct.created_at
      },
      courses: assignments.data || [],
      performance: perf.data || [],
      progress: progress.data || [],
      attempts: attempts.data || [],
      activity: progress.data || []
    };
  },

  async 'student-update'(body, req) {
    requireFields(body, ['studentId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const { data: acct } = await sb.from('student_accounts').select('profile_id').eq('student_id', body.studentId).maybeSingle();
    if (!acct) throw new HttpError(404, 'Student not found');
    const patch = {};
    if (body.fullName !== undefined) {
      const n = normaliseName(body.fullName);
      if (n.length < 3) throw new HttpError(400, 'Name is too short');
      patch.full_name = n;
    }
    if (body.dob !== undefined) {
      if (!validDob(body.dob)) throw new HttpError(400, 'Invalid date of birth');
      patch.dob = body.dob;
    }
    if (Object.keys(patch).length) {
      const { error } = await sb.from('profiles').update(patch).eq('id', acct.profile_id);
      if (error) throw new HttpError(500, 'Update failed');
    }
    await logActivity(sb, 'admin', admin.admin_user_id, 'student.updated', { studentId: body.studentId, fields: Object.keys(patch) });
    return { ok: true };
  },

  async 'student-set-status'(body, req) {
    requireFields(body, ['studentId', 'status']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    if (!['ACTIVE', 'INACTIVE'].includes(body.status)) throw new HttpError(400, 'Invalid status');
    const { data: acct } = await sb.from('student_accounts')
      .select('profile_id, status').eq('student_id', body.studentId).maybeSingle();
    if (!acct) throw new HttpError(404, 'Student not found');

    const { error } = await sb.from('student_accounts').update({ status: body.status }).eq('student_id', body.studentId);
    if (error) throw new HttpError(500, 'Status update failed');

    // Also ban/unban the underlying Supabase Auth user (server-side enforcement)
    try {
      await sb.auth.admin.updateUserById(acct.profile_id, {
        ban_duration: body.status === 'INACTIVE' ? '876000h' : 'none'
      });
    } catch (e) { console.warn('ban/unban failed', e.message); }

    await logActivity(sb, 'admin', admin.admin_user_id, 'student.status_changed', { studentId: body.studentId, status: body.status });
    return { ok: true, message: `Student ${body.status === 'ACTIVE' ? 'activated' : 'deactivated'}.` };
  },

  /** Reset a student's password back to the DOB-based initial password. */
  async 'student-reset-password'(body, req) {
    requireFields(body, ['studentId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const { data: acct } = await sb.from('student_accounts')
      .select('profile_id, profiles(full_name, dob)').eq('student_id', body.studentId).maybeSingle();
    if (!acct) throw new HttpError(404, 'Student not found');
    const profile = Array.isArray(acct.profiles) ? acct.profiles[0] : acct.profiles;
    const initial = dobToPassword(profile?.dob);
    if (!initial) throw new HttpError(400, 'This student has no date of birth on file — ask them to re-register or update the profile first.');

    await sb.auth.admin.updateUserById(acct.profile_id, { password: initial });
    await sb.from('student_accounts').update({ must_change_password: true }).eq('student_id', body.studentId);
    await logActivity(sb, 'admin', admin.admin_user_id, 'student.password_reset', { studentId: body.studentId });
    return {
      ok: true,
      message: `Password reset to ${body.studentId}'s Date of Birth (DDMMYYYY format). The student must change it on next login.`
    };
  },

  /** Admin creates a student directly (skips the registration queue). */
  async 'student-create'(body, req) {
    requireFields(body, ['fullName', 'dob']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const fullName = normaliseName(body.fullName);
    if (fullName.length < 3) throw new HttpError(400, 'Please enter a valid full name');
    if (!validDob(body.dob)) throw new HttpError(400, 'Invalid date of birth');
    const courseIds = Array.isArray(body.courseIds) ? body.courseIds.filter(isUuid) : [];

    const result = await createStudentAccount(sb, { fullName, dob: body.dob, approvedBy: admin.id, applicationId: null, courseIds });
    await logActivity(sb, 'admin', admin.admin_user_id, 'student.created', { studentId: result.studentId, fullName });
    return { ok: true, ...result, message: `Student created. Login ID: ${result.studentId}` };
  },

  // ------------------------------------------------------------------ approvals
  async 'requests-list'(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const status = ['PENDING', 'APPROVED', 'REJECTED'].includes(body.status) ? body.status : null;
    let q = sb.from('registration_requests').select('*').order('created_at', { ascending: false }).limit(300);
    if (status) q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw new HttpError(500, 'Could not load requests');
    return { ok: true, items: data || [] };
  },

  async 'request-approve'(body, req) {
    requireFields(body, ['requestId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const { data: reqRow, error } = await sb.from('registration_requests')
      .select('*').eq('id', body.requestId).maybeSingle();
    if (!reqRow) throw new HttpError(404, 'Request not found');
    if (reqRow.status !== 'PENDING') throw new HttpError(409, `This request is already ${reqRow.status}.`);

    const result = await createStudentAccount(sb, {
      fullName: reqRow.full_name,
      dob: reqRow.dob,
      approvedBy: admin.id,
      applicationId: reqRow.id
    });

    await sb.from('registration_requests').update({
      status: 'APPROVED',
      student_id: result.studentId,
      reviewed_by: admin.id,
      reviewed_at: new Date().toISOString()
    }).eq('id', reqRow.id);

    await logActivity(sb, 'admin', admin.admin_user_id, 'registration.approved', {
      requestId: reqRow.id, applicationNo: reqRow.application_no, studentId: result.studentId
    });
    return { ok: true, ...result, message: `Approved. Student login ID: ${result.studentId}` };
  },

  async 'request-reject'(body, req) {
    requireFields(body, ['requestId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const reason = String(body.reason || '').trim().slice(0, 500);
    const { data: reqRow } = await sb.from('registration_requests').select('*').eq('id', body.requestId).maybeSingle();
    if (!reqRow) throw new HttpError(404, 'Request not found');
    if (reqRow.status !== 'PENDING') throw new HttpError(409, `This request is already ${reqRow.status}.`);
    const { error } = await sb.from('registration_requests').update({
      status: 'REJECTED', rejection_reason: reason || 'No reason provided',
      reviewed_by: admin.id, reviewed_at: new Date().toISOString()
    }).eq('id', body.requestId);
    if (error) throw new HttpError(500, 'Reject failed');
    await logActivity(sb, 'admin', admin.admin_user_id, 'registration.rejected', { requestId: body.requestId, reason });
    return { ok: true, message: 'Registration request rejected.' };
  },

  // ------------------------------------------------------------------ assignments
  async 'assign-course'(body, req) {
    requireFields(body, ['studentId', 'courseId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const { data: stu } = await sb.from('student_accounts').select('student_id').eq('student_id', body.studentId).maybeSingle();
    const { data: course } = await sb.from('courses').select('id, name').eq('id', body.courseId).maybeSingle();
    if (!stu) throw new HttpError(404, 'Student not found');
    if (!course) throw new HttpError(404, 'Course not found');
    const { error } = await sb.from('course_assignments').upsert(
      { course_id: body.courseId, student_id: body.studentId, assigned_by: admin.id },
      { onConflict: 'course_id,student_id', ignoreDuplicates: true }
    );
    if (error) throw new HttpError(500, `Assign failed: ${error.message}`);
    await logActivity(sb, 'admin', admin.admin_user_id, 'assignment.created', { studentId: body.studentId, courseId: body.courseId });
    return { ok: true, message: `Assigned "${course.name}" to ${body.studentId}.` };
  },

  async 'unassign-course'(body, req) {
    requireFields(body, ['studentId', 'courseId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const { error } = await sb.from('course_assignments')
      .delete().eq('student_id', body.studentId).eq('course_id', body.courseId);
    if (error) throw new HttpError(500, 'Remove failed');
    await logActivity(sb, 'admin', admin.admin_user_id, 'assignment.removed', { studentId: body.studentId, courseId: body.courseId });
    return { ok: true };
  },

  async 'assign-bulk'(body, req) {
    requireFields(body, ['courseId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const ids = Array.isArray(body.studentIds) ? body.studentIds.slice(0, 500) : [];
    if (!ids.length) throw new HttpError(400, 'Select at least one student');
    const rows = ids.map((sid) => ({ course_id: body.courseId, student_id: sid, assigned_by: admin.id }));
    const { error } = await sb.from('course_assignments').upsert(rows, { onConflict: 'course_id,student_id', ignoreDuplicates: true });
    if (error) throw new HttpError(500, `Bulk assign failed: ${error.message}`);
    await logActivity(sb, 'admin', admin.admin_user_id, 'assignment.bulk', { courseId: body.courseId, count: ids.length });
    return { ok: true, assigned: ids.length };
  },

  // ------------------------------------------------------------------ settings
  async 'settings-get'(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const [general, admins] = await Promise.all([
      getSetting(sb, 'general', {}),
      sb.from('admin_accounts').select('id, admin_user_id, display_name, role, is_active, last_login_at, created_at, password_changed_at').order('created_at')
    ]);
    return {
      ok: true,
      settings: general,
      admins: admins.data || [],
      aiConfigured: aiConfigured(),
      bootstrapConfigured: Boolean(process.env.ADMIN_BOOTSTRAP_USER_ID)
    };
  },

  async 'settings-update'(body, req) {
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const current = await getSetting(sb, 'general', {});
    const next = {
      siteName: String(body.siteName ?? current.siteName ?? 'EduPortal').slice(0, 60),
      assistantDailyLimit: Math.max(0, Math.min(500, Number(body.assistantDailyLimit ?? current.assistantDailyLimit ?? 50))),
      requireDownloadPassword: body.requireDownloadPassword !== undefined
        ? Boolean(body.requireDownloadPassword)
        : (current.requireDownloadPassword !== false)
    };
    const { error } = await sb.from('settings').upsert({ key: 'general', value: next, updated_at: new Date().toISOString() }, { onConflict: 'key' });
    if (error) throw new HttpError(500, 'Settings save failed');
    await logActivity(sb, 'admin', admin.admin_user_id, 'settings.updated', next);
    return { ok: true, settings: next };
  },

  async 'admin-add'(body, req) {
    requireFields(body, ['adminUserId', 'password']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    if (admin.role !== 'superadmin') throw new HttpError(403, 'Only the superadmin can add administrators.');
    const uid = String(body.adminUserId).trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,40}$/.test(uid)) throw new HttpError(400, 'Admin ID must be 3-40 letters/digits/underscore/dash.');
    if (!strongPassword(body.password)) throw new HttpError(400, 'Password must be at least 10 characters with a letter and a digit.');
    const { data: created, error } = await sb.from('admin_accounts').insert({
      admin_user_id: uid,
      password_hash: hashPassword(body.password),
      display_name: String(body.displayName || uid).slice(0, 60),
      role: 'admin'
    }).select('id').single();
    if (error) {
      if (String(error.message).includes('duplicate')) throw new HttpError(409, 'That Admin ID already exists.');
      throw new HttpError(500, 'Could not create admin');
    }
    await logActivity(sb, 'admin', admin.admin_user_id, 'admin.added', { newAdmin: uid });
    return { ok: true, id: created.id, message: `Administrator ${uid} created.` };
  },

  async 'admin-toggle'(body, req) {
    requireFields(body, ['adminId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    if (admin.role !== 'superadmin') throw new HttpError(403, 'Only the superadmin can change administrator status.');
    if (String(body.adminId) === admin.id) throw new HttpError(400, 'You cannot disable your own account.');
    const { data: target } = await sb.from('admin_accounts').select('admin_user_id, is_active').eq('id', body.adminId).maybeSingle();
    if (!target) throw new HttpError(404, 'Administrator not found');
    const { error } = await sb.from('admin_accounts').update({ is_active: !target.is_active }).eq('id', body.adminId);
    if (error) throw new HttpError(500, 'Update failed');
    await logActivity(sb, 'admin', admin.admin_user_id, 'admin.toggled', { target: target.admin_user_id, active: !target.is_active });
    return { ok: true, isActive: !target.is_active };
  },

  // ------------------------------------------------------------------ download centre
  async 'export-students-csv'(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const { data } = await sb.from('student_accounts').select(`
      student_id, status, approved_at, created_at,
      profiles(full_name, dob),
      course_assignments(course_id, courses(name)),
      performance_records(percent, tests_attempted, avg_score, best_score)
    `).order('created_at', { ascending: false }).limit(5000);
    const rows = (data || []).map((s) => {
      const p = Array.isArray(s.profiles) ? s.profiles[0] : s.profiles;
      const perf = s.performance_records || [];
      const tested = perf.filter((x) => x.tests_attempted > 0);
      return {
        student_id: s.student_id,
        full_name: p?.full_name || '',
        dob: p?.dob || '',
        status: s.status,
        registered_on: String(s.created_at).slice(0, 10),
        courses: (s.course_assignments || []).map((a) => first(a.courses)?.name || a.course_id).join(' | '),
        tests_attempted: perf.reduce((a, x) => a + (x.tests_attempted || 0), 0),
        average_score: tested.length ? (tested.reduce((a, x) => a + Number(x.avg_score || 0), 0) / tested.length).toFixed(2) : '',
        reading_progress_percent: perf.length ? (perf.reduce((a, x) => a + Number(x.percent || 0), 0) / perf.length).toFixed(1) : '0'
      };
    });
    const csv = toCsv(rows, [
      { label: 'Student ID', value: 'student_id' }, { label: 'Full Name', value: 'full_name' },
      { label: 'DOB', value: 'dob' }, { label: 'Status', value: 'status' },
      { label: 'Registered', value: 'registered_on' }, { label: 'Courses', value: 'courses' },
      { label: 'Tests Attempted', value: 'tests_attempted' }, { label: 'Average Score', value: 'average_score' },
      { label: 'Reading Progress %', value: 'reading_progress_percent' }
    ]);
    const admin = await requireAdmin(req, sb);
    await logActivity(sb, 'admin', admin.admin_user_id, 'export.students', { rows: rows.length });
    return { ok: true, csv, filename: `students-export-${new Date().toISOString().slice(0, 10)}.csv` };
  },

  async 'export-results-csv'(body, req) {
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    let q = sb.from('test_attempts').select(`
      id, status, started_at, submitted_at, auto_submitted, student_id,
      student_accounts(profiles(full_name)),
      tests(title, mode, course_id, total_marks, courses(name)),
      test_results(obtained_marks, total_marks, percent, correct_count, incorrect_count, unanswered_count)
    `).order('submitted_at', { ascending: false, nullsFirst: false }).limit(5000);
    if (body.courseId) q = q.eq('tests.course_id', body.courseId);
    const { data, error } = await q;
    if (error) throw new HttpError(500, 'Export query failed');
    const rows = (data || []).map((a) => {
      const t = first(a.tests);
      const r = first(a.test_results);
      const prof = first(a.student_accounts?.profiles);
      return {
        student_id: a.student_id,
        student_name: prof?.full_name || '',
        test_title: t?.title || '',
        course: first(t?.courses)?.name || '',
        mode: t?.mode || '',
        status: a.status,
        submitted_at: a.submitted_at ? String(a.submitted_at).replace('T', ' ').slice(0, 16) : '',
        auto_submitted: a.auto_submitted ? 'Yes' : 'No',
        obtained: r?.obtained_marks ?? '',
        total: r?.total_marks ?? t?.total_marks ?? '',
        percent: r?.percent ?? '',
        correct: r?.correct_count ?? '',
        incorrect: r?.incorrect_count ?? '',
        unattempted: r?.unanswered_count ?? ''
      };
    });
    const csv = toCsv(rows, [
      { label: 'Student ID', value: 'student_id' }, { label: 'Student Name', value: 'student_name' },
      { label: 'Test', value: 'test_title' }, { label: 'Course', value: 'course' },
      { label: 'Mode', value: 'mode' }, { label: 'Status', value: 'status' },
      { label: 'Submitted At', value: 'submitted_at' }, { label: 'Auto Submitted', value: 'auto_submitted' },
      { label: 'Obtained', value: 'obtained' }, { label: 'Total', value: 'total' },
      { label: 'Percent', value: 'percent' }, { label: 'Correct', value: 'correct' },
      { label: 'Incorrect', value: 'incorrect' }, { label: 'Unattempted', value: 'unattempted' }
    ]);
    await logActivity(sb, 'admin', admin.admin_user_id, 'export.results', { rows: rows.length });
    return { ok: true, csv, filename: `results-export-${new Date().toISOString().slice(0, 10)}.csv` };
  }
};

/**
 * Shared: create the auth user + profile + student account for an approved
 * registration (or a direct admin-created student).
 */
export async function createStudentAccount(sb, { fullName, dob, approvedBy, applicationId, courseIds = [] }) {
  const name = normaliseName(fullName);
  const initialPw = dobToPassword(dob);
  if (!name || !initialPw) throw new HttpError(400, 'Name and valid DOB are required');

  const year = new Date().getFullYear();
  const { data: seq, error: seqErr } = await sb.rpc('next_seq', { p_key: `stu-${year}` });
  if (seqErr) throw new HttpError(500, 'Could not allocate a student ID');
  const studentId = `STU-${year}-${String(seq).padStart(4, '0')}`;
  const email = `${studentId.toLowerCase()}@${process.env.AUTH_EMAIL_DOMAIN || 'eduportal.local'}`;

  // 1) Supabase Auth user (initial password = DOB DDMMYYYY, confirmed immediately)
  let userId;
  const { data: created, error: cErr } = await sb.auth.admin.createUser({
    email,
    password: initialPw,
    email_confirm: true,
    user_metadata: { student_id: studentId, full_name: name, must_change_password: true }
  });
  if (cErr) {
    if (!String(cErr.message || '').toLowerCase().includes('already')) {
      throw new HttpError(500, `Could not create authentication account: ${cErr.message}`);
    }
    // idempotent retry: reuse the existing user
    const { data: existing, error: gErr } = await sb.auth.admin.getUserByEmail(email);
    if (gErr || !existing?.user) throw new HttpError(500, 'Authentication account exists but could not be read');
    userId = existing.user.id;
  } else {
    userId = created.user.id;
  }

  // 2) profile
  const { error: pErr } = await sb.from('profiles').upsert(
    { id: userId, full_name: name, dob, updated_at: new Date().toISOString() },
    { onConflict: 'id' }
  );
  if (pErr) {
    await sb.auth.admin.deleteUser(userId).catch(() => {});
    throw new HttpError(500, `Could not save profile: ${pErr.message}`);
  }

  // 3) student account
  const { error: sErr } = await sb.from('student_accounts').upsert({
    student_id: studentId,
    profile_id: userId,
    application_id: applicationId || null,
    status: 'ACTIVE',
    must_change_password: true,
    approved_by: approvedBy || null
  }, { onConflict: 'student_id' });
  if (sErr) throw new HttpError(500, `Could not save student account: ${sErr.message}`);

  // 4) optional immediate course assignments
  for (const cid of courseIds) {
    await sb.from('course_assignments').upsert(
      { course_id: cid, student_id: studentId, assigned_by: approvedBy || null },
      { onConflict: 'course_id,student_id', ignoreDuplicates: true }
    );
  }

  return { studentId, loginEmail: email, fullName: name, initialPassword: initialPw, mustChangePassword: true };
}
