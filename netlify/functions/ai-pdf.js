// POST /api/ai-pdf — AI processing pipeline for uploaded PDFs.
// Admin-only. Extracts text with PDF.js, chunks it, then runs structured AI
// analysis (chapters/topics/definitions/formulas/notes) in small batches so a
// single request always stays inside Netlify's 60-second sync limit.
// The admin UI simply keeps calling `process` until status = COMPLETED.
import { makeHandler, HttpError } from './lib/util.js';
import { serviceClient } from './lib/supabase.js';
import { requireAdmin } from './lib/session.js';
import { chat, aiConfigured } from './lib/ai.js';
import { analyzeChunk as offlineAnalyze } from './lib/offline-ai.js';

const CHUNK_TARGET = 1200;      // characters per chunk
const PAGES_PER_PASS = 100;     // text-extraction batch size
const CHUNKS_PER_PASS = 3;      // AI-analysis batch size
const BUCKET = 'course-pdfs';

async function getProcessing(sb, pdfId) {
  let { data } = await sb.from('pdf_processing').select('*').eq('pdf_id', pdfId).maybeSingle();
  if (!data) {
    const { data: created, error } = await sb.from('pdf_processing')
      .insert({ pdf_id: pdfId, status: 'PENDING' }).select('*').single();
    if (error && !String(error.message).includes('duplicate')) throw new HttpError(500, 'Processing record failed');
    data = created || { pdf_id: pdfId, status: 'PENDING', pages_extracted: 0, chunks_done: 0, chunks_total: 0 };
  }
  return data;
}

async function extractPass(sb, pdf, proc) {
  const { data: blob, error: dErr } = await sb.storage.from(BUCKET).download(pdf.storage_path);
  if (dErr) throw new HttpError(404, 'Stored PDF file could not be read');

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const buf = await blob.arrayBuffer();
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buf),
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0
  }).promise;

  const total = doc.numPages;
  const from = proc.pages_extracted || 0;
  const to = Math.min(total, from + PAGES_PER_PASS);

  if (proc.status === 'PENDING' || proc.status === 'EXTRACTING') {
    await sb.from('pdf_processing').update({
      status: 'EXTRACTING', pages_total: total, started_at: proc.started_at || new Date().toISOString()
    }).eq('pdf_id', pdf.id);
  }

  const rows = [];
  for (let p = from + 1; p <= to; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const text = tc.items.map((it) => (it.str ?? '')).join(' ').replace(/\s+/g, ' ').trim();
    rows.push({ pdf_id: pdf.id, page_no: p, content: text });
    if (typeof page.cleanup === 'function') page.cleanup();
  }
  if (rows.length) {
    const { error } = await sb.from('pdf_text').upsert(rows, { onConflict: 'pdf_id,page_no', ignoreDuplicates: true });
    if (error) throw new HttpError(500, `Text storage failed: ${error.message}`);
  }
  await doc.destroy?.();

  const pagesExtracted = to;
  await sb.from('pdf_processing').update({
    pages_total: total, pages_extracted: pagesExtracted,
    status: pagesExtracted >= total ? 'ANALYZING' : 'EXTRACTING'
  }).eq('pdf_id', pdf.id);
  if (!pdf.page_count) await sb.from('pdf_documents').update({ page_count: total }).eq('id', pdf.id);
  return { pagesExtracted, pagesTotal: total };
}

function buildChunks(pages) {
  const chunks = [];
  let idx = 0;
  for (let i = 0; i < pages.length;) {
    let buf = '';
    let start = pages[i].page_no;
    let end = start;
    while (i < pages.length && buf.length < CHUNK_TARGET) {
      const piece = pages[i].content;
      if (buf.length + piece.length > CHUNK_TARGET * 1.6 && buf.length > 0) break;
      buf += (buf ? ' ' : '') + piece;
      end = pages[i].page_no;
      i++;
      if (piece.length >= CHUNK_TARGET) break;
    }
    if (buf.trim().length > 40) {
      chunks.push({ page_start: start, page_end: end, content: buf.trim(), chunk_index: idx++ });
    } else if (buf.trim().length) {
      // very short page — merge with previous chunk if possible
      if (chunks.length && chunks[chunks.length - 1].content.length < CHUNK_TARGET * 1.5) {
        chunks[chunks.length - 1].content += ' ' + buf.trim();
        chunks[chunks.length - 1].page_end = end;
      } else {
        chunks.push({ page_start: start, page_end: end, content: buf.trim(), chunk_index: idx++ });
      }
    }
  }
  return chunks;
}

