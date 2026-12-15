// SPDX-License-Identifier: MIT
// Offline verifier for `fareseal.paid_request/1` (spec 187, PROPOSED / DRAFT).
//
// A paid-request receipt is one ADR-052 Signed Statement: COSE_Sign1_Tagged,
// unprotected header the empty map, payload attached (the JCS bytes of the
// receipt), one Ed25519 signature by the issuer key over the RFC 9052
// Sig_structure. Same envelope as spec 165's `outside-call/1`; no inner
// signature, so the COSE signature is the receipt's one signature.
//
// Reviewer tool, not product code: Node stdlib only (node:crypto), no network,
// no file access. Trust comes only from the pinned keys the caller passes.
// Every failure is `{ ok: false, code }`; it never throws on hostile input
// (fail closed). Draft rules, written so other implementations can pin them.
import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';

export const V = 'fareseal.paid_request/1';
// One content type for every receipt Fareseal writes as a Signed Statement,
// dispatched on the payload's `v`, under the one Fareseal receipt key (spec 187
// Q11, decided 2026-12-14; ADR-052 D5 rule 3 binds one `cty` per receipt key).
export const CTY = 'application/vnd.tunnelmind.fareseal+json';
// `sub` is derived, never chosen (ADR-052 D4). It names no agent, payer or
// route: like spec 165's `outside-call:_held`, a detached statement's `sub`
// says only "a Fareseal paid request happened at this leaf time" (Q3, decided
// by Josh 2026-12-14: the fixed "held" label). The protected header's `iss`
// and `kid` still name the issuer, which is the site when an operator has a
// receipt key of its own (spec 187 section 4).
export const SUB = 'fareseal:paid:_held';
export const ALG_ED25519 = -19;

// Domain-separated labels for the four salted commitments (spec 165 B-12 form).
export const LABELS = Object.freeze({
  request: 'tunnelmind.fareseal-paid/1 request',
  payer: 'tunnelmind.fareseal-paid/1 payer',
  settlement: 'tunnelmind.fareseal-paid/1 settlement',
  response: 'tunnelmind.fareseal-paid/1 response',
});

// Web Bot Auth covered components Fareseal supports (fareseal
// packages/core/src/wba.ts:24-30); `@authority` and `signature-agent` are required.
const WBA_COMPONENTS = ['@authority', '@method', '@path', '@scheme', 'signature-agent'];
const UNVERIFIABLE = ['stale', 'unknown_key', 'directory_unreachable', 'malformed'];
// Fareseal's Web Bot Auth future bound on `created` (fareseal packages/core/src/wba.ts:36,
// MAX_FUTURE_CREATED_S = 60, checked at :365-371): a signer whose clock runs ahead may stamp `created` up
// to 60 s after the issuer's clock, and Fareseal still verifies it.
const WBA_SKEW_MS = 60_000;

// ---------------------------------------------------------------- helpers

const sha256 = (b) => createHash('sha256').update(b).digest();
const hex = (b) => Buffer.from(b).toString('hex');
const enc = new TextEncoder();
export const hashId = (bytes) => `sha256:${hex(sha256(bytes))}`;

/** commitment = "sha256:" || hex(SHA-256(label || 0x00 || salt || value)); salt is 32 bytes. */
export function commitment(label, salt, value) {
  if (!(salt instanceof Uint8Array) || salt.length !== 32) throw new Error('salt must be 32 bytes');
  return hashId(Buffer.concat([enc.encode(label), Buffer.from([0]), salt, value]));
}

export const b64url = (b) => Buffer.from(b).toString('base64url');
/** Canonical unpadded base64url only; null on any other spelling. */
export function fromB64url(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const b = Buffer.from(s, 'base64url');
  return b.toString('base64url') === s ? new Uint8Array(b) : null;
}

/** RFC 7638 / RFC 8037 thumbprint of an Ed25519 OKP key, as Web Bot Auth's keyid. */
export const ed25519Thumbprint = (x) => b64url(sha256(enc.encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)));

