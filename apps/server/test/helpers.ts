import { generateKeyPairSync, sign } from 'node:crypto';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import type { Pool } from 'pg';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { createPool, migrate } from '../src/db';
import { LicenseService } from '../src/license/service';
import * as store from '../src/store';

export const KEY = Buffer.alloc(32, 7).toString('base64');

/** Throw-away licence server key: tests sign their own licences and answers. */
export const KP = generateKeyPairSync('ed25519');
export const PUB = KP.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
export const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
export const signLicense = (p: object) => { const body = `NIAL1.${b64(p)}`; return `${body}.${sign(null, Buffer.from(body), KP.privateKey).toString('base64url')}`; };

/** Server with a valid licence (the limits without one are covered by license.test.ts). */
export async function setupApp() {
  const cfg = loadConfig({
    NODE_ENV: 'test', DATABASE_URL: process.env.TEST_DATABASE_URL, JWT_SECRET: 'test-secret-test-secret-test-secret', ENCRYPTION_KEY: KEY,
    BCRYPT_ROUNDS: '4', LOGIN_RATE_LIMIT: '1000', LICENSE_PUBLIC_KEY: PUB, LICENSE_SERVER_URL: '',
  } as NodeJS.ProcessEnv);
  const pool: Pool = createPool(cfg.databaseUrl);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  const license = new LicenseService(pool, cfg);
  await license.init();
  const { installationId } = await license.status();
  await license.importToken(signLicense({ lid: 'L-TEST', customer: 'Test', email: 't@test.io', issuedAt: new Date().toISOString(), expiresAt: null, installationId }));
  const app = createApp(pool, cfg, license);
  const api = request(app);

  const mk = async (role: string, email = `${role}@test.io`) =>
    store.users.create(pool, { email, name: role, role, passwordHash: await bcrypt.hash('password123', 4) });
  const login = async (email: string, password = 'password123') => (await api.post('/api/v1/auth/login').send({ email, password })).body.token as string;

  await mk('admin'); await mk('technician'); await mk('viewer');
  const tokens = { admin: await login('admin@test.io'), tech: await login('technician@test.io'), viewer: await login('viewer@test.io') };
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });
  return { pool, cfg, api, tokens, as, login };
}
