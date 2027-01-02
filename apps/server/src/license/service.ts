import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import type { Config } from '../config';
import { HttpError } from '../errors';
import type { LicenseLink, LicenseStatus, LicenseBlockReason, Notice, UpdateInfo } from '@nial-infra/shared';
import { seal } from './seal';
import { parseCheck, parseLicense, parseStatus, publicKeyFrom, type LicensePayload, type StatusPayload } from './core';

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
  /** Secret created here and sent only to the licence server: knowing the installation id is not enough to pass for this server. */
  key?: string;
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
  private request: LicenseStatus['request'] = null;
  private latest: { version: string; notes: string } | null = null;
  private latestAt: number | null = null;

  constructor(private pool: Pool, private cfg: Config, private fetchImpl: typeof fetch = fetch) {
    this.key = publicKeyFrom(cfg.licensePublicKey);
  }

  /** Creates the installation id on first start and reads the date of the last contact (now, the first time). */
  async init(): Promise<void> {
    const fresh: Stored = { installationId: randomUUID(), token: null, verifiedAt: null, revoked: false };
    await this.pool.query("INSERT INTO app_settings (key,value) VALUES ('license',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(fresh)]);
    await this.pool.query("INSERT INTO app_settings (key,value) VALUES ('license_link',$1) ON CONFLICT (key) DO NOTHING", [JSON.stringify({ lastContactAt: Date.now() })]);
    await this.pool.query("UPDATE app_settings SET value = value || jsonb_build_object('key',$1::text) WHERE key='license' AND NOT jsonb_exists(value,'key')", [randomBytes(32).toString('hex')]);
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
    if (this.cache && Date.now() - this.cache.at < 15_000) return { ...this.cache.value, request: this.request };
    const value = this.compute(await this.load());
    this.cache = { at: Date.now(), value };
    return { ...value, request: this.request };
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

  /** One encrypted question to the licence server (see seal.ts). Nobody else can read it, or answer. */
  private async ask(what: 'status' | 'check' | 'request' | 'report', fields: object): Promise<{ code: number; body: unknown }> {
    const s = seal({ do: what, ...fields }, this.key);
    const res = await this.fetchImpl(`${this.cfg.licenseServerUrl}/api/v1/sealed`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s.body), signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { code: res.status, body: null };
    const a = s.open(await res.json()) as { code?: unknown; body?: unknown };
    return { code: Number(a.code), body: a.body };
  }

  /** Updates tab: for licensed servers. The licence server only gives the latest version to those too. */
  async update(): Promise<UpdateInfo> {
    await this.require();
    return { current: VERSION, latest: this.latest?.version ?? null, available: !!this.latest && newer(this.latest.version, VERSION), notes: this.latest?.notes ?? '', checkedAt: this.latestAt };
  }

  /**
   * Regular contact, with or without a licence: sends the version, the installation id (with its key) and the licence number.
   * The signed answer may carry a licence issued for this installation. Returns the delay before the next contact.
   */
  async beat(): Promise<number> {
    const nonce = randomBytes(16).toString('hex'), before = this.link();
    let problem = 'LICENSE_SERVER_URL is empty', independent = this.independent, answer: StatusPayload | null = null;
    const s = await this.load().catch(() => null), installed = s?.token ? parseLicense(s.token, this.key) : null;
    const me = s ? { installationId: s.installationId, key: s.key, license: installed ? { id: installed.lid, revoked: s.revoked } : null } : {};
    try {
      if (this.cfg.licenseServerUrl) {
        const r = await this.ask('status', { version: VERSION, nonce, ...me });
        const a = parseStatus(r.body as Parameters<typeof parseStatus>[0], this.key);
        problem = a && a.nonce === nonce ? '' : `unexpected answer (${r.code})`;
        if (!problem) { answer = a; this.notice = readNotice(a!.notice); independent = a!.independent === true; }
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
      if (back || answer?.recheck === true) await this.checkOnline().catch(() => undefined);
      this.request = answer?.request === 'pending' || answer?.request === 'refused' ? answer.request : null;
      const u = answer?.update as { version?: unknown; notes?: unknown } | undefined;
      this.latest = typeof u?.version === 'string' && SEMVER.test(u.version) ? { version: u.version, notes: typeof u.notes === 'string' ? u.notes.slice(0, 8000) : '' } : null;
      this.latestAt = this.latest ? Date.now() : null;
      // Same checks as a licence pasted by hand: signature, installation, date.
      if (typeof answer?.license === 'string' && answer.license !== s?.token) {
        await this.importToken(answer.license).then((l) => console.log(`Licence ${l.license?.id} received from the licence server`), (e) => console.warn('Licence received but not installed:', e instanceof Error ? e.message : e));
      }
    }
    const after = this.link();
    if (after.state !== before.state) console.log(problem ? `Licence server unreachable: ${problem}` : 'Licence server connected');
    if (after.maintenance !== before.maintenance) console.warn(after.maintenance ? 'MAINTENANCE: no contact with the licence server for 72 h' : 'Maintenance over');
    return problem || this.request === 'pending' ? 60_000 : HEARTBEAT_MS;
  }

  private async send(what: 'request' | 'report', b: object): Promise<void> {
    await this.beat(); // makes this installation known, and proves the licence server answers
    if (this.failures) throw new HttpError(424, 'The licence server cannot be reached. Try again later or write to ' + LICENSE_CONTACT, { code: 'LICENSE_SERVER_UNREACHABLE' });
    const s = await this.load();
    const r = await this.ask(what, { installationId: s.installationId, key: s.key, ...b }).catch(() => null);
    if (r?.code === 429) throw new HttpError(429, `Too many messages sent. Try again later or write to ${LICENSE_CONTACT}`);
    if (r?.code !== 200) throw new HttpError(424, `The licence server did not accept the request (${r?.code ?? 'no answer'}). Write to ${LICENSE_CONTACT}`, { code: 'LICENSE_REQUEST_FAILED' });
  }

  /** An administrator reports a problem to Nial-Tech, with or without a licence. Only what they wrote, plus the version, is sent. */
  report(b: { title: string; message: string; email: string }): Promise<void> { return this.send('report', b); }

  /** Asks Nial-Tech for a licence. Once accepted there, it arrives with the next contact. */
  async requestLicense(b: { customer: string; email: string; note: string }): Promise<LicenseStatus> {
    await this.send('request', b);
    await this.beat();
    if (this.timer) this.plan(60_000);
    return this.status();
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
      answer = (await this.ask('check', { licenseId: p.lid, installationId: s.installationId, nonce })).body as typeof answer;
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
    this.plan(0);
  }
  private plan(ms: number): void {
    if (this.beatTimer) clearTimeout(this.beatTimer);
    this.beatTimer = setTimeout(() => void this.beat().then((next) => {
      if (this.timer) this.plan(next + Math.random() * 20_000); // spread: not every server at the same second
    }), ms);
    this.beatTimer.unref();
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

const SEMVER = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
function newer(a: string, b: string): boolean {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

function readNotice(v: unknown): Notice | null {
  const n = v as Partial<Notice> | null;
  const text = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max;
  if (!n || !text(n.id, 64) || !text(n.title, 80) || !text(n.message, 1000)) return null;
  return { id: n.id, level: n.level === 'maintenance' ? 'maintenance' : 'info', title: n.title, message: n.message };
}