/**
 * RFC 8785 (JCS) for the subset this receipt allows: objects, arrays, strings
 * of printable ASCII, safe integers, booleans, null. Anything else throws, so
 * a float never gets a canonical form here.
 */
export function jcs(v) {
  if (v === null || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('jcs: not a safe integer');
    return String(v);
  }
  if (typeof v === 'string') {
    if (!/^[ -~]*$/.test(v)) throw new Error('jcs: string not printable ASCII');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(jcs).join(',')}]`;
  if (typeof v === 'object') {
    // UTF-16 code-unit order; equal to byte order for ASCII keys.
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${jcs(k)}:${jcs(v[k])}`).join(',')}}`;
  }
  throw new Error('jcs: unsupported type');
}

// ---------------------------------------------------------------- CBOR
// Core deterministic CBOR (RFC 8949 §4.2.1) for the shapes a statement uses:
// uint, negint, bstr, tstr, array, map, tag. Encoded values are tagged
// objects so integer map keys survive: {t:'map', e:[[k,v],...]}, {t:'bytes',
// v}, {t:'text', v}, {t:'int', v}, {t:'array', v:[...]}, {t:'tag', n, v}.

function head(major, n) {
  const m = major << 5;
  if (n < 24) return Buffer.from([m | n]);
  if (n < 0x100) return Buffer.from([m | 24, n]);
  if (n < 0x10000) { const b = Buffer.alloc(3); b[0] = m | 25; b.writeUInt16BE(n, 1); return b; }
  if (n < 0x100000000) { const b = Buffer.alloc(5); b[0] = m | 26; b.writeUInt32BE(n, 1); return b; }
  const b = Buffer.alloc(9); b[0] = m | 27; b.writeBigUInt64BE(BigInt(n), 1); return b;
}

export function cborEncode(x) {
  switch (x.t) {
    case 'int': return x.v >= 0 ? head(0, x.v) : head(1, -1 - x.v);
    case 'bytes': return Buffer.concat([head(2, x.v.length), Buffer.from(x.v)]);
    case 'text': { const b = Buffer.from(x.v, 'utf8'); return Buffer.concat([head(3, b.length), b]); }
    case 'array': return Buffer.concat([head(4, x.v.length), ...x.v.map(cborEncode)]);
    case 'map': {
      const pairs = x.e.map(([k, v]) => [cborEncode(k), cborEncode(v)]);
      pairs.sort((a, b) => Buffer.compare(a[0], b[0])); // bytewise lexicographic keys
      return Buffer.concat([head(5, pairs.length), ...pairs.flat()]);
    }
    case 'tag': return Buffer.concat([head(6, x.n), cborEncode(x.v)]);
    default: throw new Error('cbor: unsupported');
  }
}

const MAX_DEPTH = 8;
function cborDecodeAt(buf, pos, depth) {
  if (depth > MAX_DEPTH) throw new Error('cbor: too deep');
  if (pos >= buf.length) throw new Error('cbor: truncated');
  const ib = buf[pos++];
  const major = ib >> 5;
  const ai = ib & 31;
  let n;
  if (ai < 24) n = ai;
  else if (ai === 24) { if (pos + 1 > buf.length) throw new Error('cbor: truncated'); n = buf[pos]; pos += 1; }
  else if (ai === 25) { if (pos + 2 > buf.length) throw new Error('cbor: truncated'); n = buf.readUInt16BE(pos); pos += 2; }
  else if (ai === 26) { if (pos + 4 > buf.length) throw new Error('cbor: truncated'); n = buf.readUInt32BE(pos); pos += 4; }
  else if (ai === 27) {
    if (pos + 8 > buf.length) throw new Error('cbor: truncated');
    const big = buf.readBigUInt64BE(pos); pos += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('cbor: integer too large');
    n = Number(big);
  } else throw new Error('cbor: indefinite or reserved length');
  switch (major) {
    case 0: return [{ t: 'int', v: n }, pos];
    case 1: return [{ t: 'int', v: -1 - n }, pos];
    case 2: case 3: {
      if (pos + n > buf.length) throw new Error('cbor: truncated');
      const slice = buf.subarray(pos, pos + n);
      pos += n;
      if (major === 2) return [{ t: 'bytes', v: new Uint8Array(slice) }, pos];
      const text = new TextDecoder('utf-8', { fatal: true }).decode(slice);
      return [{ t: 'text', v: text }, pos];
    }
    case 4: {
      if (n > 16) throw new Error('cbor: array too long');
      const v = [];
      for (let i = 0; i < n; i++) { let item; [item, pos] = cborDecodeAt(buf, pos, depth + 1); v.push(item); }
      return [{ t: 'array', v }, pos];
    }
    case 5: {
      if (n > 16) throw new Error('cbor: map too long');
      const e = [];
      for (let i = 0; i < n; i++) {
        let k; let v;
        [k, pos] = cborDecodeAt(buf, pos, depth + 1);
        [v, pos] = cborDecodeAt(buf, pos, depth + 1);
        e.push([k, v]);
      }
      return [{ t: 'map', e }, pos];
    }
    case 6: { let v; [v, pos] = cborDecodeAt(buf, pos, depth + 1); return [{ t: 'tag', n, v }, pos]; }
    default: throw new Error('cbor: floats and simple values are refused');
  }
}

/** Decode exactly one item covering all of `bytes`, and require that it re-encodes to itself. */
export function cborDecodeCanonical(bytes) {
  const buf = Buffer.from(bytes);
  const [item, end] = cborDecodeAt(buf, 0, 0);
  if (end !== buf.length) throw new Error('cbor: trailing bytes');
  if (!cborEncode(item).equals(buf)) throw new Error('cbor: not core deterministic');
  return item;
}

// ---------------------------------------------------------------- statement

export function protectedHeader({ kid, iss, sub, cty = CTY, alg = ALG_ED25519 }) {
  return cborEncode({ t: 'map', e: [
    [{ t: 'int', v: 1 }, { t: 'int', v: alg }],
    [{ t: 'int', v: 3 }, { t: 'text', v: cty }],
    [{ t: 'int', v: 4 }, { t: 'bytes', v: enc.encode(kid) }],
    [{ t: 'int', v: 15 }, { t: 'map', e: [
      [{ t: 'int', v: 1 }, { t: 'text', v: iss }],
      [{ t: 'int', v: 2 }, { t: 'text', v: sub }],
    ] }],
  ] });
}

export const sigStructure = (prot, payload) => cborEncode({ t: 'array', v: [
  { t: 'text', v: 'Signature1' }, { t: 'bytes', v: prot }, { t: 'bytes', v: new Uint8Array(0) }, { t: 'bytes', v: payload },
] });

export const statementBytes = (prot, payload, sig) => cborEncode({ t: 'tag', n: 18, v: { t: 'array', v: [
  { t: 'bytes', v: prot }, { t: 'map', e: [] }, { t: 'bytes', v: payload }, { t: 'bytes', v: sig },
] } });

/** ADR-052 D2: leaf_hash = SHA-256(0x00 || statement). */
export const leafHash = (statement) => hex(sha256(Buffer.concat([Buffer.from([0]), Buffer.from(statement)])));

function readProtected(prot) {
  const m = cborDecodeCanonical(prot);
  if (m.t !== 'map' || m.e.length !== 4) return null;
  const get = (map, label) => map.e.find(([k]) => k.t === 'int' && k.v === label)?.[1];
  const alg = get(m, 1); const cty = get(m, 3); const kid = get(m, 4); const cwt = get(m, 15);
  if (!alg || alg.t !== 'int' || !cty || cty.t !== 'text' || !kid || kid.t !== 'bytes' || !cwt || cwt.t !== 'map') return null;
  if (cwt.e.length !== 2) return null;
  const iss = get(cwt, 1); const sub = get(cwt, 2);
  if (!iss || iss.t !== 'text' || !sub || sub.t !== 'text') return null;
  let kidText;
  try { kidText = new TextDecoder('utf-8', { fatal: true }).decode(kid.v); } catch { return null; }
  return { alg: alg.v, cty: cty.v, kid: kidText, iss: iss.v, sub: sub.v };
}

// ---------------------------------------------------------------- payload rules

const HASH_ID = /^sha256:[0-9a-f]{64}$/;
const IPV4 = /(?<![0-9])(25[0-5]|2[0-4][0-9]|[01]?[0-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|[01]?[0-9]?[0-9])){3}(?![0-9])/;
// Anything shaped like an EVM address (or longer 0x-hex: a bare tx hash) is
// refused anywhere in the payload: payer, pay_to and tx are committed, never bare.
const OX_HEX = /0x[0-9a-fA-F]{40,}/;

class Refused extends Error { constructor(code) { super(code); this.code = code; } }
const refuse = (code) => { throw new Refused(code); };

/** Walk every key and string: raw IPs, address literals and Polymarket are refused wherever they appear. */
function globalStringRules(v) {
  const check = (s) => {
    if (IPV4.test(s) || (s.match(/:/g) ?? []).length >= 2) refuse('raw_ip'); // every IPv6 literal has two colons; no member here may
    if (OX_HEX.test(s)) refuse('address_literal');
    if (/polymarket/i.test(s)) refuse('polymarket');
  };
  if (typeof v === 'string') check(v);
  else if (Array.isArray(v)) v.forEach(globalStringRules);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { check(k); globalStringRules(x); }
}

function closed(obj, path, required, optional = []) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) refuse(`schema:${path}`);
  for (const k of Object.keys(obj)) if (!required.includes(k) && !optional.includes(k)) refuse(`schema:${path}.${k}`);
  for (const k of required) if (!Object.hasOwn(obj, k)) refuse(`schema:${path}.${k}`);
}
const str = (v, re, path) => { if (typeof v !== 'string' || !re.test(v)) refuse(`schema:${path}`); };
const int = (v, lo, hi, path) => { if (!Number.isSafeInteger(v) || v < lo || v > hi) refuse(`schema:${path}`); };

function checkIdentity(id, issuedAtMs) {
  if (id === null || typeof id !== 'object') refuse('schema:identity');
  if (id.state === 'verified') {
    closed(id, 'identity', ['state', 'key', 'key_id', 'directory', 'alg', 'components', 'created', 'expires', 'nonce']);
    const raw = fromB64url(id.key);
    if (raw === null || raw.length !== 32) refuse('schema:identity.key');
    str(id.key_id, /^[A-Za-z0-9_-]{43}$/, 'identity.key_id');
    // https origin with a DNS name: no path, port, userinfo or address literal.
    str(id.directory, /^https:\/\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/, 'identity.directory');
    if (id.alg !== 'ed25519') refuse('schema:identity.alg');
    if (!Array.isArray(id.components) || id.components.length < 2 || id.components.length > WBA_COMPONENTS.length) refuse('schema:identity.components');
    for (const c of id.components) if (!WBA_COMPONENTS.includes(c)) refuse('schema:identity.components');
    if (new Set(id.components).size !== id.components.length) refuse('schema:identity.components');
    if (!id.components.includes('@authority') || !id.components.includes('signature-agent')) refuse('wba_components');
    int(id.created, 0, 2 ** 40, 'identity.created');
    int(id.expires, 0, 2 ** 40, 'identity.expires');
    if (typeof id.nonce !== 'boolean') refuse('schema:identity.nonce');
    // The keyid Web Bot Auth carries is the key's RFC 7638 thumbprint, so the
    // receipt can be checked offline for a key and key id that do not match.
    if (ed25519Thumbprint(id.key) !== id.key_id) refuse('thumbprint');
    if (!(id.created < id.expires) || id.created * 1000 > issuedAtMs + WBA_SKEW_MS) refuse('wba_window');
    return;
  }
  if (id.state === 'none') { closed(id, 'identity', ['state']); return; }
  if (id.state === 'unverifiable') {
    closed(id, 'identity', ['state', 'reason']);
    if (!UNVERIFIABLE.includes(id.reason)) refuse('schema:identity.reason');
    return;
  }
  // `invalid_signature` (a spoofer) never reaches a paid pass: Fareseal mazes
  // it (fareseal pipeline.ts:250-256 at 363859e) and a receipt claiming one is refused.
  refuse('schema:identity.state');
}

/** The payload rules: closed members, integers only, the code rules. Throws Refused. */
export function checkPayload(p) {
  // Order (spec 187 3.3): the global string rules first, anywhere in the
  // payload; then the payload type, so another Fareseal `v` under the shared
  // content type is told apart from a malformed paid receipt; then the schema.
  globalStringRules(p);
  if (p === null || typeof p !== 'object' || Array.isArray(p)) refuse('schema:payload');
  if (p.v !== V) refuse('payload_type');
  closed(p, 'payload', ['v', 'receipt_id', 'issued_at_ms', 'policy_id', 'policy_version', 'config_hash',
    'route_policy_id', 'identity', 'quote', 'payment', 'request_commitment', 'response']);
  if (p.v !== V) refuse('schema:payload.v');
  str(p.receipt_id, /^fpr-[0-9a-z]{16,40}$/, 'payload.receipt_id');
  int(p.issued_at_ms, 0, Number.MAX_SAFE_INTEGER, 'payload.issued_at_ms');
  str(p.policy_id, /^[a-z][a-z0-9-]{0,63}$/, 'payload.policy_id');
  int(p.policy_version, 1, 2 ** 31, 'payload.policy_version');
  str(p.config_hash, HASH_ID, 'payload.config_hash');
  str(p.route_policy_id, /^[a-z][a-z0-9-]{0,63}$/, 'payload.route_policy_id');
  checkIdentity(p.identity, p.issued_at_ms);

  closed(p.quote, 'quote', ['amount_atomic', 'asset', 'network', 'offer_ref']);
  str(p.quote.amount_atomic, /^[1-9][0-9]{0,30}$/, 'quote.amount_atomic');
  if (p.quote.asset !== 'usdc') refuse('schema:quote.asset');
  str(p.quote.network, /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/, 'quote.network');
  str(p.quote.offer_ref, HASH_ID, 'quote.offer_ref');

  const pay = p.payment;
  if (pay === null || typeof pay !== 'object') refuse('schema:payment');
  closed(pay, 'payment', ['scheme', 'x402_version', 'state', 'amount_atomic', 'payer_commitment'], ['settlement_commitment']);
  if (pay.scheme !== 'x402') refuse('schema:payment.scheme');
  if (pay.x402_version !== 1 && pay.x402_version !== 2) refuse('schema:payment.x402_version');
  if (pay.state !== 'settled' && pay.state !== 'authorized') refuse('schema:payment.state');
  str(pay.amount_atomic, /^[1-9][0-9]{0,30}$/, 'payment.amount_atomic');
  str(pay.payer_commitment, HASH_ID, 'payment.payer_commitment');
  if (Object.hasOwn(pay, 'settlement_commitment')) str(pay.settlement_commitment, HASH_ID, 'payment.settlement_commitment');
  // ADR-058 "One price per request": the payment is of exactly the quoted price.
  if (pay.amount_atomic !== p.quote.amount_atomic) refuse('amount_mismatch');
  // A settled payment names its settlement. `authorized` is a 2xx that was
  // served on a verified authorization whose settle then failed (Q5): it has
  // no settlement to name.
  if ((pay.state === 'settled') !== Object.hasOwn(pay, 'settlement_commitment')) refuse('settlement');

  str(p.request_commitment, HASH_ID, 'payload.request_commitment');
  // `commitment` is present exactly when the origin handed Fareseal a body
  // digest (pick 3); Fareseal never reads the body to make one itself.
  closed(p.response, 'response', ['status'], ['commitment']);
  int(p.response.status, 100, 599, 'response.status');
  // Josh 2026-12-14 (pick 1): settle after the response is served, and never
  // charge when the site errors. A paid receipt for a non-2xx is a charge on
  // an error, so it is refused.
  if (p.response.status < 200 || p.response.status > 299) refuse('charged_on_error');
  if (Object.hasOwn(p.response, 'commitment')) str(p.response.commitment, HASH_ID, 'response.commitment');

  // All four commitments are independent: a repeated value means a reused salt or a copy.
  const commits = [p.request_commitment, pay.payer_commitment, pay.settlement_commitment, p.response.commitment].filter(Boolean);
  if (new Set(commits).size !== commits.length) refuse('commitment_reuse');
}

/** `sub` from the payload. Constant in this draft; a function so a later rule has one place to live. */
export const derivedSub = (_payload) => SUB;

/**
 * Verify one statement offline.
 * trustedKeys: [{ kid, iss, cty, alg: 'ed25519', public_key: <b64url 32 bytes> }], pinned by the caller.
 * Returns { ok: true, iss, kid, sub, payload, leaf_hash } or { ok: false, code }.
 */
export function verifyPaidStatement(statement, trustedKeys) {
  try {
    let st;
    try { st = cborDecodeCanonical(statement); } catch { return { ok: false, code: 'cbor' }; }
    if (st.t !== 'tag' || st.n !== 18 || st.v.t !== 'array' || st.v.v.length !== 4) return { ok: false, code: 'statement_shape' };
    const [prot, unprot, payload, sig] = st.v.v;
    if (prot.t !== 'bytes' || payload.t !== 'bytes' || sig.t !== 'bytes' || sig.v.length !== 64) return { ok: false, code: 'statement_shape' };
    if (unprot.t !== 'map' || unprot.e.length !== 0) return { ok: false, code: 'unprotected_not_empty' };
    let h;
    try { h = readProtected(prot.v); } catch { h = null; }
    if (h === null) return { ok: false, code: 'protected_header' };
    if (h.alg !== ALG_ED25519) return { ok: false, code: 'alg' };
    const key = (trustedKeys ?? []).find((k) => k.kid === h.kid);
    if (!key) return { ok: false, code: 'unknown_kid' };
    if (key.alg !== 'ed25519') return { ok: false, code: 'alg' };
    if (h.iss !== key.iss) return { ok: false, code: 'iss' };
    if (h.cty !== CTY || key.cty !== CTY) return { ok: false, code: 'cty' };
    const pub = fromB64url(key.public_key);
    if (pub === null || pub.length !== 32) return { ok: false, code: 'unknown_kid' };
    const pubKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.public_key }, format: 'jwk' });
    if (!edVerify(null, sigStructure(prot.v, payload.v), pubKey, sig.v)) return { ok: false, code: 'signature' };

    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(payload.v); } catch { return { ok: false, code: 'payload_utf8' }; }
    let p;
    try { p = JSON.parse(text); } catch { return { ok: false, code: 'payload_json' }; }
    let canon;
    try { canon = jcs(p); } catch { return { ok: false, code: 'payload_not_jcs' }; }
    // One byte form per receipt: duplicate members, floats, escapes and
    // whitespace all re-encode differently and are refused here.
    if (canon !== text) return { ok: false, code: 'payload_not_jcs' };
    try { checkPayload(p); } catch (e) { return { ok: false, code: e instanceof Refused ? e.code : 'schema' }; }
    if (h.sub !== derivedSub(p)) return { ok: false, code: 'sub' };
    return { ok: true, iss: h.iss, kid: h.kid, sub: h.sub, payload: p, leaf_hash: leafHash(statement) };
  } catch {
    return { ok: false, code: 'internal' }; // never throw: an unexpected fault is a failed check
  }
}
