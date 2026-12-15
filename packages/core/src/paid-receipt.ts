// SPDX-License-Identifier: MIT
// `fareseal.paid_request/1` (spec 187 section 3): one ADR-052 Signed Statement
// per settled paid request. COSE_Sign1_Tagged, unprotected {}, payload
// attached (the JCS bytes), alg -19 (Ed25519), protected header exactly
// {1: alg, 3: cty, 4: kid, 15: {1: iss, 2: sub}}, core deterministic CBOR.
// Signed by Fareseal's separate RECEIPT key (constitution III.10 as amended;
// ADR-053), never the site key. The spec's reference verifier is
// tunnelmind-spec specs/187-fareseal-paid-receipt-1/contracts/verify.mjs;
// core/test/paid-receipt.test.ts verifies every statement built here with it.
//
// The payer, the tx, the request and the origin's body digest appear only as
// salted commitments (spec 165 B-12 form), one fresh 32-byte CSPRNG salt per
// member. The salts and raw values go back to the caller (the operator's
// store hook) and nowhere else: without them the commitments never open.
import { canonicalize } from "./canonicalize.js";
import { sign } from "./keys.js";
import { sha256Id } from "./paid.js";
import { type Identity, wbaFactsOf } from "./pipeline.js";

export const PAID_RECEIPT_V = "fareseal.paid_request/1";
/** Fareseal's one content type for every Signed Statement it writes (Q11, F8). */
export const FARESEAL_CTY = "application/vnd.tunnelmind.fareseal+json";
/** Derived, never chosen: names no agent, payer or route (Q3). */
export const PAID_RECEIPT_SUB = "fareseal:paid:_held";
export const PAID_LABELS = Object.freeze({
  request: "tunnelmind.fareseal-paid/1 request",
  payer: "tunnelmind.fareseal-paid/1 payer",
  settlement: "tunnelmind.fareseal-paid/1 settlement",
  response: "tunnelmind.fareseal-paid/1 response",
});
/** x402 v1 network names with a receipt (3.2): any other gets none. */
export const CAIP2: Readonly<Record<string, string>> = Object.freeze({
  base: "eip155:8453",
  "base-sepolia": "eip155:84532",
});

const enc = new TextEncoder();

// ---------------------------------------------------------------- CBOR
// Core deterministic CBOR (RFC 8949 4.2.1) for the shapes a statement uses.
type Cbor =
  | { t: "int"; v: number }
  | { t: "bytes"; v: Uint8Array }
  | { t: "text"; v: string }
  | { t: "array"; v: Cbor[] }
  | { t: "map"; e: [Cbor, Cbor][] }
  | { t: "tag"; n: number; v: Cbor };

function head(major: number, n: number): Uint8Array {
  const m = major << 5;
  if (n < 24) return Uint8Array.of(m | n);
  if (n < 0x100) return Uint8Array.of(m | 24, n);
  if (n < 0x10000) return Uint8Array.of(m | 25, n >> 8, n & 0xff);
  if (n < 0x100000000)
    return Uint8Array.of(
      m | 26,
      n >>> 24,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    );
  throw new Error("cbor: length too large");
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let n = 0;
  for (const p of parts) n += p.byteLength;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++)
    if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
  return a.length - b.length;
}

function cbor(x: Cbor): Uint8Array<ArrayBuffer> {
  switch (x.t) {
    case "int":
      return x.v >= 0 ? concat([head(0, x.v)]) : concat([head(1, -1 - x.v)]);
    case "bytes":
      return concat([head(2, x.v.length), x.v]);
    case "text": {
      const b = enc.encode(x.v);
      return concat([head(3, b.length), b]);
    }
    case "array":
      return concat([head(4, x.v.length), ...x.v.map(cbor)]);
    case "map": {
      const pairs = x.e.map(([k, v]) => [cbor(k), cbor(v)] as const);
      pairs.sort((a, b) => compareBytes(a[0], b[0]));
      return concat([head(5, pairs.length), ...pairs.flat()]);
    }
    case "tag":
      return concat([head(6, x.n), cbor(x.v)]);
  }
}

// ---------------------------------------------------------------- payload

export interface PaidReceiptKey {
  /** 32-byte Ed25519 secret (seed) of the RECEIPT key, never the site key. */
  secret: Uint8Array;
  /** The key's published id (COSE kid, label 4). */
  kid: string;
  /** The issuer (CWT iss, label 15/1), as the key's published entry names it. */
  iss: string;
}

