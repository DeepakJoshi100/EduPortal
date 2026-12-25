// POST /api/auth-student — student registration requests + status lookup.
// No account is ever activated here: admin approval (in /api/admin) creates the
// Supabase Auth user. Initial password = DOB in DDMMYYYY format.
import { makeHandler, HttpError, normaliseName, dobToPassword, validDob, clientIp, rateLimit, recordAttempt, logActivity, requireFields } from './lib/util.js';
import { serviceClient } from './lib/supabase.js';

const NAME_RE = /^[A-Z0-9 .'-]{3,80}$/;

const routes = {
  /**
   * Submit a registration request.
   * body: { fullName, dob, password, confirmPassword }
   */
  async register(body, req) {
    requireFields(body, ['fullName', 'dob', 'password', 'confirmPassword']);
    const sb = serviceClient();
    const ip = clientIp(req);

    if (!(await rateLimit(sb, `register:${ip}`, { max: 15, windowMinutes: 60 }))) {
      throw new HttpError(429, 'Too many registration attempts. Try again later.');
    }
    // Count every attempt (the limiter above reads this table).
    await recordAttempt(sb, `register:${ip}`, ip, false);

    const fullName = normaliseName(body.fullName);
    const dob = String(body.dob).trim();

    if (!NAME_RE.test(fullName)) {
      throw new HttpError(400, 'Please enter a valid full name (letters, spaces, dots, hyphens only).');
    }
    if (!validDob(dob)) {
      throw new HttpError(400, 'Please enter a valid date of birth.');
    }

    const initialPw = dobToPassword(dob);
    if (String(body.password) !== initialPw) {
      throw new HttpError(400, `Initial password must be your Date of Birth in DDMMYYYY format (e.g. ${initialPw}).`);
    }
    if (String(body.password) !== String(body.confirmPassword)) {
      throw new HttpError(400, 'Password and confirmation do not match.');
    }

    // Idempotency: block duplicate PENDING requests for the same person.
    const { data: dup } = await sb
      .from('registration_requests')
      .select('application_no, status, created_at')
      .eq('full_name', fullName)
      .eq('dob', dob)
      .eq('status', 'PENDING')
      .maybeSingle();
    if (dup) {
      return {
        ok: true,
        applicationNo: dup.application_no,
        message: 'Your registration request has been submitted successfully. Your account will be activated after admin approval.',
        alreadyPending: true
      };
    }

    const year = new Date().getFullYear();
    const { data: seq, error: seqErr } = await sb.rpc('next_seq', { p_key: `app-${year}` });
    if (seqErr) throw new HttpError(500, 'Could not generate application number');
    const applicationNo = `APP-${year}-${String(seq).padStart(4, '0')}`;

    const { data: created, error } = await sb.from('registration_requests').insert({
      application_no: applicationNo,
      full_name: fullName,
      dob,
      status: 'PENDING'
    }).select('application_no, full_name, created_at').single();
    if (error) {
      if (String(error.message).includes('duplicate')) {
        throw new HttpError(409, 'A similar pending request already exists.');
      }
      throw new HttpError(500, 'Could not save your registration request');
    }

    await logActivity(sb, 'system', applicationNo, 'registration.requested', { fullName, ip });

    return {
      ok: true,
      applicationNo: created.application_no,
      fullName: created.full_name,
      message: 'Your registration request has been submitted successfully. Your account will be activated after admin approval.'
    };
  },

  /** Check the status of a submitted request. body: { applicationNo } */
  async status(body, req) {
    requireFields(body, ['applicationNo']);
    const sb = serviceClient();
    if (!(await rateLimit(sb, `regstatus:${clientIp(req)}`, { max: 30, windowMinutes: 15 }))) {
      throw new HttpError(429, 'Too many requests. Try again later.');
    }
    const appNo = String(body.applicationNo).trim().toUpperCase();
    const { data, error } = await sb
      .from('registration_requests')
      .select('application_no, status, rejection_reason, student_id, reviewed_at, created_at')
      .eq('application_no', appNo)
      .maybeSingle();
    if (error) throw new HttpError(500, 'Lookup failed');
    if (!data) throw new HttpError(404, 'No registration request found with that application number.');
    return {
      ok: true,
      applicationNo: data.application_no,
      status: data.status,
      studentId: data.student_id || null,
      rejectionReason: data.status === 'REJECTED' ? data.rejection_reason : null,
      submittedAt: data.created_at,
      reviewedAt: data.reviewed_at
    };
  }
};

export default makeHandler(routes);
