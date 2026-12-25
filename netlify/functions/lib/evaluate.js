// AI test evaluation engine.
//  - Objective questions (MCQ / TRUE-FALSE / FILL-BLANK) are graded locally.
//  - Subjective, programming and numerical answers are graded by AI against
//    the model answer with partial marks + feedback.
//  - Processing happens in small batches so requests stay inside 60 s.
import { chat, aiConfigured } from './ai.js';
import { gradeSubjective } from './offline-ai.js';
import { HttpError } from './http.js';
import { OBJECTIVE_TYPES } from './testgen.js';

const norm = (s) =>
  String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trim();

/** Grade one objective question. Returns 0..marks. */
export function gradeObjective(q, rawAnswer) {
  const marks = Number(q.marks) || 1;
  const a = norm(rawAnswer);
  if (!a) return 0;
  const correct = String(q.correct_answer ?? '');

  if (q.type === 'MCQ') {
    const opts = Array.isArray(q.options) ? q.options : [];
    const cLetter = /^[a-f]\)?\.?\s/i.test(correct) && correct.trim().length <= 3
      ? correct.trim()[0].toLowerCase() : null;
    if (cLetter && !opts.some((o) => norm(o) === norm(correct))) {
      // correct stored as a letter — map the student's option text to it
      const idx = 'abcdef'.indexOf(cLetter);
      const expected = opts[idx] ? norm(opts[idx]) : '';
      return a === expected || a === cLetter ? marks : 0;
    }
    // accept either the full option text or its leading letter
    const cIdx = opts.findIndex((o) => norm(o) === norm(correct));
    if (cIdx >= 0) {
      const letter = 'abcdef'[cIdx];
      if (a === norm(correct) || a === letter || a.startsWith(`${letter})`) || a.startsWith(`${letter}.`)) return marks;
      // also accept when options themselves carry "A) ..." prefixes
      const stripped = opts.map((o) => norm(String(o).replace(/^[a-f][).]\s*/i, '')));
      if (a === stripped[cIdx]) return marks;
      return 0;
    }
    return a === norm(correct) ? marks : 0;
  }

  if (q.type === 'TRUE_FALSE') {
    const t = new Set(['true', 't', 'yes', 'y', '1']);
    const f = new Set(['false', 'f', 'no', 'n', '0']);
    const ca = norm(correct);
    if (t.has(ca)) return t.has(a) ? marks : 0;
    if (f.has(ca)) return f.has(a) ? marks : 0;
    return a === ca ? marks : 0;
  }

  // FILL_BLANK: alternatives separated by |
  const alts = correct.split('|').map((x) => norm(x)).filter(Boolean);
  return alts.includes(a) ? marks : 0;
}

async function aiGradeOne(q, studentAnswer) {
  const max = Number(q.marks) || 1;
  const sys = 'You are a strict but fair examiner. Evaluate the student answer against the model answer/marking scheme. Award partial marks where some but not all required points are present. Respond ONLY with JSON: {"marks":<number 0 to max>,"feedback":"<1-3 sentences: what is correct, what is missing>"}';
  const user = [
    `Question type: ${q.type}`,
    `Topic: ${q.topic || 'General'}`,
    `Question: ${q.question}`,
    `Maximum marks: ${max}`,
    `Model answer / marking scheme: ${q.correct_answer || '(no model answer provided — judge on correctness and completeness)'}`,
    `Student answer: ${studentAnswer || '(not attempted)'}`
  ].join('\n');
  const data = await chat([
    { role: 'system', content: sys },
    { role: 'user', content: user }
  ], { json: true, maxTokens: 500, temperature: 0.1, timeoutMs: 45000 });
  let marks = Number(data?.marks);
  if (!Number.isFinite(marks)) marks = 0;
  marks = Math.max(0, Math.min(max, marks));
  // round to nearest half mark
  marks = Math.round(marks * 2) / 2;
  return { marks, feedback: String(data?.feedback || '').slice(0, 1500) };
}

