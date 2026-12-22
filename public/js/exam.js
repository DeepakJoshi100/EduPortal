// ==========================================================================
// EduPortal — online examination engine + AI-evaluated result view.
// One question at a time, palette navigation, mark-for-review, auto-save,
// countdown timer with automatic submission, permanent attempt storage.
// ==========================================================================
import {
  studentApi, toast, openModal, confirmDialog, setLoading,
  escapeHtml, fmtDate, pct, icon, donut, hbars, statusBadge, emptyState, clear, debounce
} from './common.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const TYPE_LABEL = {
  MCQ: 'Multiple choice', TRUE_FALSE: 'True / False', FILL_BLANK: 'Fill in the blank',
  VSHORT: 'Very short answer', SHORT: 'Short answer', LONG: 'Long answer',
  PROGRAMMING: 'Programming', OUTPUT: 'Predict the output', ERROR_FIND: 'Find the error',
  NUMERICAL: 'Numerical problem'
};

// ==========================================================================
// EXAM
// ==========================================================================
export async function startExam(root, { testId, onExit }) {
  root.innerHTML = `<div class="card">${emptyState('Preparing your examination…', 'Fetching questions from the server')}</div>`;

  let start;
  try {
    start = await studentApi('test-start', { testId });
  } catch (e) {
    root.innerHTML = `<div class="card">${emptyState('Could not start the test', e.message)}
      <div class="center mt-2"><button class="btn btn-outline" id="ex-back">← Back</button></div></div>`;
    $('#ex-back', root).onclick = () => exitTo(onExit, 'tests');
    return;
  }

  if (start.alreadySubmitted) {
    toast('You have already submitted this test.', 'warn');
    return showResult(root, { attemptId: start.attemptId, status: start.status, onExit });
  }
  if (start.expired) {
    toast('Time was over — your test was submitted automatically.', 'warn', 6000);
    await waitForEvaluation(start.attemptId);
    return showResult(root, { attemptId: start.attemptId, onExit });
  }

  const questions = start.questions;
  const answers = new Map(); // qid -> { answer, marked, savedAt }
  for (const s of start.savedAnswers || []) {
    answers.set(s.question_id, { answer: s.answer ?? '', marked: Boolean(s.marked_for_review) });
  }

  let idx = 0;
  let deadline = new Date(start.deadline).getTime();
  let timerInt = null;
  let submitting = false;
  let dirty = new Set();

  const totalMarks = questions.reduce((s, q) => s + Number(q.marks || 1), 0);

  root.innerHTML = `
    <div class="exam">
      <div class="exam-head">
        <div class="t grow">
          <h3>${escapeHtml(start.test.title)}</h3>
          <div class="sub">${questions.length} questions · ${totalMarks} marks · ${start.test.durationMinutes} min · ${escapeHtml(start.test.difficulty)}</div>
        </div>
        <div class="timer" id="ex-timer">--:--:--</div>
        <button class="btn btn-danger" id="ex-submit">${icon('check', 15)} Submit test</button>
      </div>

      <div class="exam-grid">
        <div>
          <div class="q-card" id="ex-qcard"></div>
          <div class="q-nav">
            <button class="btn btn-outline" id="ex-prev">${icon('arrowLeft', 15)} Previous</button>
            <span class="muted small" id="ex-save-status" style="align-self:center"></span>
            <button class="btn btn-primary" id="ex-next">Next ${icon('arrowRight', 15)}</button>
          </div>
        </div>
        <aside class="palette">
          <h4>Question palette</h4>
          <div class="palette-grid" id="ex-palette"></div>
          <div class="palette-legend">
            <span><i style="background:var(--success-soft);border:1px solid var(--success)"></i>Answered</span>
            <span><i style="background:var(--surface-2);border:1px solid var(--border-strong)"></i>Not answered</span>
            <span><i style="background:var(--warning-soft);border:1px solid var(--warning)"></i>Marked</span>
            <span><i style="outline:2px solid var(--primary);background:var(--surface-2)"></i>Current</span>
          </div>
          <div class="mt-2 small muted" id="ex-progress"></div>
          <button class="btn btn-outline btn-block btn-sm mt-2" id="ex-clear">Clear response</button>
        </aside>
      </div>
    </div>`;

  // ---------- rendering ----------
  const card = $('#ex-qcard', root);

  function renderQuestion() {
    const q = questions[idx];
    const a = answers.get(q.id) || { answer: '', marked: false };
    const isObjective = ['MCQ', 'TRUE_FALSE'].includes(q.type);

    let body = '';
    if (isObjective && q.options?.length) {
      body = q.options.map((o, i) => `
        <label class="opt ${a.answer === o ? 'selected' : ''}" data-opt="${i}">
          <input type="radio" name="opt" ${a.answer === o ? 'checked' : ''}>
          <span>${escapeHtml(o)}</span>
        </label>`).join('');
    } else if (q.type === 'FILL_BLANK') {
      body = `<input type="text" id="ex-text" class="mt-1" placeholder="Type your answer…"
        value="${escapeHtml(a.answer || '')}" autocomplete="off">`;
    } else {
      const ph = ['PROGRAMMING', 'OUTPUT', 'ERROR_FIND'].includes(q.type)
        ? 'Write your code / output here…' : 'Write your answer here…';
      body = `<textarea id="ex-text" rows="${q.type === 'LONG' || q.type === 'PROGRAMMING' ? 9 : 5}"
        placeholder="${ph}" style="${['PROGRAMMING', 'OUTPUT', 'ERROR_FIND'].includes(q.type) ? 'font-family:var(--mono);font-size:13px' : ''}">${escapeHtml(a.answer || '')}</textarea>`;
    }

    card.innerHTML = `
      <div class="q-meta">
        <span class="badge indigo">Question ${idx + 1} / ${questions.length}</span>
        <span class="badge gray">${TYPE_LABEL[q.type] || q.type}</span>
        <span class="badge gray">${q.marks} mark${Number(q.marks) === 1 ? '' : 's'}</span>
        ${q.topic ? `<span class="badge blue">${escapeHtml(q.topic)}</span>` : ''}
        <span class="grow"></span>
        <button class="btn ${a.marked ? 'btn-success' : 'btn-outline'} btn-sm" id="ex-mark">
          ${a.marked ? icon('check', 14) + ' Marked for review' : 'Mark for review'}</button>
      </div>
      <div class="q-text">${escapeHtml(q.question)}</div>
      ${body}`;

    // option clicks
    card.querySelectorAll('[data-opt]').forEach((el) => {
      el.onclick = () => {
        const val = q.options[Number(el.dataset.opt)];
        setAnswer(q.id, val);
        card.querySelectorAll('.opt').forEach((x) => x.classList.remove('selected'));
        el.classList.add('selected');
        el.querySelector('input').checked = true;
      };
    });
    const text = $('#ex-text', card);
    if (text) {
      const save = debounce(() => setAnswer(q.id, text.value), 900);
      text.addEventListener('input', save);
      text.addEventListener('blur', () => setAnswer(q.id, text.value, true));
    }
    $('#ex-mark', card).onclick = () => {
      const cur = answers.get(q.id) || { answer: '', marked: false };
      cur.marked = !cur.marked;
      answers.set(q.id, cur);
      dirty.add(q.id);
      flushOne(q.id);
      renderQuestion();
    };

    renderPalette();
    $('#ex-prev', root).disabled = idx === 0;
    $('#ex-next', root).disabled = idx === questions.length - 1;
  }

  function renderPalette() {
    const host = $('#ex-palette', root);
    host.innerHTML = questions.map((q, i) => {
      const a = answers.get(q.id);
      const answered = a?.answer && String(a.answer).trim() !== '';
      const cls = [answered ? 'answered' : '', a?.marked ? 'review' : '', i === idx ? 'current' : ''].join(' ');
      return `<button class="${cls}" data-i="${i}">${i + 1}</button>`;
    }).join('');
    host.querySelectorAll('button').forEach((b) => (b.onclick = () => { idx = Number(b.dataset.i); renderQuestion(); }));
    const answeredN = questions.filter((q) => answers.get(q.id)?.answer && String(answers.get(q.id).answer).trim()).length;
    $('#ex-progress', root).innerHTML =
      `Answered: <b>${answeredN}</b> / ${questions.length}<br>Unanswered: <b>${questions.length - answeredN}</b>`;
  }

  function setAnswer(qid, value, immediate = false) {
    const cur = answers.get(qid) || { answer: '', marked: false };
    cur.answer = value;
    answers.set(qid, cur);
    dirty.add(qid);
    renderPalette();
    if (immediate) flushOne(qid);
    else scheduleFlush();
  }

  const flushOne = async (qid) => {
    if (!dirty.has(qid)) return;
    dirty.delete(qid);
    const a = answers.get(qid);
    try {
      const r = await studentApi('test-save-answer', { attemptId: start.attemptId, questionId: qid, answer: a.answer, markedForReview: a.marked });
      if (r.expired) return handleExpiry();
      if (r.locked) return;
      const st = $('#ex-save-status', root);
      if (st) { st.textContent = `Saved ✓ ${new Date().toLocaleTimeString()}`; setTimeout(() => { if (st.textContent.startsWith('Saved')) st.textContent = ''; }, 2500); }
    } catch (e) { /* silent retry next change */ dirty.add(qid); }
  };
  const flushAll = () => Promise.all([...dirty].map(flushOne));
  const scheduleFlush = debounce(() => flushAll(), 1200);

  // ---------- timer ----------
  function tick() {
    const left = Math.max(0, deadline - Date.now());
    const h = Math.floor(left / 3600000), m = Math.floor((left % 3600000) / 60000), s = Math.floor((left % 60000) / 1000);
    const el = $('#ex-timer', root);
    if (!el) return clearInterval(timerInt);
    el.textContent = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    el.classList.toggle('warn', left < 300000 && left >= 60000);
    el.classList.toggle('danger', left < 60000);
    if (left <= 0) { clearInterval(timerInt); handleExpiry(); }
  }

  async function handleExpiry() {
    if (submitting) return;
    submitting = true;
    clearInterval(timerInt);
    toast('Time over! Your test has been submitted automatically.', 'warn', 6000);
    try { await flushAll(); } catch { /* ignore */ }
    try {
      await studentApi('test-submit', { attemptId: start.attemptId });
    } catch { /* already submitted */ }
    await waitForEvaluation(start.attemptId);
    showResult(root, { attemptId: start.attemptId, onExit });
  }

  async function doSubmit() {
    const unanswered = questions.filter((q) => !answers.get(q.id)?.answer || String(answers.get(q.id).answer).trim() === '').length;
    const ok = await confirmDialog({
      title: 'Submit your test?',
      message: unanswered
        ? `${unanswered} question(s) are still unanswered. You cannot change answers after submitting.`
        : 'All questions are answered. You cannot change answers after submitting.',
      okLabel: 'Submit now'
    });
    if (!ok) return;
    submitting = true;
    clearInterval(timerInt);
    const btn = $('#ex-submit', root);
    setLoading(btn, true, 'Submitting…');
    try {
      await flushAll();
      const r = await studentApi('test-submit', { attemptId: start.attemptId });
      toast(r.expired ? 'Submitted (time was over)' : 'Test submitted — evaluating…', 'success');
      await waitForEvaluation(start.attemptId);
      showResult(root, { attemptId: start.attemptId, onExit });
    } catch (e) {
      submitting = false;
      setLoading(btn, false);
      toast(e.message, 'error');
      clearInterval(timerInt);
      timerInt = setInterval(tick, 1000);
    }
  }

  $('#ex-prev', root).onclick = () => { if (idx > 0) { flushAll(); idx--; renderQuestion(); } };
  $('#ex-next', root).onclick = () => { if (idx < questions.length - 1) { flushAll(); idx++; renderQuestion(); } };
  $('#ex-submit', root).onclick = doSubmit;
  $('#ex-clear', root).onclick = () => {
    const q = questions[idx];
    answers.set(q.id, { answer: '', marked: answers.get(q.id)?.marked || false });
    dirty.add(q.id); flushOne(q.id); renderQuestion();
  };
  window.addEventListener('beforeunload', (e) => { if (dirty.size) { e.preventDefault(); e.returnValue = ''; } });

  renderQuestion();
  timerInt = setInterval(tick, 1000);
  tick();
}

