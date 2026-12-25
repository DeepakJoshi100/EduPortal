// scripts/paper-check.mjs — quality audit for generated question papers.
//
// Runs the FULL production pipeline (offline engine → normaliseQuestions) on
// real extracted PDF text (the same file e2e uploads) plus a fallback chapter,
// audits every paper against the MASTER PROMPT rules, prints Section A +
// Section B for human inspection, and exits 1 on any violation.
//
//   node scripts/paper-check.mjs
import { readFileSync } from 'node:fs';
import { generateQuestions } from '../netlify/functions/lib/offline-ai.js';
import { normaliseQuestions } from '../netlify/functions/lib/testgen.js';

// ---------------------------------------------------------------- source text
async function pdfText(path) {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const data = new Uint8Array(readFileSync(path));
    const doc = await pdfjs.getDocument({ data, isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise;
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const tc = await page.getTextContent();
      const text = tc.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
      if (text) pages.push({ page: n, pdfTitle: 'shared-mime-info-spec', text });
    }
    await doc.destroy();
    return pages;
  } catch (e) {
    console.warn('  (pdf extraction unavailable:', e.message, ')');
    return [];
  }
}

// A realistic chapter used when PDF extraction is unavailable — includes
// definitions, facts, a numeric example, code, a heading and a fragment so
// the quality gates are exercised on all of them.
const FALLBACK_CHAPTER = `
Chapter 7: Pointers and Arrays in C
A pointer is a variable that stores the memory address of another variable.
The address-of operator & returns the address of its operand, and the dereference operator * accesses the value stored at that address.
Pointers are declared by placing an asterisk before the variable name, for example int *p declares an integer pointer called p.
The NULL pointer is a special pointer value that does not point to any valid memory location, and dereferencing it causes undefined behaviour.
Pointer arithmetic follows the size of the pointed-to type: adding one to an integer pointer advances it by four bytes on most platforms.
An array is a contiguous collection of elements of the same type stored in consecutive memory locations.
The name of an array evaluates to the address of its first element, which is why arrays and pointers are closely related.
Array indexing starts at zero, so the expression a[i] is equivalent to *(a + i) where a is the array name.
A string in C is an array of characters terminated by the null character '\\0'.
The sizeof operator returns the number of bytes occupied by a variable or type; for an integer array of 10 elements sizeof returns 40 when int occupies 4 bytes.
Arrays are passed to functions as pointers, so the function cannot determine the array length from the pointer alone; the programmer must pass the length separately.
Dynamic memory allocation uses malloc which returns a pointer to the requested number of bytes, and the memory must be released with free.
The statement printf("%d", *p); prints the integer value stored at the address held by pointer p.
#include <stdio.h>
int main(void) { int x = 5; int *p = &x; printf("%d", *p); return 0; }
This program outputs 5 because p holds the address of x and *p reads its value.
Memory leak occurs when allocated memory is never freed and the pointer to it is lost.
Dangling pointer is a pointer that continues to reference a memory location after that location has been freed.
`;

// ------------------------------------------------------------------ audit
const BAD_Q = /as per the (course )?material|as described in the (course )?material|what does the material state|show the (value|relationship) for|complete from the material|from the course material/i;

function audit(rows, label) {
  const fails = [];
  const seen = new Set();
  rows.forEach((q, i) => {
    const tag = `${label} · q${i + 1} [${q.type}]`;
    if (!q.question || q.question.length < 12) fails.push(`${tag}: question too short`);
    if (BAD_Q.test(q.question || '')) fails.push(`${tag}: banned low-quality template → ${q.question}`);
    if (!q.explanation || q.explanation.length < 15) fails.push(`${tag}: missing/weak explanation`);
    if (!(q.marks > 0)) fails.push(`${tag}: no marks`);
    const key = q.type + '|' + String(q.question).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);
    if (seen.has(key)) fails.push(`${tag}: duplicate question`);
    seen.add(key);

    const PUNCT_EDGE = /^[.,;:)\]}]|[.,;:)}\]]$/;
    if (q.type === 'MCQ') {
      if (!Array.isArray(q.options) || q.options.length !== 4) fails.push(`${tag}: MCQ must have exactly 4 options`);
      else {
        if (new Set(q.options.map((o) => o.toLowerCase().trim())).size !== 4) fails.push(`${tag}: options not unique`);
        if (!q.options.includes(q.correct_answer)) fails.push(`${tag}: key not among options`);
        for (const o of q.options) if (PUNCT_EDGE.test(o)) fails.push(`${tag}: option carries edge punctuation → "${o}"`);
      }
      if (!String(q.question).includes('______')) fails.push(`${tag}: MCQ missing blank`);
      if (PUNCT_EDGE.test(String(q.correct_answer))) fails.push(`${tag}: answer carries edge punctuation → "${q.correct_answer}"`);
    }
    if (q.type === 'TRUE_FALSE') {
      if (!['True', 'False'].includes(q.correct_answer)) fails.push(`${tag}: bad T/F key`);
      const stmt = String(q.question).replace(/^True or False:\s*/i, '').trim();
      if (!/[.!?]$/.test(stmt)) fails.push(`${tag}: T/F statement not a complete sentence`);
      if (stmt.length < 40) fails.push(`${tag}: T/F statement too short`);
      if (String(q.question).includes('______')) fails.push(`${tag}: T/F must not contain a blank`);
      if (q.correct_answer === 'False' && !/chapter states/i.test(q.explanation)) fails.push(`${tag}: false T/F must include the correction`);
    }
    if (q.type === 'FILL_BLANK' || q.type === 'NUMERICAL') {
      if (!String(q.question).includes('______')) fails.push(`${tag}: missing blank`);
      if (String(q.correct_answer).trim().length < 2) fails.push(`${tag}: trivial answer`);
      if (q.type === 'NUMERICAL' && String(q.correct_answer).replace(/[.,%]/g, '').length < 2) fails.push(`${tag}: numerical answer is not a real value → "${q.correct_answer}"`);
      if (/^[.,;:)\]}]|[.,;:)}\]]$/.test(String(q.correct_answer).trim())) fails.push(`${tag}: answer carries edge punctuation → "${q.correct_answer}"`);
    }
    if (['VSHORT', 'SHORT', 'LONG'].includes(q.type)) {
      if (!/^(what|define|explain|describe|state|why|how|differentiate|list)\b/i.test(String(q.question))) fails.push(`${tag}: subjective question has no real interrogative stem`);
      if (/\b(of|by) (but|if|since|because|when|while|this|that|however|therefore)\b/i.test(String(q.question))) fails.push(`${tag}: clause fragment used as a concept → ${q.question}`);
      if (String(q.correct_answer).split(/\s+/).length < 6) fails.push(`${tag}: model answer too thin`);
      if (!/\?|\. $|.$/.test(String(q.question))) fails.push(`${tag}: malformed question ending`);
    }
    if (['PROGRAMMING', 'OUTPUT', 'ERROR_FIND'].includes(q.type)) {
      if (!String(q.question).includes('______')) fails.push(`${tag}: code question missing blank`);
      if (!/[;{}]|=>|\b(printf|scanf|malloc|free|return|main|sizeof)\b|\w+\s*=\s*\w+/.test(String(q.question))) fails.push(`${tag}: not an actual code statement`);
    }
    if (!/(source:|chapter)/i.test(String(q.explanation))) fails.push(`${tag}: explanation not grounded in material`);
  });
  return fails;
}