async function buildSummary(sb, attempt, test, questions, answers) {
  const byQ = new Map(answers.map((a) => [a.question_id, a]));
  const wrong = questions.filter((q) => {
    const a = byQ.get(q.id);
    return a && a.answer && Number(a.marks_awarded) < (Number(q.marks) || 1);
  });
  const total = questions.reduce((s, q) => s + (Number(q.marks) || 1), 0);
  const got = answers.reduce((s, a) => s + (Number(a.marks_awarded) || 0), 0);
  const pct = total ? Math.round((got / total) * 100) : 0;

  if (!aiConfigured() || questions.length === 0) {
    return `You scored ${got} / ${total} (${pct}%). Revise the topics where you lost marks${
      wrong.length ? `: ${[...new Set(wrong.map((q) => q.topic).filter(Boolean))].slice(0, 6).join(', ')}` : ''}.`;
  }
  const wrongLines = wrong.slice(0, 12).map((q) => `- [${q.topic || 'General'}] ${q.question.slice(0, 140)}`);
  try {
    const summary = await chat([
      { role: 'system', content: 'You are a supportive academic coach. In 3-5 sentences, analyse the student result and list concrete revision priorities. Do not invent marks.' },
      { role: 'user', content: `Test: ${test.title}\nScore: ${got}/${total} (${pct}%)\nQuestions lost marks on:\n${wrongLines.join('\n') || '(none)'}\n\nGive: (1) overall performance comment, (2) 2-4 specific revision topics, (3) one study tip.` }
    ], { maxTokens: 350, temperature: 0.5, timeoutMs: 40000 });
    return String(summary).slice(0, 3000);
  } catch {
    return `You scored ${got} / ${total} (${pct}%). Focus your revision on the topics where you lost marks.`;
  }
}

async function finalize(sb, attempt, test, questions, answers) {
  const byQ = new Map(answers.map((a) => [a.question_id, a]));
  const totalMarks = questions.reduce((s, q) => s + (Number(q.marks) || 1), 0);
  const obtained = answers.reduce((s, a) => s + (Number(a.marks_awarded) || 0), 0);
  let correct = 0, incorrect = 0, unanswered = 0;
  const topicMap = {};
  for (const q of questions) {
    const a = byQ.get(q.id);
    const m = Number(q.marks) || 1;
    const got = Number(a?.marks_awarded) || 0;
    const t = topicMap[q.topic || 'General'] || { topic: q.topic || 'General', obtained: 0, total: 0 };
    t.obtained += got; t.total += m; topicMap[q.topic || 'General'] = t;
    if (!a || a.answer === null || a.answer === undefined || String(a.answer).trim() === '') unanswered++;
    else if (got >= m) correct++;
    else incorrect++;
  }
  const topics = Object.values(topicMap);
  const weak = topics.filter((t) => t.total > 0 && (t.obtained / t.total) < 0.5).map((t) => t.topic);
  const strong = topics.filter((t) => t.total > 0 && (t.obtained / t.total) >= 0.75).map((t) => t.topic);
  const percent = totalMarks ? Math.round((obtained / totalMarks) * 10000) / 100 : 0;

  const summary = await buildSummary(sb, attempt, test, questions, answers);

  const { error } = await sb.from('test_results').upsert({
    attempt_id: attempt.id,
    total_marks: totalMarks,
    obtained_marks: obtained,
    percent,
    correct_count: correct,
    incorrect_count: incorrect,
    unanswered_count: unanswered,
    topic_breakdown: topics,
    weak_topics: weak,
    strong_topics: strong,
    ai_summary: summary,
    evaluated_at: new Date().toISOString()
  }, { onConflict: 'attempt_id' });
  if (error) throw new HttpError(500, `Saving result failed: ${error.message}`);

  await sb.from('test_attempts').update({
    status: 'EVALUATED',
    submitted_at: attempt.submitted_at || new Date().toISOString()
  }).eq('id', attempt.id);

  try { await sb.rpc('recompute_performance', { p_student: attempt.student_id, p_course: test.course_id }); } catch { /* best-effort */ }
}

/**
 * Advance evaluation of an attempt by one batch.
 * @returns {{status:string, done:number, total:number}}
 */
