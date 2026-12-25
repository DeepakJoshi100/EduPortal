// Supabase clients for server-side code.
//  - adminClient(): service-role client (bypasses RLS) — used ONLY in functions.
//  - requireStudent(): validates the student's Supabase Auth JWT + account state.
import { createClient } from '@supabase/supabase-js';
// Node < 22 has no global WebSocket; realtime-js requires a transport
// constructor at client-creation time. We never use realtime server-side,
// but the constructor must still be provided or createClient() throws.
import ws from 'ws';
import { HttpError } from './http.js';

let _service = null;

export function serviceClient() {
  if (_service) return _service;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new HttpError(500, 'Supabase is not configured on the server');
  _service = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: ws }
  });
  return _service;
}

/** Validate a student bearer token and return { user, student, profile }. */
export async function requireStudent(req) {
  const header = req.headers.get('authorization') || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) throw new HttpError(401, 'Not signed in');
  const sb = serviceClient();
  const { data, error } = await sb.auth.getUser(token);
  if (error || !data?.user) throw new HttpError(401, 'Session expired. Please sign in again.');
  const { data: acct, error: acctErr } = await sb
    .from('student_accounts')
    .select('student_id, profile_id, status, must_change_password, application_id, approved_at, created_at, last_login_at, profiles(full_name, dob, created_at)')
    .eq('profile_id', data.user.id)
    .maybeSingle();
  if (acctErr) throw new HttpError(500, 'Account lookup failed');
  if (!acct) throw new HttpError(403, 'No student account is linked to this login');
  if (acct.status !== 'ACTIVE') throw new HttpError(403, 'Your account has been deactivated. Contact the administrator.');
  const profile = Array.isArray(acct.profiles) ? acct.profiles[0] : acct.profiles;
  return { user: data.user, student: acct, profile: profile || {}, token };
}

/** Course ids the student is enrolled in. */
export async function enrolledCourseIds(sb, studentId) {
  const { data, error } = await sb
    .from('course_assignments')
    .select('course_id')
    .eq('student_id', studentId);
  if (error) throw new HttpError(500, 'Course lookup failed');
  return (data || []).map((r) => r.course_id);
}

export async function assertEnrolled(sb, studentId, courseId) {
  const { data, error } = await sb
    .from('course_assignments')
    .select('id')
    .eq('student_id', studentId)
    .eq('course_id', courseId)
    .maybeSingle();
  if (error) throw new HttpError(500, 'Enrollment check failed');
  if (!data) throw new HttpError(403, 'You are not assigned to this course');
}
