# EduPortal — AI-Powered Educational Management, PDF Learning & Examination Portal

A complete, production-ready, cloud-based education platform with **two separate portals**:

| Portal | Who | What they get |
|---|---|---|
| **Admin** (`/admin`) | Institute administrators | Courses, PDF uploads with AI processing, student approval, course assignment, test generation/assignment, results, analytics, download centre, settings, audit logs |
| **Student** (`/student`) | Approved students | Assigned courses only, sequential online PDF reading with saved progress, AI study assistant grounded in their own PDFs, AI practice tests, timed examinations, AI-evaluated results, personal analytics |

> Deployable on **Netlify**, backed by **Supabase** (Auth + PostgreSQL + Storage), PDFs rendered with **PDF.js**, AI features via **OpenAI** — with all secrets kept server-side inside Netlify Functions.

---

## 1. Technology & architecture

```
Browser (HTML5 / CSS3 / vanilla JS ES modules, responsive, light+dark themes)
   │
   ├─ Supabase JS (auth ONLY: sign-in, sign-out, password change, session)
   │
   └─ POST /api/*  ──────────────► Netlify Functions (ESM, server-side)
                                     ├─ /api/auth-admin    admin login/session (scrypt + HMAC cookie)
                                     ├─ /api/auth-student  registration requests + status
                                     ├─ /api/admin         all admin actions (session-validated)
                                     ├─ /api/student       all student actions (JWT-validated)
                                     ├─ /api/ai-pdf        AI PDF pipeline (extract → chunk → analyse)
                                     └─ /api/ai-test       practice-test generation
                                          │
                                          ▼
                                   Supabase (service-role key, backend only)
                                     ├─ PostgreSQL (25 tables, strict RLS)
                                     ├─ Storage (private bucket: course-pdfs)
                                     └─ Auth (student accounts, banned when deactivated)
                                          ▲
                                   OpenAI API (AI key, backend only)
```

**Key security decisions**

* The browser **never** receives the service-role key, the OpenAI key, or any admin credential.
* **No role claims from the client are trusted.** Admin identity is an HMAC-signed, HttpOnly cookie re-validated against the database on every request. Student identity is a Supabase Auth JWT validated server-side, plus `status = ACTIVE` and enrollment checks on every action.
* PDFs live in a **private** storage bucket. Students receive only **600-second signed URLs** issued after enrollment checks; admins get 300-second URLs only after **password re-confirmation**. No permanent public links exist anywhere.
* Passwords: admin → scrypt hashes; students → Supabase Auth (never readable). Initial password = DOB `DDMMYYYY`, forced change on first login. Existing passwords are never displayed to anyone.
* All application data lives in PostgreSQL — `localStorage` is used **only** for the light/dark UI preference.
* Rate limiting on logins/registration/AI usage, audit log for admin actions, input validation everywhere.

---

## 2. Project structure

```
edu-portal/
├── netlify.toml                 # build, redirects (/api/*, pretty pages, SPA fallback)
├── package.json                 # type: module; deps: supabase-js, pdfjs-dist
├── .env.example                 # every environment variable, documented
├── scripts/
│   ├── prepare.mjs              # build step: vendors libs + generates public/config.js
│   └── smoke.mjs                # 45 assertions: module imports + DOM contract + flow-contract guards (confirmDialog, dates, aiPdf auth, pdf-update)
├── supabase/
│   └── schema.sql               # COMPLETE schema: tables, indexes, RLS, RPCs, storage bucket
├── netlify/functions/
│   ├── auth-admin.js            # admin login / logout / verify / change-password
│   ├── auth-student.js          # registration request + status lookup
│   ├── admin.js                 # admin API (merged route tables)
│   ├── student.js               # student API (courses, reading, exams, assistant…)
│   ├── ai-pdf.js                # AI PDF processing pipeline
│   ├── ai-test.js               # AI practice-test generation
│   └── lib/                     # shared server code (not deployed as functions)
│       ├── util.js  http.js  session.js  supabase.js  ai.js
│       ├── testgen.js  evaluate.js  settings.js
│       ├── admin-core.js  admin-tests.js
└── public/                      # static site (Netlify publish dir)
    ├── index.html               # landing page
    ├── admin.html  student.html # the two portals
    ├── config.js                # public runtime config (generated at build from env)
    ├── css/styles.css           # full design system (light + dark, responsive)
    ├── js/
    │   ├── common.js  state.js  theme-boot.js
    │   ├── admin.js  admin2.js  # admin portal (13 sections)
    │   ├── student.js          # student portal (auth, dashboard, courses, tests, assistant)
    │   ├── reader.js           # PDF.js online reader (no download, auto progress)
    │   └── exam.js             # exam engine + AI-evaluated result view
    └── vendor/                 # supabase-js + pdf.js copied here at build (no CDNs)
```

