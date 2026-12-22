// lib/offline-ai.js — built-in KEYLESS AI engine.
//
// Everything here runs on the server with zero external APIs, zero keys and
// zero network access. It turns the already-extracted PDF text into:
//   • analysis (summary / topics / notes with page refs)   — analyzeChunk()
//   • grounded assistant answers with citations            — composeAnswer()
//   • practice & exam questions (all types)                — generateQuestions()
//   • subjective answer grading                            — gradeSubjective()
//
// The OpenAI path (lib/ai.js) stays the "premium" engine: call sites try it
// first when a key is configured and fall back to this module on ANY failure
// (no credits, rate limit, bad key, network…). Without a key this module IS
// the engine, so the whole platform works out of the box.

// ------------------------------------------------------------------ text utils
const STOP = new Set(`a about above after again against all also am an and any are as at be because been before being below between both by can cannot could did do does doing down during each few for from had has have having he her here hers herself him himself his how i if in into is it its itself just let me more most my myself no nor not of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours yourself yourselves one two three first second new use used using form time way well even back good much many get make made like take see come may might must upon within without among across per via etc ie eg therefore however thus`.split(/\s+/));

// question / instruction words that carry no topic signal
const QWORDS = new Set(`explain describe define list state give write discuss compare importance reason question answer summarize summarise what which who whom whose when where why how does do did is are was were will would can could should may might must this that these those in on at by for of to and or not tell about into over under after before while if then else than as per according material text book chapter page please key points point important brief briefly`.split(/\s+/));

function words(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9+#]/g, ' ').split(/\s+/).filter(Boolean);
}

/** light stem so "pointers" matches "pointer", "loops" matches "loop" */
function stem(w) {
  w = w.toLowerCase();
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && w.endsWith('es')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  return w;
}

/** topical terms of a string (no stopwords, no pure numbers) */
function contentTerms(s) {
  return words(s).filter((w) => w.length >= 3 && !STOP.has(w) && !QWORDS.has(w) && !/^\d+$/.test(w));
}

function splitSentences(text) {
  const m = String(text || '').replace(/\s+/g, ' ').match(/[^.!?]+[.!?]+|[^.!?]+$/g);
  return (m || []).map((s) => s.trim()).filter((s) => s.length >= 30 && s.length <= 600);
}

