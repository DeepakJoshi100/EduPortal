// POST /api/student — the complete student portal API.
// Every action validates the student's Supabase Auth JWT and enforces
// enrollment server-side. Students only ever see their own data.
import {
  makeHandler, HttpError, requireFields, isUuid, logActivity, first
} from './lib/util.js';
import {
  serviceClient, requireStudent, assertEnrolled, enrolledCourseIds
} from './lib/supabase.js';
import { chat, aiConfigured } from './lib/ai.js';
import { composeAnswer as offlineAnswer, NOT_FOUND_MESSAGE } from './lib/offline-ai.js';
import { runEvaluationBatch } from './lib/evaluate.js';
import { getSetting } from './lib/settings.js';

const BUCKET = 'course-pdfs';

function windowOk(test, now = new Date()) {
  if (test.available_from && new Date(test.available_from) > now) return false;
  if (test.available_until && new Date(test.available_until) < now) return false;
  return true;
}

async function canAccessTest(sb, test, studentId, enrolled) {
  if (test.mode === 'PRACTICE') return test.created_by_student === studentId;
  if (test.status !== 'ACTIVE' || !windowOk(test)) return false;
  if (test.assigned_to_course) return enrolled.includes(test.course_id);
  const { data } = await sb.from('test_assignments')
    .select('id').eq('test_id', test.id).eq('student_id', studentId).maybeSingle();
  return Boolean(data);
}

function stripQuestions(rows) {
  return rows.map((q) => {
    const { correct_answer, explanation, ...rest } = q;
    return rest;
  });
}

