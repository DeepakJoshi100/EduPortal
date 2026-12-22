-- ============================================================================
-- EduPortal — AI-Powered Educational Management, PDF Learning & Examination
-- Complete PostgreSQL schema for Supabase.
--
-- Run this ONCE in the Supabase SQL Editor (Dashboard -> SQL Editor -> New query).
-- Safe to re-run (idempotent).
-- ============================================================================

create extension if not exists pgcrypto;

-- ============================================================================
-- 1. COUNTERS (atomic sequence generator for application / student IDs)
-- ============================================================================
create table if not exists public.counters (
  key   text primary key,
  value integer not null default 0
);

create or replace function public.next_seq(p_key text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v integer;
begin
  insert into counters (key, value) values (p_key, 1)
  on conflict (key) do update set value = counters.value + 1
  returning value into v;
  return v;
end;
$$;

-- ============================================================================
-- 2. USER PROFILES  (1 per approved student, linked to Supabase Auth user)
-- ============================================================================
create table if not exists public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  full_name   text not null,
  dob         date,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ============================================================================
-- 3. ADMIN ACCOUNTS  (passwords stored as scrypt hash, managed by functions)
-- ============================================================================
create table if not exists public.admin_accounts (
  id                  uuid primary key default gen_random_uuid(),
  admin_user_id       text not null unique,
  password_hash       text not null,               -- "scrypt$<salt>$<hash>"
  display_name        text not null default 'Administrator',
  role                text not null default 'admin' check (role in ('admin','superadmin')),
  is_active           boolean not null default true,
  last_login_at       timestamptz,
  password_changed_at timestamptz,
  created_at          timestamptz not null default now()
);

-- ============================================================================
-- 4. REGISTRATION REQUESTS  (students register; admin approves/rejects)
-- ============================================================================
create table if not exists public.registration_requests (
  id               uuid primary key default gen_random_uuid(),
  application_no   text not null unique,
  full_name        text not null,                  -- normalised: CAPS, single spaces
  dob              date not null,
  status           text not null default 'PENDING'
                   check (status in ('PENDING','APPROVED','REJECTED')),
  rejection_reason text,
  student_id       text unique,                    -- assigned on approval
  reviewed_by      uuid references public.admin_accounts (id),
  reviewed_at      timestamptz,
  created_at       timestamptz not null default now()
);
create index if not exists idx_reg_status on public.registration_requests (status, created_at desc);

-- ============================================================================
-- 5. STUDENT ACCOUNTS  (portal record for every approved student)
-- ============================================================================
create table if not exists public.student_accounts (
  student_id           text primary key,                 -- e.g. STU-2026-0001
  profile_id           uuid not null unique references public.profiles (id) on delete cascade,
  application_id       uuid references public.registration_requests (id),
  status               text not null default 'ACTIVE'
                       check (status in ('ACTIVE','INACTIVE')),
  must_change_password boolean not null default true,
  approved_by          uuid references public.admin_accounts (id),
  approved_at          timestamptz not null default now(),
  last_login_at        timestamptz,
  created_at           timestamptz not null default now()
);
create index if not exists idx_students_status on public.student_accounts (status);

-- ============================================================================
-- 6. COURSES
-- ============================================================================
create table if not exists public.courses (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  description text not null default '',
  icon        text not null default '📘',
  status      text not null default 'ACTIVE' check (status in ('ACTIVE','INACTIVE')),
  created_by  uuid references public.admin_accounts (id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists idx_courses_status on public.courses (status, name);

-- ============================================================================
-- 7. COURSE ASSIGNMENTS  (which student studies which course)
-- ============================================================================
create table if not exists public.course_assignments (
  id          uuid primary key default gen_random_uuid(),
  course_id   uuid not null references public.courses (id) on delete cascade,
  student_id  text not null references public.student_accounts (student_id) on delete cascade,
  assigned_by uuid references public.admin_accounts (id),
  assigned_at timestamptz not null default now(),
  unique (course_id, student_id)
);
create index if not exists idx_assign_student on public.course_assignments (student_id);
create index if not exists idx_assign_course  on public.course_assignments (course_id);

-- ============================================================================
-- 8. PDF DOCUMENTS  (stored in the private Supabase Storage bucket)
-- ============================================================================
create table if not exists public.pdf_documents (
  id           uuid primary key default gen_random_uuid(),
  course_id    uuid not null references public.courses (id) on delete cascade,
  title        text not null,
  storage_path text not null unique,               -- e.g. <courseId>/<uuid>.pdf
  file_size    bigint,
  page_count   integer,
  sort_order   integer not null default 0,
  status       text not null default 'ACTIVE' check (status in ('ACTIVE','ARCHIVED')),
  uploaded_by  uuid references public.admin_accounts (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists idx_pdfs_course on public.pdf_documents (course_id, sort_order);

-- ============================================================================
-- 9. PDF PROCESSING RECORDS  (AI pipeline status per PDF)
-- ============================================================================
create table if not exists public.pdf_processing (
  pdf_id         uuid primary key references public.pdf_documents (id) on delete cascade,
  status         text not null default 'PENDING'
                 check (status in ('PENDING','EXTRACTING','ANALYZING','COMPLETED','FAILED','SKIPPED')),
  error          text,
  pages_total    integer not null default 0,
  pages_extracted integer not null default 0,
  chunks_total   integer not null default 0,
  chunks_done    integer not null default 0,
  model          text,
  started_at     timestamptz,
  completed_at   timestamptz,
  updated_at     timestamptz not null default now()
);

-- ============================================================================
-- 10. EXTRACTED PDF TEXT (per page)
-- ============================================================================
create table if not exists public.pdf_text (
  id       uuid primary key default gen_random_uuid(),
  pdf_id   uuid not null references public.pdf_documents (id) on delete cascade,
  page_no  integer not null,
  content  text not null default '',
  unique (pdf_id, page_no)
);

-- ============================================================================
-- 11. DOCUMENT CHUNKS (retrieval index for AI assistant / test generation)
-- ============================================================================
create table if not exists public.pdf_chunks (
  id           uuid primary key default gen_random_uuid(),
  pdf_id       uuid not null references public.pdf_documents (id) on delete cascade,
  course_id    uuid not null references public.courses (id) on delete cascade,
  chunk_index  integer not null,
  page_start   integer,
  page_end     integer,
  content      text not null,
  tsv          tsvector generated always as (to_tsvector('english', content)) stored,
  analyzed_at  timestamptz,
  unique (pdf_id, chunk_index)
);
create index if not exists idx_chunks_tsv   on public.pdf_chunks using gin (tsv);
create index if not exists idx_chunks_pdf   on public.pdf_chunks (pdf_id) where analyzed_at is null;
create index if not exists idx_chunks_course on public.pdf_chunks (course_id);

-- ============================================================================
-- 12. TOPICS AND SUBTOPICS (AI-extracted knowledge structure)
-- ============================================================================
create table if not exists public.topics (
  id         uuid primary key default gen_random_uuid(),
  course_id  uuid references public.courses (id) on delete cascade,
  pdf_id     uuid references public.pdf_documents (id) on delete cascade,
  parent_id  uuid references public.topics (id) on delete cascade,
  title      text not null,
  kind       text not null default 'topic'
             check (kind in ('chapter','topic','subtopic','definition','formula','example')),
  page_no    integer,
  summary    text,
  created_at timestamptz not null default now()
);
create index if not exists idx_topics_pdf on public.topics (pdf_id);

-- ============================================================================
-- 13. AI-GENERATED NOTES
-- ============================================================================
create table if not exists public.ai_notes (
  id         uuid primary key default gen_random_uuid(),
  pdf_id     uuid references public.pdf_documents (id) on delete cascade,
  course_id  uuid references public.courses (id) on delete cascade,
  chunk_id   uuid references public.pdf_chunks (id) on delete set null,
  note_type  text not null default 'key_point'
             check (note_type in ('definition','formula','example','key_point','exam_point')),
  title      text not null default '',
  content    text not null,
  page_no    integer,
  created_at timestamptz not null default now()
);
create index if not exists idx_notes_pdf on public.ai_notes (pdf_id);

-- ============================================================================
-- 14. STUDENT READING PROGRESS
-- ============================================================================
create table if not exists public.reading_progress (
  id              uuid primary key default gen_random_uuid(),
  student_id      text not null references public.student_accounts (student_id) on delete cascade,
  course_id       uuid not null references public.courses (id) on delete cascade,
  pdf_id          uuid not null references public.pdf_documents (id) on delete cascade,
  last_page       integer not null default 1,
  page_count      integer,
  percent         numeric(5,2) not null default 0,
  status          text not null default 'NOT_STARTED'
                  check (status in ('NOT_STARTED','IN_PROGRESS','COMPLETED')),
  last_accessed_at timestamptz not null default now(),
  unique (student_id, pdf_id)
);
create index if not exists idx_progress_student on public.reading_progress (student_id);
create index if not exists idx_progress_course  on public.reading_progress (student_id, course_id);

-- ============================================================================
-- 15. TESTS  (practice tests generated by students + admin-assigned exams)
-- ============================================================================
create table if not exists public.tests (
  id                uuid primary key default gen_random_uuid(),
  course_id         uuid not null references public.courses (id) on delete cascade,
  title             text not null,
  mode              text not null default 'PRACTICE' check (mode in ('PRACTICE','ASSIGNED')),
  created_by_admin  uuid references public.admin_accounts (id),
  created_by_student text references public.student_accounts (student_id) on delete cascade,
  source_pdf_ids    uuid[] not null default '{}',
  question_count    integer,
  duration_minutes  integer not null default 30,
  difficulty        text not null default 'MIXED'
                    check (difficulty in ('EASY','MEDIUM','HARD','MIXED')),
  question_types    jsonb not null default '[]',
  status            text not null default 'GENERATING'
                    check (status in ('GENERATING','READY','ACTIVE','CLOSED','FAILED')),
  total_marks       numeric(8,2) not null default 0,
  available_from    timestamptz,
  available_until   timestamptz,
  assigned_to_course boolean not null default false,
  error             text,
  created_at        timestamptz not null default now()
);
create index if not exists idx_tests_course on public.tests (course_id, status);

-- which students an assigned test is restricted to (empty + assigned_to_course = whole course)
create table if not exists public.test_assignments (
  id         uuid primary key default gen_random_uuid(),
  test_id    uuid not null references public.tests (id) on delete cascade,
  student_id text not null references public.student_accounts (student_id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (test_id, student_id)
);
create index if not exists idx_testassign_student on public.test_assignments (student_id);

-- ============================================================================
-- 16. TEST QUESTIONS  (never exposed to students before submission)
-- ============================================================================
create table if not exists public.test_questions (
  id             uuid primary key default gen_random_uuid(),
  test_id        uuid not null references public.tests (id) on delete cascade,
  seq            integer not null,
  type           text not null
                 check (type in ('MCQ','TRUE_FALSE','FILL_BLANK','VSHORT','SHORT','LONG',
                                 'PROGRAMMING','OUTPUT','ERROR_FIND','NUMERICAL')),
  question       text not null,
  options        jsonb,                                   -- ["A) ...","B) ...", ...]
  correct_answer text,                                    -- objective key / model answer
  marks          numeric(6,2) not null default 1,
  topic          text not null default '',
  explanation    text not null default '',
  source_pdf_id  uuid references public.pdf_documents (id) on delete set null,
  source_page    integer,
  unique (test_id, seq)
);
create index if not exists idx_questions_test on public.test_questions (test_id);

-- ============================================================================
-- 17. TEST ATTEMPTS
-- ============================================================================
create table if not exists public.test_attempts (
  id             uuid primary key default gen_random_uuid(),
  test_id        uuid not null references public.tests (id) on delete cascade,
  student_id     text not null references public.student_accounts (student_id) on delete cascade,
  status         text not null default 'IN_PROGRESS'
                 check (status in ('IN_PROGRESS','SUBMITTED','EVALUATING','EVALUATED','EXPIRED')),
  started_at     timestamptz not null default now(),
  submitted_at   timestamptz,
  deadline_at    timestamptz not null,
  auto_submitted boolean not null default false,
  created_at     timestamptz not null default now(),
  unique (test_id, student_id)
);
create index if not exists idx_attempts_student on public.test_attempts (student_id, created_at desc);

-- ============================================================================
-- 18. STUDENT ANSWERS
-- ============================================================================
create table if not exists public.attempt_answers (
  id                uuid primary key default gen_random_uuid(),
  attempt_id        uuid not null references public.test_attempts (id) on delete cascade,
  question_id       uuid not null references public.test_questions (id) on delete cascade,
  answer            text,
  marked_for_review boolean not null default false,
  is_correct        boolean,
  marks_awarded     numeric(6,2) not null default 0,
  ai_feedback       text,
  answered_at       timestamptz,
  evaluated_at      timestamptz,
  unique (attempt_id, question_id)
);
create index if not exists idx_answers_attempt on public.attempt_answers (attempt_id);

-- ============================================================================
-- 19. TEST RESULTS (one row per evaluated attempt)
-- ============================================================================
create table if not exists public.test_results (
  attempt_id       uuid primary key references public.test_attempts (id) on delete cascade,
  total_marks      numeric(8,2) not null default 0,
  obtained_marks   numeric(8,2) not null default 0,
  percent          numeric(5,2) not null default 0,
  correct_count    integer not null default 0,
  incorrect_count  integer not null default 0,
  unanswered_count integer not null default 0,
  topic_breakdown  jsonb not null default '[]',   -- [{topic, obtained, total}]
  weak_topics      text[] not null default '{}',
  strong_topics    text[] not null default '{}',
  ai_summary       text not null default '',
  evaluated_at     timestamptz not null default now()
);

-- ============================================================================
-- 20. PERFORMANCE RECORDS (denormalised per student x course analytics)
-- ============================================================================
create table if not exists public.performance_records (
  id             uuid primary key default gen_random_uuid(),
  student_id     text not null references public.student_accounts (student_id) on delete cascade,
  course_id      uuid not null references public.courses (id) on delete cascade,
  pdfs_total     integer not null default 0,
  pdfs_completed integer not null default 0,
  percent        numeric(5,2) not null default 0,
  tests_attempted integer not null default 0,
  avg_score      numeric(5,2) not null default 0,
  best_score     numeric(5,2),
  last_test_at   timestamptz,
  updated_at     timestamptz not null default now(),
  unique (student_id, course_id)
);
create index if not exists idx_perf_student on public.performance_records (student_id);

-- ============================================================================
-- 21. ADMIN ACTIVITY LOGS (audit trail)
-- ============================================================================
create table if not exists public.activity_logs (
  id         uuid primary key default gen_random_uuid(),
  actor_type text not null check (actor_type in ('admin','student','system')),
  actor_id   text,
  action     text not null,
  detail     jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists idx_logs_created on public.activity_logs (created_at desc);

-- ============================================================================
-- 22. LOGIN ATTEMPTS (rate limiting)
-- ============================================================================
create table if not exists public.login_attempts (
  id         bigint generated always as identity primary key,
  identifier text not null,
  ip         text,
  success    boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists idx_login_attempts on public.login_attempts (identifier, created_at desc);

-- ============================================================================
-- 23. SETTINGS (key/value, managed by admin)
-- ============================================================================
create table if not exists public.settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
insert into public.settings (key, value) values
  ('general', '{"siteName":"EduPortal","assistantDailyLimit":50,"requireDownloadPassword":true}'::jsonb)
on conflict (key) do nothing;

-- ============================================================================
-- 24. USAGE STATS (daily quotas, e.g. AI assistant per student)
-- ============================================================================
create table if not exists public.usage_stats (
  key        text primary key,          -- e.g. assistant:STU-2026-0001:2026-12-21
  count      integer not null default 0,
  updated_at timestamptz not null default now()
);

-- ============================================================================
-- HELPER: recompute performance record for (student, course)
-- ============================================================================
create or replace function public.recompute_performance(p_student text, p_course uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pdfs_total int := 0;
  v_done int := 0;
  v_tests int := 0;
  v_avg numeric := 0;
  v_best numeric;
  v_last timestamptz;
begin
  select count(*) into v_pdfs_total from pdf_documents where course_id = p_course and status = 'ACTIVE';
  select count(*) into v_done from reading_progress
    where student_id = p_student and course_id = p_course and status = 'COMPLETED';

  select count(*), coalesce(avg(r.percent), 0), max(r.percent), max(a.submitted_at)
    into v_tests, v_avg, v_best, v_last
  from test_attempts a
  join tests t on t.id = a.test_id
  left join test_results r on r.attempt_id = a.id
  where a.student_id = p_student and t.course_id = p_course
    and a.status in ('EVALUATED','SUBMITTED','EVALUATING');

  insert into performance_records
    (student_id, course_id, pdfs_total, pdfs_completed, percent, tests_attempted, avg_score, best_score, last_test_at, updated_at)
  values
    (p_student, p_course, v_pdfs_total, v_done,
     case when v_pdfs_total > 0 then round(v_done::numeric * 100 / v_pdfs_total, 2) else 0 end,
     v_tests, round(v_avg, 2), v_best, v_last, now())
  on conflict (student_id, course_id) do update set
    pdfs_total = excluded.pdfs_total,
    pdfs_completed = excluded.pdfs_completed,
    percent = excluded.percent,
    tests_attempted = excluded.tests_attempted,
    avg_score = excluded.avg_score,
    best_score = excluded.best_score,
    last_test_at = excluded.last_test_at,
    updated_at = now();
end;
$$;

-- ============================================================================
-- HELPER: full-text search over analysed chunks of given courses
-- ============================================================================
create or replace function public.search_chunks(p_course_ids uuid[], p_query text, p_limit integer default 8)
returns table (
  chunk_id uuid,
  pdf_id uuid,
  course_id uuid,
  page_start integer,
  page_end integer,
  content text,
  pdf_title text,
  rank real
)
language sql
security definer
set search_path = public
as $$
  select c.id, c.pdf_id, c.course_id, c.page_start, c.page_end, c.content,
         d.title as pdf_title,
         case when c.tsv @@ plainto_tsquery('english', p_query)
              then ts_rank_cd(c.tsv, plainto_tsquery('english', p_query)) else 0 end
         + case when c.content ilike '%' || p_query || '%' then 0.5 else 0 end as rank
  from pdf_chunks c
  join pdf_documents d on d.id = c.pdf_id
  where c.course_id = any(p_course_ids)
    and c.analyzed_at is not null
    and (c.tsv @@ plainto_tsquery('english', p_query)
         or c.content ilike '%' || p_query || '%')
  order by rank desc
  limit p_limit;
$$;

-- ============================================================================
-- HELPER: uniform student-name normalisation (also used by backend functions)
-- ============================================================================
create or replace function public.normalise_student_name(p_name text)
returns text
language sql
immutable
as $$
  select upper(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'));
$$;

-- ============================================================================
-- updated_at trigger
-- ============================================================================
create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_courses_updated on public.courses;
create trigger trg_courses_updated before update on public.courses
  for each row execute function public.set_updated_at();

drop trigger if exists trg_pdfs_updated on public.pdf_documents;
create trigger trg_pdfs_updated before update on public.pdf_documents
  for each row execute function public.set_updated_at();

drop trigger if exists trg_profiles_updated on public.profiles;
create trigger trg_profiles_updated before update on public.profiles
  for each row execute function public.set_updated_at();

drop trigger if exists trg_processing_updated on public.pdf_processing;
create trigger trg_processing_updated before update on public.pdf_processing
  for each row execute function public.set_updated_at();

-- ============================================================================
-- ROW LEVEL SECURITY
-- Everything is served through Netlify Functions (service role). The policies
-- below only grant the logged-in student access to THEIR OWN rows as an extra
-- defence-in-depth layer. No anon/client policies exist for questions, PDFs,
-- results of others, admin data, or registration requests.
-- ============================================================================
alter table public.profiles            enable row level security;
alter table public.student_accounts    enable row level security;
alter table public.registration_requests enable row level security;
alter table public.courses             enable row level security;
alter table public.course_assignments  enable row level security;
alter table public.pdf_documents       enable row level security;
alter table public.pdf_processing      enable row level security;
alter table public.pdf_text            enable row level security;
alter table public.pdf_chunks          enable row level security;
alter table public.topics              enable row level security;
alter table public.ai_notes            enable row level security;
alter table public.reading_progress    enable row level security;
alter table public.tests               enable row level security;
alter table public.test_assignments    enable row level security;
alter table public.test_questions      enable row level security;
alter table public.test_attempts       enable row level security;
alter table public.attempt_answers     enable row level security;
alter table public.test_results        enable row level security;
alter table public.performance_records enable row level security;
alter table public.activity_logs       enable row level security;
alter table public.admin_accounts      enable row level security;
alter table public.settings            enable row level security;
alter table public.counters            enable row level security;
alter table public.login_attempts      enable row level security;
alter table public.usage_stats         enable row level security;

-- helper: current student_id for the logged-in auth user
create or replace function public.current_student_id()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select student_id from student_accounts where profile_id = auth.uid();
$$;

-- profiles: own row only
drop policy if exists p_profiles_select_own on public.profiles;
create policy p_profiles_select_own on public.profiles for select
  to authenticated using (id = auth.uid());

-- student_accounts: own row only
drop policy if exists p_students_select_own on public.student_accounts;
create policy p_students_select_own on public.student_accounts for select
  to authenticated using (profile_id = auth.uid());

-- course assignments: own only
drop policy if exists p_assign_select_own on public.course_assignments;
create policy p_assign_select_own on public.course_assignments for select
  to authenticated using (student_id = public.current_student_id());

-- courses: authenticated users may read ACTIVE courses (visibility of content
-- is still filtered through assignments inside every API function)
drop policy if exists p_courses_read_active on public.courses;
create policy p_courses_read_active on public.courses for select
  to authenticated using (status = 'ACTIVE');

-- reading progress: own rows only (insert/update/select)
drop policy if exists p_progress_select_own on public.reading_progress;
create policy p_progress_select_own on public.reading_progress for select
  to authenticated using (student_id = public.current_student_id());
drop policy if exists p_progress_insert_own on public.reading_progress;
create policy p_progress_insert_own on public.reading_progress for insert
  to authenticated with check (student_id = public.current_student_id());
drop policy if exists p_progress_update_own on public.reading_progress;
create policy p_progress_update_own on public.reading_progress for update
  to authenticated using (student_id = public.current_student_id())
  with check (student_id = public.current_student_id());

-- test attempts: own only (read)
drop policy if exists p_attempts_select_own on public.test_attempts;
create policy p_attempts_select_own on public.test_attempts for select
  to authenticated using (student_id = public.current_student_id());

-- performance records: own only (read)
drop policy if exists p_perf_select_own on public.performance_records;
create policy p_perf_select_own on public.performance_records for select
  to authenticated using (student_id = public.current_student_id());

-- NOTE: intentionally NO policies (service-role only) for:
--   registration_requests, admin_accounts, pdf_documents, pdf_text, pdf_chunks,
--   topics, ai_notes, tests, test_assignments, test_questions, attempt_answers,
--   test_results, activity_logs, settings, counters, login_attempts, usage_stats.

-- ============================================================================
-- PRIVILEGES: Supabase projects created recently do NOT auto-grant table
-- privileges to the API roles. Without these, every PostgREST query fails
-- with 42501 "permission denied for table ..." even for service_role.
-- RLS remains the real security layer (roles below get USAGE, but policies
-- still decide row visibility; tables with no policies are invisible).
-- ============================================================================
grant usage on schema public to anon, authenticated, service_role;

alter default privileges in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public
  grant execute on functions to anon, authenticated, service_role;

grant all on all tables    in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
grant execute on all functions in schema public to anon, authenticated, service_role;

-- ============================================================================
-- STORAGE: private bucket for course PDFs (no public access, ever)
-- ============================================================================
insert into storage.buckets (id, name, public)
values ('course-pdfs', 'course-pdfs', false)
on conflict (id) do nothing;

-- Default storage.objects policies in Supabase already deny anon access to
-- private buckets; the service role (used only inside Netlify Functions) is
-- the sole accessor. Signed URLs are issued exclusively by server functions.

-- ============================================================================
-- DONE. Next steps are in README.md (Supabase + Netlify setup).
-- ============================================================================