function titleCase(s) {
  return String(s || '').replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/** inverse-document-frequency scorer over an array of term arrays */
function buildIdf(docs) {
  const df = new Map();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  const N = docs.length || 1;
  return (t) => Math.log(1 + N / ((df.get(t) || 0) + 1));
}

function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// ------------------------------------------------------------ 1) PDF analysis
function classifyNote(s) {
  if (/\b([A-Za-z][\w ]{0,30})\s+(is|are|means|refers to|denotes|can be defined as)\b/i.test(s)) return ['definition', 'Definition'];
  if (/\bformula\b|\b\d+(?:\.\d+)?\s*(?:[+\-*/^=])|\b\w+\s*=\s*\d/i.test(s) && /=/.test(s)) return ['formula', 'Formula'];
  if (/\b(for example|e\.g\.|example:|for instance)\b/i.test(s)) return ['example', 'Example'];
  if (/\b(important|remember|note that|keep in mind|in exams?|must always|never)\b/i.test(s)) return ['exam_point', 'Exam point'];
  return ['key_point', 'Key point'];
}

/**
 * Structured analysis of one extracted chunk — same shape the OpenAI prompt
 * produces: {summary, topics:[{title,kind,page_no,summary}], notes:[...]}.
 */
export function analyzeChunk(text, pageStart = 1, pageEnd = null) {
  const pStart = Number(pageStart) || 1;
  const pEnd = Number(pageEnd) || pStart;
  const span = Math.max(0, pEnd - pStart);
  const sents = splitSentences(text);
  if (!sents.length) return { summary: '', topics: [], notes: [] };

  const termLists = sents.map(contentTerms);
  const idf = buildIdf(termLists);
  const scoreOf = (i) => {
    const t = termLists[i];
    if (!t.length) return 0;
    const s = t.reduce((a, w) => a + idf(w), 0) / Math.sqrt(t.length);
    return i < 2 ? s * 1.15 : s; // small lead-in bonus
  };
  const ranked = sents.map((s, i) => ({ s, i, sc: scoreOf(i) })).sort((a, b) => b.sc - a.sc);

  const summary = ranked.slice(0, 2).sort((a, b) => a.i - b.i).map((x) => x.s).join(' ').slice(0, 700);

  const pageOf = (idx) => pStart + (span ? Math.floor((idx / Math.max(1, sents.length)) * span) : 0);

  // ---- topics: group sentences positionally, name each group by its top terms
  const groupCount = Math.min(4, Math.max(1, Math.ceil(sents.length / 5)));
  const per = Math.ceil(sents.length / groupCount);
  const topics = [];
  for (let g = 0; g < groupCount; g++) {
    const from = g * per, to = Math.min(sents.length, from + per);
    if (from >= to) continue;
    const freq = new Map();
    for (let i = from; i < to; i++) for (const t of new Set(termLists[i])) freq.set(t, (freq.get(t) || 0) + idf(t));
    const top = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([t]) => t);
    if (!top.length) continue;
    let best = from;
    for (let i = from; i < to; i++) if (scoreOf(i) > scoreOf(best)) best = i;
    const groupText = sents.slice(from, to).join(' ');
    let kind = 'topic';
    if (/\b(for example|e\.g\.|example:|for instance)\b/i.test(groupText)) kind = 'example';
    else if (/\b(is|are|means|refers to|denotes)\s+/i.test(sents[from]) && sents[from].length < 300) kind = 'definition';
    else if (/=/.test(groupText) && /\d|\^|sqrt/i.test(groupText)) kind = 'formula';
    topics.push({
      title: titleCase(top.join(' & ')),
      kind,
      page_no: Math.min(pEnd, Math.max(pStart, pageOf(from))),
      summary: sents[best].slice(0, 1000)
    });
  }

  // ---- notes: best sentences, typed by pattern, best classifications first
  const notes = [];
  const seen = new Set();
  const chosen = [...ranked];
  for (const pass of ['definition', 'formula', 'example', 'exam_point', 'key_point']) {
    for (const { s, i } of chosen) {
      if (notes.length >= 5) break;
      if (seen.has(i)) continue;
      const [type, label] = classifyNote(s);
      if (type !== pass && !(pass === 'key_point' && type === 'key_point')) continue;
      if (type !== pass) continue;
      seen.add(i);
      const terms = termLists[i];
      const defined = s.match(/\b([A-Za-z][\w ]{0,30}?)\s+(?:is|are|means|refers to)\b/i);
      const title = type === 'definition' && defined ? titleCase(defined[1].trim().slice(0, 60))
        : terms.length ? titleCase(terms.slice(0, 2).join(' ')) : label;
      notes.push({
        note_type: type,
        title: title || label,
        content: s.slice(0, 4000),
        page_no: Math.min(pEnd, Math.max(pStart, pageOf(i)))
      });
      if (notes.length >= 5) break;
    }
    if (notes.length >= 5) break;
  }
  // always leave with at least one note when there is any text
  if (!notes.length && sents.length) {
    const i = ranked[0].i;
    notes.push({ note_type: 'key_point', title: 'Key point', content: sents[i].slice(0, 4000), page_no: Math.min(pEnd, Math.max(pStart, pageOf(i))) });
  }

  return { summary, topics: topics.slice(0, 6), notes };
}

// --------------------------------------------------------- 2) study assistant
const NOT_FOUND = 'I could not find that topic in the study material of your assigned courses. Please rephrase your question, or ask about a topic that appears in your course PDFs.';

