// Shared AI question-generation pipeline (used by admin assigned-tests and
// student practice tests). Always grounds questions in the selected PDFs.
import { chat, aiConfigured } from './ai.js';
import { generateQuestions as offlineGenerate } from './offline-ai.js';
import { HttpError } from './http.js';

export const QUESTION_TYPES = ['MCQ', 'TRUE_FALSE', 'FILL_BLANK', 'VSHORT', 'SHORT', 'LONG', 'PROGRAMMING', 'OUTPUT', 'ERROR_FIND', 'NUMERICAL'];
export const OBJECTIVE_TYPES = new Set(['MCQ', 'TRUE_FALSE', 'FILL_BLANK']);

const TYPE_LABELS = {
  MCQ: 'Multiple choice (4 options)',
  TRUE_FALSE: 'True/False',
  FILL_BLANK: 'Fill in the blank',
  VSHORT: 'Very short answer (1-2 lines)',
  SHORT: 'Short answer (3-5 lines)',
  LONG: 'Long / descriptive answer',
  PROGRAMMING: 'Programming / coding question',
  OUTPUT: 'Predict the output',
  ERROR_FIND: 'Find the error in the given code',
  NUMERICAL: 'Numerical problem with calculation'
};

const DEFAULT_MARKS = {
  MCQ: 1, TRUE_FALSE: 1, FILL_BLANK: 1, VSHORT: 1, SHORT: 2, LONG: 4,
  PROGRAMMING: 5, OUTPUT: 3, ERROR_FIND: 3, NUMERICAL: 3
};

/** Fetch a representative text corpus for the selected PDFs (page-referenced). */
export async function fetchCorpus(sb, pdfIds, { maxChars = 42000 } = {}) {
  if (!pdfIds.length) throw new HttpError(400, 'Select at least one PDF as the test source.');
  const { data: pdfs, error: pErr } = await sb
    .from('pdf_documents').select('id, title, course_id').in('id', pdfIds);
  if (pErr || !pdfs?.length) throw new HttpError(400, 'Selected PDFs were not found.');
  const { data: chunks, error: cErr } = await sb
    .from('pdf_chunks')
    .select('pdf_id, page_start, page_end, content')
    .in('pdf_id', pdfIds)
    .not('analyzed_at', 'is', null)
    .order('pdf_id').order('chunk_index');
  if (cErr) throw new HttpError(500, 'Could not read PDF knowledge index');

  const byPdf = new Map(pdfs.map((p) => [p.id, { pdf: p, chunks: [] }]));
  for (const c of chunks || []) if (byPdf.has(c.pdf_id)) byPdf.get(c.pdf_id).chunks.push(c);

  const per = Math.max(2500, Math.floor(maxChars / pdfs.length));
  const parts = [];
  const titleById = {};
  const pageTexts = []; // page-structured text for the offline engine
  for (const { pdf, chunks: list } of byPdf.values()) {
    titleById[pdf.id] = pdf.title;
    if (!list.length) continue;
    // evenly sample chunks when a PDF is too large for the budget
    const step = Math.max(1, Math.ceil((list.length * 1400) / per));
    const chosen = list.filter((_, i) => i % step === 0);
    const body = chosen
      .map((c) => `[${pdf.title} | pages ${c.page_start ?? '?'}-${c.page_end ?? '?'}]\n${c.content}`)
      .join('\n\n').slice(0, per);
    parts.push(body);
    for (const c of chosen) {
      pageTexts.push({ page: Number(c.page_start) || 1, pdfTitle: pdf.title, text: String(c.content || '').slice(0, 6000) });
    }
  }
  const corpus = parts.join('\n\n---\n\n');
  if (corpus.trim().length < 200) {
    throw new HttpError(409, 'These PDFs have not finished AI processing yet. Ask the administrator to process them first.');
  }
  return { corpus, titleById, pdfTitles: pdfs.map((p) => p.title), pageTexts };
}

function subjectGuidance(courseName) {
  const n = (courseName || '').toLowerCase();
  if (/c\b|programming|java|python|c\+\+|software|code/.test(n))
    return 'For programming subjects: mix conceptual MCQs with coding, output-prediction, find-the-error and debugging questions using realistic code snippets from the material.';
  if (/math|algebra|calculus|geometry|statistic/.test(n))
    return 'For mathematics: include numerical problems with real calculations, formulas and step-by-step solving questions from the material.';
  if (/account|commerce|business|econom/.test(n))
    return 'For accountancy/commerce: include practical problems (journal entries, ledgers, computations as per the material) plus theoretical questions.';
  if (/science|physics|chemistry|biology/.test(n))
    return 'For sciences: include numerical/derivational questions and definition-based conceptual questions from the material.';
  return 'For theoretical subjects: prioritise definitions, comparisons, explanations and descriptive questions from the material.';
}

