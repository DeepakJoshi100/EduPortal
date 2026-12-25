// POST /api/ai-test — student practice-test generation (AI).
// Sources are restricted to PDFs the student is enrolled in; by default only
// PDFs the student has COMPLETED reading. Unread PDFs are only included when
// the student explicitly opts in (allowUnread: true).
import { makeHandler, HttpError, requireFields, isUuid, logActivity } from './lib/util.js';
import { serviceClient, requireStudent, assertEnrolled } from './lib/supabase.js';
import { generateQuestions, fetchCorpus, persistQuestions, QUESTION_TYPES } from './lib/testgen.js';
import { aiConfigured } from './lib/ai.js';
import { getSetting } from './lib/settings.js';

const DAILY_PRACTICE_LIMIT = 30;

async function dailyCount(sb, key, limit) {
  const rowKey = `${key}:${new Date().toISOString().slice(0, 10)}`;
  const { data } = await sb.from('usage_stats').select('count').eq('key', rowKey).maybeSingle();
  const used = data?.count || 0;
  if (used >= limit) throw new HttpError(429, `Daily limit reached (${limit} practice tests per day). Try again tomorrow.`);
  await sb.from('usage_stats').upsert({ key: rowKey, count: used + 1, updated_at: new Date().toISOString() }, { onConflict: 'key' });
}

const routes = {
  async generate(body, req) {
    requireFields(body, ['courseId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    await assertEnrolled(sb, student.student_id, body.courseId);

    await dailyCount(sb, `practicegen:${student.student_id}`, DAILY_PRACTICE_LIMIT);

    const count = Math.min(30, Math.max(5, Number(body.questionCount) || 10));
    const duration = Math.min(120, Math.max(5, Number(body.durationMinutes) || 30));
    const difficulty = ['EASY', 'MEDIUM', 'HARD', 'MIXED'].includes(body.difficulty) ? body.difficulty : 'MIXED';
    const types = (Array.isArray(body.questionTypes) ? body.questionTypes : []).filter((t) => QUESTION_TYPES.includes(t));

    // --- validate requested PDFs against the enrolled course ---
    let pdfIds = (Array.isArray(body.pdfIds) ? body.pdfIds : []).filter(isUuid);
    const { data: coursePdfs } = await sb.from('pdf_documents')
      .select('id, title').eq('course_id', body.courseId).eq('status', 'ACTIVE').order('sort_order');
    const coursePdfIds = new Set((coursePdfs || []).map((p) => p.id));
    for (const id of pdfIds) {
      if (!coursePdfIds.has(id)) throw new HttpError(403, 'One of the selected PDFs is not part of this course.');
    }

    // --- default source = PDFs the student has completed reading ---
    const { data: completed } = await sb.from('reading_progress')
      .select('pdf_id').eq('student_id', student.student_id).eq('course_id', body.courseId).eq('status', 'COMPLETED');
    const completedIds = new Set((completed || []).map((r) => r.pdf_id));

    if (!pdfIds.length) {
      pdfIds = [...completedIds];
      if (!pdfIds.length) {
        throw new HttpError(409, 'Finish reading at least one PDF first — or explicitly select the PDFs you want to be tested on.');
      }
    } else if (!body.allowUnread) {
      const filtered = pdfIds.filter((id) => completedIds.has(id));
      if (!filtered.length) {
        throw new HttpError(409, 'None of the selected PDFs are completed yet. Read them first, or tick "Include PDFs I have not finished".');
      }
      pdfIds = filtered;
    }

    const { data: course } = await sb.from('courses').select('name').eq('id', body.courseId).single();
    const title = String(body.title || '').trim() ||
      `${course?.name || 'Practice'} Practice Test — ${new Date().toLocaleDateString()}`;

    const { data: test, error } = await sb.from('tests').insert({
      course_id: body.courseId,
      title: title.slice(0, 200),
      mode: 'PRACTICE',
      created_by_student: student.student_id,
      source_pdf_ids: pdfIds,
      question_count: count,
      duration_minutes: duration,
      difficulty,
      question_types: types.length ? types : ['MCQ', 'TRUE_FALSE', 'FILL_BLANK', 'SHORT'],
      status: 'GENERATING'
    }).select('*').single();
    if (error) throw new HttpError(500, `Could not create test: ${error.message}`);

    try {
      const { corpus, titleById, pageTexts } = await fetchCorpus(sb, pdfIds);
      const questions = await generateQuestions({
        courseName: course?.name, corpus, count, difficulty,
        types: test.question_types, durationMinutes: duration, pageTexts
      });
      await persistQuestions(sb, test.id, questions, titleById);
      await sb.from('tests').update({ status: 'READY' }).eq('id', test.id);
      await logActivity(sb, 'student', student.student_id, 'test.practice_generated', { testId: test.id, count: questions.length });
      return { ok: true, testId: test.id, questionCount: questions.length };
    } catch (e) {
      await sb.from('tests').update({ status: 'FAILED', error: e.message }).eq('id', test.id);
      throw e;
    }
  },

  /** Config + source suggestions for the test generator screen. */
  async config(body, req) {
    requireFields(body, ['courseId']);
    const sb = serviceClient();
    const { student } = await requireStudent(req);
    await assertEnrolled(sb, student.student_id, body.courseId);

    const [pdfs, completed, assignedCount] = await Promise.all([
      sb.from('pdf_documents').select('id, title, sort_order, page_count').eq('course_id', body.courseId).eq('status', 'ACTIVE').order('sort_order'),
      sb.from('reading_progress').select('pdf_id, status, percent').eq('student_id', student.student_id).eq('course_id', body.courseId),
      sb.from('tests').select('id', { count: 'exact', head: true }).eq('course_id', body.courseId).eq('mode', 'ASSIGNED').eq('status', 'ACTIVE')
    ]);
    const progByPdf = new Map((completed.data || []).map((p) => [p.pdf_id, p]));
    const general = await getSetting(sb, 'general', {});
    return {
      ok: true,
      aiConfigured: aiConfigured(),
      dailyLimit: 30,
      assistantLimit: general.assistantDailyLimit ?? 50,
      assignedTests: assignedCount.count || 0,
      pdfs: (pdfs.data || []).map((p) => {
        const pr = progByPdf.get(p.id);
        return {
          id: p.id, title: p.title, sortOrder: p.sort_order, pages: p.page_count,
          status: pr?.status || 'NOT_STARTED',
          percent: Number(pr?.percent || 0),
          completed: pr?.status === 'COMPLETED'
        };
      })
    };
  }
};

export default makeHandler(routes);
