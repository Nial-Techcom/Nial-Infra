import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import type { Config } from '../config';
import { HttpError } from '../errors';
import type { LicenseLink, LicenseStatus, LicenseBlockReason, Notice } from '@nial-infra/shared';
import { parseCheck, parseLicense, parseStatus, publicKeyFrom, type LicensePayload } from './core';

const DAY = 86_400_000;
export const LICENSE_CONTACT = 'contact@nial-tech.com';
/** Clients a user may own on a server without a licence. */
export const FREE_CLIENTS = 1;
export const HEARTBEAT_MS = 5 * 60_000;
/** Without any contact with the licence server for this long, the whole service goes into maintenance. */
export const MAINTENANCE_AFTER_MS = 72 * 3600_000;
/** Failures in a row required since the start: a machine switched on after days off gets time to reach the licence server. */
const MIN_FAILURES = 3;
const VERSION: string = (JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { version: string }).version;

interface Stored {
  installationId: string;
  token: string | null;
  /** last successful online confirmation (or import time) */
  verifiedAt: string | null;
  revoked: boolean;
}

export class LicenseService {
  private key;
  private cache: { at: number; value: LicenseStatus } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private beatTimer: NodeJS.Timeout | null = null;
  private lastContact = Date.now();
  private failures = 0;
  private contacted = false;
  private notice: Notice | null = null;
  /** Set by Nial-Tech through the signed contact and remembered: no maintenance and no online confirmation needed until it is taken back. */
  private independent = false;

  constructor(private pool: Pool, private cfg: Config, private fetchImpl: typeof fetch = fetch) {
    this.key = publicKeyFrom(cfg.licensePublicKey);
  }

  /** Creates the installation id on first start and reads the date of the last contact (now, the first time). */
  async init(): Promise<void> {
    const fresh: Stored = { installationId: randomUUID(), token: null, verifiedAt: null, revoked: false };
    await this.pool.query("INSERT INTO app_settings (key,value) VALUES ('license',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(fresh)]);
    await this.pool.query("INSERT INTO app_settings (key,value) VALUES ('license_link',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify({ lastContactAt: Date.now() })]);
    const link = (await this.pool.query("SELECT value FROM app_settings WHERE key='license_link'")).rows[0]?.value as { lastContactAt?: unknown; independent?: unknown } | undefined;
    const at = link?.lastContactAt;
    this.independent = link?.independent === true;
    if (typeof at === 'number' && at > 0) this.lastContact = Math.min(at, Date.now()); // the clock may have been set back
  }

  private async load(): Promise<Stored> {
    let row = (await this.pool.query("SELECT value FROM app_settings WHERE key='license'")).rows[0];
    if (!row) { await this.init(); row = (await this.pool.query("SELECT value FROM app_settings WHERE key='license'")).rows[0]; }
    return row.value as Stored;
  }

  private async save(s: Stored) {
    await this.pool.query("UPDATE app_settings SET value=$1 WHERE key='license'", [JSON.stringify(s)]);
    this.cache = null;
  }

  private compute(s: Stored, now = Date.now()): LicenseStatus {
    const base = { installationId: s.installationId, contact: LICENSE_CONTACT, verifiedAt: s.verifiedAt };
    /** No valid licence: everything works except what require() and FREE_CLIENTS hold back. */
    const free = (reason?: LicenseBlockReason, license: LicenseStatus['license'] = null): LicenseStatus => ({ ...base, state: 'free', reason, daysLeft: null, license });

    if (!s.token) return free();
    const p: LicensePayload | null = parseLicense(s.token, this.key);
    if (!p || p.installationId !== s.installationId) return free('invalid');
    const info = { id: p.lid, customer: p.customer, email: p.email, expiresAt: p.expiresAt };
    if (s.revoked) return free('revoked', info);
    if (p.expiresAt && Date.parse(p.expiresAt) < now) return free('license_expired', info);
    const online = this.cfg.licenseServerUrl && !this.independent;
    const graceEnds = (s.verifiedAt ? Date.parse(s.verifiedAt) : now) + this.cfg.licenseGraceDays * DAY;
    if (online && now > graceEnds) return free('unverified', info);
    const ends = [p.expiresAt ? Date.parse(p.expiresAt) : Infinity, online ? graceEnds : Infinity];
    const next = Math.min(...ends);
    return { ...base, state: 'licensed', license: info, daysLeft: Number.isFinite(next) ? Math.max(0, Math.ceil((next - now) / DAY)) : null };
  }

  async status(): Promise<LicenseStatus> {
    if (this.cache && Date.now() - this.cache.at < 15_000) return this.cache.value;
    const value = this.compute(await this.load());
    this.cache = { at: Date.now(), value };
    return value;
  }

  /** Refuses a feature reserved to licensed servers. Everything that already exists stays usable. */
  async require(): Promise<void> {
    if ((await this.status()).state === 'licensed') return;
    throw new HttpError(402, 'A valid licence is required for this. Ask your administrator to request one from ' + LICENSE_CONTACT, { code: 'LICENSE_REQUIRED' });
  }

  link(): LicenseLink {
    const maintenanceAt = this.lastContact + MAINTENANCE_AFTER_MS;
    return {
      state: this.failures > 0 ? 'lost' : this.contacted ? 'connected' : 'unknown',
      lastContactAt: this.lastContact, maintenanceAt, independent: this.independent,
      maintenance: !this.independent && this.failures >= MIN_FAILURES && Date.now() >= maintenanceAt,
    };
  }
  currentNotice(): Notice | null { return this.notice; }

  /** Regular contact, with or without a licence. Only the version is sent. Returns the delay before the next one. */
  async beat(): Promise<number> {
    const nonce = randomBytes(16).toString('hex'), before = this.link();
    let problem = 'LICENSE_SERVER_URL is empty', independent = this.independent;
    try {
      if (this.cfg.licenseServerUrl) {
        const res = await this.fetchImpl(`${this.cfg.licenseServerUrl}/api/v1/status`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: VERSION, nonce }), signal: AbortSignal.timeout(10_000),
        });
        const a = parseStatus((await res.json().catch(() => null)) as Parameters<typeof parseStatus>[0], this.key);
        problem = a && a.nonce === nonce ? '' : `unexpected answer (${res.status})`;
        if (!problem) { this.notice = readNotice(a!.notice); independent = a!.independent === true; }
      }
    } catch (e) { problem = e instanceof Error ? ((e as { cause?: { code?: string } }).cause?.code ?? e.message) : String(e); }
    if (problem) this.failures++;
    else {
      const back = this.independent && !independent;
      if (independent !== this.independent) { this.independent = independent; this.cache = null; console.log(independent ? 'Independent mode: no maintenance without the licence server' : 'Independent mode over'); }
      this.failures = 0; this.contacted = true; this.lastContact = Date.now();
      await this.pool.query("INSERT INTO app_settings (key,value) VALUES ('license_link',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ lastContactAt: this.lastContact, independent })])
        .catch((e) => console.warn('Licence contact date not saved:', e instanceof Error ? e.message : e));
      // The licence may have gone unconfirmed for long: confirm it now rather than lose it until the next 6 h check.
      if (back) await this.checkOnline().catch(() => undefined);
    }
    const after = this.link();
    if (after.state !== before.state) console.log(problem ? `Licence server unreachable: ${problem}` : 'Licence server connected');
    if (after.maintenance !== before.maintenance) console.warn(after.maintenance ? 'MAINTENANCE: no contact with the licence server for 72 h' : 'Maintenance over');
    return problem ? 60_000 : HEARTBEAT_MS;
  }