/**
 * Extractive answer: the retrieval layer (RPC search_chunks) already hands us
 * the most relevant chunks — we pick the sentences that actually match the
 * question terms and cite them. Never invents content.
 * @param {string} question
 * @param {Array<{content:string, page_start:number, page_end:number, pdf_title:string}>} ctx
 * @returns {{found:boolean, answer?:string, sources?:Array<{title:string, page:number}>}}
 */
export function composeAnswer(question, ctx) {
  const qTerms = [...new Set(contentTerms(question).map(stem))].filter((t) => t.length >= 3);
  if (!qTerms.length || !Array.isArray(ctx) || !ctx.length) return { found: false };

  const cands = [];
  ctx.forEach((c, ci) => {
    for (const s of splitSentences(c.content)) {
      const st = new Set(contentTerms(s).map(stem));
      if (!st.size) continue;
      let hits = 0;
      for (const t of qTerms) {
        if (st.has(t)) hits++;
        else if (t.length >= 5 && [...st].some((x) => x.startsWith(t.slice(0, 5)) || t.startsWith(x.slice(0, 5)) && x.length >= 5)) hits += 0.5;
      }
      if (hits > 0) {
        const isDef = s.length < 300 && /\b(is|are|means|refers to|denotes)\b/i.test(s) ? 1 : 0;
        const lenBonus = s.length >= 60 ? 0.5 : 0;
        const rank = hits + isDef + lenBonus + (ctx.length - ci) * 0.01;
        cands.push({ s, ci, rank, len: s.length, page: c.page_start || 1, title: c.pdf_title || 'Course material' });
      }
    }
  });
  if (!cands.length) return { found: false };

  cands.sort((a, b) => b.rank - a.rank || b.len - a.len);
  const picked = [];
  const usedChunk = new Set();
  for (const c of cands) {
    if (picked.length >= 3) break;
    if (usedChunk.has(c.ci)) continue;
    usedChunk.add(c.ci);
    picked.push(c);
  }
  if (!picked.length) picked.push(cands[0]);

  const answer = 'From your course material:\n\n' +
    picked.map((c) => `• ${c.s} (${c.title}, page ${c.page})`).join('\n');
  const sources = [];
  const seen = new Set();
  for (const c of picked) {
    const k = `${c.title}|${c.page}`;
    if (seen.has(k)) continue;
    seen.add(k);
    sources.push({ title: c.title, page: c.page });
  }
  return { found: true, answer: answer.slice(0, 6000), sources };
}

// ------------------------------------------------------- 3) question factory
const CODE_RE = /[;{}()]=|=>|\b(for|while|if|else|return|printf|scanf|int|char|void|float|double|struct|class|def|import|function|var|let|const)\b/;
const CODE_TOKENS = /^(int|char|float|double|void|long|short|unsigned|signed|for|while|do|if|else|switch|case|break|continue|return|printf|scanf|malloc|free|struct|union|enum|typedef|main|def|print|range|len|function|var|let|const|class|public|private|static|import|from)$/;
const NUM_RE = /\b\d+(?:[.,]\d+)?%?\b/;

function uniqueShuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/**
 * Build questions straight from page texts. Every answer is copied from the
 * material itself, so it is verifiably correct; explanations cite the page.
 * Returns raw rows in the shape normaliseQuestions() expects.
 */