// poll the evaluator until the attempt is EVALUATED (max ~75 s)
async function waitForEvaluation(attemptId) {
  for (let i = 0; i < 30; i++) {
    try {
      const ev = await studentApi('test-evaluate', { attemptId });
      if (ev.status === 'EVALUATED') return;
    } catch (e) {
      if (!/not submitted|progress/i.test(e.message || '')) console.warn(e);
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
}

// ==========================================================================
// RESULT VIEW
// ==========================================================================
export async function showResult(root, { attemptId, onExit }) {
  root.innerHTML = `<div class="card">${emptyState('Crunching your result…', 'AI evaluation in progress — this page updates automatically')}<div class="center mt-2"><span class="spinner"></span></div></div>`;

  let data = null;
  for (let i = 0; i < 40; i++) {
    try {
      data = await studentApi('test-result', { attemptId });
      if (data.evaluated) break;
      if (['SUBMITTED', 'EVALUATING'].includes(data.status)) {
        await studentApi('test-evaluate', { attemptId });
        root.innerHTML = `<div class="card">${emptyState('Evaluating your answers…', data.status === 'EVALUATING' ? 'AI is grading subjective answers' : 'Objective answers are being checked')}<div class="center mt-2"><span class="spinner"></span></div></div>`;
      } else if (data.status === 'IN_PROGRESS') {
        root.innerHTML = `<div class="card">${emptyState('This attempt is still in progress', 'Open it from the Tests page to continue.')}
          <div class="center mt-2"><button class="btn btn-primary" id="r-back">Go to tests</button></div></div>`;
        $('#r-back', root).onclick = () => exitTo(onExit, 'tests');
        return;
      }
    } catch (e) {
      root.innerHTML = `<div class="card">${emptyState('Could not load the result', e.message)}
        <div class="center mt-2"><button class="btn btn-outline" id="r-back2">Back</button></div></div>`;
      $('#r-back2', root).onclick = () => exitTo(onExit, 'results');
      return;
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  if (!data?.evaluated) {
    root.innerHTML = `<div class="card">${emptyState('Evaluation is taking longer than expected', 'Please check again in a moment.')}
      <div class="center mt-2"><button class="btn btn-primary" id="r-retry">Retry</button></div></div>`;
    $('#r-retry', root).onclick = () => showResult(root, { attemptId, onExit });
    return;
  }

  const r = data.result;
  const correct = Number(r.correct_count), incorrect = Number(r.incorrect_count), skipped = Number(r.unanswered_count);
  const weak = r.weak_topics || [], strong = r.strong_topics || [];
  const passed = Number(r.percent) >= 40;

  clear(root);
  root.innerHTML = `
    <div class="page-head">
      <div class="row">
        <button class="btn btn-ghost btn-icon" id="r-back">${icon('arrowLeft')}</button>
        <div><h2>Result — ${escapeHtml(data.test.title)}</h2>
          <div class="sub">${escapeHtml(data.test.courses?.name || '')} · submitted ${fmtDate(data.attempt.submittedAt, { time: true })}${data.attempt.autoSubmitted ? ' · auto-submitted' : ''}</div></div>
      </div>
      <span class="badge ${passed ? 'green' : 'red'}"><span class="dot"></span>${passed ? 'PASSED' : 'NEEDS WORK'}</span>
    </div>

    <div class="card mb-2">
      <div class="result-hero">
        ${donut(r.percent, { size: 150, color: passed ? 'var(--success)' : 'var(--danger)', sub: 'score' })}
        <div class="grow">
          <div class="grid grid-3" style="gap:10px">
            <div class="stat good"><div class="ic">${icon('check')}</div><div><div class="val">${r.obtained_marks}/${r.total_marks}</div><div class="lbl">Marks obtained</div></div></div>
            <div class="stat info"><div class="ic">${icon('target')}</div><div><div class="val">${correct}</div><div class="lbl">Correct answers</div></div></div>
            <div class="stat bad"><div class="ic">${icon('x')}</div><div><div class="val">${incorrect}</div><div class="lbl">Incorrect</div></div></div>
          </div>
          <div class="grid grid-3 mt-1" style="gap:10px">
            <div class="stat"><div class="ic">${icon('inbox')}</div><div><div class="val">${skipped}</div><div class="lbl">Unattempted</div></div></div>
            <div class="stat warn"><div class="ic">${icon('clock')}</div><div><div class="val">${data.test.duration_minutes}m</div><div class="lbl">Duration</div></div></div>
            <div class="stat"><div class="ic">${icon('clipboard')}</div><div><div class="val">${data.questions.length}</div><div class="lbl">Questions</div></div></div>
          </div>
        </div>
      </div>
      ${r.ai_summary ? `<div class="mt-2" style="background:var(--primary-soft);border-radius:10px;padding:14px 16px">
        <div class="small bold mb-1">${icon('bot', 14)} AI performance summary</div>
        <div style="font-size:13.5px;color:var(--text-2);white-space:pre-wrap">${escapeHtml(r.ai_summary)}</div></div>` : ''}
      <div class="row wrap mt-2">
        <span class="small bold">Strong topics:</span>
        ${strong.length ? strong.map((t) => `<span class="chip good">${escapeHtml(t)}</span>`).join('') : '<span class="muted small">—</span>'}
      </div>
      <div class="row wrap mt-1">
        <span class="small bold">Revise these:</span>
        ${weak.length ? weak.map((t) => `<span class="chip bad">${escapeHtml(t)}</span>`).join('') : '<span class="muted small">—</span>'}
      </div>
    </div>

    <div class="grid grid-2 mb-2">
      <div class="card chart-card"><h4>Topic-wise performance</h4>
        ${hbars((r.topic_breakdown || []).map((t) => ({
          label: t.topic,
          value: t.total ? (t.obtained / t.total) * 100 : 0,
          display: `${t.obtained}/${t.total}`,
          color: t.total && t.obtained / t.total < 0.5 ? 'var(--danger)' : t.total && t.obtained / t.total >= 0.75 ? 'var(--success)' : 'var(--warning)'
        })))}
      </div>
      <div class="card chart-card"><h4>Score</h4>
        <div class="center">${donut(r.percent, { size: 130, color: passed ? 'var(--success)' : 'var(--danger)', label: `${r.percent}%`, sub: `${r.obtained} of ${r.total_marks}` })}</div>
      </div>
    </div>

    <div class="row-between mb-1"><h3 style="font-size:16px">Detailed answers &amp; explanations</h3>
      <span class="muted small">${data.questions.length} questions</span></div>
    <div id="r-list">
      ${data.questions.map((q) => {
        const ans = q.studentAnswer;
        const empty = !ans || String(ans).trim() === '';
        const full = Number(q.marksAwarded) >= Number(q.marks);
        const cls = empty ? 'skip' : full ? 'ok' : 'bad';
        return `
        <div class="ans-card ${cls}">
          <div class="q"><span class="badge gray">${q.seq}. ${TYPE_LABEL[q.type] || q.type}</span> ${escapeHtml(q.question)}</div>
          ${q.options ? `<ol type="A" style="margin:6px 0 6px 20px;font-size:13.5px">${q.options.map((o) => `<li style="${o === q.correctAnswer ? 'color:var(--success);font-weight:600' : ''}">${escapeHtml(o)}</li>`).join('')}</ol>` : ''}
          <div class="ans-line"><b>Your answer:</b> ${empty ? '<i>not attempted</i>' : `<span style="white-space:pre-wrap">${escapeHtml(String(ans).slice(0, 900))}</span>`}</div>
          ${!['MCQ', 'TRUE_FALSE'].includes(q.type) || !empty ? `<div class="ans-line"><b>Model answer:</b> <span style="white-space:pre-wrap">${escapeHtml(String(q.correctAnswer || '—').slice(0, 900))}</span></div>` : `<div class="ans-line"><b>Correct:</b> ${escapeHtml(q.correctAnswer)}</div>`}
          <div class="ans-line"><b>Marks:</b> ${q.marksAwarded} / ${q.marks}
            ${q.isCorrect === true ? ' <span class="chip good">correct</span>' : empty ? ' <span class="chip">skipped</span>' : ' <span class="chip bad">incorrect</span>'}</div>
          ${q.feedback ? `<div class="ans-line muted">${icon('bot', 13)} ${escapeHtml(q.feedback)}</div>` : ''}
          ${q.explanation ? `<div class="ans-line muted"><b>Explanation:</b> ${escapeHtml(q.explanation)}</div>` : ''}
          ${q.sourcePage ? `<div class="muted small">Source: page ${q.sourcePage}</div>` : ''}
        </div>`;
      }).join('')}
    </div>

    <div class="row mt-3 wrap">
      <button class="btn btn-primary" id="r-tests">${icon('clipboard', 15)} Back to tests</button>
      <button class="btn btn-outline" id="r-results">${icon('trophy', 15)} All my results</button>
      <button class="btn btn-outline" id="r-home">${icon('dashboard', 15)} Home</button>
    </div>`;

  $('#r-back', root).onclick = () => exitTo(onExit, 'results');
  $('#r-tests', root).onclick = () => exitTo(onExit, 'tests');
  $('#r-results', root).onclick = () => exitTo(onExit, 'results');
  $('#r-home', root).onclick = () => exitTo(onExit, 'dashboard');
}

function exitTo(onExit, fallback) {
  if (onExit) onExit(fallback);
  else location.hash = `#/${fallback}`;
}