export type PaidIdentity =
  | {
      state: "verified";
      key: string;
      key_id: string;
      directory: string;
      alg: "ed25519";
      components: string[];
      created: number;
      expires: number;
      nonce: boolean;
    }
  | { state: "none" }
  | {
      state: "unverifiable";
      reason: "stale" | "unknown_key" | "directory_unreachable" | "malformed";
    };

const WBA_COMPONENTS = new Set([
  "@authority",
  "@method",
  "@path",
  "@scheme",
  "signature-agent",
]);
const UNVERIFIABLE = new Set([
  "stale",
  "unknown_key",
  "directory_unreachable",
  "malformed",
]);
// An https origin with a DNS name: no port, userinfo or address literal (3.2).
const DIRECTORY_ORIGIN =
  /^https:\/\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The receipt's `identity` for the identity identify() gave (3.2). Null when
 * a verified identity cannot be written as the format requires (a directory
 * that is not an https DNS origin, a component the format does not list):
 * the receipt is then skipped and counted, never written as `none`.
 */
export function paidIdentityOf(identity: Identity | null): PaidIdentity | null {
  if (identity?.kind === "agent") {
    const f = wbaFactsOf(identity);
    if (f === undefined) return null;
    let directory: string;
    try {
      const u = new URL(f.directoryUrl);
      if (u.protocol !== "https:" || u.port !== "" || u.username || u.password)
        return null;
      directory = u.origin;
    } catch {
      return null;
    }
    if (!DIRECTORY_ORIGIN.test(directory)) return null;
    if (
      f.components.length < 2 ||
      new Set(f.components).size !== f.components.length ||
      f.components.some((c) => !WBA_COMPONENTS.has(c))
    )
      return null;
    return {
      state: "verified",
      key: identity.agentKey,
      key_id: f.keyId,
      directory,
      alg: "ed25519",
      components: [...f.components],
      created: f.created,
      expires: f.expires,
      nonce: f.nonce,
    };
  }
  if (identity?.kind === "anonymous-agent") {
    const wba = identity.via.find((v) => v.startsWith("wba-"));
    const reason = wba?.slice(4);
    if (reason !== undefined && UNVERIFIABLE.has(reason))
      return {
        state: "unverifiable",
        reason: reason as
          | "stale"
          | "unknown_key"
          | "directory_unreachable"
          | "malformed",
      };
    return { state: "none" };
  }
  // A spoofer is mazed and a human never pays: neither reaches a paid pass.
  if (identity?.kind === "spoofer") return null;
  return { state: "none" };
}

export interface PaidReceiptInput {
  issuedAtMs: number;
  policyId: string;
  policyVersion: number;
  configHash: string;
  routePolicyId: string;
  identity: PaidIdentity;
  /** The price in 6-decimal atomics, a decimal string. */
  amountAtomic: string;
  /** CAIP-2 network. */
  network: string;
  /** "sha256:" hex of the JCS of the chosen requirement's normalised terms. */
  offerRef: string;
  x402Version: 1 | 2;
  /** Lowercase 0x payer address. */
  payer: string;
  /** Lowercase 0x tx hash of the settle (the post-handler settle's, F6). */
  transaction: string;
  /** {authority, method, path} of the paid request (the request binding's input). */
  request: { authority: string; method: string; path: string };
  /** The origin's 2xx status. */
  status: number;
  /** "sha256:" + hex from Content-Digest, or null when absent. */
  digest: string | null;
}

export interface PaidReceiptSalts {
  request: Uint8Array;
  payer: Uint8Array;
  settlement: Uint8Array;
  response?: Uint8Array;
}

export interface PaidReceipt {
  receiptId: string;
  /** The COSE_Sign1_Tagged statement bytes. */
  statement: Uint8Array<ArrayBuffer>;
  /** The JCS payload text that was signed. */
  payload: string;
  /** Per-member salts: the only way to open the commitments (keep them). */
  salts: PaidReceiptSalts;
}

/** "sha256:" || hex(SHA-256(label || 0x00 || salt || value)). */
export function paidCommitment(
  label: string,
  salt: Uint8Array,
  value: Uint8Array,
): Promise<string> {
  if (salt.length !== 32) throw new Error("salt must be 32 bytes");
  return sha256Id(concat([enc.encode(label), Uint8Array.of(0), salt, value]));
}

/** The offer_ref terms (3.2): one accepts[] element, normalised. */
export function offerRef(terms: {
  amountAtomic: string;
  asset: string;
  network: string;
  payTo: string;
}): Promise<string> {
  return sha256Id(
    enc.encode(
      canonicalize({
        amount_atomic: terms.amountAtomic,
        asset: terms.asset.toLowerCase(),
        network: terms.network,
        pay_to: terms.payTo.toLowerCase(),
        scheme: "exact",
      }),
    ),
  );
}

