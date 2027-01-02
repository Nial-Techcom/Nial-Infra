import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';

/**
 * Encrypted exchange between Nial-Infra and the licence server, inside HTTPS. This file is identical in both repositories.
 * One-time X25519 key per request + the X25519 form of the licence key (Ed25519) -> HKDF-SHA256 -> AES-256-GCM, one key per direction.
 * Only the holder of the private licence key can read a request or answer it; proxies in between see neither what is asked nor the answer.
 */
export interface Sealed { e: string; d: string }
const INFO = 'nial-infra/licence-link/1';
const P = (1n << 255n) - 19n;
const SPKI = Buffer.from('302a300506032b656e032100', 'hex'), PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const mod = (a: bigint) => ((a % P) + P) % P;
const pow = (b: bigint, e: bigint) => { let r = 1n; for (b = mod(b); e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) r = (r * b) % P; return r; };
const raw = (k: KeyObject) => k.export({ type: 'spki', format: 'der' }).subarray(-32);
const publicFrom = (b: Buffer) => createPublicKey({ key: Buffer.concat([SPKI, b]), format: 'der', type: 'spki' });

/** Ed25519 public key -> X25519 public key: u = (1 + y) / (1 - y). */
function exchangePublic(ed: KeyObject): KeyObject {
  const y = Buffer.from(raw(ed)); y[31] &= 127;
  const v = BigInt('0x' + Buffer.from(y).reverse().toString('hex'));
  const u = (mod(1n + v) * pow(1n - v, P - 2n)) % P;
  return publicFrom(Buffer.from(u.toString(16).padStart(64, '0'), 'hex').reverse());
}
function exchangePrivate(ed: KeyObject): KeyObject {
  const seed = ed.export({ type: 'pkcs8', format: 'der' }).subarray(-32);
  return createPrivateKey({ key: Buffer.concat([PKCS8, createHash('sha512').update(seed).digest().subarray(0, 32)]), format: 'der', type: 'pkcs8' });
}
function keys(mine: KeyObject, theirs: KeyObject, once: Buffer, server: Buffer) {
  const k = Buffer.from(hkdfSync('sha256', diffieHellman({ privateKey: mine, publicKey: theirs }), Buffer.concat([once, server]), INFO, 64));
  return { ask: k.subarray(0, 32), answer: k.subarray(32) };
}
function encrypt(key: Buffer, o: unknown): string {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, c.update(JSON.stringify(o)), c.final(), c.getAuthTag()]).toString('base64url');
}
function decrypt(key: Buffer, text: unknown): unknown {
  if (typeof text !== 'string') throw new Error('not sealed');
  const b = Buffer.from(text, 'base64url'); if (b.length < 28) throw new Error('not sealed');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12), { authTagLength: 16 }); d.setAuthTag(b.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8'));
}

/** Nial-Infra side. open() throws unless the answer comes from the real licence server, for this very request. */
export function seal(o: unknown, licenceKey: KeyObject): { body: Sealed; open(answer: unknown): unknown } {
  const server = exchangePublic(licenceKey), once = generateKeyPairSync('x25519'), e = raw(once.publicKey);
  const k = keys(once.privateKey, server, e, raw(server));
  return { body: { e: e.toString('base64url'), d: encrypt(k.ask, o) }, open: (a) => decrypt(k.answer, (a as { d?: unknown } | null)?.d) };
}

/** Licence server side. Throws when the request was not meant for this key. */
export function unseal(body: unknown, privateKey: KeyObject): { ask: unknown; answer(o: unknown): { d: string } } {
  const { e, d } = (body ?? {}) as Partial<Sealed>;
  const once = Buffer.from(typeof e === 'string' ? e : '', 'base64url'); if (once.length !== 32) throw new Error('not sealed');
  const mine = exchangePrivate(privateKey), k = keys(mine, publicFrom(once), once, raw(createPublicKey(mine)));
  return { ask: decrypt(k.ask, d), answer: (o) => ({ d: encrypt(k.answer, o) }) };
}
