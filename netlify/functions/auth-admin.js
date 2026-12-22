// POST /api/auth-admin — admin login / logout / verify / change-password.
// Credentials are checked against scrypt hashes in admin_accounts (server-side).
import { makeHandler, json, HttpError, clientIp, rateLimit, recordAttempt, logActivity, strongPassword, requireFields } from './lib/util.js';
import { serviceClient } from './lib/supabase.js';
import { hashPassword, verifyPassword, signToken, sessionCookie, requireAdmin } from './lib/session.js';

const routes = {
  async login(body, req) {
    requireFields(body, ['userId', 'password']);
    const sb = serviceClient();
    const userId = String(body.userId).trim();
    const ip = clientIp(req);
    const key = `admin:${userId.toLowerCase()}`;

    // Lockout counts FAILED attempts only — successful logins don't consume budget.
    if (!(await rateLimit(sb, key, { max: 10, windowMinutes: 15, onlyFailed: true }))) {
      await recordAttempt(sb, key, ip, false);
      throw new HttpError(429, 'Too many login attempts. Try again after 15 minutes.');
    }

    // exact match (case-insensitive) — escape LIKE wildcards to prevent bypass
    const escaped = userId.replace(/[\\%_]/g, (c) => `\\${c}`);
    const { data: admin, error } = await sb
      .from('admin_accounts')
      .select('*')
      .ilike('admin_user_id', escaped)
      .maybeSingle();
    if (error) throw new HttpError(500, error.code === '42501'
      ? 'Database privileges missing — re-run supabase/schema.sql in the Supabase SQL Editor (it now includes the GRANT section)'
      : 'Login lookup failed');

    let account = admin;

    // First-run bootstrap: create the very first admin from environment vars.
    if (!account) {
      const bUser = process.env.ADMIN_BOOTSTRAP_USER_ID;
      const bPass = process.env.ADMIN_BOOTSTRAP_PASSWORD;
      const { count } = await sb.from('admin_accounts').select('id', { count: 'exact', head: true });
      if (bUser && bPass && count === 0 && userId === bUser && String(body.password) === bPass) {
        const { data: created, error: cErr } = await sb.from('admin_accounts').insert({
          admin_user_id: bUser,
          password_hash: hashPassword(bPass),
          display_name: 'Administrator',
          role: 'superadmin',
          password_changed_at: null
        }).select('*').single();
        if (cErr) throw new HttpError(500, 'Could not bootstrap admin account');
        account = created;
      }
    }

    const ok = account && account.is_active && verifyPassword(body.password, account.password_hash);
    await recordAttempt(sb, key, ip, Boolean(ok));
    if (!ok) {
      throw new HttpError(401, account && !account.is_active
        ? 'This admin account is disabled.'
        : 'Invalid Admin User ID or Password.');
    }

    await sb.from('admin_accounts')
      .update({ last_login_at: new Date().toISOString() })
      .eq('id', account.id);
    await logActivity(sb, 'admin', account.admin_user_id, 'admin.login', { ip });

    const token = signToken({ adm: account.admin_user_id });
    const res = json({
      ok: true,
      admin: { admin_user_id: account.admin_user_id, display_name: account.display_name, role: account.role },
      mustChangePassword: !account.password_changed_at,
      // Same signed token as the cookie — lets the SPA authenticate via the
      // Authorization header when the embedding context blocks cookies.
      token
    });
    res.headers.append('set-cookie', sessionCookie(token));
    return res;
  },

  async logout(body, req) {
    try {
      const sb = serviceClient();
      const admin = await requireAdmin(req, sb).catch(() => null);
      if (admin) await logActivity(sb, 'admin', admin.admin_user_id, 'admin.logout', {});
    } catch { /* best effort */ }
    const res = json({ ok: true });
    res.headers.append('set-cookie', sessionCookie('', true));
    return res;
  },

  async verify(body, req) {
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    return {
      ok: true,
      admin: { admin_user_id: admin.admin_user_id, display_name: admin.display_name, role: admin.role }
    };
  },

  async changePassword(body, req) {
    requireFields(body, ['currentPassword', 'newPassword']);
    const sb = serviceClient();
    const admin = await requireAdmin(req, sb);
    const { data: row, error } = await sb.from('admin_accounts').select('*').eq('id', admin.id).single();
    if (error || !row) throw new HttpError(500, 'Account lookup failed');
    if (!verifyPassword(body.currentPassword, row.password_hash)) {
      throw new HttpError(401, 'Current password is incorrect.');
    }
    if (!strongPassword(body.newPassword)) {
      throw new HttpError(400, 'New password must be at least 10 characters and include a letter and a digit.');
    }
    if (String(body.newPassword) === String(body.currentPassword)) {
      throw new HttpError(400, 'New password must be different from the current password.');
    }
    await sb.from('admin_accounts').update({
      password_hash: hashPassword(body.newPassword),
      password_changed_at: new Date().toISOString()
    }).eq('id', admin.id);
    await logActivity(sb, 'admin', admin.admin_user_id, 'admin.password_changed', {});
    return { ok: true, message: 'Password updated successfully.' };
  }
};

export default makeHandler(routes);