async function ensureChunks(sb, pdf, proc) {
  const { data: pages, error } = await sb
    .from('pdf_text').select('page_no, content').eq('pdf_id', pdf.id).order('page_no');
  if (error) throw new HttpError(500, 'Could not read extracted text');
  const built = buildChunks(pages || []);
  if (!built.length) {
    await sb.from('pdf_processing').update({ status: 'FAILED', error: 'No extractable text found (is this a scanned/image PDF?)' }).eq('pdf_id', pdf.id);
    return { chunksTotal: 0, chunksDone: 0, empty: true };
  }
  const rows = built.map((c) => ({
    pdf_id: pdf.id, course_id: pdf.course_id, chunk_index: c.chunk_index,
    page_start: c.page_start, page_end: c.page_end, content: c.content
  }));
  const { error: insErr } = await sb.from('pdf_chunks').upsert(rows, { onConflict: 'pdf_id,chunk_index', ignoreDuplicates: true });
  if (insErr) throw new HttpError(500, `Chunk storage failed: ${insErr.message}`);

  const { count: total } = await sb.from('pdf_chunks').select('id', { count: 'exact', head: true }).eq('pdf_id', pdf.id);
  const { count: done } = await sb.from('pdf_chunks').select('id', { count: 'exact', head: true }).eq('pdf_id', pdf.id).not('analyzed_at', 'is', null);
  if ((proc.chunks_total || 0) !== (total || 0)) {
    await sb.from('pdf_processing').update({ chunks_total: total || 0, chunks_done: done || 0 }).eq('pdf_id', pdf.id);
  }
  return { chunksTotal: total || 0, chunksDone: done || 0 };
}

async function analyzePass(sb, pdf, proc) {
  // Works with NO API key: when OpenAI is unconfigured or fails (no credits,
  // rate limit, bad key…) the built-in offline engine analyses the text.
  let usedOffline = false;
  const { data: pending, error } = await sb
    .from('pdf_chunks').select('id, chunk_index, page_start, page_end, content')
    .eq('pdf_id', pdf.id).is('analyzed_at', null)
    .order('chunk_index').limit(CHUNKS_PER_PASS);
  if (error) throw new HttpError(500, 'Chunk query failed');
  if (!pending?.length) {
    await sb.from('pdf_processing').update({ status: 'COMPLETED', completed_at: new Date().toISOString() }).eq('pdf_id', pdf.id);
    return;
  }

  const { data: pdfRow } = await sb.from('pdf_documents').select('title').eq('id', pdf.id).single();
  for (const chunk of pending) {
    const prompt = `Analyse this study material extracted from the PDF "${pdfRow?.title || 'document'}" (pages ${chunk.page_start}-${chunk.page_end}).

Return JSON ONLY:
{"summary":"2-3 sentence summary of this chunk",
 "topics":[{"title":"topic name","kind":"chapter|topic|subtopic|definition|formula|example","page_no":1,"summary":"one line"}],
 "notes":[{"note_type":"definition|formula|example|key_point|exam_point","title":"short title","content":"the content","page_no":1}]}

Rules: only use what is present in the text; keep page_no within ${chunk.page_start}-${chunk.page_end}; produce 1-4 topics and 1-5 notes; content must be faithful to the source.

TEXT:
${chunk.content.slice(0, 6000)}`;

    let data;
    if (aiConfigured()) {
      try {
        data = await chat([
          { role: 'system', content: 'You are an expert curriculum analyst that structures textbook content into topics, subtopics, definitions, formulas and exam notes.' },
          { role: 'user', content: prompt }
        ], { json: true, maxTokens: 1500, temperature: 0.2, timeoutMs: 45000 });
      } catch (e) {
        console.warn('[ai-pdf] OpenAI unavailable — using offline engine:', e.message);
        data = offlineAnalyze(chunk.content, chunk.page_start, chunk.page_end);
        usedOffline = true;
      }
    } else {
      data = offlineAnalyze(chunk.content, chunk.page_start, chunk.page_end);
      usedOffline = true;
    }

    const topics = (Array.isArray(data?.topics) ? data.topics : []).slice(0, 6).map((t) => ({
      course_id: pdf.course_id, pdf_id: pdf.id,
      title: String(t.title || '').slice(0, 300).trim(),
      kind: ['chapter', 'topic', 'subtopic', 'definition', 'formula', 'example'].includes(t.kind) ? t.kind : 'topic',
      page_no: Number(t.page_no) || chunk.page_start,
      summary: String(t.summary || '').slice(0, 1000)
    })).filter((t) => t.title);

    const notes = (Array.isArray(data?.notes) ? data.notes : []).slice(0, 8).map((n) => ({
      pdf_id: pdf.id, course_id: pdf.course_id, chunk_id: chunk.id,
      note_type: ['definition', 'formula', 'example', 'key_point', 'exam_point'].includes(n.note_type) ? n.note_type : 'key_point',
      title: String(n.title || '').slice(0, 300),
      content: String(n.content || '').slice(0, 4000).trim(),
      page_no: Number(n.page_no) || chunk.page_start
    })).filter((n) => n.content);

    if (topics.length) await sb.from('topics').insert(topics);
    if (notes.length) await sb.from('ai_notes').insert(notes);
    await sb.from('pdf_chunks').update({ analyzed_at: new Date().toISOString() }).eq('id', chunk.id);
  }

  const { count: done } = await sb.from('pdf_chunks').select('id', { count: 'exact', head: true }).eq('pdf_id', pdf.id).not('analyzed_at', 'is', null);
  const { count: total } = await sb.from('pdf_chunks').select('id', { count: 'exact', head: true }).eq('pdf_id', pdf.id);
  const finished = (done || 0) >= (total || 0);
  await sb.from('pdf_processing').update({
    chunks_done: done || 0, chunks_total: total || 0,
    status: finished ? 'COMPLETED' : 'ANALYZING',
    completed_at: finished ? new Date().toISOString() : null,
    model: usedOffline ? 'offline-extractive' : (process.env.OPENAI_MODEL || 'gpt-4o-mini')
  }).eq('pdf_id', pdf.id);
}