---

## 3. Deployment guide (Netlify + Supabase — AI built in, OpenAI optional)

### Step 1 — Supabase project

1. Create a project at [supabase.com](https://supabase.com).
2. Open **SQL Editor → New query**, paste the entire contents of **`supabase/schema.sql`**, and run it.
   This creates all 25 tables with indexes, RLS policies, helper RPCs, and the **private** `course-pdfs` storage bucket.
3. (Optional hardening) In **Authentication → Providers → Email**, disable “Confirm email” — student users are created pre-confirmed by the backend anyway.

### Step 2 — Environment variables

**Netlify → Site configuration → Environment variables** (add all of these):

| Variable | Required | Purpose |
|---|---|---|
| `SUPABASE_URL` | ✅ | Project URL (Settings → API) |
| `SUPABASE_ANON_KEY` | ✅ | Browser-safe key (RLS protected) |
| `SUPABASE_SERVICE_ROLE_KEY` | ✅ | **Backend only** — powers all API functions |
| `OPENAI_API_KEY` | optional | `sk-…` — upgrades AI to OpenAI quality. **Not required**: without it (or when OpenAI fails — no credits, rate limit) the built-in **offline engine** runs analysis, assistant, question generation and grading at zero cost |
| `OPENAI_MODEL` | optional | default `gpt-4o-mini` |
| `ADMIN_BOOTSTRAP_USER_ID` | ✅ once | First admin ID, e.g. `ADMIN001` |
| `ADMIN_BOOTSTRAP_PASSWORD` | ✅ once | First admin password (change it right after first login) |
| `ADMIN_SESSION_SECRET` | recommended | `openssl rand -hex 32` — signs the admin session cookie |
| `AUTH_EMAIL_DOMAIN` | optional | default `eduportal.local` (internal login e-mails; no mail is ever sent) |
| `SITE_URL` / `SITE_NAME` | optional | origin + display name |

At build time the command `node scripts/prepare.mjs` copies `SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SITE_NAME` / `AUTH_EMAIL_DOMAIN` into `public/config.js`. (You can also edit `public/config.js` by hand for local development.)

> **First-run admin bootstrap:** while the `admin_accounts` table is empty, a login with the bootstrap credentials *creates* the first admin account (scrypt-hashed). Change the password immediately in **Settings** and then remove/disable the bootstrap env vars.

### AI without OpenAI — the built-in offline engine

Every AI feature works **with no API key at all** (`netlify/functions/lib/offline-ai.js`):

| Feature | Offline behaviour |
|---|---|
| **PDF analysis** | keyword/TF-IDF scoring of the extracted text → summary, topics (chapter/definition/formula/example) and exam notes, each with page references |
| **Study assistant** | retrieval (SQL `search_chunks`) + extractive answers: the sentences that match the question, quoted with `(PDF, page N)` citations — never invents content, honestly says "could not find" when the material lacks the topic |
| **Question generation** (practice + assigned tests) | cloze/fill-blank built from key sentences, true/false from the material itself, short/long answers taken verbatim as model answers, numerical blanks from number-bearing sentences, code-token questions from code snippets — every `correct_answer` copied from the PDF, every `explanation` cites the page |
| **Subjective grading** | deterministic keyword-rubric scoring against the model answer with "points covered / review these" feedback |

**Hybrid mode:** if `OPENAI_API_KEY` is set it is tried first for a richer, generative experience; on *any* failure (missing credits, rate limit, bad key, network) the request silently falls back to the offline engine, so nothing ever breaks. Admin panels show which engine is active.

### Step 3 — Deploy to Netlify

1. Push this folder to a Git repository (GitHub/GitLab/Bitbucket).
2. In Netlify: **Add new site → Import an existing project** → pick the repo.
3. Build settings are read from `netlify.toml` automatically:
   * Build command: `node scripts/prepare.mjs`
   * Publish directory: `public`
   * Functions directory: `netlify/functions` (default)
4. Add the environment variables (Step 2), then **Deploy**.
5. First deploy ≈ 1–2 minutes. Visit the site → `/` landing page, `/admin` admin portal, `/student` student portal.

Local development:

```bash
npm install
cp .env.example .env         # fill in your values
npx netlify dev              # http://localhost:8888 (uses netlify.toml redirects)
npm run check                # 39-assertion smoke test
```

---

## 4. Feature checklist (mapped to the specification)

**Registration & approval**
- [x] Registration form: full name, DOB, confirm password; initial password = DOB `DDMMYYYY`
- [x] Name auto-normalised to CAPITALS + single spaces — in the UI *and* re-normalised on the backend (`normalise_student_name` + JS)
- [x] Duplicate names stay separate accounts (unique `STU-YYYY-NNNN` ID + unique application number)
- [x] No auto-activation → PENDING request → admin Approve / Reject (+ reason) / View Details
- [x] Approval creates the Supabase Auth user, assigns the student ID, sets `must_change_password`
- [x] Success message: *“Your registration request has been submitted successfully…”* + status-check page

**Admin portal (13 sections)** — Dashboard (10 KPIs, quick actions, trend chart, pending requests, audit feed) · Manage Courses (unlimited CRUD, activate/deactivate, icons, counts) · Manage PDFs (multi-upload via signed upload URLs, rename, reorder ↑↓, replace, preview, password-confirmed download, delete, per-PDF AI status) · Manage Students (search, view detail, edit, activate/deactivate, secure password reset, assign/remove courses, per-course analytics) · Registration Requests (tabs, approve/reject with reason) · Assign Courses (course-centric bulk assignment) · AI PDF Processing (live batch pipeline, progress bars, re-run) · Test Management (AI generate + manual builder, questions/attempt viewer, availability windows, close/delete, paper & answer-key download) · Student Results (filters, full attempt detail with AI feedback, CSV export) · Performance Analytics (score distribution, 14-day trend, course stats, top students, institute-wide weak topics, per-student deep dive: topic mastery, strong/weak chips, reading activity) · Download Centre (students CSV, results CSV, bulk course PDFs with password, question papers, answer keys) · Settings (site name, assistant quota, download-password toggle, admin accounts, change password, environment reference) · Logout.

**Student portal**
- [x] Login by Student ID; unapproved/deactivated students cannot sign in (account doesn't exist / banned)
- [x] Forced password change on first login; password change also in Profile
- [x] Dashboard: welcome, assigned courses with progress, recent activity, assigned-test count, averages
- [x] Course learning dashboard: admin-ordered PDF list, statuses (Not started / In progress / Completed), resume from last page, prev/next navigation, course tests + attempts + performance
- [x] Online reader: PDF.js single-page reading, zoom, page jump, page list, keyboard navigation, **no download button**, short-lived signed URL, automatic progress save (page, %, status) that survives logout/devices
- [x] AI Study Assistant: scoped to assigned courses only, retrieves only from analysed chunks, cites *PDF name + page*, honest “not found in your material” answers, daily quota
- [x] Test generation: source = completed PDFs by default (unread only with explicit opt-in), 5–30 questions, 15–120 min, Easy/Mixed/Hard/Medium, 8 question types, AI grounded in selected PDFs, no duplicates, topic coverage, marks
- [x] Examination UI: one question at a time, prev/next, palette, mark-for-review, unanswered indicator, auto-save, countdown timer with colour states, auto-submit on expiry, immutable after submission
- [x] AI evaluation: objective graded locally (MCQ/TF/blank incl. alternatives), subjective graded by AI with partial marks + missing-concept feedback, topic breakdown, weak/strong topics, AI summary, model answers, per-question explanations
- [x] Results & history: permanent, re-viewable after logout/new device; personal analytics only (never other students’ data)

**Admin examination control** — AI generate assigned tests, manual tests, whole-course or selected-student assignment, duration/dates/marks/difficulty/types, availability windows, submitted-attempt review, question-paper & answer-key downloads, two modes (Practice = student-generated, Assigned = admin).

**Database** — 25 related tables (profiles, admin_accounts, student_accounts, registration_requests, courses, course_assignments, pdf_documents, pdf_processing, pdf_text, pdf_chunks, topics, ai_notes, reading_progress, tests, test_assignments, test_questions, test_attempts, attempt_answers, test_results, performance_records, activity_logs, login_attempts, settings, usage_stats + counters) with foreign keys, indexes, generated `tsvector` column, and **strict RLS** (students see only their own rows; sensitive tables have *no* client policies at all).

**Deployment** — `netlify.toml` with `/api/*` function rewrites, `/admin`, `/student` pages and a last-rule SPA fallback (direct refreshes never 404), vendored front-end libraries (zero CDN dependency), full `.env.example`, this README.

---

## 5. End-to-end workflow test script

### Automated suite (recommended first)

With the dev server running (`npm run dev`) and `.env` populated:

```bash
npm run e2e        # 149 assertions across 12 sections, ~3 min (works with or without OPENAI_API_KEY)
```

It exercises the **entire app against your real database**: admin auth (login,
lockout, password rotation, logout), settings, course CRUD, registration →
approval → forced password change, student creation, deactivation/ban,
assignments, signed PDF upload → admin download (with password re-confirmation)
→ student reading (enforcement, progress clamping) → test creation → exam
attempt (strip-answers, autosave, resume) → objective evaluation (exact
4/5 score check) → analytics, papers/keys, exports, activity log, second-admin
lifecycle, AI graceful-degradation without a key, and security negatives
(RLS probes, cross-token rejection, malformed input). It resets its own
rate-limit windows, restores the documented admin password, and removes its
E2E rows on completion — safe to run repeatedly.

### Manual workflow (Part 21 of the spec)

Run this after deploying with real credentials:

**Admin**
1. Open `/admin` → sign in with `ADMIN_BOOTSTRAP_USER_ID` / password → forced password change.
2. **Manage Courses** → Create “C Programming” (+ Python, Mathematics…).
3. **Manage PDFs** → select the course → drop 10 PDFs → watch upload queue.
4. **AI PDF Processing** → each PDF moves `EXTRACTING → ANALYZING → COMPLETED` (requires `OPENAI_API_KEY`).
5. **Manage PDFs** → Preview / Download any PDF (asks for your password).
6. Register a student from `/student` → **Registration Requests** shows it live (badge on the top bar).
7. **Approve** → note the generated `STU-YYYY-NNNN`; **Reject** another with a reason.
8. **Assign Courses** → tick the course for the new student → Save.
9. **Manage Students** → View → see progress/attempts appear after the student studies.
10. **Test Management** → AI Generate (or Manual) → assign to course/students with a window → download paper/key.
11. **Student Results** → open an attempt → full AI-marked detail → Export CSV.

**Student**
1. `/student` → Register (watch the name auto-capitalise) → note application number → **Check status** = PENDING.
2. After approval → Login with Student ID + DOB `DDMMYYYY` → **forced password change**.
3. Open the assigned course → Start first PDF → read → Next PDF → progress bar updates.
4. Log out, log back in → same progress (server-side).
5. **Tests → Generate practice test** (completed PDFs only) → attempt it → timer, palette, mark-for-review, auto-save.
6. Submit → AI evaluation runs → result with marks, explanations, weak topics, AI summary.
7. **AI Assistant** → “Explain pointers in C” → answer with `PDF name, page N` citations.
8. Verify: no download button on PDFs; other students’ tests/results are invisible; admin routes refuse student JWTs.

**Negative security checks**
- Student credentials on `/api/admin` → 401. Admin cookie missing/invalid → 401.
- Unapproved student login → “Invalid Student ID or Password”. Deactivated student → banned at the Auth layer.
- Direct fetch of a storage URL without a signed token → 400/403. Signed URLs expire in 5–10 minutes.
- `SUPABASE_SERVICE_ROLE_KEY` / `OPENAI_API_KEY` never appear in any browser response (search the page source).

---

## 6. Operational notes & limits

* **Netlify function limits:** synchronous functions run up to 60 s; the AI pipeline therefore processes PDFs in *batches* (100 pages of text extraction, 3 chunks of AI analysis per call) — the admin UI loops until `COMPLETED`. Test generation usually completes in 15–45 s inside one request; subjective evaluation is batched (4 answers/call) and polled by the exam UI.
* **Costs:** with `OPENAI_API_KEY` unset (or failing) the **built-in offline engine** handles everything — PDF analysis, the study assistant, question generation and subjective grading — at **zero AI cost**, computed from the extracted text on the server. With a key, OpenAI is tried first and the offline engine takes over automatically on any error. Tune `OPENAI_MODEL` and the assistant daily limit in Settings. Supabase free tier covers small institutes comfortably.
* **Scanned/image PDFs** have no extractable text → the pipeline marks them `FAILED` with a clear message (add a text layer or OCR externally if needed).
* **Screenshots/copying** cannot be fully prevented in a browser reader — the design blocks *direct downloads and unauthorised file access*, as specified.
* **Backups:** use Supabase’s scheduled backups / PITR for production institutes.
* Run `npm run check` any time — it imports every function module and re-verifies name normalisation, DOB password format, objective grading, session-token tamper resistance and question filtering.

---

## 7. Troubleshooting

**"Admin session expired" right after logging in (embedded preview):** the
admin session is dual-channel — an HttpOnly cookie (primary) plus the same
HMAC-signed token from the login response, sent as an `Authorization: Bearer`
header and held in `sessionStorage` (per-tab only). Embedded/cross-site preview
iframes where browsers block third-party cookies fall back to the header
automatically; normal same-site deployments use the cookie. Both channels are
12-hour HMAC tokens re-validated against the database on every request.

| Symptom | Fix |
|---|---|
| Setup screen instead of login | `public/config.js` still has placeholders → set `SUPABASE_URL`/`SUPABASE_ANON_KEY` env vars and redeploy (or edit the file) |
| “Supabase is not configured on the server” | Missing `SUPABASE_SERVICE_ROLE_KEY` (or `SUPABASE_URL`) in Netlify env |
| AI features disabled | Add `OPENAI_API_KEY`, redeploy, then re-run **AI PDF Processing → Re-run** |
| First admin login fails | Bootstrap vars only work while `admin_accounts` is **empty**; check exact ID/password, then use Settings → change password |
| Student login fails after approval | Confirm the email domain part matches `AUTH_EMAIL_DOMAIN` on both sides (it is derived automatically) |
| PDF upload fails | File must be `.pdf`; check Netlify function logs for storage errors |
| Redirect loop / 404 on refresh | `netlify.toml` must keep the `/api/*` rules **above** the `/* → /index.html` fallback |

---

## 8. Licence & ownership

Built as a self-contained deliverable — deploy it under your own Supabase/Netlify/OpenAI accounts and keep the environment variables private.
