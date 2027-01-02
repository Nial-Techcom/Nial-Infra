import { generateKeyPairSync, sign } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { createPool, migrate } from '../src/db';
import { seal, unseal } from '../src/license/seal';
import { LicenseService } from '../src/license/service';
import * as store from '../src/store';
import bcrypt from 'bcryptjs';
import { b64, KEY, KP as kp, PUB, signLicense } from './helpers';

const signCheck = (p: object) => { const payload = b64(p); return { payload, sig: sign(null, Buffer.from(`check.${payload}`), kp.privateKey).toString('base64url') }; };
const signStatus = (p: object) => { const payload = b64(p); return { payload, sig: sign(null, Buffer.from(`status.${payload}`), kp.privateKey).toString('base64url') }; };

/** The licence server of these tests: opens the encrypted request, lets `plain` answer it, encrypts the answer. */
const sealed = (plain: typeof fetch) => (async (u: string, init: any) => {
  expect(u).toMatch(/\/api\/v1\/sealed$/);
  const { ask, answer } = unseal(JSON.parse(init.body), kp.privateKey), { do: what, ...body } = ask as { do: string };
  const r = await plain(u.replace('sealed', what), { ...init, body: JSON.stringify(body) });
  return Response.json(answer({ code: r.status, body: await r.json().catch(() => null) }));
}) as unknown as typeof fetch;

async function boot(over: Record<string, string> = {}, fetchImpl?: typeof fetch) {
  const cfg = loadConfig({ NODE_ENV: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL, JWT_SECRET: 'test-secret-test-secret-test-secret', ENCRYPTION_KEY: KEY, BCRYPT_ROUNDS: '4', LOGIN_RATE_LIMIT: '1000', LICENSE_PUBLIC_KEY: PUB, LICENSE_SERVER_URL: '', ...over } as NodeJS.ProcessEnv);
  const pool = createPool(cfg.databaseUrl);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  const license = new LicenseService(pool, cfg, fetchImpl && sealed(fetchImpl));
  await license.init();
  const api = request(createApp(pool, cfg, license));
  await store.users.create(pool, { email: 'admin@test.io', name: 'admin', role: 'admin', passwordHash: await bcrypt.hash('password123', 4) });
  const token = (await api.post('/api/v1/auth/login').send({ email: 'admin@test.io', password: 'password123' })).body.token as string;
  return { pool, api, license, cfg, h: { Authorization: `Bearer ${token}` } };
}
const H = 3600_000;
const licence = (id: string, over: object = {}) => signLicense({ lid: 'L1', customer: 'ACME', email: 'it@acme.io', issuedAt: new Date().toISOString(), expiresAt: null, installationId: id, ...over });
const device = (clientId: string, name = 'SW1') => ({ clientId, name, type: 'switch', model: 'M', portCount: 8, portPrefix: 'Gi0/' });
const TYPE = { label: 'X', type: 'switch', model: 'X1', portCount: 8, portPrefix: 'Gi0/', role: null, rackUnits: 1 };

