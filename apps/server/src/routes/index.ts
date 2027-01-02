import { Router, type Request } from 'express';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import type { Pool } from 'pg';
import {
  buildShmnlt, cablingMatrixCsv, changePasswordSchema, clientSchema, deviceCreateSchema, deviceUpdateSchema, generateClientConfig,
  generateDeviceConfig, linkCreateSchema, linkUpdateSchema, loginSchema, parseIpCidr, revisionCreateSchema, shmnltSchema, siteSchema,
  siteUpdateSchema, userCreateSchema, userUpdateSchema, validateSchema, validateTopology, VENDORS, type Vendor,
  forgotPasswordSchema, inviteAcceptSchema, inviteCreateSchema, libraryItemSchema, memberUpdateSchema, rackSchema, rackUpdateSchema,
  registerSchema, resetPasswordSchema, settingsUpdateSchema, smtpTestSchema, type AdminSettings, type AdminUser, type MemberRole,
} from '@nial-infra/shared';
import { clientOf, isOwner, requireClient, requireManage } from '../access';
import { audit } from '../audit';
import { encrypt } from '../crypto';
import { baseUrl, forbiddenSmtpHost, inviteMail, resetMail, sendMail, smtpErrorText, smtpReady } from '../mailer';
import type { Config } from '../config';
import { adminOnly, authenticate, signToken } from '../auth';
import { tx } from '../db';
import { FREE_CLIENTS, type LicenseService } from '../license/service';
import { LoginThrottle } from '../throttle';
import { ah, HttpError } from '../errors';
import { writeCablingPdf } from '../pdf';
import * as store from '../store';

const DUMMY_HASH = bcrypt.hashSync('nial-infra-timing-equalizer', 4);
const param = (req: Request, name: string) => String(req.params[name]);
const safeFile = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 60) || 'nial-infra';
const q = (req: Request, name: string) => (req.query[name] ? String(req.query[name]) : undefined);