/** Generate, validate and normalise questions. Returns an array of question rows. */
export async function generateQuestions({ courseName, corpus, count, difficulty, types, durationMinutes, pageTexts }) {
  const wantTypes = (types && types.length ? types : ['MCQ', 'TRUE_FALSE', 'FILL_BLANK', 'SHORT'])
    .filter((t) => QUESTION_TYPES.includes(t));
  if (!wantTypes.length) throw new HttpError(400, 'Choose at least one valid question type.');

  const rules = [
    `Generate up to ${count} questions. ACCURACY IS MORE IMPORTANT THAN QUESTION COUNT: never invent, pad or force a question to reach the count — if the material cannot support ${count} good questions, return fewer.`,
    `Question types (use ONLY these): ${wantTypes.join(', ')}.`,
    `Difficulty level: ${difficulty}.`,
    `Total test duration is ${durationMinutes} minutes — pace the depth/length of answers accordingly.`,
    'SOURCE MATERIAL: use ONLY concepts, definitions, facts, examples, programs and exercises present in the supplied material. Never invent textbook facts, dates, names or definitions. Never build questions from headings, page numbers, table-of-contents entries, fragments or random words. Skip corrupted or unclear portions.',
    'EVERY question must be grammatically correct, complete, specific, relevant to the chapter, test an identifiable learning objective, contain enough information to answer, and be free of duplicates or contradictions.',
    'MCQ: exactly four meaningful options A-D; exactly ONE correct unless marked multiple-select; all distractors must be topically relevant (never random unrelated words); no ambiguity; correct_answer must equal the correct option text exactly.',
    'FILL_BLANK: remove one meaningful term/value/concept from a complete sentence (never articles like "the"/"and"/"is"); one clearly intended answer; set correct_answer to the missing word/phrase (use | to separate acceptable alternatives).',
    'TRUE_FALSE: one complete sentence stating one clear fact, verifiably true or false from the material; correct_answer "True" or "False"; if false, the explanation must contain the corrected statement.',
    'Subjective (VSHORT/SHORT/LONG): a meaningful conceptual question about a concept the material actually explains; model answer must contain only points supported by that material, matched to the marks allotted.',
    'Programming/OUTPUT/ERROR_FIND: verify the syntax and trace the expected output yourself before including the question; no missing headers or unexplained assumptions unless the question explicitly tests them.',
    'Cover DIFFERENT topics across the material. No duplicates and no reworded repeats of the same concept.',
    'Set marks using: MCQ/TRUE_FALSE/FILL_BLANK/VSHORT = 1, SHORT/NUMERICAL/OUTPUT/ERROR_FIND = 2-3, LONG = 4-6, PROGRAMMING = 4-6.',
    'Set topic to a short topic label (e.g. "Loops", "Double Entry").',
    'Set source_pdf_title to one of the provided PDF titles and source_page to the page number where the content appears (best match).',
    'Set explanation to a concise 1-2 sentence justification (for false T/F include the corrected statement; for MCQ say why the key is right).',
    'MANDATORY TWO-STAGE SELF-CHECK before responding — Stage 1 question audit: complete, grammatical, meaningful, chapter-based, level-appropriate, no duplicates, enough information to answer. Stage 2 answer audit: factually correct per the material, answer key matches the options, explanations support the answers, marks appropriate. Rewrite or drop any question failing either check.',
    subjectGuidance(courseName)
  ].join('\n');

  const system = 'You are an expert academic examiner and strict question-paper setter for an online examination platform. You act as a professional examiner, not a random question generator: you only use the provided source material, never invent facts absent from it, and you never publish a question or answer that has not passed your own verification.';
  const user = `SOURCE MATERIAL (extracted from course PDFs):\n\n${corpus}\n\nRULES:\n${rules}\n\nRespond with JSON only: {"questions":[{"type":"MCQ","question":"...","options":["...","...","...","..."],"correct_answer":"...","marks":1,"topic":"...","explanation":"...","source_pdf_title":"...","source_page":1}]}`;

  let collected = [];
  if (aiConfigured()) {
    try {
      for (let attempt = 0; attempt < 2 && collected.length < count; attempt++) {
        const extra = attempt === 1
          ? `\n\nIMPORTANT: Your previous answer produced only ${collected.length} valid questions. Produce ${count} in total now.`
          : '';
        const raw = await chat([
          { role: 'system', content: system },
          { role: 'user', content: user + extra }
        ], { json: true, maxTokens: 4000, temperature: 0.6 });

        const list = Array.isArray(raw?.questions) ? raw.questions : Array.isArray(raw) ? raw : [];
        collected = normaliseQuestions(list, wantTypes, count);
      }
    } catch (e) {
      // No key / no credits / rate limit / bad key → built-in offline engine.
      console.warn('[testgen] OpenAI unavailable — using offline engine:', e.message);
      collected = [];
    }
  }
  if (collected.length < Math.min(count, 3) && Array.isArray(pageTexts) && pageTexts.length) {
    const viaOffline = normaliseQuestions(
      offlineGenerate(pageTexts, { count, types: wantTypes, difficulty: difficulty || 'MIXED' }),
      wantTypes, count
    );
    if (viaOffline.length > collected.length) collected = viaOffline;
  }

  if (collected.length < Math.min(count, 3)) {
    throw new HttpError(502, 'Could not build enough questions from this material — there may not be enough extractable text. Try fewer questions or different PDFs.');
  }
  // trim down to the requested count
  return collected.slice(0, count);
}