export async function runEvaluationBatch(sb, attemptId, { batchSize = 4 } = {}) {
  const { data: attempt, error: aErr } = await sb.from('test_attempts').select('*').eq('id', attemptId).maybeSingle();
  if (aErr || !attempt) throw new HttpError(404, 'Attempt not found');
  if (attempt.status === 'EVALUATED') {
    const { count } = await sb.from('test_questions').select('id', { count: 'exact', head: true }).eq('test_id', attempt.test_id);
    return { status: 'EVALUATED', done: count || 0, total: count || 0 };
  }
  if (!['SUBMITTED', 'EVALUATING'].includes(attempt.status)) {
    throw new HttpError(409, 'This attempt is not submitted yet.');
  }

  const { data: test } = await sb.from('tests').select('*').eq('id', attempt.test_id).maybeSingle();
  const { data: questions } = await sb.from('test_questions').select('*').eq('test_id', attempt.test_id).order('seq');
  const { data: existing } = await sb.from('attempt_answers').select('*').eq('attempt_id', attemptId);
  const list = questions || [];
  const byQ = new Map((existing || []).map((a) => [a.question_id, a]));

  if (attempt.status === 'SUBMITTED') {
    await sb.from('test_attempts').update({ status: 'EVALUATING' }).eq('id', attemptId);
  }

  // --- local grading: objective answers + empty subjective rows ---
  for (const q of list) {
    let ans = byQ.get(q.id);
    if (!ans) {
      const { data: created } = await sb.from('attempt_answers').insert({
        attempt_id: attemptId, question_id: q.id, answer: null, marks_awarded: 0, evaluated_at: new Date().toISOString()
      }).select('*').single();
      if (created) { byQ.set(q.id, created); continue; }
    }
    ans = byQ.get(q.id);
    if (!ans || ans.evaluated_at) continue;
    const isEmpty = ans.answer === null || ans.answer === undefined || String(ans.answer).trim() === '';
    if (OBJECTIVE_TYPES.has(q.type)) {
      const got = isEmpty ? 0 : gradeObjective(q, ans.answer);
      const { data: upd } = await sb.from('attempt_answers').update({
        marks_awarded: got,
        is_correct: !isEmpty && got >= (Number(q.marks) || 1),
        ai_feedback: isEmpty ? 'Not attempted.' : (got >= (Number(q.marks) || 1) ? 'Correct.' : 'Incorrect.'),
        evaluated_at: new Date().toISOString()
      }).eq('id', ans.id).select('*').single();
      if (upd) byQ.set(q.id, upd);
    } else if (isEmpty) {
      const { data: upd } = await sb.from('attempt_answers').update({
        marks_awarded: 0, is_correct: false, ai_feedback: 'Not attempted.',
        evaluated_at: new Date().toISOString()
      }).eq('id', ans.id).select('*').single();
      if (upd) byQ.set(q.id, upd);
    }
  }

  // --- AI batch: subjective answers still pending ---
  const pending = list.filter((q) => {
    if (OBJECTIVE_TYPES.has(q.type)) return false;
    const a = byQ.get(q.id);
    return a && !a.evaluated_at && a.answer && String(a.answer).trim() !== '';
  });

  if (pending.length) {
    for (const q of pending.slice(0, batchSize)) {
      const a = byQ.get(q.id);
      try {
        // OpenAI when available; the deterministic offline rubric otherwise
        // (no key, no credits, rate limit — evaluation never gets stuck).
        let marks, feedback;
        if (aiConfigured()) {
          try { ({ marks, feedback } = await aiGradeOne(q, a.answer)); }
          catch (e) {
            console.warn('[evaluate] OpenAI unavailable — offline grading:', e.message);
            ({ marks, feedback } = gradeSubjective(q, a.answer));
          }
        } else {
          ({ marks, feedback } = gradeSubjective(q, a.answer));
        }
        const { data: upd } = await sb.from('attempt_answers').update({
          marks_awarded: marks,
          is_correct: marks >= (Number(q.marks) || 1),
          ai_feedback: feedback,
          evaluated_at: new Date().toISOString()
        }).eq('id', a.id).select('*').single();
        if (upd) byQ.set(q.id, upd);
      } catch (e) {
        // leave pending for the next batch; report progress
        console.error('ai grade failed', e.message);
        const total = list.length;
        const done = list.filter((q2) => byQ.get(q2.id)?.evaluated_at).length;
        return { status: 'EVALUATING', done, total, retry: true };
      }
    }
  }

  const total = list.length;
  const done = list.filter((q) => byQ.get(q.id)?.evaluated_at).length;

  if (done >= total && total > 0) {
    await finalize(sb, attempt, test, list, [...byQ.values()]);
    return { status: 'EVALUATED', done, total };
  }
  return { status: 'EVALUATING', done, total };
}
