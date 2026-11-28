import bcrypt from 'bcryptjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mailerHooks, forbiddenSmtpHost } from '../src/mailer';
import * as store from '../src/store';
import { setupApp } from './helpers';

const B = '/api/v1';
let c: Awaited<ReturnType<typeof setupApp>>;
const sent: { to: string; subject: string; text: string }[] = [];
const smtp = { host: 'smtp.test', port: 587, secure: false, user: 'u', password: 'x', from: 'Nial <no-reply@test.io>' };

beforeAll(async () => {
  c = await setupApp();
  mailerHooks.createTransport = () => ({ sendMail: async (m: any) => { sent.push(m); } });
});
afterAll(async () => { await c.pool.end(); });

describe('mail settings cannot be hijacked', () => {
  it('needs the admin password, refuses loopback hosts, and warns the other admins', async () => {
    const put = (body: object) => c.api.put(`${B}/admin/settings`).set(c.as(c.tokens.admin)).send(body);
    expect((await put({ publicUrl: 'https://a.example.com', smtp })).status).toBe(400); // no password
    expect((await put({ currentPassword: 'wrong-password', publicUrl: 'https://a.example.com', smtp })).status).toBe(400);
    expect((await put({ currentPassword: 'password123', smtp: { ...smtp, host: '127.0.0.1' } })).status).toBe(400);
    expect((await put({ currentPassword: 'password123', smtp: { ...smtp, host: '169.254.169.254' } })).status).toBe(400);
    expect((await put({ currentPassword: 'password123', publicUrl: 'https://a.example.com', smtp })).status).toBe(200);
    // registration switch alone does not need the password
    expect((await put({ allowRegistration: true })).status).toBe(200);
    // a second admin is told about the next change
    await store.users.create(c.pool, { email: 'admin2@test.io', name: 'Admin 2', passwordHash: await bcrypt.hash('password123', 4), role: 'admin' });
    const n = sent.length;
    expect((await put({ currentPassword: 'password123', publicUrl: 'https://b.example.com' })).status).toBe(200);
    expect(sent.slice(n).some((m) => m.to === 'admin2@test.io' && /mail settings changed/.test(m.subject))).toBe(true);
  });
  it('detects forbidden hosts', () => {
    for (const h of ['localhost', '127.0.0.1', '[::1]', '0.0.0.0', '169.254.1.1', 'x.localhost']) expect(forbiddenSmtpHost(h)).toBe(true);
    for (const h of ['smtp.gmail.com', '192.168.1.10', '10.0.0.5']) expect(forbiddenSmtpHost(h)).toBe(false);
  });
});

describe('inputs and quotas', () => {
  let clientId = '';
  it('rejects control characters in port names', async () => {
    clientId = (await c.api.post(`${B}/clients`).set(c.as(c.tokens.tech)).send({ name: 'Q' })).body.client.id;
    const mk = async (name: string) => (await c.api.post(`${B}/devices`).set(c.as(c.tokens.tech)).send({ clientId, name, type: 'switch' })).body.device.id;
    const a = await mk('A'); const b = await mk('B');
    const link = (p: string) => c.api.post(`${B}/links`).set(c.as(c.tokens.tech)).send({ sourceId: a, sourcePort: p, destId: b, destPort: 'Gi0/2', mode: 'access' });
    expect((await link('Gi0/1\nreload')).status).toBe(400);
    expect((await link('Gi0/1 x')).status).toBe(400);
    expect((await link('Gi0/1')).status).toBe(201);
  });
  it('limits the number of racks per client', async () => {
    await c.pool.query("INSERT INTO racks (client_id,name,units) SELECT $1, 'r'||g, 42 FROM generate_series(1,500) g", [clientId]);
    expect((await c.api.post(`${B}/racks`).set(c.as(c.tokens.tech)).send({ clientId, name: 'one more', units: 42 })).status).toBe(400);
  });
});

describe('roles', () => {
  it('an editor importing a file cannot create sites; restore is owner-only', async () => {
    const owner = c.tokens.admin;
    const cid = (await c.api.post(`${B}/clients`).set(c.as(owner)).send({ name: 'Shared' })).body.client.id;
    const tech = (await c.pool.query("SELECT id FROM users WHERE email='technician@test.io'")).rows[0].id;
    await store.members.set(c.pool, cid, tech, 'technician');
    const file = { format: 'shmnlt', version: 1, client: { name: 'x' }, sites: [{ id: 's1', name: 'New site' }], devices: [{ id: 'd1', name: 'D1', type: 'switch', siteId: 's1' }], links: [] };
    const r = await c.api.post(`${B}/clients/${cid}/import`).set(c.as(c.tokens.tech)).send(file);
    expect(r.status).toBe(201);
    expect((await c.api.get(`${B}/sites?clientId=${cid}`).set(c.as(owner))).body.sites).toHaveLength(0);
    const rev = (await c.api.post(`${B}/clients/${cid}/revisions`).set(c.as(c.tokens.tech)).send({ note: 'n' })).body.revision;
    expect((await c.api.post(`${B}/revisions/${rev.id}/restore`).set(c.as(c.tokens.tech))).status).toBe(403);
  });
});

describe('last admin', () => {
  it('two admins deleting each other at once leave one', async () => {
    const mk = async (email: string) => store.users.create(c.pool, { email, name: email, passwordHash: await bcrypt.hash('password123', 4), role: 'admin' });
    await c.pool.query("DELETE FROM users WHERE role='admin'");
    const x = await mk('x@test.io'); const y = await mk('y@test.io');
    const tx_ = await c.login('x@test.io'); const ty = await c.login('y@test.io');
    await Promise.all([c.api.delete(`${B}/users/${y.id}`).set(c.as(tx_)), c.api.delete(`${B}/users/${x.id}`).set(c.as(ty))]);
    expect(Number((await c.pool.query("SELECT count(*) FROM users WHERE role='admin'")).rows[0].count)).toBe(1);
  });
});