export function buildRouter(pool: Pool, cfg: Config, license: LicenseService): Router {
  const r = Router();
  const auth = authenticate(pool, cfg);
  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: cfg.loginRateLimit, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts, try again later' } });

  const accountThrottle = new LoginThrottle(cfg.accountLockLimit);

  // Per-client size limits: a single account cannot grow the database without bound.
  const LIMITS = { devices: 5000, links: 20000, racks: 500, sites: 500 } as const;
  const TABLE = { devices: 'devices', links: 'links', racks: 'racks', sites: 'sites' } as const;
  async function assertRoom(db: Pool | import('pg').PoolClient, kind: keyof typeof LIMITS, clientId: string, adding = 1) {
    const sql = kind === 'links'
      ? 'SELECT count(*) FROM links l JOIN devices d ON d.id=l.source_id WHERE d.client_id=$1'
      : `SELECT count(*) FROM ${TABLE[kind]} WHERE client_id=$1`;
    const n = Number((await db.query(sql, [clientId])).rows[0].count);
    if (n + adding > LIMITS[kind]) throw new HttpError(400, `Limit reached: at most ${LIMITS[kind]} ${kind} per client`);
  }
  // Heavy endpoints (import, exports, validation, restore): few at once, so a handful of requests cannot starve the server.
  let heavyRunning = 0;
  const heavy: import('express').RequestHandler = (_req, res, next) => {
    if (heavyRunning >= 4) { res.setHeader('Retry-After', '5'); res.status(503).json({ error: 'Server busy, try again in a few seconds' }); return; }
    heavyRunning++;
    let done = false;
    const end = () => { if (!done) { done = true; heavyRunning--; } };
    res.on('finish', end); res.on('close', end);
    next();
  };
  const heavyLimiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests' }, keyGenerator: (req) => (req as Request).user?.id ?? req.ip ?? 'anon', validate: false });

  r.get('/health', ah(async (_req, res) => { await pool.query('SELECT 1'); res.json({ status: 'ok' }); }));

  /* -------------------------------- licence -------------------------------- */
  // Public, minimal: lets every app show the maintenance screen and the message of the licence server. Details are admin-only.
  r.get('/license/status', ah(async (_req, res) => { const st = await license.status(); res.json({ state: st.state, reason: st.reason, daysLeft: st.daysLeft, contact: st.contact, link: license.link(), notice: license.currentNotice() }); }));
  r.get('/license', auth, adminOnly, ah(async (_req, res) => { res.json({ license: await license.status() }); }));
  r.post('/license', auth, adminOnly, ah(async (req, res) => {
    const text = typeof req.body?.license === 'string' ? req.body.license : '';
    if (!text || text.length > 4000) throw new HttpError(400, 'Licence text is required');
    res.json({ license: await license.importToken(text) });
  }));
  r.get('/license/update', auth, adminOnly, ah(async (_req, res) => { res.json({ update: await license.update() }); }));
  r.post('/license/update/check', auth, adminOnly, ah(async (_req, res) => { await license.require(); await license.beat(); res.json({ update: await license.update() }); }));
  r.post('/license/request', auth, adminOnly, ah(async (req, res) => {
    const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim().length <= max ? v.trim() : '');
    const customer = text(req.body?.customer, 120), email = text(req.body?.email, 200), note = text(req.body?.note, 300);
    if (!customer || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new HttpError(400, 'Name and a valid e-mail are required');
    res.json({ license: await license.requestLicense({ customer, email, note }) });
  }));
  r.post('/license/report', auth, adminOnly, ah(async (req, res) => {
    const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim().length <= max ? v.trim() : '');
    const title = text(req.body?.title, 120), message = text(req.body?.message, 4000), email = text(req.body?.email, 200);
    if (!title || !message) throw new HttpError(400, 'A title and a description are required');
    if (req.body?.email && !/^[^@\s]+@[^@\s]+$/.test(email)) throw new HttpError(400, 'Invalid e-mail');
    await license.report({ title, message, email });
    res.json({ ok: true });
  }));
  r.post('/license/check', auth, adminOnly, ah(async (_req, res) => { await license.beat(); await license.checkOnline(); res.json({ license: await license.status() }); }));

  /* ---------------------------------- auth ---------------------------------- */
  r.post('/auth/login', loginLimiter, ah(async (req, res) => {
    const { email, password } = loginSchema.parse(req.body);
    const key = email.toLowerCase();
    const wait = accountThrottle.retryAfter(key);
    if (wait) { res.setHeader('Retry-After', String(wait)); throw new HttpError(429, 'Too many failed attempts for this account, try again later'); }
    const row = await store.users.getWithHash(pool, email);
    const ok = await bcrypt.compare(password, row?.password_hash ?? DUMMY_HASH);
    if (!row || !ok) { accountThrottle.fail(key); audit('login_failed', req, { email: key }); throw new HttpError(401, 'Invalid email or password'); }
    accountThrottle.ok(key);
    if (row.locked_at) { audit('login_refused_locked', req, { user: row.id }); throw new HttpError(423, 'Account locked'); }
    audit('login', req, { user: row.id });
    const user = store.mapUser(row);
    res.json({ token: signToken(user, cfg, store.passwordVersion(row)), user });
  }));
  r.get('/auth/me', auth, (req, res) => { res.json({ user: req.user }); });
  r.post('/auth/change-password', auth, ah(async (req, res) => {
    const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);
    const hash = await store.users.hashOf(pool, req.user!.id);
    if (!hash || !(await bcrypt.compare(currentPassword, hash))) throw new HttpError(400, 'Current password is incorrect');
    // Every session opened before the change stops working; the caller gets a fresh token so it stays signed in.
    await store.users.update(pool, req.user!.id, { passwordHash: await bcrypt.hash(newPassword, cfg.bcryptRounds) });
    const fresh = await store.users.getAuth(pool, req.user!.id);
    audit('password_changed', req);
    res.json({ success: true, token: signToken(req.user!, cfg, fresh?.passwordChangedAt ?? 0) });
  }));

  /* ------------------- registration, invitations, password reset ------------------- */
  const accountLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: cfg.loginRateLimit, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts, try again later' } });

  r.get('/auth/config', ah(async (_req, res) => {
    const st = await store.settings.get(pool);
    res.json({ registrationEnabled: st.allowRegistration, emailEnabled: smtpReady(st.smtp) });
  }));

  r.post('/auth/register', accountLimiter, ah(async (req, res) => {
    const body = registerSchema.parse(req.body);
    const st = await store.settings.get(pool);
    const inv = body.inviteToken ? await store.invitations.findValid(pool, body.inviteToken) : null;
    if (body.inviteToken && !inv) throw new HttpError(400, 'Invitation is invalid or expired');
    if (inv && inv.email !== body.email) throw new HttpError(400, 'This invitation was sent to another e-mail address');
    if (!inv && !st.allowRegistration) throw new HttpError(403, 'Registration is disabled');
    const user = await tx(pool, async (db) => {
      // New accounts have no access to any client: access only comes from an invitation.
      const u = await store.users.create(db, { email: body.email, name: body.name, role: 'viewer', passwordHash: await bcrypt.hash(body.password, cfg.bcryptRounds) });
      if (inv) await store.invitations.accept(db, inv, u.id);
      return u;
    });
    audit('register', req, { user: user.id, invited: !!inv });
    res.status(201).json({ token: signToken(user, cfg), user });
  }));

  r.post('/auth/forgot-password', accountLimiter, ah(async (req, res) => {
    const { email } = forgotPasswordSchema.parse(req.body);
    // Same answer whether or not the address exists (no account enumeration); the mail is sent after replying.
    res.json({ success: true });
    try {
      const st = await store.settings.get(pool);
      const row = await store.users.getWithHash(pool, email);
      if (!row || row.locked_at || !smtpReady(st.smtp)) return;
      if (await store.passwordResets.recentlyIssued(pool, row.id)) return; // one mail per 5 minutes per account
      audit('password_reset_requested', req, { user: row.id });
      const token = await store.passwordResets.create(pool, row.id);
      await sendMail(pool, cfg, { to: row.email, ...resetMail(`${baseUrl(st, cfg)}/?reset=${token}`) });
    } catch (e) {
      console.error('forgot-password mail failed:', (e as Error).message);
    }
  }));

  r.post('/auth/reset-password', accountLimiter, ah(async (req, res) => {
    const { token, newPassword } = resetPasswordSchema.parse(req.body);
    const userId = await store.passwordResets.consume(pool, token);
    if (!userId) throw new HttpError(400, 'This reset link is invalid or has expired');
    await store.users.setPassword(pool, userId, await bcrypt.hash(newPassword, cfg.bcryptRounds), true);
    audit('password_reset_done', req, { user: userId });
    res.json({ success: true });
  }));

  r.get('/invitations/preview', accountLimiter, ah(async (req, res) => {
    const inv = await store.invitations.findValid(pool, String(req.query.token ?? ''));
    if (!inv) throw new HttpError(404, 'Invitation is invalid or expired');
    res.json({ clientName: inv.clientName, invitedByName: inv.invitedByName ?? null, email: inv.email, role: inv.role });
  }));
  r.post('/invitations/accept', auth, accountLimiter, ah(async (req, res) => {
    const { token } = inviteAcceptSchema.parse(req.body);
    const inv = await store.invitations.findValid(pool, token);
    if (!inv) throw new HttpError(404, 'Invitation is invalid or expired');
    if (inv.email !== req.user!.email.toLowerCase()) throw new HttpError(403, 'This invitation was sent to another e-mail address');
    await store.invitations.accept(pool, inv, req.user!.id);
    audit('invitation_accepted', req, { client: inv.clientId });
    res.json({ clientId: inv.clientId });
  }));

  /* --------------- sharing a client (owner or admin): members & invitations --------------- */
  r.get('/clients/:id/members', auth, ah(async (req, res) => {
    const id = param(req, 'id');
    await requireManage(pool, req, id);
    res.json({ members: await store.members.list(pool, id), invitations: await store.invitations.listPending(pool, id) });
  }));
  r.post('/clients/:id/invitations', auth, ah(async (req, res) => {
    const id = param(req, 'id');
    await requireManage(pool, req, id);
    const client = (await store.clients.get(pool, id))!;
    const { email, role } = inviteCreateSchema.parse(req.body);
    if (email.toLowerCase() === req.user!.email.toLowerCase()) throw new HttpError(400, 'You cannot share a client with yourself');
    // The server's SMTP account sends these mails to arbitrary addresses: cap what one account, one client and one recipient can trigger.
    if ((await store.invitations.countRecent(pool, { invitedBy: req.user!.id })) >= 30) throw new HttpError(429, 'Too many invitations today, try again tomorrow');
    if ((await store.invitations.countRecent(pool, {})) >= 300) throw new HttpError(429, 'The server reached its daily invitation limit, try again tomorrow');
    if ((await store.invitations.countRecent(pool, { email: email.toLowerCase() })) >= 5) throw new HttpError(429, 'This address already received several invitations today');
    if ((await store.invitations.countPending(pool, id)) >= 100) throw new HttpError(429, 'Too many pending invitations for this client');
    const { invitation, token } = await store.invitations.create(pool, id, email, role as MemberRole, req.user!.id);
    const st = await store.settings.get(pool);
    const link = `${baseUrl(st, cfg)}/?invite=${token}`;
    let emailSent = false;
    if (smtpReady(st.smtp)) {
      try { await sendMail(pool, cfg, { to: email, ...inviteMail(client.name, role, link, `${req.user!.name} <${req.user!.email}>`) }); emailSent = true; } catch (e) { console.error('invitation mail failed:', (e as Error).message); }
    }
    audit('invitation_created', req, { client: id, to: email.toLowerCase(), role, emailSent });
    // The link is returned to the sender so it can be passed on by hand when no mail could be sent.
    res.status(201).json({ invitation, emailSent, link });
  }));
  r.delete('/invitations/:id', auth, ah(async (req, res) => {
    const inv = await store.invitations.get(pool, param(req, 'id'));
    if (!inv) throw new HttpError(404, 'Invitation not found');
    await requireManage(pool, req, inv.clientId);
    await store.invitations.remove(pool, inv.id);
    res.json({ success: true });
  }));
  r.patch('/clients/:id/members/:userId', auth, ah(async (req, res) => {
    const id = param(req, 'id'), userId = param(req, 'userId');
    await requireManage(pool, req, id);
    const { role } = memberUpdateSchema.parse(req.body);
    if (!(await store.members.roleOf(pool, id, userId))) throw new HttpError(404, 'Member not found');
    if ((await store.clients.get(pool, id))?.ownerId === userId) throw new HttpError(400, 'The owner keeps full access');
    await store.members.set(pool, id, userId, role as MemberRole);
    audit('member_role_changed', req, { client: id, user: userId, role });
    res.json({ success: true });
  }));
  /** The owner/admin removes someone; any other member can also remove themselves (= leave a shared client). */
  r.delete('/clients/:id/members/:userId', auth, ah(async (req, res) => {
    const id = param(req, 'id'), userId = param(req, 'userId');
    if (userId === req.user!.id) {
      if (!(await store.members.roleOf(pool, id, userId))) throw new HttpError(404, 'Client not found');
    } else await requireManage(pool, req, id);
    if ((await store.clients.get(pool, id))?.ownerId === userId) throw new HttpError(400, 'The owner cannot be removed; delete the client instead');
    if (!(await store.members.remove(pool, id, userId))) throw new HttpError(404, 'Member not found');
    audit('member_removed', req, { client: id, user: userId });
    res.json({ success: true });
  }));

  /* ------------------------------ admin settings ------------------------------ */
  const publicSettings = (st: store.StoredSettings): AdminSettings => ({
    publicUrl: st.publicUrl, allowRegistration: st.allowRegistration,
    smtp: { host: st.smtp.host, port: st.smtp.port, secure: st.smtp.secure, user: st.smtp.user, from: st.smtp.from, hasPassword: !!st.smtp.passwordEnc },
  });
  r.get('/admin/settings', auth, adminOnly, ah(async (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json(publicSettings(await store.settings.get(pool))); }));
  r.put('/admin/settings', auth, adminOnly, ah(async (req, res) => {
    const u = settingsUpdateSchema.parse(req.body);
    const st = await store.settings.get(pool);
    const before = { publicUrl: st.publicUrl, smtpHost: st.smtp.host };
    if (u.allowRegistration !== undefined) st.allowRegistration = u.allowRegistration;
    // The public address and the SMTP server decide where reset and invitation links are sent: changing them takes the admin's
    // password again, is refused when the operator locked them, is logged, and every other admin is told.
    const newUrl = u.publicUrl !== undefined ? u.publicUrl.replace(/\/+$/, '') : undefined;
    const mailChange = (newUrl !== undefined && newUrl !== st.publicUrl)
      || (!!u.smtp && (u.smtp.host !== st.smtp.host || u.smtp.port !== st.smtp.port || u.smtp.secure !== st.smtp.secure || u.smtp.user !== st.smtp.user || u.smtp.from !== st.smtp.from || (u.smtp.password !== undefined && u.smtp.password !== '')));
    if (mailChange) {
      if (cfg.lockMailSettings) throw new HttpError(403, 'The public address and the SMTP server are locked by the server configuration (LOCK_MAIL_SETTINGS)');
      const key = `reauth:${req.user!.id}`;
      const wait = accountThrottle.retryAfter(key);
      if (wait) { res.setHeader('Retry-After', String(wait)); throw new HttpError(429, 'Too many failed attempts, try again later'); }
      const hash = await store.users.hashOf(pool, req.user!.id);
      if (!u.currentPassword || !hash || !(await bcrypt.compare(u.currentPassword, hash))) { accountThrottle.fail(key); throw new HttpError(400, 'Current password is incorrect'); }
      accountThrottle.ok(key);
      if (u.smtp && forbiddenSmtpHost(u.smtp.host)) throw new HttpError(400, 'This SMTP host is not allowed (loopback / link-local)');
    }
    if (newUrl !== undefined) st.publicUrl = newUrl;
    if (u.smtp) {
      const { password, ...rest } = u.smtp;
      st.smtp = { ...st.smtp, ...rest, passwordEnc: password === undefined ? st.smtp.passwordEnc : password === '' ? null : encrypt(password, cfg.encryptionKey) };
    }
    if (mailChange) {
      audit('mail_settings_changed', req, { publicUrl: st.publicUrl, smtpHost: st.smtp.host, previousPublicUrl: before.publicUrl, previousSmtpHost: before.smtpHost });
      // Warn the other admins through the PREVIOUS settings (the new ones are not trusted yet); best effort.
      if (smtpReady(before.smtpHost ? { ...st.smtp, host: before.smtpHost } : st.smtp)) {
        const others = (await store.users.list(pool)).filter((x) => x.role === 'admin' && x.id !== req.user!.id && !x.locked);
        const subject = 'Nial-Infra – security: mail settings changed';
        const text = `${req.user!.name} (${req.user!.email}) changed the public address or the SMTP server of Nial-Infra. If this was not expected, lock that account and check the server.\nFR : ${req.user!.name} (${req.user!.email}) a modifié l'adresse publique ou le serveur SMTP. Si ce n'est pas normal, verrouille ce compte et vérifie le serveur.`;
        for (const o of others) await sendMail(pool, cfg, { to: o.email, subject, text, html: `<p>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>` }).catch(() => undefined);
      }
    }
    await store.settings.save(pool, st);
    res.json(publicSettings(st));
  }));
  r.post('/admin/settings/smtp-test', auth, adminOnly, ah(async (req, res) => {
    const { to } = smtpTestSchema.parse(req.body);
    try {
      await sendMail(pool, cfg, { to, subject: 'Nial-Infra – test SMTP', text: 'SMTP is working. / Le SMTP fonctionne.', html: '<p>SMTP is working. / Le SMTP fonctionne.</p>' });
    } catch (e) {
      throw new HttpError(400, smtpErrorText(e));
    }
    res.json({ success: true });
  }));

  /* ------------------------------- equipment catalog ------------------------------- */
  r.get('/library', auth, ah(async (_req, res) => { res.json({ items: await store.library.list(pool) }); }));
  r.post('/library', auth, adminOnly, ah(async (req, res) => { await license.require(); res.status(201).json({ item: await store.library.create(pool, libraryItemSchema.parse(req.body) as any) }); }));
  r.put('/library/:id', auth, adminOnly, ah(async (req, res) => { res.json({ item: await store.library.update(pool, param(req, 'id'), libraryItemSchema.parse(req.body) as any) }); }));
  r.delete('/library/:id', auth, adminOnly, ah(async (req, res) => {
    if (!(await store.library.remove(pool, param(req, 'id')))) throw new HttpError(404, 'Library item not found');
    res.json({ success: true });
  }));

  /* --------------------------------- users ---------------------------------
   * Admins manage accounts, not roles: they see name + e-mail, can send a password-reset link (by e-mail only: the link
   * is never shown to the admin), lock/unlock an account, or delete it. Everybody else is a normal user. */
  const adminView = (u: { id: string; email: string; name: string; createdAt: string; locked?: boolean }): AdminUser => ({ id: u.id, email: u.email, name: u.name, createdAt: u.createdAt, locked: !!u.locked });
  r.get('/users', auth, adminOnly, ah(async (_req, res) => { res.json({ users: (await store.users.list(pool)).map(adminView) }); }));
  r.post('/users', auth, adminOnly, ah(async (req, res) => {
    const u = userCreateSchema.parse(req.body);
    // 'viewer' is the plain non-admin account; what a user can do comes from the clients they own or that are shared with them.
    res.status(201).json({ user: adminView(await store.users.create(pool, { email: u.email, name: u.name, role: 'viewer', passwordHash: await bcrypt.hash(u.password, cfg.bcryptRounds) })) });
  }));
  r.patch('/users/:id', auth, adminOnly, ah(async (req, res) => {
    const u = userUpdateSchema.parse(req.body);
    res.json({ user: adminView(await store.users.update(pool, param(req, 'id'), { name: u.name })) });
  }));
  r.post('/users/:id/lock', auth, adminOnly, ah(async (req, res) => {
    const id = param(req, 'id');
    if (id === req.user!.id) throw new HttpError(400, 'You cannot lock your own account');
    audit('account_locked', req, { user: id });
    res.json({ user: adminView(await store.users.setLocked(pool, id, true)) });
  }));
  r.post('/users/:id/unlock', auth, adminOnly, ah(async (req, res) => {
    audit('account_unlocked', req, { user: param(req, 'id') });
    res.json({ user: adminView(await store.users.setLocked(pool, param(req, 'id'), false)) });
  }));
  r.post('/users/:id/send-reset', auth, adminOnly, ah(async (req, res) => {
    const target = await store.users.get(pool, param(req, 'id'));
    if (!target) throw new HttpError(404, 'User not found');
    const st = await store.settings.get(pool);
    if (!smtpReady(st.smtp)) throw new HttpError(400, 'E-mail (SMTP) is not configured: set it up first');
    const token = await store.passwordResets.create(pool, target.id);
    try { await sendMail(pool, cfg, { to: target.email, ...resetMail(`${baseUrl(st, cfg)}/?reset=${token}`) }); }
    catch (e) { throw new HttpError(400, smtpErrorText(e)); }
    audit('admin_sent_reset', req, { user: target.id });
    res.json({ success: true });
  }));
  r.delete('/users/:id', auth, adminOnly, ah(async (req, res) => {
    const id = param(req, 'id');
    if (id === req.user!.id) throw new HttpError(400, 'You cannot delete your own account');
    await tx(pool, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext('nial-admin-count'))"); // serialises concurrent deletions: two admins cannot both pass the check
      const target = await store.users.get(db, id);
      if (!target) throw new HttpError(404, 'User not found');
      if (target.role === 'admin' && (await store.users.adminCount(db)) <= 1) throw new HttpError(400, 'Cannot delete the last admin');
      await store.users.remove(db, id);
    });
    audit('account_deleted', req, { user: id });
    res.json({ success: true });
  }));

  /* -------------------------------- clients -------------------------------- */
  r.get('/clients', auth, ah(async (req, res) => { res.json({ clients: await store.clients.listFor(pool, req.user!) }); }));
  // Every signed-in user (admins too) creates their own private clients and can share them.
  r.post('/clients', auth, ah(async (req, res) => {
    const { name } = clientSchema.parse(req.body);
    const id = req.user!.id;
    const client = await tx(pool, async (db) => {
      // Locked so that two requests at once cannot both take the free client.
      await db.query('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', [id]);
      if (Number((await db.query('SELECT count(*) FROM clients WHERE owner_id=$1', [id])).rows[0].count) >= FREE_CLIENTS) await license.require();
      return store.clients.create(db, name, id);
    });
    res.status(201).json({ client });
  }));
  r.patch('/clients/:id', auth, ah(async (req, res) => {
    await requireManage(pool, req, param(req, 'id'));
    const { name } = clientSchema.parse(req.body);
    res.json({ client: await store.clients.rename(pool, param(req, 'id'), name) });
  }));
  r.delete('/clients/:id', auth, ah(async (req, res) => {
    await requireManage(pool, req, param(req, 'id'));
    if (!(await store.clients.remove(pool, param(req, 'id')))) throw new HttpError(404, 'Client not found');
    audit('client_deleted', req, { client: param(req, 'id') });
    res.json({ success: true });
  }));
  r.get('/clients/:id/topology', auth, ah(async (req, res) => {
    const role = await requireClient(pool, req, param(req, 'id'));
    res.json(await store.loadTopology(pool, param(req, 'id'), role !== 'viewer'));
  }));

  r.get('/clients/:id/export', auth, heavyLimiter, heavy, ah(async (req, res) => {
    await requireClient(pool, req, param(req, 'id'));
    const t = await store.loadTopology(pool, param(req, 'id'), false);
    res.setHeader('Content-Disposition', `attachment; filename="${safeFile(t.client.name)}.shmnlt"`);
    res.json(buildShmnlt(t.client.name, t.sites, t.devices, t.links, t.racks));
  }));

  r.post('/clients/:id/import', auth, heavyLimiter, heavy, ah(async (req, res) => {
    const clientId = param(req, 'id');
    await requireClient(pool, req, clientId, 'write');
    const file = shmnltSchema.parse(req.body);
    if (file.devices.length) await license.require();
    const canManage = await isOwner(pool, req, clientId);
    const ids = new Set(file.devices.map((d) => d.id));
    if (file.links.some((l) => !ids.has(l.sourceId) || !ids.has(l.destId))) throw new HttpError(400, 'A link refers to an unknown device');
    const result = await tx(pool, async (db) => {
      if (!(await store.clients.get(db, clientId))) throw new HttpError(404, 'Client not found');
      await assertRoom(db, 'devices', clientId, file.devices.length);
      await assertRoom(db, 'links', clientId, file.links.length);
      const siteByName = new Map((await store.sites.list(db, clientId)).map((s) => [s.name, s.id]));
      const fileSite = new Map(file.sites.map((s) => [s.id, s.name]));
      const idMap = new Map<string, string>();
      const rackMap = new Map<string, string>();
      const rackByName = new Map((await store.racks.list(db, clientId)).map((x) => [x.name, x.id]));
      for (const rk of file.racks ?? []) {
        const sname = rk.siteId ? fileSite.get(rk.siteId) : undefined;
        const siteId = sname ? siteByName.get(sname) ?? null : null;
        const existing = rackByName.get(rk.name);
        const id = existing ?? (await store.racks.create(db, { clientId, siteId, name: rk.name, units: rk.units })).id;
        rackMap.set(rk.id, id);
      }
      for (const d of file.devices) {
        let siteId: string | null = null;
        const sname = d.siteId ? fileSite.get(d.siteId) : undefined;
        if (sname) {
          // Only the owner creates sites (like in the UI); an editor's import puts such devices in no site.
          if (!siteByName.has(sname) && canManage) siteByName.set(sname, (await store.sites.create(db, clientId, sname)).id);
          siteId = siteByName.get(sname) ?? null;
        }
        const row = await store.devices.create(db, {
          clientId, siteId, name: d.name, type: d.type, model: d.model, serial: d.serial, role: d.role,
          mgmtIp: parseIpCidr(d.mgmtIp) ? d.mgmtIp : null, mgmtGateway: parseIpCidr(d.mgmtGateway) ? d.mgmtGateway : null,
          mgmtPort: d.mgmtPort, mgmtProtocols: d.mgmtProtocols, mgmtVlan: d.mgmtVlan, portCount: d.portCount, portPrefix: d.portPrefix, x: d.x, y: d.y,
          rackId: d.rackId ? rackMap.get(d.rackId) ?? null : null, rackPos: d.rackId ? d.rackPos ?? undefined : undefined, rackUnits: d.rackUnits ?? 1,
        }, cfg.encryptionKey);
        idMap.set(d.id, row.id);
      }
      for (const l of file.links) {
        await store.links.create(db, { ...l, sourceId: idMap.get(l.sourceId)!, destId: idMap.get(l.destId)! });
      }
      return { devices: file.devices.length, links: file.links.length };
    });
    res.status(201).json(result);
  }));

  /* ------------------------------- revisions ------------------------------- */
  r.get('/clients/:id/revisions', auth, ah(async (req, res) => {
    await requireClient(pool, req, param(req, 'id'));
    res.json({ revisions: await store.revisions.list(pool, param(req, 'id')) });
  }));
  r.post('/clients/:id/revisions', auth, ah(async (req, res) => {
    await requireClient(pool, req, param(req, 'id'), 'write');
    const { note } = revisionCreateSchema.parse(req.body ?? {});
    res.status(201).json({ revision: await store.revisions.create(pool, param(req, 'id'), req.user!.id, note ?? '') });
  }));
  r.post('/revisions/:id/restore', auth, heavyLimiter, heavy, ah(async (req, res) => {
    await requireManage(pool, req, await clientOf.revision(pool, param(req, 'id')));
    await tx(pool, (db) => store.revisions.restore(db, param(req, 'id'), req.user!.id));
    res.json({ success: true });
  }));

  /* --------------------------------- sites --------------------------------- */
  r.get('/sites', auth, ah(async (req, res) => {
    const clientId = q(req, 'clientId');
    await requireClient(pool, req, clientId);
    res.json({ sites: await store.sites.list(pool, clientId) });
  }));
  r.post('/sites', auth, ah(async (req, res) => {
    const s = siteSchema.parse(req.body);
    await requireManage(pool, req, s.clientId);
    await assertRoom(pool, 'sites', s.clientId);
    res.status(201).json({ site: await store.sites.create(pool, s.clientId, s.name) });
  }));
  r.patch('/sites/:id', auth, ah(async (req, res) => {
    await requireManage(pool, req, await clientOf.site(pool, param(req, 'id')));
    res.json({ site: await store.sites.rename(pool, param(req, 'id'), siteUpdateSchema.parse(req.body).name) });
  }));
  r.delete('/sites/:id', auth, ah(async (req, res) => {
    await requireManage(pool, req, await clientOf.site(pool, param(req, 'id')));
    if (!(await store.sites.remove(pool, param(req, 'id')))) throw new HttpError(404, 'Site not found');
    res.json({ success: true });
  }));

  /* -------------------------------- devices -------------------------------- */
  r.get('/devices', auth, ah(async (req, res) => {
    const clientId = q(req, 'clientId');
    const role = await requireClient(pool, req, clientId);
    const rows = await store.devices.list(pool, clientId);
    res.json({ devices: rows.map((d) => store.mapDevice(d, role !== 'viewer')) });
  }));
  r.post('/devices', auth, ah(async (req, res) => {
    const body = deviceCreateSchema.parse(req.body);
    await requireClient(pool, req, body.clientId, 'write');
    await license.require();
    await assertRoom(pool, 'devices', body.clientId);
    const row = await store.devices.create(pool, body, cfg.encryptionKey);
    res.status(201).json({ device: store.mapDevice(row) });
  }));
  r.put('/devices/:id', auth, ah(async (req, res) => {
    await requireClient(pool, req, await clientOf.device(pool, param(req, 'id')), 'write');
    const row = await store.devices.update(pool, param(req, 'id'), deviceUpdateSchema.parse(req.body), cfg.encryptionKey);
    res.json({ device: store.mapDevice(row) });
  }));
  r.delete('/devices/:id', auth, ah(async (req, res) => {
    await requireClient(pool, req, await clientOf.device(pool, param(req, 'id')), 'write');
    if (!(await store.devices.remove(pool, param(req, 'id')))) throw new HttpError(404, 'Device not found');
    res.json({ success: true });
  }));
  r.get('/devices/:id/credentials', auth, ah(async (req, res) => {
    await requireClient(pool, req, await clientOf.device(pool, param(req, 'id')), 'write');
    // Who looked at which device password, and when (stdout → docker compose logs).
    console.log(`[audit] ${new Date().toISOString()} credentials revealed device=${param(req, 'id')} by user=${req.user!.id}`);
    res.json(await store.devices.credentials(pool, param(req, 'id'), cfg.encryptionKey));
  }));

  /* --------------------------------- links --------------------------------- */
  r.get('/links', auth, ah(async (req, res) => {
    const clientId = q(req, 'clientId'), deviceId = q(req, 'deviceId');
    if (deviceId) await requireClient(pool, req, await clientOf.device(pool, deviceId));
    else await requireClient(pool, req, clientId);
    res.json({ links: await store.links.list(pool, { clientId, deviceId }) });
  }));
  r.post('/links', auth, ah(async (req, res) => {
    const body = linkCreateSchema.parse(req.body);
    await requireClient(pool, req, await clientOf.device(pool, body.sourceId), 'write');
    await assertRoom(pool, 'links', await clientOf.device(pool, body.sourceId));
    res.status(201).json({ link: await store.links.create(pool, body) });
  }));
  r.put('/links/:id', auth, ah(async (req, res) => {
    await requireClient(pool, req, await clientOf.link(pool, param(req, 'id')), 'write');
    res.json({ link: await store.links.update(pool, param(req, 'id'), linkUpdateSchema.parse(req.body)) });
  }));
  r.delete('/links/:id', auth, ah(async (req, res) => {
    await requireClient(pool, req, await clientOf.link(pool, param(req, 'id')), 'write');
    if (!(await store.links.remove(pool, param(req, 'id')))) throw new HttpError(404, 'Link not found');
    res.json({ success: true });
  }));

  /* --------------------------------- racks --------------------------------- */
  r.post('/racks', auth, ah(async (req, res) => {
    const body = rackSchema.parse(req.body);
    await requireClient(pool, req, body.clientId, 'write');
    await assertRoom(pool, 'racks', body.clientId);
    res.status(201).json({ rack: await store.racks.create(pool, body) });
  }));
  r.put('/racks/:id', auth, ah(async (req, res) => {
    await requireClient(pool, req, await clientOf.rack(pool, param(req, 'id')), 'write');
    res.json({ rack: await store.racks.update(pool, param(req, 'id'), rackUpdateSchema.parse(req.body)) });
  }));
  r.delete('/racks/:id', auth, ah(async (req, res) => {
    await requireClient(pool, req, await clientOf.rack(pool, param(req, 'id')), 'write');
    await store.racks.remove(pool, param(req, 'id'));
    res.json({ success: true });
  }));

  /* ---------------------------- validation & exports ---------------------------- */
  r.post('/validate', auth, heavyLimiter, heavy, ah(async (req, res) => {
    const { clientId } = validateSchema.parse(req.body);
    await requireClient(pool, req, clientId);
    const t = await store.loadTopology(pool, clientId, false);
    res.json({ alerts: validateTopology(t) });
  }));

  r.get('/export/csv', auth, heavyLimiter, heavy, ah(async (req, res) => {
    await requireClient(pool, req, q(req, 'clientId'));
    const t = await store.loadTopology(pool, String(req.query.clientId), false);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFile(t.client.name)}-cabling.csv"`);
    res.send('﻿' + cablingMatrixCsv(t.devices, t.links));
  }));

  r.get('/export/pdf', auth, heavyLimiter, heavy, ah(async (req, res) => {
    await requireClient(pool, req, q(req, 'clientId'));
    const t = await store.loadTopology(pool, String(req.query.clientId), false);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFile(t.client.name)}-cabling.pdf"`);
    writeCablingPdf(res, t.client, t.devices, t.links, validateTopology(t));
  }));

  r.get('/export/config', auth, heavyLimiter, heavy, ah(async (req, res) => {
    const vendor = String(req.query.vendor ?? 'cisco') as Vendor;
    if (!VENDORS.includes(vendor)) throw new HttpError(400, 'Unknown vendor');
    let clientId = req.query.clientId ? String(req.query.clientId) : '';
    const deviceId = req.query.deviceId ? String(req.query.deviceId) : '';
    if (deviceId) {
      const row = await store.devices.getRow(pool, deviceId);
      if (!row) throw new HttpError(404, 'Device not found');
      clientId = row.client_id;
    }
    if (!clientId) throw new HttpError(400, 'clientId or deviceId is required');
    await requireClient(pool, req, clientId);
    const t = await store.loadTopology(pool, clientId, false);
    const text = deviceId ? generateDeviceConfig(vendor, t.devices.find((d) => d.id === deviceId)!, t.devices, t.links) : generateClientConfig(vendor, t.devices, t.links);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFile(t.client.name)}-${vendor}.txt"`);
    res.send(text);
  }));

  return r;
}