const routes = {
  // ------------------------------------------------------------------ identity
  async me(body, req) {
    const sb = serviceClient();
    const { student, profile } = await requireStudent(req);
    const { count: courseCount } = await sb.from('course_assignments')
      .select('id', { count: 'exact', head: true }).eq('student_id', student.student_id);
    const { count: attemptCount } = await sb.from('test_attempts')
      .select('id', { count: 'exact', head: true }).eq('student_id', student.student_id)
      .in('status', ['SUBMITTED', 'EVALUATING', 'EVALUATED']);
    return {
      ok: true,
      student: {
        studentId: student.student_id,
        fullName: profile.full_name || '',
        mustChangePassword: student.must_change_password,
        status: student.status
      },
      counts: { courses: courseCount || 0, tests: attemptCount || 0 }
    };
  },

  async 'complete-password-change'(body, req) {
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    if (!student.must_change_password) return { ok: true, message: 'Already updated.' };
    const { error } = await sb.from('student_accounts')
      .update({ must_change_password: false }).eq('student_id', student.student_id);
    if (error) throw new HttpError(500, 'Could not update password status');
    await logActivity(sb, 'student', student.student_id, 'password.changed', {});
    return { ok: true, message: 'Password updated.' };
  },

  // ------------------------------------------------------------------ dashboard
  async dashboard(body, req) {
    const sb = serviceClient();
    const { student, profile } = await requireStudent(req);
    const sid = student.student_id;

    const [assignments, perf, recent, attempts, allTests] = await Promise.all([
      sb.from('course_assignments').select('course_id, assigned_at, courses(id, name, icon, description, status)')
        .eq('student_id', sid).order('assigned_at', { ascending: false }),
      sb.from('performance_records').select('*').eq('student_id', sid),
      sb.from('reading_progress').select('*, pdf_documents(title, sort_order), courses(name, icon)')
        .eq('student_id', sid).order('last_accessed_at', { ascending: false }).limit(6),
      sb.from('test_attempts').select('id, status, submitted_at, test_results(percent, obtained_marks, total_marks), tests(title, course_id)')
        .eq('student_id', sid).order('created_at', { ascending: false }).limit(20),
      sb.from('tests').select('id, mode, status, assigned_to_course, course_id, available_from, available_until')
        .eq('status', 'ACTIVE').eq('mode', 'ASSIGNED')
    ]);

    const perfByCourse = new Map((perf.data || []).map((p) => [p.course_id, p]));
    const enrolledIds = (assignments.data || []).map((a) => a.course_id);

    // assigned tests accessible to this student
    let assignedVisible = [];
    for (const t of allTests.data || []) {
      if (await canAccessTest(sb, t, sid, enrolledIds)) assignedVisible.push(t.id);
    }

    const evaluated = (attempts.data || []).filter((a) => {
      const r = Array.isArray(a.test_results) ? a.test_results[0] : a.test_results;
      return r;
    });
    const avg = evaluated.length
      ? Math.round((evaluated.reduce((s, a) => {
        const r = Array.isArray(a.test_results) ? a.test_results[0] : a.test_results;
        return s + Number(r.percent || 0);
      }, 0) / evaluated.length) * 100) / 100
      : 0;

    return {
      ok: true,
      student: { studentId: sid, fullName: profile.full_name || '', mustChangePassword: student.must_change_password },
      courses: (assignments.data || []).map((a) => {
        const c = Array.isArray(a.courses) ? a.courses[0] : a.courses;
        const p = perfByCourse.get(a.course_id);
        return {
          id: a.course_id, name: c?.name || '', icon: c?.icon || '📘',
          description: c?.description || '', status: c?.status,
          pdfsCompleted: p?.pdfs_completed ?? 0, pdfsTotal: p?.pdfs_total ?? 0,
          percent: Number(p?.percent ?? 0),
          testsAttempted: p?.tests_attempted ?? 0, avgScore: Number(p?.avg_score ?? 0)
        };
      }),
      recent: (recent.data || []).map((r) => ({
        pdfId: r.pdf_id, title: first(r.pdf_documents)?.title || 'PDF',
        courseName: first(r.courses)?.name || '', status: r.status,
        percent: Number(r.percent), lastPage: r.last_page, at: r.last_accessed_at
      })),
      stats: {
        assignedTests: assignedVisible.length,
        testsAttempted: (attempts.data || []).length,
        averageScore: avg
      }
    };
  },

  // ------------------------------------------------------------------ courses
  async 'courses-list'(body, req) {
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    const [assignments, perf] = await Promise.all([
      sb.from('course_assignments').select('course_id, courses(id, name, icon, description, status)').eq('student_id', student.student_id),
      sb.from('performance_records').select('*').eq('student_id', student.student_id)
    ]);
    const perfByCourse = new Map((perf.data || []).map((p) => [p.course_id, p]));
    return {
      ok: true,
      items: (assignments.data || []).map((a) => {
        const c = Array.isArray(a.courses) ? a.courses[0] : a.courses;
        const p = perfByCourse.get(a.course_id);
        return {
          id: a.course_id, name: c?.name || '', icon: c?.icon || '📘', description: c?.description || '',
          pdfsCompleted: p?.pdfs_completed ?? 0, pdfsTotal: p?.pdfs_total ?? 0,
          percent: Number(p?.percent ?? 0), testsAttempted: p?.tests_attempted ?? 0,
          avgScore: Number(p?.avg_score ?? 0)
        };
      })
    };
  },

  async 'course-detail'(body, req) {
    requireFields(body, ['courseId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    if (!isUuid(body.courseId)) throw new HttpError(400, 'Invalid course');
    await assertEnrolled(sb, student.student_id, body.courseId);

    const [course, pdfs, progress, perf, attempts] = await Promise.all([
      sb.from('courses').select('id, name, icon, description').eq('id', body.courseId).single(),
      sb.from('pdf_documents').select('id, title, sort_order, page_count, status')
        .eq('course_id', body.courseId).eq('status', 'ACTIVE').order('sort_order'),
      sb.from('reading_progress').select('pdf_id, last_page, percent, status, last_accessed_at')
        .eq('student_id', student.student_id).eq('course_id', body.courseId),
      sb.from('performance_records').select('*').eq('student_id', student.student_id).eq('course_id', body.courseId).maybeSingle(),
      sb.from('test_attempts').select('id, test_id, status, submitted_at, created_at, auto_submitted, tests(id, title, mode, course_id, duration_minutes, total_marks, status, available_from, available_until, assigned_to_course), test_results(percent, obtained_marks, total_marks)')
        .eq('student_id', student.student_id)
    ]);

    const progByPdf = new Map((progress.data || []).map((p) => [p.pdf_id, p]));
    const items = (pdfs.data || []).map((p, i) => {
      const pr = progByPdf.get(p.id);
      return {
        id: p.id, title: p.title, sortOrder: p.sort_order, pages: p.page_count,
        status: pr?.status || 'NOT_STARTED',
        lastPage: pr?.last_page || 1,
        percent: Number(pr?.percent || 0),
        lastAccessed: pr?.last_accessed_at || null,
        seq: i + 1
      };
    });

    // tests for this course (assigned + own practice attempts)
    const courseAttempts = (attempts.data || []).filter((a) => {
      const t = Array.isArray(a.tests) ? a.tests[0] : a.tests;
      return t && t.course_id === body.courseId;
    });
    const assignedTests = [];
    const { data: activeTests } = await sb.from('tests')
      .select('id, title, mode, status, duration_minutes, total_marks, question_count, difficulty, available_from, available_until, assigned_to_course')
      .eq('course_id', body.courseId).eq('mode', 'ASSIGNED').eq('status', 'ACTIVE');
    for (const t of activeTests || []) {
      if (await canAccessTest(sb, t, student.student_id, [body.courseId])) {
        const att = courseAttempts.find((a) => a.test_id === t.id);
        assignedTests.push({ ...t, courseName: undefined, attempted: Boolean(att), attemptStatus: att?.status || null, attemptId: att?.id || null, percent: first(att?.test_results)?.percent ?? null });
      }
    }

    const completed = items.filter((i) => i.status === 'COMPLETED').length;
    const p = perf.data;
    return {
      ok: true,
      course: course || {},
      pdfs: items,
      progress: {
        completed,
        total: items.length,
        percent: items.length ? Math.round((completed / items.length) * 10000) / 100 : 0,
        nextPdfId: items.find((i) => i.status !== 'COMPLETED')?.id || null
      },
      performance: p ? { testsAttempted: p.tests_attempted, avgScore: Number(p.avg_score), bestScore: p.best_score === null ? null : Number(p.best_score) } : null,
      assignedTests,
      attempts: courseAttempts.map((a) => {
        const t = Array.isArray(a.tests) ? a.tests[0] : a.tests;
        const r = Array.isArray(a.test_results) ? a.test_results[0] : a.test_results;
        return {
          attemptId: a.id, testId: a.test_id, title: t?.title || 'Test', mode: t?.mode,
          status: a.status, submittedAt: a.submitted_at, createdAt: a.created_at,
          percent: r?.percent ?? null, obtained: r?.obtained_marks ?? null, total: r?.total_marks ?? t?.total_marks ?? null
        };
      })
    };
  },

  // ------------------------------------------------------------------ PDF reading
  /** Issue a short-lived signed URL for online reading (never a permanent link). */
  async 'pdf-sign'(body, req) {
    requireFields(body, ['pdfId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    if (!isUuid(body.pdfId)) throw new HttpError(400, 'Invalid PDF id');

    const { data: pdf, error } = await sb.from('pdf_documents')
      .select('id, title, storage_path, course_id, page_count, sort_order, status').eq('id', body.pdfId).maybeSingle();
    if (!pdf || pdf.status === 'ARCHIVED') throw new HttpError(404, 'PDF not found');
    await assertEnrolled(sb, student.student_id, pdf.course_id);

    const { data: signed, error: sErr } = await sb.storage.from(BUCKET).createSignedUrl(pdf.storage_path, 600);
    if (sErr) throw new HttpError(500, 'Could not open the document');

    // touch reading progress
    const { data: existing } = await sb.from('reading_progress')
      .select('*').eq('student_id', student.student_id).eq('pdf_id', pdf.id).maybeSingle();
    const now = new Date().toISOString();
    if (!existing) {
      await sb.from('reading_progress').insert({
        student_id: student.student_id, course_id: pdf.course_id, pdf_id: pdf.id,
        last_page: 1, page_count: pdf.page_count, percent: 0,
        status: 'NOT_STARTED', last_accessed_at: now
      });
    } else {
      await sb.from('reading_progress').update({ last_accessed_at: now }).eq('id', existing.id);
    }

    return {
      ok: true,
      url: signed.signedUrl,
      expiresIn: 600,
      pdf: { id: pdf.id, title: pdf.title, pageCount: pdf.page_count, sortOrder: pdf.sort_order },
      progress: existing ? { lastPage: existing.last_page, percent: Number(existing.percent), status: existing.status } : { lastPage: 1, percent: 0, status: 'NOT_STARTED' }
    };
  },

  /** Persist reading position + status. Called (debounced) while reading. */
  async 'progress-save'(body, req) {
    requireFields(body, ['pdfId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);

    const { data: pdf } = await sb.from('pdf_documents')
      .select('id, course_id, page_count').eq('id', body.pdfId).maybeSingle();
    if (!pdf) throw new HttpError(404, 'PDF not found');
    await assertEnrolled(sb, student.student_id, pdf.course_id);

    const pageCount = Number(body.pageCount) || pdf.page_count || 0;
    let page = Math.max(1, Math.floor(Number(body.page) || 1));
    if (pageCount) page = Math.min(page, pageCount);
    let percent = Number(body.percent);
    if (!Number.isFinite(percent)) percent = pageCount ? Math.round((page / pageCount) * 10000) / 100 : 0;
    percent = Math.max(0, Math.min(100, percent));

    let status = ['NOT_STARTED', 'IN_PROGRESS', 'COMPLETED'].includes(body.status) ? body.status : 'IN_PROGRESS';
    if ((pageCount && page >= pageCount) || percent >= 95) status = 'COMPLETED';
    if (status === 'NOT_STARTED') status = 'IN_PROGRESS';

    const { data: row, error } = await sb.from('reading_progress').upsert({
      student_id: student.student_id,
      course_id: pdf.course_id,
      pdf_id: pdf.id,
      last_page: page,
      page_count: pageCount || pdf.page_count,
      percent,
      status,
      last_accessed_at: new Date().toISOString()
    }, { onConflict: 'student_id,pdf_id' }).select('*').single();
    if (error) throw new HttpError(500, `Could not save progress: ${error.message}`);

    try { await sb.rpc('recompute_performance', { p_student: student.student_id, p_course: pdf.course_id }); } catch { /* best-effort */ }
    return { ok: true, progress: { lastPage: row.last_page, percent: Number(row.percent), status: row.status } };
  },

  async 'progress-list'(body, req) {
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    const { data } = await sb.from('reading_progress')
      .select('*, pdf_documents(title, sort_order), courses(name, icon)')
      .eq('student_id', student.student_id).order('last_accessed_at', { ascending: false }).limit(200);
    return { ok: true, items: data || [] };
  },

  // ------------------------------------------------------------------ tests
  async 'tests-available'(body, req) {
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    const sid = student.student_id;
    const enrolled = await enrolledCourseIds(sb, sid);

    const [assigned, own, attempts] = await Promise.all([
      sb.from('tests').select('id, title, course_id, duration_minutes, total_marks, question_count, difficulty, available_from, available_until, assigned_to_course, mode, status, courses(name, icon)')
        .eq('mode', 'ASSIGNED').eq('status', 'ACTIVE').order('created_at', { ascending: false }).limit(200),
      sb.from('tests').select('id, title, course_id, duration_minutes, total_marks, question_count, difficulty, status, created_at, courses(name, icon)')
        .eq('created_by_student', sid).order('created_at', { ascending: false }).limit(100),
      sb.from('test_attempts').select('id, test_id, status, created_at, submitted_at, auto_submitted, test_results(percent, obtained_marks, total_marks)')
        .eq('student_id', sid).order('created_at', { ascending: false }).limit(100)
    ]);

    const attByTest = new Map((attempts.data || []).map((a) => [a.test_id, a]));
    const assignedVisible = [];
    for (const t of assigned.data || []) {
      if (await canAccessTest(sb, t, sid, enrolled)) {
        const a = attByTest.get(t.id);
        assignedVisible.push({
          ...t,
          courseName: first(t.courses)?.name || '', courseIcon: first(t.courses)?.icon || '📘',
          attempted: Boolean(a), attemptStatus: a?.status || null, attemptId: a?.id || null,
          percent: first(a?.test_results)?.percent ?? null,
          available: windowOk(t)
        });
      }
    }
    const practice = (own.data || []).map((t) => {
      const a = attByTest.get(t.id);
      return {
        ...t, courseName: first(t.courses)?.name || '', courseIcon: first(t.courses)?.icon || '📘',
        attempted: Boolean(a), attemptStatus: a?.status || null, attemptId: a?.id || null,
        percent: first(a?.test_results)?.percent ?? null,
        available: t.status === 'READY' || t.status === 'ACTIVE'
      };
    });
    const history = (attempts.data || []).map((a) => {
      const r = Array.isArray(a.test_results) ? a.test_results[0] : a.test_results;
      return {
        attemptId: a.id, testId: a.test_id, status: a.status, createdAt: a.created_at,
        submittedAt: a.submitted_at, autoSubmitted: a.auto_submitted,
        percent: r?.percent ?? null, obtained: r?.obtained_marks ?? null, total: r?.total_marks ?? null
      };
    });

    return { ok: true, assigned: assignedVisible, practice, history, aiConfigured: aiConfigured() };
  },

  /** Begin (or resume) an attempt. Returns questions WITHOUT answers. */
  async 'test-start'(body, req) {
    requireFields(body, ['testId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    const sid = student.student_id;

    const { data: test, error } = await sb.from('tests').select('*').eq('id', body.testId).maybeSingle();
    if (!test) throw new HttpError(404, 'Test not found');
    const enrolled = await enrolledCourseIds(sb, sid);
    if (!(await canAccessTest(sb, test, sid, enrolled))) throw new HttpError(403, 'You cannot access this test.');

    const { data: questions } = await sb.from('test_questions').select('*').eq('test_id', test.id).order('seq');
    if (!questions?.length) throw new HttpError(409, 'This test has no questions yet.');

    const { data: existing } = await sb.from('test_attempts')
      .select('*').eq('test_id', test.id).eq('student_id', sid).maybeSingle();

    const now = new Date();
    if (existing) {
      if (['SUBMITTED', 'EVALUATING', 'EVALUATED'].includes(existing.status)) {
        return { ok: true, alreadySubmitted: true, attemptId: existing.id, status: existing.status };
      }
      if (new Date(existing.deadline_at) <= now) {
        // time is up — auto-submit now
        await sb.from('test_attempts').update({
          status: 'SUBMITTED', auto_submitted: true, submitted_at: now.toISOString()
        }).eq('id', existing.id);
        const ev = await runEvaluationBatch(sb, existing.id);
        return { ok: true, attemptId: existing.id, expired: true, evaluation: ev };
      }
      const { data: saved } = await sb.from('attempt_answers')
        .select('question_id, answer, marked_for_review').eq('attempt_id', existing.id);
      return {
        ok: true, attemptId: existing.id, resume: true,
        deadline: existing.deadline_at,
        remainingMs: new Date(existing.deadline_at) - now,
        test: publicTest(test), questions: stripQuestions(questions),
        savedAnswers: saved || []
      };
    }

    // fresh attempt
    const durationMs = (Number(test.duration_minutes) || 30) * 60 * 1000;
    let deadline = now.getTime() + durationMs;
    if (test.available_until && new Date(test.available_until).getTime() < deadline) {
      deadline = new Date(test.available_until).getTime();
    }
    const { data: attempt, error: aErr } = await sb.from('test_attempts').insert({
      test_id: test.id, student_id: sid, status: 'IN_PROGRESS',
      started_at: now.toISOString(), deadline_at: new Date(deadline).toISOString()
    }).select('*').single();
    if (aErr) {
      if (String(aErr.message).includes('duplicate')) {
        const { data: again } = await sb.from('test_attempts').select('*').eq('test_id', test.id).eq('student_id', sid).single();
        const { data: saved2 } = await sb.from('attempt_answers')
          .select('question_id, answer, marked_for_review').eq('attempt_id', again.id);
        return { ok: true, attemptId: again.id, resume: true, deadline: again.deadline_at, remainingMs: new Date(again.deadline_at) - now, test: publicTest(test), questions: stripQuestions(questions), savedAnswers: saved2 || [] };
      }
      throw new HttpError(500, 'Could not start the attempt');
    }

    return {
      ok: true, attemptId: attempt.id, deadline: attempt.deadline_at,
      remainingMs: deadline - now.getTime(),
      test: publicTest(test), questions: stripQuestions(questions),
      savedAnswers: []
    };
  },

  /** Auto-save an answer (and the mark-for-review flag) while the exam runs. */
  async 'test-save-answer'(body, req) {
    requireFields(body, ['attemptId', 'questionId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);

    const { data: attempt } = await sb.from('test_attempts').select('*')
      .eq('id', body.attemptId).eq('student_id', student.student_id).maybeSingle();
    if (!attempt) throw new HttpError(404, 'Attempt not found');
    if (attempt.status !== 'IN_PROGRESS') {
      return { ok: true, locked: true, status: attempt.status };
    }
    const now = new Date();
    if (new Date(attempt.deadline_at) <= now) {
      await sb.from('test_attempts').update({ status: 'SUBMITTED', auto_submitted: true, submitted_at: attempt.deadline_at }).eq('id', attempt.id);
      const ev = await runEvaluationBatch(sb, attempt.id);
      return { ok: true, expired: true, evaluation: ev };
    }

    const patch = { answered_at: now.toISOString() };
    if (body.answer !== undefined) patch.answer = String(body.answer ?? '').slice(0, 20000);
    if (body.markedForReview !== undefined) patch.marked_for_review = Boolean(body.markedForReview);

    const { data: row, error } = await sb.from('attempt_answers').upsert({
      attempt_id: attempt.id, question_id: body.questionId, ...patch
    }, { onConflict: 'attempt_id,question_id' }).select('id').single();
    if (error) throw new HttpError(500, 'Could not save answer');

    return { ok: true, savedAt: patch.answered_at };
  },

  /** Submit the attempt (or let the server expire it), then grade. */
  async 'test-submit'(body, req) {
    requireFields(body, ['attemptId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);

    const { data: attempt } = await sb.from('test_attempts').select('*')
      .eq('id', body.attemptId).eq('student_id', student.student_id).maybeSingle();
    if (!attempt) throw new HttpError(404, 'Attempt not found');
    if (['SUBMITTED', 'EVALUATING', 'EVALUATED'].includes(attempt.status)) {
      const ev = await runEvaluationBatch(sb, attempt.id).catch(() => ({ status: attempt.status }));
      return { ok: true, attemptId: attempt.id, evaluation: ev };
    }

    const now = new Date();
    const isLate = now > new Date(attempt.deadline_at);
    const { data: questions } = await sb.from('test_questions').select('id').eq('test_id', attempt.test_id);
    const { data: existingAnswers } = await sb.from('attempt_answers').select('question_id').eq('attempt_id', attempt.id);
    const have = new Set((existingAnswers || []).map((a) => a.question_id));
    const missing = (questions || []).filter((q) => !have.has(q.id));
    if (missing.length) {
      await sb.from('attempt_answers').insert(
        missing.map((q) => ({ attempt_id: attempt.id, question_id: q.id, answer: null, marks_awarded: 0 }))
      );
    }

    const { error } = await sb.from('test_attempts').update({
      status: 'SUBMITTED',
      submitted_at: (isLate ? attempt.deadline_at : now.toISOString()),
      auto_submitted: isLate || Boolean(attempt.auto_submitted)
    }).eq('id', attempt.id).eq('status', 'IN_PROGRESS');
    if (error) throw new HttpError(500, 'Submit failed');

    const ev = await runEvaluationBatch(sb, attempt.id);
    return { ok: true, attemptId: attempt.id, evaluation: ev, expired: isLate };
  },

  /** Advance AI evaluation by a batch — the UI polls this until EVALUATED. */
  async 'test-evaluate'(body, req) {
    requireFields(body, ['attemptId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    const { data: attempt } = await sb.from('test_attempts').select('id, status, test_id')
      .eq('id', body.attemptId).eq('student_id', student.student_id).maybeSingle();
    if (!attempt) throw new HttpError(404, 'Attempt not found');
    if (attempt.status === 'IN_PROGRESS') throw new HttpError(409, 'Attempt is still in progress.');
    const ev = await runEvaluationBatch(sb, attempt.id);
    return { ok: true, ...ev };
  },

  /** Full result (only after evaluation completes). */
  async 'test-result'(body, req) {
    requireFields(body, ['attemptId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    const { data: attempt } = await sb.from('test_attempts')
      .select('*, tests(id, title, course_id, duration_minutes, total_marks, mode, difficulty, courses(name, icon))')
      .eq('id', body.attemptId).eq('student_id', student.student_id).maybeSingle();
    if (!attempt) throw new HttpError(404, 'Attempt not found');

    if (attempt.status !== 'EVALUATED') {
      return { ok: true, status: attempt.status, evaluated: false };
    }

    const [questions, answers, result] = await Promise.all([
      sb.from('test_questions').select('*').eq('test_id', attempt.test_id).order('seq'),
      sb.from('attempt_answers').select('*').eq('attempt_id', attempt.id),
      sb.from('test_results').select('*').eq('attempt_id', attempt.id).maybeSingle()
    ]);
    const ansByQ = new Map((answers.data || []).map((a) => [a.question_id, a]));

    return {
      ok: true, evaluated: true, status: attempt.status,
      attempt: {
        id: attempt.id, startedAt: attempt.started_at, submittedAt: attempt.submitted_at,
        autoSubmitted: attempt.auto_submitted, testId: attempt.test_id
      },
      test: attempt.tests,
      result: result.data,
      questions: (questions.data || []).map((q) => {
        const a = ansByQ.get(q.id);
        return {
          id: q.id, seq: q.seq, type: q.type, question: q.question, options: q.options,
          marks: q.marks, topic: q.topic, correctAnswer: q.correct_answer, explanation: q.explanation,
          sourcePage: q.source_page,
          studentAnswer: a?.answer ?? null,
          marksAwarded: Number(a?.marks_awarded ?? 0),
          isCorrect: a?.is_correct ?? null,
          feedback: a?.ai_feedback || null
        };
      })
    };
  },

  async 'attempt-list'(body, req) {
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    const { data } = await sb.from('test_attempts').select(`
      id, test_id, status, created_at, submitted_at, auto_submitted,
      tests(title, mode, course_id, duration_minutes, total_marks, courses(name)),
      test_results(obtained_marks, total_marks, percent, correct_count, incorrect_count, unanswered_count)
    `).eq('student_id', student.student_id).order('created_at', { ascending: false }).limit(100);
    const items = (data || []).map((a) => {
      const t = first(a.tests);
      const r = first(a.test_results);
      return {
        attemptId: a.id, testId: a.test_id, title: t?.title || 'Test', mode: t?.mode,
        courseName: first(t?.courses)?.name || '', duration: t?.duration_minutes,
        status: a.status, createdAt: a.created_at, submittedAt: a.submitted_at,
        autoSubmitted: a.auto_submitted,
        obtained: r?.obtained_marks ?? null, total: r?.total_marks ?? t?.total_marks ?? null,
        percent: r?.percent ?? null, correct: r?.correct_count ?? null,
        incorrect: r?.incorrect_count ?? null, unattempted: r?.unanswered_count ?? null
      };
    });
    return { ok: true, items };
  },

  // ------------------------------------------------------------------ AI assistant
  async assistant(body, req) {
    requireFields(body, ['question']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    const question = String(body.question || '').trim().slice(0, 2000);
    if (question.length < 3) throw new HttpError(400, 'Please type a question.');
    const general = await getSetting(sb, 'general', {});
    const limit = Number(general.assistantDailyLimit ?? 50);
    const usageKey = `assistant:${student.student_id}:${new Date().toISOString().slice(0, 10)}`;
    const { data: usage } = await sb.from('usage_stats').select('count').eq('key', usageKey).maybeSingle();
    if ((usage?.count || 0) >= limit) {
      throw new HttpError(422, `You have used your ${limit} AI questions for today. Try again tomorrow.`);
    }

    const enrolled = await enrolledCourseIds(sb, student.student_id);
    if (!enrolled.length) throw new HttpError(403, 'No courses are assigned to you yet.');

    let courseIds = enrolled;
    let pdfFilter = null;
    if (body.pdfId) {
      const { data: pdf } = await sb.from('pdf_documents').select('id, title, course_id').eq('id', body.pdfId).maybeSingle();
      if (!pdf || !enrolled.includes(pdf.course_id)) throw new HttpError(403, 'You cannot access this document.');
      courseIds = [pdf.course_id];
      pdfFilter = pdf.id;
    } else if (body.courseId) {
      if (!enrolled.includes(body.courseId)) throw new HttpError(403, 'You are not assigned to this course.');
      courseIds = [body.courseId];
    }

    const { data: hits, error } = await sb.rpc('search_chunks', {
      p_course_ids: courseIds, p_query: question, p_limit: 8
    });
    if (error) throw new HttpError(500, 'Knowledge search failed');
    let ctx = hits || [];
    if (pdfFilter) ctx = ctx.filter((c) => c.pdf_id === pdfFilter);

    if (!ctx.length) {
      return { ok: true, found: false, answer: NOT_FOUND_MESSAGE, sources: [] };
    }

    // Answer with OpenAI when available; otherwise (or on any OpenAI failure)
    // the built-in offline engine extracts the matching sentences and cites them.
    let answerText = null;
    let offlineSources = null;
    const runOffline = () => {
      const r = offlineAnswer(question, ctx.map((c) => ({
        content: c.content, page_start: c.page_start, page_end: c.page_end, pdf_title: c.pdf_title
      })));
      if (!r.found) return null;
      answerText = r.answer;
      offlineSources = r.sources || [];
      return true;
    };
    if (aiConfigured()) {
      try {
        const context = ctx.map((c, i) =>
          `[${i + 1}] Source: "${c.pdf_title}" (pages ${c.page_start ?? '?'}–${c.page_end ?? '?'})\n${String(c.content).slice(0, 2400)}`
        ).join('\n\n');
        answerText = await chat([
          { role: 'system', content: 'You are a study assistant for students. Answer ONLY using the provided context from their course PDFs. Be clear and simple. Cite sources as "PDF name, page N" where you used them. If the context does not contain the answer, say exactly that you could not find it in the course material — never invent content.' },
          { role: 'user', content: `CONTEXT FROM COURSE PDFs:\n\n${context}\n\nSTUDENT QUESTION: ${question}` }
        ], { maxTokens: 900, temperature: 0.3, timeoutMs: 50000 });
      } catch (e) {
        console.warn('[assistant] OpenAI unavailable — using offline engine:', e.message);
        if (runOffline() === null) return { ok: true, found: false, answer: NOT_FOUND_MESSAGE, sources: [] };
      }
    } else if (runOffline() === null) {
      return { ok: true, found: false, answer: NOT_FOUND_MESSAGE, sources: [] };
    }

    await sb.from('usage_stats').upsert({ key: usageKey, count: (usage?.count || 0) + 1, updated_at: new Date().toISOString() }, { onConflict: 'key' });

    let sources = offlineSources;
    if (!sources) {
      const seen = new Set();
      sources = [];
      for (const c of ctx) {
        const k = `${c.pdf_title}|${c.page_start}`;
        if (seen.has(k)) continue;
        seen.add(k);
        sources.push({ title: c.pdf_title, page: c.page_start });
        if (sources.length >= 5) break;
      }
    }
    return { ok: true, found: true, answer: String(answerText).slice(0, 6000), sources, remainingToday: limit - ((usage?.count || 0) + 1) };
  },

  /** Settings visible to students (theme-neutral info). */
  async 'public-settings'() {
    const sb = serviceClient();
    const general = await getSetting(sb, 'general', {});
    return { ok: true, siteName: general.siteName || 'EduPortal', assistantLimit: general.assistantDailyLimit ?? 50 };
  }
};

function publicTest(t) {
  return {
    id: t.id, title: t.title, mode: t.mode, durationMinutes: t.duration_minutes,
    totalMarks: t.total_marks, difficulty: t.difficulty, courseId: t.course_id
  };
}

export default makeHandler(routes);
