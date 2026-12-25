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
const STOP = new Set(`a about above after again against all also am an and any are as at be because been before being below between both by can cannot could did do does doing down during each few for from had has have having he her here hers herself him himself his how i if in into is it its itself just let me more most my myself no nor not of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours yourself yourselves one two three first second new use used using form time way well even back good much many get make made like take see come may might must upon within without among across per via etc ie eg therefore thus but however although though unless whether either neither nor really quite another sometimes likely`.split(/\s+/));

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
// MASTER PROMPT compliance: ACCURACY > QUESTION COUNT. Questions must be
// complete, meaningful and strictly grounded in the chapter — never built
// from headings, fragments or random words. Every question passes a two-stage
// audit (question audit + answer audit) before it is emitted; when the
// material runs out, we return fewer questions instead of padding.
const CODE_RE = /[;{}()]=|=>|\b(for|while|if|else|return|printf|scanf|int|char|void|float|double|struct|class|def|import|function|var|let|const)\b/;
const CODE_TOKENS = /^(int|char|float|double|void|long|short|unsigned|signed|for|while|do|if|else|switch|case|break|continue|return|printf|scanf|malloc|free|struct|union|enum|typedef|main|def|print|range|len|function|var|let|const|class|public|private|static|import|from)$/;
const NUM_RE = /\b\d+(?:[.,]\d+)?%?\b/;