export function generateQuestions(pageTexts, { count = 10, types = ['MCQ'], difficulty = 'MIXED' } = {}) {
  const wantTypes = (Array.isArray(types) && types.length ? types : ['MCQ']).slice(0, 10);
  const pool = [];
  for (const p of Array.isArray(pageTexts) ? pageTexts : []) {
    for (const s of splitSentences(p.text)) {
      const w = s.split(/\s+/);
      if (w.length < 6 || w.length > 55 || s.length < 40 || s.length > 380) continue;
      pool.push({ text: s, page: Number(p.page) || 1, pdf: p.pdfTitle || null, words: w, terms: contentTerms(s) });
    }
  }
  if (pool.length < 3) return [];

  const idf = buildIdf(pool.map((x) => x.terms));

  // blank candidates per sentence: content keys occurring exactly once
  const globalTerms = new Map(); // key -> {key, idf}
  for (const x of pool) {
    const keyCount = new Map();
    const surfaces = new Map(); // key -> surface form (prefer non-initial)
    x.words.forEach((w, idx) => {
      const clean = w.toLowerCase().replace(/[^a-z0-9+#]/g, '');
      if (clean.length < 3 || STOP.has(clean) || QWORDS.has(clean) || /^\d+$/.test(clean)) return;
      const k = stem(clean);
      keyCount.set(k, (keyCount.get(k) || 0) + 1);
      if (!surfaces.has(k)) surfaces.set(k, { w, idx });
      else if (idx > 0 && surfaces.get(k).idx === 0) surfaces.set(k, { w, idx });
    });
    x.keyCount = keyCount;
    x.surfaces = surfaces;
    x.cands = [...keyCount.entries()]
      .filter(([k, n]) => n === 1 && surfaces.has(k))
      .map(([k]) => ({ key: k, ...surfaces.get(k), idf: idf(k) }));
    for (const k of keyCount.keys()) {
      if (!globalTerms.has(k) && surfaces.has(k)) globalTerms.set(k, { idf: idf(k), surface: surfaces.get(k).w });
    }
  }

  const pickDistractors = (x, correctKey, correctSurf, n = 3) => {
    const inSentence = new Set(x.keyCount.keys()); // never reuse a word from the sentence
    const cLen = String(correctSurf || '').length;
    const cIdf = idf(correctKey);
    const cap = /^[A-Z]/.test(String(correctSurf || ''));
    const entries = [];
    for (const [k, v] of globalTerms) {
      if (inSentence.has(k) || k === correctKey) continue;
      const surf = String(v.surface || '');
      if (surf.length < 3 || Math.abs(surf.length - cLen) > 4) continue;
      if (surf.toLowerCase() === String(correctSurf || '').toLowerCase()) continue;
      entries.push([k, v]);
    }
    // prefer same "rarity band" so options look alike
    entries.sort((a, b) => Math.abs(a[1].idf - cIdf) - Math.abs(b[1].idf - cIdf));
    const out = [];
    const used = new Set();
    for (const [k, v] of entries) {
      if (out.length >= n) break;
      if (used.has(k)) continue;
      used.add(k);
      out.push(cap ? titleCase(v.surface) : String(v.surface).toLowerCase());
    }
    return out;
  };

  const topicOf = (x) => {
    const t = [...x.terms].sort((a, b) => idf(b) - idf(a))[0];
    return t ? titleCase(t) : 'General';
  };
  const blankOf = (x, diff) => {
    if (!x.cands.length) return null;
    const sorted = [...x.cands].sort((a, b) => a.idf - b.idf);
    const band = diff === 'EASY' ? sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 3)))
      : diff === 'HARD' ? sorted.slice(-Math.max(1, Math.ceil(sorted.length / 3)))
        : sorted;
    return band[Math.floor(Math.random() * band.length)];
  };
  const applyBlank = (x, cand, repl) => {
    // replace the exact surface word once
    const re = new RegExp(`\\b${escRe(cand.w)}\\b`);
    return x.text.replace(re, repl ?? '______');
  };

  const out = [];
  const seenQ = new Set();
  const push = (q) => {
    const k = (q.type + '|' + q.question).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 90);
    if (seenQ.has(k)) return false;
    seenQ.add(k);
    out.push(q);
    return true;
  };

  const diffFor = (i) => {
    if (difficulty === 'MIXED') return ['EASY', 'MEDIUM', 'HARD'][i % 3];
    return difficulty || 'MEDIUM';
  };

  let guard = 0;
  const maxGuard = count * 10 + 30;
  while (out.length < count && guard < maxGuard) {
    guard++;
    const type = wantTypes[out.length % wantTypes.length];
    const x = pool[Math.floor(Math.random() * pool.length)];
    const diff = diffFor(out.length);
    const topic = topicOf(x);
    const cite = `Source: ${x.pdf || 'course material'}, page ${x.page}.`;
    const cand = blankOf(x, diff);

    if (type === 'MCQ' && cand) {
      const correct = cand.w;
      const distract = pickDistractors(x, cand.key, correct);
      if (distract.length < 3) continue;
      const options = uniqueShuffle([correct, ...distract.slice(0, 3)]);
      push({
        type: 'MCQ',
        question: applyBlank(x, cand),
        options,
        correct_answer: correct,
        topic,
        explanation: `The material states: "${x.text}" ${cite}`,
        source_pdf_title: x.pdf, source_page: x.page
      });
    } else if (type === 'TRUE_FALSE' && cand) {
      const makeFalse = out.length % 2 === 1;
      let statement = x.text, correct = 'True';
      if (makeFalse) {
        const distract = pickDistractors(x, cand.key, cand.w, 1);
        if (!distract.length) continue;
        statement = applyBlank(x, cand, distract[0].toLowerCase());
        correct = 'False';
      }
      push({
        type: 'TRUE_FALSE',
        question: `True or False: ${statement}`,
        correct_answer: correct,
        topic,
        explanation: correct === 'True'
          ? `The material states exactly this. ${cite}`
          : `The material does not state this — it says: "${x.text}" ${cite}`,
        source_pdf_title: x.pdf, source_page: x.page
      });
    } else if (type === 'FILL_BLANK' && cand) {
      push({
        type: 'FILL_BLANK',
        question: `Fill in the blank: ${applyBlank(x, cand)}`,
        correct_answer: cand.w,
        topic,
        explanation: `Completes the sentence from the material. ${cite}`,
        source_pdf_title: x.pdf, source_page: x.page
      });
    } else if (type === 'NUMERICAL') {
      const m = x.text.match(NUM_RE);
      if (m && m[0].length >= 1) {
        const statement = x.text.replace(new RegExp(`\\b${escRe(m[0])}\\b`), '______');
        push({
          type: 'NUMERICAL',
          question: `Calculate / complete using the material: ${statement}`,
          correct_answer: m[0],
          topic,
          explanation: `Taken directly from the material. ${cite}`,
          source_pdf_title: x.pdf, source_page: x.page
        });
      } else if (cand && out.length > 2) {
        // no numeric sentence — fall back to a material-grounded numeric-style task
        push({
          type: 'NUMERICAL',
          question: `Show the value/relationship for "${topic}" as given in the material.`,
          correct_answer: x.text,
          topic,
          explanation: `Model answer drawn from the material. ${cite}`,
          source_pdf_title: x.pdf, source_page: x.page
        });
      }
    } else if (type === 'PROGRAMMING' || type === 'OUTPUT' || type === 'ERROR_FIND') {
      const codeish = CODE_RE.test(x.text);
      const token = x.words.map((w, i) => ({ w, i }))
        .find(({ w, i }) => i > 0 && (CODE_TOKENS.test(w) || (/^[A-Za-z_][A-Za-z0-9_]*$/.test(w) && x.words[i + 1] && /^\(/.test(x.words[i + 1]))));
      if (codeish && token && cand !== null) {
        const surf = { key: stem(token.w.toLowerCase()), w: token.w, idx: token.i, idf: 0 };
        const distract = pickDistractors(x, surf.key, token.w, 3);
        const stem_ = type === 'OUTPUT' ? 'Predict the missing part:'
          : type === 'ERROR_FIND' ? 'Which term is missing/wrong in this statement from the material?'
            : 'Complete the code statement from the material:';
        if (type === 'PROGRAMMING' && distract.length >= 3 && Math.random() < 0.6) {
          const options = uniqueShuffle([token.w, ...distract.slice(0, 3)]);
          push({
            type, question: `${stem_} ${applyBlank(x, surf)}`, options, correct_answer: token.w, topic,
            explanation: `From the material: "${x.text}" ${cite}`, source_pdf_title: x.pdf, source_page: x.page
          });
        } else {
          push({
            type, question: `${stem_} ${applyBlank(x, surf)}`,
            correct_answer: token.w, topic,
            explanation: `From the material: "${x.text}" ${cite}`, source_pdf_title: x.pdf, source_page: x.page
          });
        }
      } else if (cand && out.length > 1) {
        // no code in this sentence — material-grounded theory question of same type
        push({
          type, question: `Explain "${topic}" as per the course material.`,
          correct_answer: x.text, topic,
          explanation: `Model answer drawn from the material. ${cite}`,
          source_pdf_title: x.pdf, source_page: x.page
        });
      }
    } else if (type === 'VSHORT' || type === 'SHORT' || type === 'LONG') {
      const related = pool.filter((y) => y !== x && y.terms.some((t) => x.terms.includes(t))).slice(0, 3);
      const body = type === 'LONG'
        ? [x, ...related].map((y) => y.text).join(' ')
        : type === 'SHORT' ? [x, related[0] || x].map((y) => y.text).join(' ') : x.text;
      const q = type === 'VSHORT' ? `What does the material state about "${topic}"?`
        : type === 'SHORT' ? `Explain "${topic}" as described in the course material.`
          : `Describe "${topic}" in detail with reference to the course material.`;
      push({
        type, question: q, correct_answer: body.slice(0, 4000), topic,
        explanation: `Model answer drawn from the material. ${cite}`,
        source_pdf_title: x.pdf, source_page: x.page
      });
    } else if (cand) {
      // safety net: any other/unknown type → grounded cloze
      push({
        type, question: `Complete from the material: ${applyBlank(x, cand)}`,
        correct_answer: cand.w, topic,
        explanation: `From the material. ${cite}`, source_pdf_title: x.pdf, source_page: x.page
      });
    }
  }
  return out;
}