const routes = {
  /** Processing status for one PDF (or all PDFs of a course). */
  async status(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    let q = sb.from('pdf_processing').select('*, pdf_documents(title, course_id)');
    if (body.pdfId) q = q.eq('pdf_id', body.pdfId);
    if (body.courseId) q = q.eq('pdf_documents.course_id', body.courseId);
    const { data, error } = await q;
    if (error) throw new HttpError(500, 'Status lookup failed');
    return { ok: true, items: data || [], aiConfigured: aiConfigured() };
  },

  /** Advance the pipeline by one batch. Call repeatedly until COMPLETED. */
  async process(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    if (!body.pdfId) throw new HttpError(400, 'pdfId is required');
    const { data: pdf, error } = await sb
      .from('pdf_documents').select('id, course_id, title, storage_path, page_count').eq('id', body.pdfId).maybeSingle();
    if (!pdf) throw new HttpError(404, 'PDF not found');

    const proc = await getProcessing(sb, pdf.id);

    // 1) text extraction passes
    if (proc.status === 'PENDING' || proc.status === 'EXTRACTING' ||
        (proc.pages_extracted || 0) < (proc.pages_total || 0)) {
      if (proc.status === 'PENDING') {
        await sb.from('pdf_processing').update({ status: 'EXTRACTING', started_at: new Date().toISOString() }).eq('pdf_id', pdf.id);
      }
      await extractPass(sb, pdf, await getProcessing(sb, pdf.id));
      const after = await getProcessing(sb, pdf.id);
      return { ok: true, done: false, ...publicView(after) };
    }

    // 2) chunking + AI analysis passes
    const fresh = await getProcessing(sb, pdf.id);
    if (fresh.status === 'EXTRACTING') {
      await sb.from('pdf_processing').update({ status: 'ANALYZING' }).eq('pdf_id', pdf.id);
    }
    await ensureChunks(sb, pdf, fresh);
    const afterChunks = await getProcessing(sb, pdf.id);
    if (afterChunks.status === 'FAILED') return { ok: true, done: true, ...publicView(afterChunks) };
    await analyzePass(sb, pdf, afterChunks);
    const final = await getProcessing(sb, pdf.id);
    return { ok: true, done: ['COMPLETED', 'FAILED', 'SKIPPED'].includes(final.status), ...publicView(final) };
  },

  /** Reset and re-run the whole pipeline for a PDF. */
  async reprocess(body, req) {
    const sb = serviceClient();
    await requireAdmin(req, sb);
    if (!body.pdfId) throw new HttpError(400, 'pdfId is required');
    await sb.from('pdf_chunks').delete().eq('pdf_id', body.pdfId);
    await sb.from('pdf_text').delete().eq('pdf_id', body.pdfId);
    await sb.from('topics').delete().eq('pdf_id', body.pdfId);
    await sb.from('ai_notes').delete().eq('pdf_id', body.pdfId);
    await sb.from('pdf_processing').delete().eq('pdf_id', body.pdfId);
    await getProcessing(sb, body.pdfId);
    return { ok: true, message: 'Reprocessing started.' };
  }
};

function publicView(p) {
  return {
    pdfId: p.pdf_id,
    status: p.status,
    error: p.error,
    pagesTotal: p.pages_total,
    pagesExtracted: p.pages_extracted,
    chunksTotal: p.chunks_total,
    chunksDone: p.chunks_done,
    aiConfigured: aiConfigured()
  };
}

export default makeHandler(routes);