  /** Admin imports a licence file (the text sent back by Nial-Tech). */
  async importToken(text: string): Promise<LicenseStatus> {
    const s = await this.load();
    const p = parseLicense(text, this.key);
    if (!p) throw new HttpError(400, 'Invalid licence: signature check failed');
    if (p.installationId !== s.installationId) throw new HttpError(400, 'This licence was issued for another installation');
    if (p.expiresAt && Date.parse(p.expiresAt) < Date.now()) throw new HttpError(400, 'This licence has expired');
    await this.save({ ...s, token: text.trim(), revoked: false, verifiedAt: new Date().toISOString() });
    // Confirm right away when a licence server is configured; failures are tolerated (grace period).
    await this.checkOnline().catch(() => undefined);
    return this.status();
  }

  /** Asks the licence server whether the licence is still active. Network errors are ignored (grace period). */
  async checkOnline(): Promise<void> {
    if (!this.cfg.licenseServerUrl) return;
    const s = await this.load();
    const p = s.token ? parseLicense(s.token, this.key) : null;
    if (!s.token || !p) return;
    const nonce = randomBytes(16).toString('hex');
    let answer: { payload?: unknown; sig?: unknown };
    try {
      const res = await this.fetchImpl(`${this.cfg.licenseServerUrl}/api/v1/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseId: p.lid, installationId: s.installationId, nonce }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok && res.status !== 403) return;
      answer = (await res.json()) as typeof answer;
    } catch { return; }
    const c = parseCheck(answer, this.key);
    // An answer that is unsigned, replayed or about another licence is treated as "no answer".
    if (!c || c.nonce !== nonce || c.lid !== p.lid || c.installationId !== s.installationId || Math.abs(Date.now() - Date.parse(c.checkedAt)) > 10 * 60_000) return;
    await this.save({ ...s, revoked: c.status === 'revoked', verifiedAt: c.status === 'active' ? new Date().toISOString() : s.verifiedAt });
  }

  start(): void {
    const run = () => this.checkOnline().catch((e) => console.warn('Licence check failed:', e instanceof Error ? e.message : e));
    void run();
    this.timer = setInterval(run, 6 * 3600_000);
    this.timer.unref();
    const beat = () => void this.beat().then((next) => {
      if (!this.timer) return; // stopped meanwhile
      this.beatTimer = setTimeout(beat, next + Math.random() * 20_000); // spread: not every server at the same second
      this.beatTimer.unref();
    });
    beat();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); if (this.beatTimer) clearTimeout(this.beatTimer); this.timer = null; }

  /** Maintenance: everything answers 503 except health, sign-in and the licence routes (needed to see why and to check again). */
  gate() {
    return (req: Request, res: Response, next: NextFunction) => {
      if (req.method === 'OPTIONS' || req.path === '/health' || req.path.startsWith('/auth/') || req.path === '/license' || req.path.startsWith('/license/') || !this.link().maintenance) return next();
      res.status(503).json({ error: 'Maintenance: the licence server has not answered for 72 hours. The service resumes by itself as soon as it does.', code: 'MAINTENANCE' });
    };
  }
}

function readNotice(v: unknown): Notice | null {
  const n = v as Partial<Notice> | null;
  const text = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max;
  if (!n || !text(n.id, 64) || !text(n.title, 80) || !text(n.message, 1000)) return null;
  return { id: n.id, level: n.level === 'maintenance' ? 'maintenance' : 'info', title: n.title, message: n.message };
}