describe('licensing', () => {
  it('works without a licence, for as long as you like, except adding devices, types and a second client', async () => {
    const { api, h, pool } = await boot();
    const post = (path: string, body: object) => api.post(`/api/v1${path}`).set(h).send(body);
    expect((await api.get('/api/v1/license/status')).body).toMatchObject({ state: 'free', notice: null, link: { state: 'unknown', maintenance: false } });
    const first = await post('/clients', { name: 'A' });
    expect(first.status).toBe(201);
    const clientId = first.body.client.id;
    for (const [path, body] of [['/clients', { name: 'B' }], ['/devices', device(clientId)], ['/library', TYPE]] as const) {
      const r = await post(path, body);
      expect(r.status, path).toBe(402); expect(r.body.details.code).toBe('LICENSE_REQUIRED');
    }
    // the rest stays open, and so does what a licensed period left behind
    expect((await post('/sites', { clientId, name: 'S' })).status).toBe(201);
    expect((await post('/racks', { clientId, name: 'R', units: 42 })).status).toBe(201);
    const row = await store.devices.create(pool, device(clientId) as any, Buffer.alloc(32, 7));
    expect((await api.put(`/api/v1/devices/${row.id}`).set(h).send({ name: 'NEW' })).status).toBe(200);
    const file = (await api.get(`/api/v1/clients/${clientId}/export`).set(h)).body;
    expect((await post(`/clients/${clientId}/import`, file)).status).toBe(402); // not a way around the limit
    expect((await api.delete(`/api/v1/devices/${row.id}`).set(h)).status).toBe(200);
    // deleting the free client gives the place back
    expect((await api.delete(`/api/v1/clients/${clientId}`).set(h)).status).toBe(200);
    expect((await post('/clients', { name: 'C' })).status).toBe(201);
  });

  it('gives only one free client to simultaneous requests', async () => {
    const { api, h } = await boot();
    const r = await Promise.all(['A', 'B', 'C', 'D'].map((name) => api.post('/api/v1/clients').set(h).send({ name })));
    expect(r.map((x) => x.status).sort()).toEqual([201, 402, 402, 402]);
  });

  it('goes into maintenance after 72 h without the licence server, licensed or not, and resumes by itself', async () => {
    let mode: 'ok' | 'down' | 'forged' | 'replay' = 'ok', old: unknown, sent: any;
    const fake = (async (_u: string, init: any) => {
      if (mode === 'down') throw new Error('offline');
      sent = JSON.parse(init.body);
      const a = mode === 'forged' ? { payload: b64({ nonce: sent.nonce, notice: null }), sig: 'AAAA' } : mode === 'replay' ? old : (old = signStatus({ nonce: sent.nonce, notice: { id: 'n1', level: 'info', title: 'T', message: 'M' } }));
      return Response.json(a);
    }) as unknown as typeof fetch;
    const { api, h, license, pool, cfg } = await boot({ LICENSE_SERVER_URL: 'https://lic.example' }, fake);
    const l = license as any, status = async () => (await api.get('/api/v1/license/status')).body;
    expect(await license.beat()).toBe(5 * 60_000);
    expect(Object.keys(sent).sort()).toEqual(['installationId', 'key', 'license', 'nonce', 'version']); // nothing else leaves the server
    expect(sent).toMatchObject({ license: null, key: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await status()).toMatchObject({ link: { state: 'connected' }, notice: { title: 'T' } });

    for (const m of ['down', 'forged', 'replay'] as const) {
      mode = 'ok'; await license.beat(); mode = m;
      l.lastContact = Date.now() - 71 * H;
      for (let i = 0; i < 3; i++) expect(await license.beat()).toBe(60_000);
      expect((await status()).link, m).toMatchObject({ state: 'lost', maintenance: false });
      expect((await api.get('/api/v1/clients').set(h)).status).toBe(200);
      l.lastContact = Date.now() - 73 * H;
      const r = await api.get('/api/v1/clients').set(h);
      expect(r.status, m).toBe(503); expect(r.body.code).toBe('MAINTENANCE');
    }
    const id = (await api.get('/api/v1/license').set(h)).body.license.installationId;
    expect((await api.post('/api/v1/license').set(h).send({ license: licence(id) })).body.license.state).toBe('licensed');
    expect((await api.get('/api/v1/clients').set(h)).status).toBe(503); // a licence does not lift it
    expect((await api.get('/api/v1/health')).status).toBe(200);
    expect((await api.get('/api/v1/auth/me').set(h)).status).toBe(200);
    mode = 'ok';
    await api.post('/api/v1/license/check').set(h); // "check now"
    expect((await status()).link).toMatchObject({ state: 'connected', maintenance: false });
    expect((await api.get('/api/v1/clients').set(h)).status).toBe(200);

    // the date survives a restart, but one failure after days switched off is not enough
    await pool.query("UPDATE app_settings SET value=$1 WHERE key='license_link'", [JSON.stringify({ lastContactAt: Date.now() - 100 * H })]);
    mode = 'down';
    const again = new LicenseService(pool, cfg, sealed(fake)); await again.init();
    await again.beat(); await again.beat(); expect(again.link().maintenance).toBe(false);
    await again.beat(); expect(again.link().maintenance).toBe(true);
  });

  it('runs without the licence server when Nial-Tech allows it, across restarts, until it is taken back', async () => {
    let up = true, independent: unknown = true;
    const fake = (async (u: string, init: any) => {
      if (!up) throw new Error('offline');
      const b = JSON.parse(init.body);
      return Response.json(u.endsWith('/status') ? signStatus({ nonce: b.nonce, notice: null, independent }) : signCheck({ lid: b.licenseId, status: 'active', installationId: b.installationId, nonce: b.nonce, checkedAt: new Date().toISOString() }));
    }) as unknown as typeof fetch;
    const { api, h, license, pool, cfg } = await boot({ LICENSE_SERVER_URL: 'https://lic.example' }, fake);
    const id = (await api.get('/api/v1/license').set(h)).body.license.installationId;
    await api.post('/api/v1/license').set(h).send({ license: licence(id) });
    await license.beat(); up = false;
    const long = async (l: LicenseService) => { (l as any).lastContact = Date.now() - 2000 * H; for (let i = 0; i < 4; i++) await l.beat(); };
    await pool.query("UPDATE app_settings SET value = jsonb_set(value,'{verifiedAt}', to_jsonb($1::text)) WHERE key='license'", [new Date(Date.now() - 2000 * H).toISOString()]);
    (license as any).cache = null;
    await long(license);
    expect((await api.get('/api/v1/license/status')).body).toMatchObject({ state: 'licensed', link: { state: 'lost', independent: true, maintenance: false } });
    expect((await api.get('/api/v1/clients').set(h)).status).toBe(200);
    const again = new LicenseService(pool, cfg, sealed(fake)); await again.init(); await long(again);
    expect(again.link()).toMatchObject({ independent: true, maintenance: false });
    // taken back: the licence is confirmed again at once and 72 h start over
    up = true; independent = false; await again.beat();
    expect(again.link()).toMatchObject({ state: 'connected', independent: false }); expect((await again.status()).state).toBe('licensed');
    up = false; for (let i = 0; i < 4; i++) await again.beat();
    expect(again.link().maintenance).toBe(false);
    await long(again); expect(again.link().maintenance).toBe(true);
    // only a real "true" counts
    up = true; independent = 'yes'; await again.beat(); expect(again.link().independent).toBe(false);
  });

  it('asks for a licence, receives it by itself, and follows a revocation at the next contact', async () => {
    let extra: object = {}, revoked = false, asked: any, accept = true, up = true;
    const bodies: any[] = [];
    const fake = (async (u: string, init: any) => {
      if (!up) throw new Error('offline');
      const b = JSON.parse(init.body);
      if (u.endsWith('/request')) { asked = b; if (accept) extra = { request: 'pending' }; return new Response('{}', { status: accept ? 200 : 409 }); }
      if (u.endsWith('/check')) return Response.json(signCheck({ lid: b.licenseId, status: revoked ? 'revoked' : 'active', installationId: b.installationId, nonce: b.nonce, checkedAt: new Date().toISOString() }));
      bodies.push(b);
      return Response.json(signStatus({ nonce: b.nonce, notice: null, ...extra }));
    }) as unknown as typeof fetch;
    const { api, h, license, pool, cfg } = await boot({ LICENSE_SERVER_URL: 'https://lic.example' }, fake);
    const ask = (b: object = { customer: 'ACME', email: 'it@acme.io', note: '10 users' }) => api.post('/api/v1/license/request').set(h).send(b);
    const get = async () => (await api.get('/api/v1/license').set(h)).body.license;
    expect((await ask({ customer: 'ACME', email: 'nope' })).status).toBe(400);
    up = false; expect((await ask()).status).toBe(424); up = true;
    accept = false; expect((await ask()).status).toBe(424); accept = true;
    const r = await ask();
    expect(r.body.license).toMatchObject({ state: 'free', request: 'pending' });
    const id = r.body.license.installationId;
    expect(asked).toEqual({ installationId: id, key: bodies[0].key, customer: 'ACME', email: 'it@acme.io', note: '10 users' });
    expect(JSON.stringify(r.body)).not.toContain(bodies[0].key); // the key is never shown, even to an administrator
    expect(await license.beat()).toBe(60_000); // faster while waiting

    // a licence for someone else, or forged, is not installed
    for (const bad of [licence('other'), licence(id).slice(0, -6) + 'AAAAAA', licence(id, { expiresAt: '2020-01-01T00:00:00Z' })]) { extra = { license: bad }; await license.beat(); expect((await get()).state).toBe('free'); }
    extra = { license: licence(id, { lid: 'L7' }) };
    expect(await license.beat()).toBe(5 * 60_000);
    expect(await get()).toMatchObject({ state: 'licensed', request: null, license: { id: 'L7' } });
    extra = {}; await license.beat();
    expect(bodies.at(-1).license).toEqual({ id: 'L7', revoked: false });

    revoked = true; extra = { recheck: true }; await license.beat();
    expect(await get()).toMatchObject({ state: 'free', reason: 'revoked' });
    revoked = false; await license.beat();
    expect((await get()).state).toBe('licensed');
    extra = { request: 'refused' }; await license.beat(); expect((await get()).request).toBe('refused');

    // same identity after a restart
    const again = new LicenseService(pool, cfg, sealed(fake)); await again.init(); await again.beat();
    expect(bodies.at(-1)).toMatchObject({ installationId: id, key: bodies[0].key });
  });

  it('encrypts what it sends: only the real licence server can read it or answer', async () => {
    const wire: string[] = []; let answer: (b: any) => unknown = () => ({});
    const raw = (async (u: string, init: any) => { wire.push(u + init.body); return Response.json(answer(JSON.parse(init.body))); }) as unknown as typeof fetch;
    const { pool, cfg, api, h } = await boot({ LICENSE_SERVER_URL: 'https://lic.example' });
    const l = new LicenseService(pool, cfg, raw); await l.init();
    const id = (await api.get('/api/v1/license').set(h)).body.license.installationId;
    await api.post('/api/v1/license').set(h).send({ license: licence(id, { lid: 'L-ABCDEF0123' }) });
    const copy = generateKeyPairSync('ed25519'); // a copied licence server without the private key
    const ok = (k: typeof kp.privateKey, enc: typeof kp.privateKey) => (b: any) => { const s = unseal(b, enc), nonce = (s.ask as any).nonce, payload = b64({ nonce, notice: null, independent: true, license: 'x' }); return s.answer({ code: 200, body: { payload, sig: sign(null, Buffer.from(`status.${payload}`), k).toString('base64url') } }); };
    const fails = async () => { await l.beat(); expect(l.link()).toMatchObject({ state: 'lost', independent: false }); };
    await fails();                                                           // answers anything
    answer = () => { throw new Error('unreadable'); }; await fails();
    answer = (b) => seal({ code: 200 }, copy.publicKey).body && b; await fails(); // echo
    answer = (b) => { expect(() => unseal(b, copy.privateKey)).toThrow(); return {}; }; await fails();
    answer = ok(copy.privateKey, kp.privateKey); await fails();              // right encryption, wrong signature
    let old: unknown; answer = (b) => (old = ok(kp.privateKey, kp.privateKey)(b)); await l.beat(); expect(l.link().state).toBe('connected');
    answer = () => old; await l.beat(); expect(l.link().state).toBe('lost'); // replay
    for (const secret of [id, 'L-ABCDEF0123', 'version', '1.8.0', 'status', 'licence', 'nonce']) expect(wire.join('\n')).not.toContain(secret);
  });

  it('sends a problem report, without a licence too, administrators only', async () => {
    const got: any[] = []; let code = 200;
    const fake = (async (u: string, init: any) => { const b = JSON.parse(init.body); if (u.endsWith('/report')) { got.push(b); return new Response('{}', { status: code }); } return Response.json(signStatus({ nonce: b.nonce, notice: null })); }) as unknown as typeof fetch;
    const { api, h } = await boot({ LICENSE_SERVER_URL: 'https://lic.example' }, fake);
    const send = (b: object = {}) => api.post('/api/v1/license/report').set(h).send({ title: 'Export', message: 'Bug', email: '', ...b });
    expect((await api.post('/api/v1/license/report').send({ title: 'a', message: 'b' })).status).toBe(401);
    for (const bad of [{ title: '' }, { message: 'x'.repeat(4001) }, { email: 'nope' }]) expect((await send(bad)).status).toBe(400);
    expect((await send({ more: 'data' })).status).toBe(200);
    expect(got).toHaveLength(1); expect(Object.keys(got[0]).sort()).toEqual(['email', 'installationId', 'key', 'message', 'title']);
    code = 429; expect((await send()).status).toBe(429);
    code = 409; const no = await send(); expect(no.status).toBe(424); expect(JSON.stringify(no.body)).toContain('LICENSE_REQUEST_FAILED');
  });

  it('opens the updates tab to licensed servers only', async () => {
    let update: unknown = { version: '99.0.0', notes: 'New' };
    const fake = (async (u: string, init: any) => { const b = JSON.parse(init.body); return Response.json(u.endsWith('/status') ? signStatus({ nonce: b.nonce, notice: null, update }) : {}); }) as unknown as typeof fetch;
    const { api, h, license } = await boot({ LICENSE_SERVER_URL: 'https://lic.example' }, fake);
    await license.beat();
    expect((await api.get('/api/v1/license/update')).status).toBe(401);
    for (const r of [await api.get('/api/v1/license/update').set(h), await api.post('/api/v1/license/update/check').set(h)]) { expect(r.status).toBe(402); expect(JSON.stringify(r.body)).not.toContain('99.0.0'); }
    const id = (await api.get('/api/v1/license').set(h)).body.license.installationId;
    await api.post('/api/v1/license').set(h).send({ license: licence(id) });
    expect((await api.get('/api/v1/license/update').set(h)).body.update).toMatchObject({ latest: '99.0.0', available: true, notes: 'New' });
    const check = async () => (await api.post('/api/v1/license/update/check').set(h)).body.update;
    update = { version: '1.7.0', notes: '' }; expect(await check()).toMatchObject({ latest: '1.7.0', available: false });
    for (const bad of [undefined, 'x', { version: '<b>' }, { version: 5 }]) { update = bad; expect(await check()).toMatchObject({ latest: null, available: false, checkedAt: null }); }
  });

  it('keeps the license endpoints admin-only', async () => {
    const { api } = await boot();
    expect((await api.post('/api/v1/license/request').send({ customer: 'A', email: 'a@b.io' })).status).toBe(401);
    expect((await api.get('/api/v1/license')).status).toBe(401);
    expect((await api.post('/api/v1/license').send({ license: 'x' })).status).toBe(401);
  });

  it('unlocks with a valid licence bound to the installation', async () => {
    const { api, h } = await boot();
    const id = (await api.get('/api/v1/license').set(h)).body.license.installationId;
    const lic = signLicense({ lid: 'L1', customer: 'ACME', email: 'it@acme.io', issuedAt: new Date().toISOString(), expiresAt: null, installationId: id });
    const r = await api.post('/api/v1/license').set(h).send({ license: lic });
    expect(r.status).toBe(200);
    expect(r.body.license).toMatchObject({ state: 'licensed', license: { customer: 'ACME' } });
    for (const name of ['A', 'B']) expect((await api.post('/api/v1/clients').set(h).send({ name })).status).toBe(201);
    const clientId = (await api.get('/api/v1/clients').set(h)).body.clients[0].id;
    expect((await api.post('/api/v1/devices').set(h).send(device(clientId))).status).toBe(201);
    expect((await api.post('/api/v1/library').set(h).send(TYPE)).status).toBe(201);
  });

  it('rejects forged, foreign and expired licences', async () => {
    const { api, h } = await boot();
    const id = (await api.get('/api/v1/license').set(h)).body.license.installationId;
    const base = { lid: 'L1', customer: 'ACME', email: 'a@b.io', issuedAt: new Date().toISOString(), expiresAt: null };
    const good = signLicense({ ...base, installationId: id });
    const [a, p, s] = good.split('.');
    const tampered = `${a}.${b64({ ...base, customer: 'EVIL', installationId: id })}.${s}`;
    expect((await api.post('/api/v1/license').set(h).send({ license: tampered })).status).toBe(400);
    expect((await api.post('/api/v1/license').set(h).send({ license: signLicense({ ...base, installationId: 'other' }) })).status).toBe(400);
    expect((await api.post('/api/v1/license').set(h).send({ license: signLicense({ ...base, installationId: id, expiresAt: '2020-01-01T00:00:00Z' }) })).status).toBe(400);
    const other = generateKeyPairSync('ed25519');
    const body = `NIAL1.${b64({ ...base, installationId: id })}`;
    const forged = `${body}.${sign(null, Buffer.from(body), other.privateKey).toString('base64url')}`;
    expect((await api.post('/api/v1/license').set(h).send({ license: forged })).status).toBe(400);
    expect(p).toBeTruthy();
  });

  it('loses the licensed features after a signed revocation from the licence server', async () => {
    let status: 'active' | 'revoked' = 'active';
    const fake = (async (_u: string, init: any) => {
      const b = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => signCheck({ lid: b.licenseId, status, installationId: b.installationId, nonce: b.nonce, checkedAt: new Date().toISOString() }) };
    }) as unknown as typeof fetch;
    const { api, h, license } = await boot({ LICENSE_SERVER_URL: 'https://lic.example' }, fake);
    const id = (await api.get('/api/v1/license').set(h)).body.license.installationId;
    await api.post('/api/v1/license').set(h).send({ license: signLicense({ lid: 'L9', customer: 'C', email: 'c@c.io', issuedAt: new Date().toISOString(), expiresAt: null, installationId: id }) });
    expect((await api.get('/api/v1/clients').set(h)).status).toBe(200);
    status = 'revoked';
    await license.checkOnline();
    expect((await api.get('/api/v1/clients').set(h)).status).toBe(200);
    expect((await api.get('/api/v1/license/status')).body).toMatchObject({ state: 'free', reason: 'revoked' });
    expect((await api.post('/api/v1/library').set(h).send(TYPE)).status).toBe(402);
  });

  it('ignores unsigned answers and tolerates an unreachable licence server (grace period)', async () => {
    const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    const { api, h, pool, license } = await boot({ LICENSE_SERVER_URL: 'https://lic.example' }, down);
    const id = (await api.get('/api/v1/license').set(h)).body.license.installationId;
    await api.post('/api/v1/license').set(h).send({ license: signLicense({ lid: 'L2', customer: 'C', email: 'c@c.io', issuedAt: new Date().toISOString(), expiresAt: null, installationId: id }) });
    await license.checkOnline();
    expect((await api.get('/api/v1/clients').set(h)).status).toBe(200);
    // no confirmation for longer than the grace period -> the licence stops counting
    await pool.query("UPDATE app_settings SET value = jsonb_set(value,'{verifiedAt}', to_jsonb($1::text)) WHERE key='license'", [new Date(Date.now() - 31 * 86_400_000).toISOString()]);
    (license as any).cache = null;
    expect((await api.get('/api/v1/license/status')).body).toMatchObject({ state: 'free', reason: 'unverified' });
  });
});
