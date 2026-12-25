// Admin API route table — part 2: test management, results, performance analytics.
import { HttpError, logActivity, requireFields, isUuid, first } from './util.js';
import { serviceClient } from './supabase.js';
import { requireAdmin } from './session.js';
import { generateQuestions, fetchCorpus, persistQuestions, QUESTION_TYPES } from './testgen.js';

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function loadTest(sb, testId) {
  const { data, error } = await sb.from('tests').select('*, courses(name, icon)').eq('id', testId).maybeSingle();
  if (error || !data) throw new HttpError(404, 'Test not found');
  const course = Array.isArray(data.courses) ? data.courses[0] : data.courses;
  return { ...data, courseName: course?.name || '', courseIcon: course?.icon || '📘' };
}

async function assertPdfsInCourse(sb, courseId, pdfIds) {
  const { data } = await sb.from('pdf_documents').select('id').eq('course_id', courseId).in('id', pdfIds);
  if (!data || data.length !== pdfIds.length) throw new HttpError(400, 'One or more selected PDFs do not belong to this course.');
}

export const adminTestRoutes = {
  async 'tests-list'(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    let q = sb.from('tests').select(`
      id, title, mode, status, question_count, total_marks, duration_minutes, difficulty,
      question_types, available_from, available_until, assigned_to_course, created_at, created_by_student,
      course_id, courses(name, icon), created_by_admin,
      test_questions(count), test_assignments(count)
    `).order('created_at', { ascending: false }).limit(300);
    if (body.courseId) q = q.eq('course_id', body.courseId);
    const { data, error } = await q;
    if (error) throw new HttpError(500, `Could not load tests: ${error.message}`);

    const attemptsQ = await sb.from('test_attempts').select('test_id, status');
    const attCount = {};
    for (const a of attemptsQ.data || []) attCount[a.test_id] = (attCount[a.test_id] || 0) + 1;

    const items = (data || []).map((t) => {
      const course = Array.isArray(t.courses) ? t.courses[0] : t.courses;
      const qc = Array.isArray(t.test_questions) ? (t.test_questions[0]?.count ?? 0) : (t.test_questions?.count ?? 0);
      const ac = Array.isArray(t.test_assignments) ? (t.test_assignments[0]?.count ?? 0) : (t.test_assignments?.count ?? 0);
      return {
        id: t.id, title: t.title, mode: t.mode, status: t.status,
        questionCount: t.question_count ?? qc, totalMarks: t.total_marks,
        durationMinutes: t.duration_minutes, difficulty: t.difficulty,
        questionTypes: t.question_types, availableFrom: t.available_from, availableUntil: t.available_until,
        assignedToCourse: t.assigned_to_course, assignedCount: ac,
        attempts: attCount[t.id] || 0,
        courseId: t.course_id, courseName: course?.name || '', courseIcon: course?.icon || '📘',
        createdAt: t.created_at, isMine: Boolean(t.created_by_admin)
      };
    });
    return { ok: true, items };
  },

  async 'test-get'(body, req) {
    requireFields(body, ['testId']);
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const test = await loadTest(sb, body.testId);

    const [questions, attempts] = await Promise.all([
      sb.from('test_questions').select('*').eq('test_id', body.testId).order('seq'),
      sb.from('test_attempts').select(`
        id, student_id, status, started_at, submitted_at, auto_submitted,
        student_accounts(profiles(full_name)),
        test_results(obtained_marks, total_marks, percent, correct_count, incorrect_count, unanswered_count)
      `).eq('test_id', body.testId).order('submitted_at', { ascending: false, nullsFirst: false })
    ]);

    const attemptItems = (attempts.data || []).map((a) => {
      const prof = first(a.student_accounts?.profiles);
      const r = first(a.test_results);
      return {
        attemptId: a.id, studentId: a.student_id, studentName: prof?.full_name || '',
        status: a.status, submittedAt: a.submitted_at, autoSubmitted: a.auto_submitted,
        obtained: r?.obtained_marks ?? null, total: r?.total_marks ?? test.total_marks,
        percent: r?.percent ?? null, correct: r?.correct_count ?? null,
        incorrect: r?.incorrect_count ?? null, unattempted: r?.unanswered_count ?? null
      };
    });

    return { ok: true, test, questions: questions.data || [], attempts: attemptItems };
  },

  /** AI-generate an ADMIN-ASSIGNED test. */
  async 'test-generate'(body, req) {
    requireFields(body, ['courseId', 'title']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);

    const courseId = body.courseId;
    if (!isUuid(courseId)) throw new HttpError(400, 'Invalid course');
    let pdfIds = Array.isArray(body.pdfIds) ? body.pdfIds.filter(isUuid) : [];
    const { data: allPdfs } = await sb.from('pdf_documents').select('id').eq('course_id', courseId).eq('status', 'ACTIVE');
    if (!pdfIds.length) pdfIds = (allPdfs || []).map((p) => p.id);
    if (!pdfIds.length) throw new HttpError(400, 'This course has no PDFs yet.');
    await assertPdfsInCourse(sb, courseId, pdfIds);

    const count = Math.min(50, Math.max(5, Number(body.questionCount) || 10));
    const duration = Math.min(240, Math.max(5, Number(body.durationMinutes) || 30));
    const difficulty = ['EASY', 'MEDIUM', 'HARD', 'MIXED'].includes(body.difficulty) ? body.difficulty : 'MIXED';
    const types = (Array.isArray(body.questionTypes) ? body.questionTypes : []).filter((t) => QUESTION_TYPES.includes(t));
    const { data: course } = await sb.from('courses').select('name').eq('id', courseId).single();

    const { data: test, error } = await sb.from('tests').insert({
      course_id: courseId,
      title: String(body.title).trim().slice(0, 200),
      mode: 'ASSIGNED',
      created_by_admin: admin.id,
      source_pdf_ids: pdfIds,
      question_count: count,
      duration_minutes: duration,
      difficulty,
      question_types: types.length ? types : ['MCQ', 'TRUE_FALSE', 'FILL_BLANK', 'SHORT'],
      status: 'GENERATING',
      available_from: body.availableFrom || new Date().toISOString(),
      available_until: body.availableUntil || null,
      assigned_to_course: body.assignedTo !== 'students'
    }).select('*').single();
    if (error) throw new HttpError(500, `Could not create test: ${error.message}`);

    try {
      const { corpus, titleById, pageTexts } = await fetchCorpus(sb, pdfIds);
      const questions = await generateQuestions({
        courseName: course?.name, corpus, count, difficulty,
        types: test.question_types, durationMinutes: duration, pageTexts
      });
      await persistQuestions(sb, test.id, questions, titleById);

      if (body.assignedTo === 'students') {
        const ids = Array.isArray(body.studentIds) ? body.studentIds.slice(0, 500) : [];
        if (!ids.length) throw new HttpError(400, 'Select at least one student for this test');
        await sb.from('test_assignments').upsert(
          ids.map((sid) => ({ test_id: test.id, student_id: sid })),
          { onConflict: 'test_id,student_id', ignoreDuplicates: true }
        );
        await sb.from('tests').update({ assigned_to_course: false }).eq('id', test.id);
      }

      await sb.from('tests').update({ status: 'ACTIVE' }).eq('id', test.id);
      await logActivity(sb, 'admin', admin.admin_user_id, 'test.generated', { testId: test.id, count: questions.length });
      return { ok: true, testId: test.id, questionCount: questions.length, message: 'Test generated and assigned.' };
    } catch (e) {
      await sb.from('tests').update({ status: 'FAILED', error: e.message }).eq('id', test.id);
      throw e;
    }
  },

  /** Create a test by hand (manual question entry). */
  async 'test-create-manual'(body, req) {
    requireFields(body, ['courseId', 'title']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const rawQs = Array.isArray(body.questions) ? body.questions : [];
    if (!rawQs.length) throw new HttpError(400, 'Add at least one question');
    if (rawQs.length > 100) throw new HttpError(400, 'Maximum 100 questions per test');

    const questions = [];
    for (const q of rawQs) {
      const type = String(q.type || '').toUpperCase();
      if (!QUESTION_TYPES.includes(type)) throw new HttpError(400, `Invalid question type: ${type}`);
      const question = String(q.question || '').trim();
      if (question.length < 3) throw new HttpError(400, 'Every question needs text');
      const correct = String(q.correct_answer || q.correct || '').trim();
      if (!correct) throw new HttpError(400, `Missing answer for: ${question.slice(0, 40)}...`);
      let options = null;
      if (type === 'MCQ') {
        options = (Array.isArray(q.options) ? q.options : []).map((o) => String(o).trim()).filter(Boolean);
        if (options.length < 2) throw new HttpError(400, 'MCQ needs at least 2 options');
      } else if (type === 'TRUE_FALSE') options = ['True', 'False'];
      questions.push({
        type, question, options, correct_answer: correct,
        marks: Math.min(20, Math.max(0.5, Number(q.marks) || 1)),
        topic: String(q.topic || 'General').slice(0, 120),
        explanation: String(q.explanation || '').slice(0, 2000),
        source_page: Number(q.source_page) > 0 ? Math.floor(Number(q.source_page)) : null
      });
    }

    const duration = Math.min(360, Math.max(5, Number(body.durationMinutes) || 30));
    const { data: test, error } = await sb.from('tests').insert({
      course_id: body.courseId,
      title: String(body.title).trim().slice(0, 200),
      mode: 'ASSIGNED',
      created_by_admin: admin.id,
      source_pdf_ids: Array.isArray(body.pdfIds) ? body.pdfIds : [],
      question_count: questions.length,
      duration_minutes: duration,
      difficulty: ['EASY', 'MEDIUM', 'HARD', 'MIXED'].includes(body.difficulty) ? body.difficulty : 'MIXED',
      question_types: [...new Set(questions.map((q) => q.type))],
      status: 'ACTIVE',
      available_from: body.availableFrom || new Date().toISOString(),
      available_until: body.availableUntil || null,
      assigned_to_course: body.assignedTo !== 'students',
      total_marks: questions.reduce((s, q) => s + q.marks, 0)
    }).select('*').single();
    if (error) throw new HttpError(500, `Could not create test: ${error.message}`);

    const rows = questions.map((q, i) => ({ ...q, test_id: test.id, seq: i + 1 }));
    const { error: qErr } = await sb.from('test_questions').insert(rows);
    if (qErr) {
      await sb.from('tests').delete().eq('id', test.id);
      throw new HttpError(500, `Could not save questions: ${qErr.message}`);
    }
    if (body.assignedTo === 'students') {
      const ids = Array.isArray(body.studentIds) ? body.studentIds.slice(0, 500) : [];
      if (!ids.length) { await sb.from('tests').delete().eq('id', test.id); throw new HttpError(400, 'Select at least one student'); }
      await sb.from('test_assignments').upsert(
        ids.map((sid) => ({ test_id: test.id, student_id: sid })),
        { onConflict: 'test_id,student_id', ignoreDuplicates: true }
      );
      await sb.from('tests').update({ assigned_to_course: false }).eq('id', test.id);
    }
    await logActivity(sb, 'admin', admin.admin_user_id, 'test.created_manual', { testId: test.id, count: questions.length });
    return { ok: true, testId: test.id, message: 'Test created.' };
  },

  async 'test-assign'(body, req) {
    requireFields(body, ['testId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const patch = {};
    if (body.availableFrom !== undefined) patch.available_from = body.availableFrom || null;
    if (body.availableUntil !== undefined) patch.available_until = body.availableUntil || null;
    if (body.status !== undefined) {
      if (!['ACTIVE', 'CLOSED', 'READY'].includes(body.status)) throw new HttpError(400, 'Invalid status');
      patch.status = body.status;
    }
    if (body.mode === 'course') {
      patch.assigned_to_course = true;
      await sb.from('test_assignments').delete().eq('test_id', body.testId);
    } else if (body.mode === 'students') {
      patch.assigned_to_course = false;
      const ids = Array.isArray(body.studentIds) ? body.studentIds.slice(0, 500) : [];
      if (!ids.length) throw new HttpError(400, 'Select at least one student');
      await sb.from('test_assignments').delete().eq('test_id', body.testId);
      await sb.from('test_assignments').upsert(
        ids.map((sid) => ({ test_id: body.testId, student_id: sid })),
        { onConflict: 'test_id,student_id', ignoreDuplicates: true }
      );
    }
    if (Object.keys(patch).length) {
      const { error } = await sb.from('tests').update(patch).eq('id', body.testId);
      if (error) throw new HttpError(500, 'Update failed');
    }
    await logActivity(sb, 'admin', admin.admin_user_id, 'test.assigned', { testId: body.testId, mode: body.mode });
    return { ok: true };
  },

  async 'test-close'(body, req) {
    requireFields(body, ['testId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    await sb.from('tests').update({ status: 'CLOSED' }).eq('id', body.testId);
    await logActivity(sb, 'admin', admin.admin_user_id, 'test.closed', { testId: body.testId });
    return { ok: true, message: 'Test closed.' };
  },

  async 'test-delete'(body, req) {
    requireFields(body, ['testId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const { error } = await sb.from('tests').delete().eq('id', body.testId);
    if (error) throw new HttpError(500, 'Delete failed');
    await logActivity(sb, 'admin', admin.admin_user_id, 'test.deleted', { testId: body.testId });
    return { ok: true, message: 'Test deleted.' };
  },

  /** Downloadable question paper (no answers) as a printable HTML document. */
  async 'test-paper'(body, req) {
    requireFields(body, ['testId']);
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const test = await loadTest(sb, body.testId);
    const { data: questions } = await sb.from('test_questions').select('*').eq('test_id', test.id).order('seq');
    const html = buildPaperHtml(test, questions || [], false);
    await logActivity(sb, 'admin', (await requireAdmin(req, sb)).admin_user_id, 'test.paper_downloaded', { testId: test.id });
    return { ok: true, html, filename: `${slug(test.title)}-question-paper.html` };
  },

  /** Downloadable answer key with explanations. */
  async 'test-key'(body, req) {
    requireFields(body, ['testId']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const test = await loadTest(sb, body.testId);
    const { data: questions } = await sb.from('test_questions').select('*').eq('test_id', test.id).order('seq');
    const html = buildPaperHtml(test, questions || [], true);
    await logActivity(sb, 'admin', admin.admin_user_id, 'test.answer_key_downloaded', { testId: test.id });
    return { ok: true, html, filename: `${slug(test.title)}-answer-key.html` };
  },

  // ------------------------------------------------------------------ results
  async 'attempts-list'(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    let q = sb.from('test_attempts').select(`
      id, test_id, student_id, status, started_at, submitted_at, auto_submitted,
      student_accounts(profiles(full_name)),
      tests(title, mode, course_id, duration_minutes, total_marks, courses(name))
    `).order('created_at', { ascending: false }).limit(500);
    if (body.testId) q = q.eq('test_id', body.testId);
    if (body.studentId) q = q.eq('student_id', body.studentId);
    if (body.courseId) q = q.eq('tests.course_id', body.courseId);
    const { data, error } = await q;
    if (error) throw new HttpError(500, `Could not load attempts: ${error.message}`);

    const ids = (data || []).map((a) => a.id);
    const res = ids.length
      ? await sb.from('test_results').select('attempt_id, obtained_marks, total_marks, percent, correct_count, incorrect_count, unanswered_count').in('attempt_id', ids)
      : { data: [] };
    const byAttempt = new Map((res.data || []).map((r) => [r.attempt_id, r]));

    const items = (data || []).map((a) => {
      const t = first(a.tests);
      const prof = first(a.student_accounts?.profiles);
      const r = byAttempt.get(a.id);
      return {
        attemptId: a.id, testId: a.test_id, testTitle: t?.title || '',
        courseName: first(t?.courses)?.name || '', mode: t?.mode || '',
        studentId: a.student_id, studentName: prof?.full_name || '',
        status: a.status, startedAt: a.started_at, submittedAt: a.submitted_at,
        autoSubmitted: a.auto_submitted,
        obtained: r?.obtained_marks ?? null, total: r?.total_marks ?? t?.total_marks ?? null,
        percent: r?.percent ?? null, correct: r?.correct_count ?? null,
        incorrect: r?.incorrect_count ?? null, unattempted: r?.unanswered_count ?? null
      };
    });
    return { ok: true, items };
  },

  async 'attempt-detail'(body, req) {
    requireFields(body, ['attemptId']);
    const sb = serviceClient();
    await requireAdmin(req, sb);
    const { data: attempt, error } = await sb.from('test_attempts').select(`
      *, student_accounts(profiles(full_name)), tests(title, course_id, duration_minutes, total_marks, mode, courses(name))
    `).eq('id', body.attemptId).maybeSingle();
    if (!attempt) throw new HttpError(404, 'Attempt not found');
    const [questions, answers, result] = await Promise.all([
      sb.from('test_questions').select('*').eq('test_id', attempt.test_id).order('seq'),
      sb.from('attempt_answers').select('*').eq('attempt_id', attempt.id),
      sb.from('test_results').select('*').eq('attempt_id', attempt.id).maybeSingle()
    ]);
    const ansByQ = new Map((answers.data || []).map((a) => [a.question_id, a]));
    return {
      ok: true,
      attempt: {
        id: attempt.id, status: attempt.status, startedAt: attempt.started_at,
        submittedAt: attempt.submitted_at, autoSubmitted: attempt.auto_submitted,
        studentId: attempt.student_id,
        studentName: first(first(attempt.student_accounts)?.profiles)?.full_name || '',
        test: (() => { const t = first(attempt.tests); if (t) t.courses = first(t.courses); return t; })()
      },
      questions: (questions.data || []).map((q) => ({
        ...q,
        studentAnswer: ansByQ.get(q.id)?.answer ?? null,
        marksAwarded: ansByQ.get(q.id)?.marks_awarded ?? null,
        isCorrect: ansByQ.get(q.id)?.is_correct ?? null,
        aiFeedback: ansByQ.get(q.id)?.ai_feedback ?? null
      })),
      result: result.data || null
    };
  },

  // ------------------------------------------------------------------ analytics
  async 'analytics-overview'(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);

    const [results, attempts, assignments, perf, courses, progress] = await Promise.all([
      sb.from('test_results').select('percent, evaluated_at, obtained_marks, total_marks'),
      sb.from('test_attempts').select('created_at, submitted_at, status'),
      sb.from('course_assignments').select('course_id, student_id'),
      sb.from('performance_records').select('student_id, course_id, percent, avg_score, tests_attempted, best_score, students:student_accounts!inner(status)'),
      sb.from('courses').select('id, name, icon, status'),
      sb.from('reading_progress').select('course_id, status')
    ]);

    // score buckets
    const buckets = { '0-39': 0, '40-59': 0, '60-79': 0, '80-100': 0 };
    for (const r of results.data || []) {
      const p = Number(r.percent) || 0;
      if (p < 40) buckets['0-39']++;
      else if (p < 60) buckets['40-59']++;
      else if (p < 80) buckets['60-79']++;
      else buckets['80-100']++;
    }

    // last 14 days attempt trend
    const days = [];
    const now = new Date();
    for (let i = 13; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400000);
      days.push({ day: d.toISOString().slice(5, 10), count: 0 });
    }
    const dayIndex = new Map(days.map((d, i) => [d.day, i]));
    for (const a of attempts.data || []) {
      const when = a.submitted_at || a.created_at;
      if (!when) continue;
      const key = String(when).slice(5, 10);
      const idx = dayIndex.get(key);
      if (idx !== undefined && a.status !== 'IN_PROGRESS') days[idx].count++;
    }

    // per-course stats
    const courseStats = (courses.data || []).map((c) => {
      const studs = new Set((assignments.data || []).filter((a) => a.course_id === c.id).map((a) => a.student_id));
      const prs = (perf.data || []).filter((p) => p.course_id === c.id);
      const tested = prs.filter((p) => p.tests_attempted > 0);
      const pdfDone = (progress.data || []).filter((p) => p.course_id === c.id && p.status === 'COMPLETED').length;
      const pdfAll = (progress.data || []).filter((p) => p.course_id === c.id).length;
      return {
        id: c.id, name: c.name, icon: c.icon, status: c.status,
        students: studs.size,
        avgScore: tested.length ? Math.round((tested.reduce((a, p) => a + Number(p.avg_score || 0), 0) / tested.length) * 100) / 100 : null,
        avgProgress: prs.length ? Math.round((prs.reduce((a, p) => a + Number(p.percent || 0), 0) / prs.length) * 100) / 100 : 0,
        pdfsRead: pdfDone, readings: pdfAll
      };
    });

    // top students
    const byStudent = new Map();
    for (const p of perf.data || []) {
      if (first(p.students)?.status !== 'ACTIVE') continue;
      const cur = byStudent.get(p.student_id) || { studentId: p.student_id, scores: [], progress: [], tests: 0 };
      if (p.tests_attempted > 0) cur.scores.push(Number(p.avg_score) || 0);
      cur.progress.push(Number(p.percent) || 0);
      cur.tests += p.tests_attempted || 0;
      byStudent.set(p.student_id, cur);
    }
    const { data: profiles } = await sb.from('student_accounts').select('student_id, profiles(full_name)').limit(2000);
    const nameById = new Map((profiles || []).map((s) => [s.student_id, first(s.profiles)?.full_name || s.student_id]));
    const topStudents = [...byStudent.values()]
      .map((s) => ({
        studentId: s.studentId,
        name: nameById.get(s.studentId) || s.studentId,
        avgScore: s.scores.length ? Math.round((s.scores.reduce((a, b) => a + b, 0) / s.scores.length) * 100) / 100 : 0,
        tests: s.tests,
        progress: s.progress.length ? Math.round((s.progress.reduce((a, b) => a + b, 0) / s.progress.length) * 100) / 100 : 0
      }))
      .sort((a, b) => b.avgScore - a.avgScore || b.tests - a.tests)
      .slice(0, 10);

    // weak topics across the platform
    const topicAgg = {};
    const { data: recentResults } = await sb.from('test_results').select('topic_breakdown').order('evaluated_at', { ascending: false }).limit(300);
    for (const r of recentResults || []) {
      for (const t of r.topic_breakdown || []) {
        if (!t?.topic) continue;
        const a = topicAgg[t.topic] || { topic: t.topic, obtained: 0, total: 0 };
        a.obtained += Number(t.obtained) || 0;
        a.total += Number(t.total) || 0;
        topicAgg[t.topic] = a;
      }
    }
    const weakTopics = Object.values(topicAgg)
      .filter((t) => t.total >= 3)
      .map((t) => ({ topic: t.topic, percent: Math.round((t.obtained / t.total) * 100) }))
      .sort((a, b) => a.percent - b.percent)
      .slice(0, 8);

    const scores = (results.data || []).map((r) => Number(r.percent) || 0);
    return {
      ok: true,
      scoreBuckets: buckets,
      attemptsTrend: days,
      courseStats,
      topStudents,
      weakTopics,
      overall: {
        totalResults: scores.length,
        averagePercent: scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) / 100 : 0
      }
    };
  },

  async 'analytics-student'(body, req) {
    requireFields(body, ['studentId']);
    const sb = serviceClient();
    await requireAdmin(req, sb);

    const [perf, attempts, progress] = await Promise.all([
      sb.from('performance_records').select('*, courses(name, icon)').eq('student_id', body.studentId),
      sb.from('test_attempts').select(`
        id, test_id, status, submitted_at, created_at,
        tests(title, course_id, courses(name)),
        test_results(percent, obtained_marks, total_marks, topic_breakdown, strong_topics, weak_topics)
      `).eq('student_id', body.studentId).order('created_at', { ascending: false }).limit(100),
      sb.from('reading_progress').select('*, pdf_documents(title, sort_order), courses(name)').eq('student_id', body.studentId)
        .order('last_accessed_at', { ascending: false }).limit(200)
    ]);

    // topic mastery across all evaluated attempts
    const topicAgg = {};
    const strong = new Set(), weak = new Set();
    const history = [];
    for (const a of attempts.data || []) {
      const r = first(a.test_results);
      const at = first(a.tests);
      if (r) {
        history.push({
          attemptId: a.id, testId: a.test_id, title: at?.title || '',
          courseName: first(at?.courses)?.name || '', percent: r.percent,
          obtained: r.obtained_marks, total: r.total_marks, date: a.submitted_at || a.created_at
        });
        for (const t of r.topic_breakdown || []) {
          if (!t?.topic) continue;
          const agg = topicAgg[t.topic] || { topic: t.topic, obtained: 0, total: 0 };
          agg.obtained += Number(t.obtained) || 0;
          agg.total += Number(t.total) || 0;
          topicAgg[t.topic] = agg;
        }
        (r.strong_topics || []).forEach((t) => strong.add(t));
        (r.weak_topics || []).forEach((t) => weak.add(t));
      } else if (a.status === 'IN_PROGRESS') {
        const at2 = first(a.tests);
        history.push({ attemptId: a.id, testId: a.test_id, title: at2?.title || '', courseName: first(at2?.courses)?.name || '', percent: null, date: a.created_at, inProgress: true });
      }
    }
    const topics = Object.values(topicAgg)
      .map((t) => ({ ...t, percent: t.total ? Math.round((t.obtained / t.total) * 100) : 0 }))
      .sort((a, b) => a.percent - b.percent);

    const tested = (perf.data || []).filter((p) => p.tests_attempted > 0);
    const allPercents = history.filter((h) => h.percent !== null).map((h) => Number(h.percent));

    return {
      ok: true,
      performance: (perf.data || []).map((p) => {
        const c = Array.isArray(p.courses) ? p.courses[0] : p.courses;
        return { courseId: p.course_id, courseName: c?.name || '', icon: c?.icon || '📘', pdfsTotal: p.pdfs_total, pdfsCompleted: p.pdfs_completed, percent: p.percent, testsAttempted: p.tests_attempted, avgScore: p.avg_score, bestScore: p.best_score };
      }),
      summary: {
        testsAttempted: (perf.data || []).reduce((a, p) => a + (p.tests_attempted || 0), 0),
        avgScore: tested.length ? Math.round((tested.reduce((a, p) => a + Number(p.avg_score || 0), 0) / tested.length) * 100) / 100 : null,
        highest: allPercents.length ? Math.max(...allPercents) : null,
        lowest: allPercents.length ? Math.min(...allPercents) : null,
        readingAverage: (perf.data || []).length
          ? Math.round((perf.data || []).reduce((a, p) => a + Number(p.percent || 0), 0) / (perf.data || []).length) : 0
      },
      topics,
      strongTopics: [...strong],
      weakTopics: [...weak],
      history,
      progress: (progress.data || []).map((p) => ({
        pdfId: p.pdf_id, title: first(p.pdf_documents)?.title || 'PDF', courseName: first(p.courses)?.name || '',
        status: p.status, percent: p.percent, lastPage: p.last_page, accessedAt: p.last_accessed_at
      }))
    };
  }
};

function slug(s) {
  return String(s || 'test').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'test';
}

function buildPaperHtml(test, questions, withAnswers) {
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const rows = questions.map((q, i) => {
    const opts = (q.options || []).map((o, j) => `<li>${esc(o)}</li>`).join('');
    const answer = withAnswers
      ? `<div class="ans"><strong>Answer:</strong> ${esc(q.correct_answer)}${q.explanation ? `<br><strong>Explanation:</strong> ${esc(q.explanation)}` : ''}</div>`
      : '';
    return `<div class="q"><span class="n">${i + 1}.</span> ${esc(q.question)}
      ${opts ? `<ol type="A">${opts}</ol>` : ''}
      ${answer}
      <span class="mk">[${q.marks} mark${q.marks === 1 ? '' : 's'}] · ${esc(q.type)}${q.topic ? ' · ' + esc(q.topic) : ''}</span></div>`;
  }).join('\n');

  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(test.title)}</title>
<style>
body{font-family:Georgia,serif;max-width:800px;margin:24px auto;padding:0 16px;color:#111;line-height:1.5}
h1{font-size:22px;margin-bottom:4px} .meta{color:#555;font-size:13px;margin-bottom:18px;border-bottom:2px solid #333;padding-bottom:10px}
.q{margin:0 0 18px;page-break-inside:avoid} .n{font-weight:bold} ol{margin:6px 0 6px 22px}
.ans{background:#f4f6ff;border-left:3px solid #4f6ef7;padding:6px 10px;margin-top:6px;font-size:14px}
.mk{display:block;color:#777;font-size:12px;margin-top:4px}
@media print{body{margin:0}}
</style></head><body>
<h1>${withAnswers ? 'ANSWER KEY — ' : 'QUESTION PAPER — '}${esc(test.title)}</h1>
<div class="meta">Course: ${esc(test.courseName)} · Questions: ${questions.length} · Total marks: ${esc(test.total_marks)} · Duration: ${test.duration_minutes} minutes · Difficulty: ${esc(test.difficulty)}<br>Generated: ${now}</div>
${rows}
</body></html>`;
}