const salt = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));

/** fpr- + 32 lowercase hex: 128 bits from the CSPRNG, never request data. */
export function newReceiptId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return `fpr-${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

export function paidProtectedHeader(key: {
  kid: string;
  iss: string;
}): Uint8Array<ArrayBuffer> {
  return cbor({
    t: "map",
    e: [
      [
        { t: "int", v: 1 },
        { t: "int", v: -19 },
      ],
      [
        { t: "int", v: 3 },
        { t: "text", v: FARESEAL_CTY },
      ],
      [
        { t: "int", v: 4 },
        { t: "bytes", v: enc.encode(key.kid) },
      ],
      [
        { t: "int", v: 15 },
        {
          t: "map",
          e: [
            [
              { t: "int", v: 1 },
              { t: "text", v: key.iss },
            ],
            [
              { t: "int", v: 2 },
              { t: "text", v: PAID_RECEIPT_SUB },
            ],
          ],
        },
      ],
    ],
  });
}

/**
 * Build and sign one paid-request statement. Throws on an input it cannot
 * write (the caller counts it and moves on: this runs past the point of no
 * return and never touches the response).
 */
export async function buildPaidReceipt(
  input: PaidReceiptInput,
  key: PaidReceiptKey,
): Promise<PaidReceipt> {
  return signPaidReceipt(
    input,
    key,
    {
      request: salt(),
      payer: salt(),
      settlement: salt(),
      ...(input.digest !== null ? { response: salt() } : {}),
    },
    newReceiptId(),
  );
}

/**
 * @internal Not exported from the package (index.ts leaves it out). The
 * signer with its salts and receipt id given: buildPaidReceipt passes fresh
 * CSPRNG values; only the conformance-vector test (spec 187
 * contracts/vectors) passes the fixtures' fixed ones, to rebuild the spec's
 * statements byte for byte (Fable low on #26: kept off the exported
 * signature).
 */
export async function signPaidReceipt(
  input: PaidReceiptInput,
  key: PaidReceiptKey,
  salts: PaidReceiptSalts,
  receiptId: string,
): Promise<PaidReceipt> {
  if (!/^0x[0-9a-f]{40}$/.test(input.payer)) throw new Error("payer");
  if (!/^0x[0-9a-f]{64}$/.test(input.transaction))
    throw new Error("transaction");
  if (input.status < 200 || input.status > 299) throw new Error("status");
  const payload = {
    v: PAID_RECEIPT_V,
    receipt_id: receiptId,
    issued_at_ms: input.issuedAtMs,
    policy_id: input.policyId,
    policy_version: input.policyVersion,
    config_hash: input.configHash,
    route_policy_id: input.routePolicyId,
    identity: input.identity,
    quote: {
      amount_atomic: input.amountAtomic,
      asset: "usdc",
      network: input.network,
      offer_ref: input.offerRef,
    },
    payment: {
      scheme: "x402",
      x402_version: input.x402Version,
      state: "settled",
      amount_atomic: input.amountAtomic,
      payer_commitment: await paidCommitment(
        PAID_LABELS.payer,
        salts.payer,
        enc.encode(input.payer),
      ),
      settlement_commitment: await paidCommitment(
        PAID_LABELS.settlement,
        salts.settlement,
        enc.encode(input.transaction),
      ),
    },
    request_commitment: await paidCommitment(
      PAID_LABELS.request,
      salts.request,
      enc.encode(canonicalize(input.request)),
    ),
    response:
      input.digest !== null && salts.response
        ? {
            status: input.status,
            commitment: await paidCommitment(
              PAID_LABELS.response,
              salts.response,
              enc.encode(input.digest),
            ),
          }
        : { status: input.status },
  };
  const text = canonicalize(payload);
  const payloadBytes = enc.encode(text);
  const prot = paidProtectedHeader(key);
  const sigStructure = cbor({
    t: "array",
    v: [
      { t: "text", v: "Signature1" },
      { t: "bytes", v: prot },
      { t: "bytes", v: new Uint8Array(0) },
      { t: "bytes", v: payloadBytes },
    ],
  });
  const sig = await sign(sigStructure, key.secret);
  const statement = cbor({
    t: "tag",
    n: 18,
    v: {
      t: "array",
      v: [
        { t: "bytes", v: prot },
        { t: "map", e: [] },
        { t: "bytes", v: payloadBytes },
        { t: "bytes", v: sig },
      ],
    },
  });
  return { receiptId, statement, payload: text, salts };
}