// ---- sentence quality gate -------------------------------------------------
const SENT_END = /[.!?]["'’)\]]?$/;
const HEADING_RE = /^(chapter|unit|section|page|contents|index|summary|review questions|exercises?|learning objectives?|references|bibliography|acknowledg)/i;
const TOC_RE = /\.{4,}|\bchapter\s+\d+\b|\bsection\s+\d+\b|\bpage\s+\d+\s+of\s+\d+\b/i;
const LEADIN_RE = /:\s*$/;
// old low-quality templates — hard blacklist so they can never reappear
const BAD_Q_RE = /\bas per the (course )?material\b|\bas described in the (course )?material\b|\bwhat does the material state\b|\bshow the (value|relationship) for\b|\bcomplete from the material\b|\bas given in the (course )?material\b|\bfrom the course material\b/i;
const VERB_SIGNAL = /\b(is|are|was|were|has|have|had|can|could|will|would|may|might|must|means|mean|refers|refer|denotes|consist|contains|contain|includes|include|provides|provide|allows|allow|uses|use|used|called|known|defined|define|returns|return|stores|store|executes|execute|performs|perform|helps|help|makes|make|gives|give|takes|take|runs|run|works|work|enables|enable|supports|support|requires|require|belongs|belong|exists|exist|follows|follow|starts|start|stops|stop|prints|print|reads|read|writes|write|checks|check|compares|compare|forms|form|becomes|become|applies|apply|specifies|specify|indicates|indicate|shows|show|holds|hold|keeps|keep|passes|pass|converts|convert|assigns|assign|declares|declare|initializes|initialize|calculates|calculate|represents|represent|behaves|behave|transfers|transfer|communicates|communicate|connects|connect|controls|control|manages|manage|processes|process|sends|send|receives|receive|allocates|allocate|iterates|iterate|declared|initialized|calculated|represented|specified|provided|allowed|required|stored|executed|performed|generated|generated|accepts|accept|rejects|reject|validates|validate|parses|parse|compiles|compile|executes|execute)\b/i;

function isGoodSentence(s) {
  if (!s || s.length < 40 || s.length > 400) return false;
  const w = s.split(/\s+/);
  if (w.length < 7 || w.length > 60) return false;
  if (!SENT_END.test(s)) return false;            // complete sentence only — no fragments
  if (!/[A-Za-z]/.test(s.slice(0, 4))) return false; // must START like a sentence, not a symbol/list fragment
  if (/^[a-z0-9]{1,3}[>\]}]/.test(s)) return false;  // extraction artifact ("h> int main…")
  // heading-merged-with-sentence artifact: lowercase word + mid-sentence Capitalised starter
  if (/\b[a-z]{2,}\s+(The|Each|This|These|Those|However|Moreover|Furthermore|Also|First|Second|Third|Finally|Next)\b/.test(s)) return false;
  // must END like a sentence: final [.!?] preceded by a real word char (not * / - etc.)
  if (!/[A-Za-z0-9)"']([.!?])$/.test(s)) return false;
  // spec/grammar notation soup — not prose a student can be examined on
  if ((s.match(/[\[\]"]/g) || []).length > 8) return false;
  if (/\\n/.test(s)) return false;
  if (HEADING_RE.test(s)) return false;           // no headings / TOC entries
  if (TOC_RE.test(s)) return false;
  if (LEADIN_RE.test(s)) return false;            // lead-in lines ("Types:") are not sentences
  if (!VERB_SIGNAL.test(s)) return false;         // must actually state something
  const letters = (s.match(/[A-Za-z]/g) || []).length;
  if (letters < 25 || letters / s.length < 0.5) return false;
  const caps = (s.match(/[A-Z]/g) || []).length;
  if (s.length < 70 && letters && caps / letters > 0.6) return false; // ALL-CAPS heading
  return true;
}

const PRONOUNS = new Set(['this', 'that', 'these', 'those', 'it', 'there', 'he', 'she', 'they', 'we', 'you', 'i']);
// words that prove the match is a CLAUSE, not a concept name
const CLAUSE_NOISE = new Set(`if this that these those there whether either nor so such same other another every each both few several when where which while after before never because since but however thus therefore though although unless until then already also just only even still yet occurs occur happened happen happens used using make made makes give gives gave takes took take helps helped help allows allowed allow provides provided provide contains contained contain includes included include follows followed follow becomes became become indicates indicated indicate ensures ensured ensure enables enabled enable requires required require results resulted result processes processed process stores stored store returns returned return adds added add removes removed remove defines defined define specifies specified specify performs performed perform generates generated generate accepts accepted accept rejects rejected reject validates validated validate parses parsed parse compiles compiled compile executes executed execute necessary possible able called known referred`.split(/\s+/));
/** Extract a definable CONCEPT (noun phrase) from "X is/are/refers to/means …". */
function defOf(s) {
  const m = s.match(/\b([A-Za-z][A-Za-z0-9+#\- ]{1,50}?)\s+(?:is|are|means|refers to|denotes|is defined as|can be defined as|is called)\s+(.{8,})/i);
  if (!m) return null;
  const name = m[1].trim().replace(/^(?:a|an|the|and|or|but|then|also|plus)\s+/i, '');
  const ws = name.split(/\s+/);
  if (ws.length < 1 || ws.length > 4) return null;          // concepts are short noun phrases
  if (/[\/=<>]/.test(ws[0])) return null;                  // data/XML tokens are not concepts
  if (PRONOUNS.has(ws[0].toLowerCase())) return null;
  if (ws.some((w) => CLAUSE_NOISE.has(w.toLowerCase()))) return null; // no clause fragments as "concepts"
  if (name.length < 3 || name.length > 45) return null;
  if (/\b(is|are|was|were)\b/i.test(name)) return null;
  return titleCase(name);
}

function uniqueShuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function jaccard(a, b) {
  if (!a || !b || !a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * Build questions straight from page texts. Every answer is copied from the
 * material itself, so it is verifiably correct; explanations cite the page.
 * Returns raw rows in the shape normaliseQuestions() expects (fewer than
 * `count` is intentional when the material cannot support more — never pad).
 */
export function generateQuestions(pageTexts, { count = 10, types = ['MCQ'], difficulty = 'MIXED' } = {}) {
  const wantTypes = (Array.isArray(types) && types.length ? types : ['MCQ']).slice(0, 10);

  // ---- pool: only complete, meaningful sentences --------------------------
  const pool = [];
  for (const p of Array.isArray(pageTexts) ? pageTexts : []) {
    for (const raw of splitSentences(p.text)) {
      const s = raw.replace(/^[-•*]\s+/, '').trim();
      if (!isGoodSentence(s)) continue;
      pool.push({
        text: s, page: Number(p.page) || 1, pdf: p.pdfTitle || null,
        words: s.split(/\s+/), terms: contentTerms(s), concept: defOf(s)
      });
    }
  }
  if (pool.length < 3) return [];

  const idf = buildIdf(pool.map((x) => x.terms));

  // ---- per-sentence blank candidates (prefer concept-bearing words) -------
  const globalTerms = new Map(); // key -> {idf, surface, pages:Set}
  const globalFreq = new Map();  // key -> number of sentences containing it
  const conceptWords = new Set(); // stems of defined concepts

  for (const x of pool) {
    const keyCount = new Map();
    const surfaces = new Map();
    x.words.forEach((w, idx) => {
      const clean = w.toLowerCase().replace(/[^a-z0-9+#]/g, '');
      if (clean.length < 3 || STOP.has(clean) || QWORDS.has(clean) || /^\d+$/.test(clean)) return;
      // answers/options must be clean terms — never carry sentence punctuation
      const surf = w.replace(/^[^A-Za-z0-9+#]+/, '').replace(/[^A-Za-z0-9+#]+$/, '');
      if (surf.length < 3) return;
      const k = stem(clean);
      keyCount.set(k, (keyCount.get(k) || 0) + 1);
      if (!surfaces.has(k)) surfaces.set(k, { w: surf, idx });
      else if (idx > 0 && surfaces.get(k).idx === 0) surfaces.set(k, { w: surf, idx });
    });
    x.keyCount = keyCount;
    x.surfaces = surfaces;
    for (const k of keyCount.keys()) {
      if (!surfaces.has(k)) continue;
      globalFreq.set(k, (globalFreq.get(k) || 0) + 1);
      let e = globalTerms.get(k);
      if (!e) { e = { idf: idf(k), surface: surfaces.get(k).w, pages: new Set() }; globalTerms.set(k, e); }
      e.pages.add(x.page);
    }
    if (x.concept) for (const t of contentTerms(x.concept)) conceptWords.add(stem(t));
    x.cands = [...keyCount.entries()]
      .filter(([k, n]) => n === 1 && surfaces.has(k))
      .map(([k]) => ({
        key: k, ...surfaces.get(k), idf: idf(k),
        score: (conceptWords.has(k) ? 2 : 0) + ((globalFreq.get(k) || 0) >= 2 ? 1 : 0)
          + (/^[A-Z]/.test(surfaces.get(k).w) && surfaces.get(k).idx > 0 ? 1 : 0)
      }));
  }

  // ---- helpers ------------------------------------------------------------
  const topicOf = (x) => {
    if (x.concept) return x.concept;
    const sorted = [...x.terms].sort((a, b) =>
      ((globalFreq.get(stem(b)) || 0) - (globalFreq.get(stem(a)) || 0)) || (idf(b) - idf(a)));
    return sorted.length ? titleCase(sorted.slice(0, 2).join(' ')) : 'General';
  };

  const pickDistractors = (x, correctKey, correctSurf, n = 3, codeOnly = false) => {
    const inSentence = new Set(x.keyCount.keys());
    const cLen = String(correctSurf || '').length;
    const cIdf = idf(correctKey);
    const cap = /^[A-Z]/.test(String(correctSurf || ''));
    const samePage = [], otherPage = [];
    for (const [k, v] of globalTerms) {
      if (inSentence.has(k) || k === correctKey) continue;
      const surf = String(v.surface || '');
      if (surf.length < 3 || Math.abs(surf.length - cLen) > 4) continue;
      if (surf.toLowerCase() === String(correctSurf || '').toLowerCase()) continue;
      if (codeOnly && !CODE_TOKENS.test(surf)) continue;
      (v.pages.has(x.page) ? samePage : otherPage).push([k, v]);
    }
    const byCloseness = (arr) => arr.sort((a, b) => Math.abs(a[1].idf - cIdf) - Math.abs(b[1].idf - cIdf));
    const out = [], used = new Set();
    for (const [k, v] of [...byCloseness(samePage), ...byCloseness(otherPage)]) {
      if (out.length >= n) break;
      if (used.has(k)) continue;
      used.add(k);
      out.push(cap ? titleCase(v.surface) : String(v.surface).toLowerCase());
    }
    return out;
  };

  const blankOf = (x, diff) => {
    if (!x.cands.length) return null;
    const sorted = [...x.cands].sort((a, b) => (b.score - a.score) || (a.idf - b.idf));
    const top = sorted.filter((c) => c.score === sorted[0].score);
    const band = diff === 'EASY' ? top.slice(0, Math.max(1, Math.ceil(top.length / 3)))
      : diff === 'HARD' ? top.slice(-Math.max(1, Math.ceil(top.length / 3)))
        : top;
    return band[Math.floor(Math.random() * band.length)];
  };

  const applyBlank = (x, cand, repl = '______') => {
    const re = new RegExp(`(?<![A-Za-z0-9])${escRe(cand.w)}(?![A-Za-z0-9])`);
    const out = x.text.replace(re, repl);
    return out === x.text || !out.includes(repl) ? null : out; // never emit a blankless question
  };

  const boilerplate = new Set(
    [...globalFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k]) => k)
  );
  const relatedOf = (x, n) => {
    const xt = new Set(x.terms.map(stem));
    const cands = pool.filter((y) => {
      if (y === x) return false;
      if (x.concept && y.concept && y.concept.toLowerCase() === x.concept.toLowerCase()) return true;
      let shared = 0;
      for (const t of y.terms) {
        const k = stem(t);
        if (xt.has(k) && !boilerplate.has(k)) { shared++; if (shared >= 2) return true; }
      }
      return false;
    });
    cands.sort((a, b) => ((b.concept ? 1 : 0) - (a.concept ? 1 : 0)) || ((a.pdf === x.pdf ? 0 : 1) - (b.pdf === x.pdf ? 0 : 1)));
    const res = [], seen = new Set();
    for (const y of cands) {
      const key = y.text.slice(0, 60);
      if (seen.has(key)) continue;
      seen.add(key);
      res.push(y);
      if (res.length >= n) break;
    }
    return res;
  };

  const cite = (x) => `Source: ${x.pdf || 'course material'}, page ${x.page}.`;
  const baseRow = (x) => ({
    topic: topicOf(x), explanation: '', source_pdf_title: x.pdf, source_page: x.page, _src: x.text
  });

  // ---- one builder per type (returns a row or null — null = skip) ---------
  const buildQuestion = (type, x, diff) => {
    const cand = blankOf(x, diff);

    if (type === 'MCQ') {
      if (!cand) return null;
      const qtext = applyBlank(x, cand);
      if (!qtext) return null;
      const distract = pickDistractors(x, cand.key, cand.w, 3);
      if (distract.length < 3) return null;
      const options = uniqueShuffle([cand.w, ...distract.slice(0, 3)]);
      if (new Set(options.map((o) => String(o).trim().toLowerCase())).size !== 4) return null;
      return {
        type: 'MCQ', question: qtext, options, correct_answer: cand.w,
        ...baseRow(x), explanation: `The chapter states: "${x.text}" ${cite(x)}`
      };
    }

    if (type === 'TRUE_FALSE') {
      const makeFalse = tfMade % 2 === 1;
      if (!makeFalse) {
        return {
          type: 'TRUE_FALSE', question: `True or False: ${x.text}`, correct_answer: 'True',
          ...baseRow(x), explanation: `The chapter states exactly this. ${cite(x)}`
        };
      }
      if (!cand) return null;
      const distract = pickDistractors(x, cand.key, cand.w, 1);
      if (!distract.length) return null;
      const swapped = applyBlank(x, cand, /^[A-Z]/.test(cand.w) ? titleCase(distract[0]) : distract[0].toLowerCase());
      if (!swapped) return null;
      return {
        type: 'TRUE_FALSE', question: `True or False: ${swapped}`, correct_answer: 'False',
        ...baseRow(x), explanation: `Incorrect — the chapter states: "${x.text}" ${cite(x)}`
      };
    }

    if (type === 'FILL_BLANK') {
      if (!cand) return null;
      const qtext = applyBlank(x, cand);
      if (!qtext) return null;
      return {
        type: 'FILL_BLANK', question: `Fill in the blank: ${qtext}`, correct_answer: cand.w,
        ...baseRow(x), explanation: `Completes the sentence from the chapter. ${cite(x)}`
      };
    }

    if (type === 'NUMERICAL') {
      const m = x.text.match(NUM_RE);
      if (!m) return null;
      if (m[0].replace(/[.,%]/g, '').length < 2) return null; // "0"/"5" alone are not numerical problems
      if (!/[=+\-*/%]|\b(sum|total|average|product|result|value|percent|percentage|rate|speed|distance|area|volume|probability|mean|degrees?|bytes?|bits?|elements?|bytes|bits|size)\b/i.test(x.text)) return null;
      const re = new RegExp(`(?<![A-Za-z0-9])${escRe(m[0])}(?![A-Za-z0-9])`);
      const stmt = x.text.replace(re, '______');
      if (!stmt.includes('______')) return null;
      return {
        type: 'NUMERICAL', question: `Complete the numerical statement from the chapter: ${stmt}`,
        correct_answer: m[0], ...baseRow(x),
        explanation: `The chapter gives: "${x.text}" ${cite(x)}`
      };
    }

    if (type === 'PROGRAMMING' || type === 'OUTPUT' || type === 'ERROR_FIND') {
      // strong code signals only — prose like "for example" must never qualify
      if (!/[;{}]|=>|\b(printf|scanf|malloc|free|sizeof|return|main|strcmp|strcpy)\b|\w+\s*=\s*\w+/.test(x.text)) return null;
      let token = x.words.map((w, i) => ({ w, i }))
        .find(({ w, i }) => i > 0 && (CODE_TOKENS.test(w) || (/^[A-Za-z_][A-Za-z0-9_]*$/.test(w) && x.words[i + 1] && /^\(/.test(x.words[i + 1]))));
      if (!token) {
        // e.g. 'printf("%d", *p);' — a known function glued to its arguments
        for (let i = 1; i < x.words.length; i++) {
          const m = x.words[i].match(/^(printf|scanf|malloc|free|sizeof)\b/);
          if (m) { token = { w: m[1], i }; break; }
        }
      }
      if (!token) return null;
      token.w = token.w.replace(/[^A-Za-z0-9_+#]/g, '') || token.w;
      if (token.w.length < 2) return null;
      const surf = { key: stem(token.w.toLowerCase()), w: token.w, idx: token.i, idf: 0 };
      const swapped = applyBlank(x, surf);
      if (!swapped) return null;
      const stemText = type === 'PROGRAMMING' ? 'Complete the code statement from the chapter:'
        : type === 'OUTPUT' ? 'Predict the missing part of this code from the chapter:'
          : 'Find the missing term in this code statement from the chapter:';
      const row = {
        type, question: `${stemText} ${swapped}`, correct_answer: token.w,
        ...baseRow(x), explanation: `From the chapter: "${x.text}" ${cite(x)}`
      };
      if (type === 'PROGRAMMING') {
        const distract = pickDistractors(x, surf.key, token.w, 3, true);
        if (distract.length >= 3) {
          const options = uniqueShuffle([token.w, ...distract.slice(0, 3)]);
          if (new Set(options.map((o) => String(o).trim().toLowerCase())).size === 4) {
            row.options = options;
          }
        }
      }
      return row;
    }

    if (type === 'VSHORT' || type === 'SHORT' || type === 'LONG') {
      // Subjective questions ONLY from actual definition sentences — never
      // "explain X as per the material" filler built from random terms.
      if (!x.concept) return null;
      const relNeeded = type === 'LONG' ? 3 : type === 'SHORT' ? 1 : 0;
      const related = relNeeded ? relatedOf(x, relNeeded) : [];
      const conceptName = x.concept;
      const answers = [x, ...related].map((y) => y.text);
      const answer = answers.join(' ').slice(0, 4000);
      if (contentTerms(answer).length < 5) return null;
      const question = type === 'VSHORT'
        ? (x.concept && Math.random() < 0.5 ? `Define ${conceptName}.` : `What is meant by ${conceptName}?`)
        : type === 'SHORT' ? `Explain the concept of ${conceptName}.`
          : `Explain ${conceptName} in detail with its key points from the chapter.`;
      return {
        type, question, correct_answer: answer, ...baseRow(x),
        explanation: `Model answer from the chapter: ${answers[0]} ${cite(x)}`,
        _src: answers[0]
      };
    }
    return null; // unknown type — never pad
  };

  // ---- two-stage audit (MASTER PROMPT §9) ---------------------------------
  const push = (q) => {
    const qt = String(q.question || '');
    // STAGE 1 — question audit
    if (qt.length < 12 || qt.length > 2000) return false;
    if (BAD_Q_RE.test(qt)) return false;
    if (q.type === 'MCQ') {
      if (!Array.isArray(q.options) || q.options.length !== 4) return false;
      if (new Set(q.options.map((o) => String(o).trim().toLowerCase())).size !== 4) return false;
      if (!q.options.some((o) => String(o) === String(q.correct_answer))) return false;
      if (!qt.includes('______')) return false;
    }
    if ((q.type === 'FILL_BLANK' || q.type === 'NUMERICAL') && !qt.includes('______')) return false;
    if (q.type === 'TRUE_FALSE') {
      const stmt = qt.replace(/^True or False:\s*/i, '').trim();
      if (!SENT_END.test(stmt) || stmt.length < 40 || stmt.includes('______')) return false;
    }
    if (['VSHORT', 'SHORT', 'LONG'].includes(q.type)) {
      if (!/^(what|define|explain|describe|state|why|how|differentiate|list)\b/i.test(qt)) return false;
      const qTerms = new Set(contentTerms(qt).map(stem));
      const aTerms = new Set(contentTerms(q.correct_answer).map(stem));
      let hit = 0;
      for (const t of qTerms) if (aTerms.has(t)) hit++;
      if (!hit || contentTerms(q.correct_answer).length < 5) return false;
    }
    // STAGE 2 — answer audit (must be grounded in the source sentence)
    const src = String(q._src || '');
    if (src) {
      if (['MCQ', 'FILL_BLANK', 'NUMERICAL'].includes(q.type)) {
        if (!src.toLowerCase().includes(String(q.correct_answer).trim().toLowerCase())) return false;
      }
      if (q.type === 'TRUE_FALSE') {
        if (q.correct_answer === 'True') {
          const stmt = qt.replace(/^True or False:\s*/i, '').trim().toLowerCase();
          if (!src.toLowerCase().includes(stmt.slice(0, 120))) return false;
        } else if (!String(q.explanation || '').toLowerCase().includes(src.slice(0, 80).toLowerCase())) return false;
      }
      if (['VSHORT', 'SHORT', 'LONG'].includes(q.type)) {
        if (!String(q.correct_answer).toLowerCase().includes(src.slice(0, 60).toLowerCase())) return false;
      }
    }
    // duplicates — exact key + content overlap
    const k = (q.type + '|' + qt).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 90);
    if (seenQ.has(k)) return false;
    const kws = new Set(contentTerms(qt).map(stem));
    for (const prev of out) if (jaccard(kws, prev._kws) >= 0.7) return false;
    seenQ.add(k);
    q._kws = kws;
    out.push(q);
    if (q.type === 'TRUE_FALSE') tfMade++;
    return true;
  };

  // ---- main loop: walk a shuffled pool, rotating types, a few passes -----
  const out = [];
  const seenQ = new Set();
  let tfMade = 0;
  const order = uniqueShuffle(pool);
  const maxPasses = 4;
  let idx = 0, pass = 0, attempt = 0;
  while (out.length < count && pass < maxPasses) {
    const type = wantTypes[attempt % wantTypes.length];
    attempt++;
    const x = order[idx++];
    if (idx >= order.length) { idx = 0; pass++; if (pass >= maxPasses) break; }
    const diff = difficulty === 'MIXED' ? ['EASY', 'MEDIUM', 'HARD'][out.length % 3] : (difficulty || 'MEDIUM');
    const q = buildQuestion(type, x, diff);
    if (q) push(q);
  }

  // strip internals — normaliseQuestions() picks explicit fields anyway
  return out.map(({ _src, _kws, ...rest }) => rest);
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