function clean(s, max = 4000) {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}
function cleanMultiline(s, max = 8000) {
  return String(s ?? '').replace(/\r/g, '').trim().slice(0, max);
}

export function normaliseQuestions(list, wantTypes, count) {
  const out = [];
  const seen = new Set();
  for (const q of list) {
    if (out.length >= count) break;
    const type = String(q.type || '').toUpperCase();
    if (!QUESTION_TYPES.includes(type)) continue;
    if (wantTypes.length && !wantTypes.includes(type)) continue;
    const question = cleanMultiline(q.question);
    if (question.length < 5) continue;
    const key = type + '|' + question.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);

    let options = null;
    if (type === 'MCQ') {
      options = (Array.isArray(q.options) ? q.options : []).map((o) => clean(o, 300)).filter(Boolean);
      // strict paper rule: exactly four meaningful, unique options
      if (options.length !== 4) continue;
      if (new Set(options.map((o) => o.toLowerCase())).size !== 4) continue;
    } else if (type === 'TRUE_FALSE') {
      options = ['True', 'False'];
    }
    let correct = cleanMultiline(q.correct_answer, 4000);
    if (!correct) continue;
    if (type === 'FILL_BLANK' && correct.length < 2) continue;
    if (type === 'TRUE_FALSE') {
      const c = correct.toLowerCase();
      correct = /^(true|t|yes|1)$/i.test(c) ? 'True' : 'False';
    }
    let marks = Number(q.marks);
    if (!Number.isFinite(marks) || marks <= 0) marks = DEFAULT_MARKS[type];
    marks = Math.min(20, Math.max(0.5, marks));

    out.push({
      type,
      question,
      options,
      correct_answer: correct,
      marks,
      topic: clean(q.topic, 120) || 'General',
      explanation: cleanMultiline(q.explanation, 2000),
      source_pdf_title: clean(q.source_pdf_title, 300) || null,
      source_page: Number.isFinite(Number(q.source_page)) && Number(q.source_page) > 0 ? Math.floor(Number(q.source_page)) : null
    });
  }
  return out;
}

/** Persist questions + total marks on the test row. */
export async function persistQuestions(sb, testId, questions, titleById) {
  const rows = questions.map((q, i) => {
    let pdfId = null;
    if (q.source_pdf_title) {
      const hit = Object.entries(titleById || {}).find(([, t]) =>
        String(t).toLowerCase() === String(q.source_pdf_title).toLowerCase());
      if (hit) pdfId = hit[0];
    }
    if (!pdfId) {
      const first = Object.keys(titleById || {})[0] || null;
      pdfId = first;
    }
    return {
      test_id: testId,
      seq: i + 1,
      type: q.type,
      question: q.question,
      options: q.options,
      correct_answer: q.correct_answer,
      marks: q.marks,
      topic: q.topic,
      explanation: q.explanation,
      source_pdf_id: pdfId,
      source_page: q.source_page
    };
  });
  const { error } = await sb.from('test_questions').insert(rows);
  if (error) throw new HttpError(500, `Could not save questions: ${error.message}`);
  const total = questions.reduce((s, q) => s + q.marks, 0);
  await sb.from('tests').update({ total_marks: total, question_count: questions.length }).eq('id', testId);
  return total;
}