// --------------------------------------------------- 4) subjective grading
/**
 * Deterministic keyword-rubric grading used whenever the OpenAI path is
 * unavailable. Scores the student answer against the model answer's key
 * terms and reports which points were covered / missed.
 */
export function gradeSubjective(q, answer) {
  const max = Number(q.marks) || 1;
  const a = String(answer || '').trim();
  if (!a) return { marks: 0, feedback: 'Not attempted.' };

  const aTerms = new Set(contentTerms(a).map(stem));
  const mSurface = new Map(); // stem -> first real word (for readable feedback)
  for (const w of contentTerms(q.correct_answer || '')) { const s = stem(w); if (!mSurface.has(s)) mSurface.set(s, w); }
  const mTerms = [...mSurface.keys()];

  const wordCount = a.split(/\s+/).length;
  if (!mTerms.length || !aTerms.size) {
    // nothing to compare against — grade on substance/length only
    const marks = wordCount >= 20 ? max : wordCount >= 8 ? Math.max(1, Math.round(max / 2)) : 0;
    return { marks: Math.min(max, marks), feedback: 'Graded by the built-in offline engine (no model answer to compare against). Add more detail to score higher.' };
  }

  const hit = mTerms.filter((t) => aTerms.has(t));
  const ratio = hit.length / mTerms.length;
  let marks = ratio * max;
  if (wordCount < 5) marks = Math.min(marks, Math.floor(max / 2)); // tiny answers can't earn full marks
  marks = Math.max(0, Math.min(max, Math.round(marks * 2) / 2));

  const missing = mTerms.filter((t) => !aTerms.has(t)).slice(0, 6).map((t) => mSurface.get(t) || t);
  const feedback = `Key points covered: ${hit.length}/${mTerms.length}.` +
    (missing.length ? ` Review: ${missing.join(', ')}.` : ' Complete answer.') +
    ' (offline grading)';
  return { marks, feedback: feedback.slice(0, 1500) };
}

export const NOT_FOUND_MESSAGE = NOT_FOUND;