function printPaper(title, rows) {
  const total = rows.reduce((s, q) => s + q.marks, 0);
  const dist = {};
  const topics = new Set();
  for (const q of rows) { dist[q.type] = (dist[q.type] || 0) + 1; topics.add(q.topic); }
  console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`);
  console.log(`Questions: ${rows.length}   Total marks: ${total}   Types: ${JSON.stringify(dist)}`);
  console.log(`Topics covered (${topics.size}): ${[...topics].join(', ')}`);
  console.log(`\n--- SECTION A · QUESTION PAPER ${'-'.repeat(48)}`);
  rows.forEach((q, i) => {
    console.log(`\nQ${i + 1}. [${q.marks} mark${q.marks > 1 ? 's' : ''}] (${q.type}, topic: ${q.topic})`);
    console.log(`    ${q.question}`);
    if (q.options) q.options.forEach((o, j) => console.log(`      ${String.fromCharCode(65 + j)}. ${o}`));
  });
  console.log(`\n--- SECTION B · ANSWER KEY ${'-'.repeat(54)}`);
  rows.forEach((q, i) => {
    console.log(`A${i + 1}. ${q.correct_answer}`);
    console.log(`    ${q.explanation.slice(0, 220)}${q.explanation.length > 220 ? '…' : ''}`);
  });
}

// ------------------------------------------------------------------ run
const specPages = await pdfText('/usr/share/doc/shared-mime-info/shared-mime-info-spec.pdf');
const fallbackPages = [{ page: 1, pdfTitle: 'C Programming — Chapter 7', text: FALLBACK_CHAPTER }];
const allPages = [...specPages, ...fallbackPages];
console.log(`Source material: ${specPages.length} page(s) from the real e2e PDF + 1 fallback chapter (${allPages.length} total page units)`);

const papers = [
  { title: 'PAPER 1 · Objective mix (MCQ + TRUE_FALSE + FILL_BLANK), count 12', count: 12, types: ['MCQ', 'TRUE_FALSE', 'FILL_BLANK'], difficulty: 'MIXED' },
  { title: 'PAPER 2 · Subjective (VSHORT + SHORT + LONG), count 9', count: 9, types: ['VSHORT', 'SHORT', 'LONG'], difficulty: 'MEDIUM' },
  { title: 'PAPER 3 · Full spectrum incl. coding & numerical, count 15', count: 15, types: ['MCQ', 'TRUE_FALSE', 'FILL_BLANK', 'NUMERICAL', 'PROGRAMMING', 'OUTPUT', 'ERROR_FIND', 'SHORT'], difficulty: 'MIXED' }
];

let allFails = [];
let totalRows = 0;
for (const p of papers) {
  const raw = generateQuestions(allPages, { count: p.count, types: p.types, difficulty: p.difficulty });
  const rows = normaliseQuestions(raw, p.types, p.count);
  totalRows += rows.length;
  console.log(`\n${'-'.repeat(72)}\n${p.title}: requested ${p.count} → produced ${rows.length} (honest shortfall is allowed; padding is not)`);
  if (rows.length < 3) allFails.push(`${p.title}: produced fewer than 3 questions (${rows.length})`);
  const fails = audit(rows, p.title.split(' · ')[0]);
  allFails = allFails.concat(fails);
  printPaper(p.title, rows);
}

console.log(`\n${'='.repeat(72)}`);
console.log(`AUDIT RESULT: ${totalRows} questions generated across ${papers.length} papers`);
if (allFails.length) {
  console.log(`✗ ${allFails.length} VIOLATION(S):`);
  for (const f of allFails) console.log('   - ' + f);
  process.exit(1);
}
console.log('✓ ALL QUESTIONS PASSED both audit stages (question audit + answer audit)');
