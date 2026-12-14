// SPDX-License-Identifier: MIT
// @tunnelmindai/fareseal-adapter-x402: x402 offer headers and payment-proof verification.
// ALL chain specifics live inside this boundary (AC-2.3, D-7) - core never
// imports a chain library, and this adapter is off the hot path for
// non-paying traffic (Article I.1).
//
// verifyProof verifies the EIP-3009 TransferWithAuthorization locally:
// EIP-712 digest, secp256k1 recovery, recipient/value/window checks.
// SETTLEMENT - broadcasting the authorization to actually move funds - is the
// operator's configured rail (Article V.15); an authorization that verifies
// here is a payable claim, not a settled payment, and the docs say so.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";
import type {
  FaresealConfig,
  X402_NETWORKS,
} from "@tunnelmindai/fareseal-core";

/**
 * Known EIP-712 asset domains. base-sepolia is the DEFAULT and every example
 * uses it; base (mainnet) is present but must be named explicitly by the
 * operator (Constitution V.15, ADR 003). No mainnet is ever a default.
 */
// Keyed by core's X402_NETWORKS: a missing or extra network is a compile error.
export const NETWORKS: Record<
  (typeof X402_NETWORKS)[number],
  { chainId: bigint; asset: string; assetName: string; assetVersion: string }
> = {
  "base-sepolia": {
    chainId: 84532n,
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // USDC on Base Sepolia
    assetName: "USDC",
    assetVersion: "2",
  },
  // Mainnet is available but never the default (V.15, ADR 003): every example
  // and the config default stay base-sepolia. An operator opts into real
  // settlement by naming this network explicitly.
  base: {
    chainId: 8453n,
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Circle USDC on Base
    assetName: "USD Coin",
    assetVersion: "2",
  },
};

export interface TransferAuthorization {
  from: string;
  to: string;
  /** Atomic units as a decimal string (JSON-safe). */
  value: string;
  validAfter: string;
  validBefore: string;
  /** 32-byte hex, 0x-prefixed. */
  nonce: string;
}

export interface PaymentPayload {
  x402Version: 1;
  scheme: "exact";
  network: string;
  payload: { signature: string; authorization: TransferAuthorization };
}

export interface X402Requirement {
  scheme: "exact";
  network: string;
  maxAmountRequired: string;
  resource: string;
  description: string;
  mimeType: string;
  payTo: string;
  asset: string;
  maxTimeoutSeconds: number;
  /** x402 v1 requires the key; fareseal publishes no output schema. */
  outputSchema: null;
  extra: { name: string; version: string };
}

export interface VerifyResult {
  ok: boolean;
  /** Lowercase 0x address of the verified signer; null unless ok. */
  payer: string | null;
  reason?: string;
}

/** Decimal-string dollars to asset atomics, no floats anywhere. */
export function usdToAtomic(price: string, decimals = 6): bigint {
  const [whole = "0", frac = ""] = price.split(".");
  const fracAtomic = (frac + "0".repeat(decimals)).slice(0, decimals);
  return (
    BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt(fracAtomic === "" ? "0" : fracAtomic)
  );
}

const pad32 = (bytes: Uint8Array): Uint8Array =>
  concatBytes(new Uint8Array(32 - bytes.length), bytes);
const encAddress = (address: string): Uint8Array =>
  pad32(hexToBytes(address.slice(2)));
function encUint(value: bigint): Uint8Array {
  let hex = value.toString(16);
  if (hex.length % 2 === 1) hex = `0${hex}`;
  return pad32(hexToBytes(hex));
}
const keccakText = (text: string): Uint8Array => keccak_256(utf8ToBytes(text));

const DOMAIN_TYPEHASH = keccakText(
  "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
);
const TWA_TYPEHASH = keccakText(
  "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)",
);

// Runtime guard kept: callers may pass a network that never went through parseConfig.
function networkOf(network: string) {
  const net = Object.hasOwn(NETWORKS, network)
    ? NETWORKS[network as keyof typeof NETWORKS]
    : undefined;
  if (!net)
    throw new Error(
      `unsupported x402 network "${network}" (supported: ${Object.keys(NETWORKS).join(", ")})`,
    );
  return net;
}

/** EIP-712 digest of a TransferWithAuthorization - what wallets sign. */
export function authorizationHash(
  network: string,
  auth: TransferAuthorization,
): Uint8Array {
  const net = networkOf(network);
  const domain = keccak_256(
    concatBytes(
      DOMAIN_TYPEHASH,
      keccakText(net.assetName),
      keccakText(net.assetVersion),
      encUint(net.chainId),
      encAddress(net.asset),
    ),
  );
  const struct = keccak_256(
    concatBytes(
      TWA_TYPEHASH,
      encAddress(auth.from),
      encAddress(auth.to),
      encUint(BigInt(auth.value)),
      encUint(BigInt(auth.validAfter)),
      encUint(BigInt(auth.validBefore)),
      pad32(hexToBytes(auth.nonce.slice(2))),
    ),
  );
  return keccak_256(concatBytes(Uint8Array.from([0x19, 0x01]), domain, struct));
}

function recoverPayer(signature: string, digest: Uint8Array): string {
  const sig = hexToBytes(signature.slice(2));
  if (sig.length !== 65) throw new Error("signature must be 65 bytes");
  const v = sig[64] ?? 0;
  const parsed = secp256k1.Signature.fromBytes(
    sig.slice(0, 64),
    "compact",
  ).addRecoveryBit(v >= 27 ? v - 27 : v);
  const publicKey = parsed.recoverPublicKey(digest).toBytes(false);
  return `0x${bytesToHex(keccak_256(publicKey.slice(1)).slice(-20))}`;
}

/** The X-PAYMENT header value a paying client sends (also used by tests). */
export function encodePayment(payload: PaymentPayload): string {
  return btoa(JSON.stringify(payload));
}

/** Advertised in every offer and enforced on every proof: one value. */
export const MAX_TIMEOUT_SECONDS = 300;

/**
 * AC-2.1: payment-required headers + requirement from config, price in atomics.
 * `resource` should be the absolute request URL: x402 v1 clients sign for it.
 * The `x-payment-required` header predates the x402 v1 body (`accepts[]`) and
 * is deprecated - kept for one cycle, removed in the next minor.
 */
export function buildOffer(
  cfg: FaresealConfig,
  resource: string,
): { headers: Record<string, string>; requirement: X402Requirement } {
  const net = networkOf(cfg.toll.x402.network);
  const requirement: X402Requirement = {
    scheme: "exact",
    network: cfg.toll.x402.network,
    maxAmountRequired: usdToAtomic(cfg.toll.price_usd).toString(),
    resource,
    // ponytail: fixed text; the toll does not know what the page holds.
    description: "Paid access to this resource (fareseal toll)",
    mimeType: "application/json",
    payTo: cfg.toll.x402.pay_to,
    asset: net.asset,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    outputSchema: null,
    extra: { name: net.assetName, version: net.assetVersion },
  };
  return {
    headers: { "x-payment-required": JSON.stringify(requirement) },
    requirement,
  };
}

/** Longest X-PAYMENT accepted: a real payment is ~1 KB of base64, so anything
 * longer is refused before atob/JSON.parse spend work on it (F2). */
export const MAX_X_PAYMENT_CHARS = 8192;

/** AC-2.2: local verification of an X-PAYMENT header. Never throws. */
export function verifyProof(
  xPayment: string,
  cfg: FaresealConfig,
  opts: { nowS?: number } = {},
): VerifyResult {
  const fail = (reason: string): VerifyResult => ({
    ok: false,
    payer: null,
    reason,
  });

  if (xPayment.length > MAX_X_PAYMENT_CHARS) return fail("malformed");
  let payload: PaymentPayload;
  try {
    payload = JSON.parse(atob(xPayment)) as PaymentPayload;
  } catch {
    return fail("malformed");
  }
  const auth = payload?.payload?.authorization;
  const signature = payload?.payload?.signature;
  if (
    payload?.x402Version !== 1 ||
    payload.scheme !== "exact" ||
    !auth ||
    typeof signature !== "string" ||
    // Untrusted JSON: a non-string to/from would throw on toLowerCase.
    typeof auth.to !== "string" ||
    typeof auth.from !== "string"
  )
    return fail("malformed");
  if (payload.network !== cfg.toll.x402.network)
    return fail("network-mismatch");
  if (auth.to.toLowerCase() !== cfg.toll.x402.pay_to.toLowerCase())
    return fail("wrong-recipient");

  let value: bigint;
  let validAfter: bigint;
  let validBefore: bigint;
  try {
    value = BigInt(auth.value);
    validAfter = BigInt(auth.validAfter);
    validBefore = BigInt(auth.validBefore);
  } catch {
    return fail("malformed");
  }
  if (value < usdToAtomic(cfg.toll.price_usd))
    return fail("insufficient-value");
  const nowS = BigInt(opts.nowS ?? Math.floor(Date.now() / 1000));
  // Client clocks drift ahead of ours: a wallet 1 s fast signs validAfter =
  // now+1 and validBefore = now+301, which a strict check rejects. Allow the
  // configured skew on both of those bounds. `expired` gets none: a proof
  // past its own validBefore is dead by the signer's clock too.
  const skewS = BigInt(Math.ceil(cfg.toll.x402.skew_tolerance / 1000));
  if (validAfter > nowS + skewS) return fail("not-yet-valid");
  if (validBefore < nowS) return fail("expired");
  // A long-lived authorization is a replayable bearer token; hold the payer
  // to the window the offer advertised (plus skew).
  if (validBefore - nowS > BigInt(MAX_TIMEOUT_SECONDS) + skewS)
    return fail("window-too-long");

  let payer: string;
  try {
    payer = recoverPayer(signature, authorizationHash(payload.network, auth));
  } catch {
    return fail("bad-signature");
  }
  if (payer !== auth.from.toLowerCase()) return fail("signer-mismatch");
  return { ok: true, payer };
}

// ---------------------------------------------------------------------------
// x402 v2, TEST MODE ONLY (`[toll.x402] v2_test_mode`, base-sepolia only).
//
// What Cloudflare's Monetization Gateway buyers speak: the challenge in a
// base64 `PAYMENT-REQUIRED` header, the payment in `PAYMENT-SIGNATURE`, the
// receipt in `PAYMENT-RESPONSE` (x402-foundation/x402 specs/transports-v2/
// http.md). Nothing here verifies money on its own: a v2 payment is checked
// against our own offer, then turned into the v1 X-PAYMENT value carrying
// the SAME signed EIP-3009 authorization, and that value goes through
// verifyProof (and, on Cloudflare, the unchanged settle route) exactly as a
// v1 payment does. The signed bytes are identical in both versions (v2 spec
// 5.2.2: "EIP-3009 authorization parameters"), so the signature check, the
// amount, the window and the single-use nonce are the v1 checks, unchanged.
// ---------------------------------------------------------------------------

/** CAIP-2 ids for our v1 network names (x402 v2 spec 11.1). */
export const CAIP2: Record<(typeof X402_NETWORKS)[number], string> = {
  "base-sepolia": "eip155:84532",
  base: "eip155:8453",
};

/** v2 `ResourceInfo` (v2 spec 5.1.2), the fields fareseal fills. */
export interface ResourceInfoV2 {
  url: string;
  description: string;
  mimeType: string;
}

/** One v2 `PaymentRequirements` entry (v2 spec 5.1.2). */
export interface X402RequirementV2 {
  scheme: "exact";
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string };
}

/** The decoded `PAYMENT-REQUIRED` header (v2 spec 5.1). */
export interface PaymentRequiredV2 {
  x402Version: 2;
  error: string;
  resource: ResourceInfoV2;
  accepts: X402RequirementV2[];
}

/** The v2 default `error` when no payment was presented (http.md example). */
export const PAYMENT_SIGNATURE_REQUIRED =
  "PAYMENT-SIGNATURE header is required";

/** base64 of UTF-8 JSON: what every v2 header carries. */
export function encodeHeaderJson(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The v2 `PaymentRequired` for one resource: the v1 offer's price and terms. */
export function buildPaymentRequiredV2(
  cfg: FaresealConfig,
  resource: string,
  error: string = PAYMENT_SIGNATURE_REQUIRED,
): PaymentRequiredV2 {
  const { requirement } = buildOffer(cfg, resource);
  return {
    x402Version: 2,
    error,
    resource: {
      url: requirement.resource,
      description: requirement.description,
      mimeType: requirement.mimeType,
    },
    accepts: [
      {
        scheme: "exact",
        network: CAIP2[cfg.toll.x402.network],
        amount: requirement.maxAmountRequired,
        asset: requirement.asset,
        payTo: requirement.payTo,
        maxTimeoutSeconds: requirement.maxTimeoutSeconds,
        extra: requirement.extra,
      },
    ],
  };
}

export type V2ToV1Result =
  | { ok: true; xPayment: string }
  | { ok: false; reason: string };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A `PAYMENT-SIGNATURE` value -> the X-PAYMENT value carrying the same signed
 * authorization, after checking what the buyer says it accepted against our
 * own offer. The header names the version: a v1 payload
 * here is refused, never quietly accepted.
 *
 * Never throws, by construction: every failure, the re-encode included, is a
 * `malformed-payment-signature` refusal. A throw here would reach the
 * bindings' fail-open wrappers and serve the page unpaid (Fable F1).
 */
export function v2PaymentToV1(
  paymentSignature: string,
  cfg: FaresealConfig,
): V2ToV1Result {
  const fail = (reason: string): V2ToV1Result => ({ ok: false, reason });
  if (paymentSignature.length > MAX_X_PAYMENT_CHARS)
    return fail("malformed-payment-signature");
  let p: unknown;
  try {
    p = JSON.parse(atob(paymentSignature));
  } catch {
    return fail("malformed-payment-signature");
  }
  if (!isObject(p)) return fail("malformed-payment-signature");
  if (p.x402Version === 1) return fail("x402-version-mismatch");
  if (p.x402Version !== 2) return fail("malformed-payment-signature");
  const accepted = p.accepted;
  const inner = p.payload;
  if (
    !isObject(accepted) ||
    !isObject(inner) ||
    accepted.scheme !== "exact" ||
    typeof accepted.network !== "string" ||
    typeof accepted.payTo !== "string" ||
    typeof accepted.asset !== "string" ||
    typeof inner.signature !== "string" ||
    !isObject(inner.authorization)
  )
    return fail("malformed-payment-signature");
  // Only the six EIP-3009 fields, each a string, are carried on: an unknown
  // key never reaches the settle body (Fable F3).
  const a = inner.authorization;
  const authorization = {
    from: a.from,
    to: a.to,
    value: a.value,
    validAfter: a.validAfter,
    validBefore: a.validBefore,
    nonce: a.nonce,
  };
  if (!Object.values(authorization).every((v) => typeof v === "string"))
    return fail("malformed-payment-signature");
  const net = networkOf(cfg.toll.x402.network);
  if (accepted.network !== CAIP2[cfg.toll.x402.network])
    return fail("network-mismatch");
  if (accepted.payTo.toLowerCase() !== cfg.toll.x402.pay_to.toLowerCase())
    return fail("wrong-recipient");
  if (accepted.asset.toLowerCase() !== net.asset.toLowerCase())
    return fail("wrong-asset");
  // exact EVM: an absent method means eip3009; any other (permit2, erc7710)
  // signs a different payload this adapter cannot check.
  // `extra` that is present but not a plain object (an array, a string)
  // could hide a transfer method from this check: refused (Fable F5).
  if (accepted.extra !== undefined && !isObject(accepted.extra))
    return fail("malformed-payment-signature");
  const method = accepted.extra?.assetTransferMethod;
  if (method !== undefined && method !== "eip3009")
    return fail("unsupported-transfer-method");
  const v1: PaymentPayload = {
    x402Version: 1,
    scheme: "exact",
    network: cfg.toll.x402.network,
    payload: {
      signature: inner.signature,
      authorization: authorization as TransferAuthorization,
    },
  };
  // btoa throws on any character above U+00FF (e.g. "\u0100" in a field).
  try {
    return { ok: true, xPayment: encodePayment(v1) };
  } catch {
    return fail("malformed-payment-signature");
  }
}

/** The v2 `SettlementResponse` for a passed payment (v2 spec 5.3). */
export function paymentResponseV2(
  cfg: FaresealConfig,
  result: { transaction: string; payer: string | null },
): {
  success: true;
  transaction: string;
  network: string;
  payer?: string;
} {
  // `payer` is optional in the spec (5.3.2): omitted, never null, when the
  // verifier named none.
  return {
    success: true,
    transaction: result.transaction,
    network: CAIP2[cfg.toll.x402.network],
    ...(result.payer !== null ? { payer: result.payer } : {}),
  };
}

/**
 * The v2 hooks in the shape @tunnelmindai/fareseal-hono's `X402Adapter.v2`
 * expects. Pass as `x402: { buildOffer, verifyProof, v2: x402v2 }`; used only
 * when `[toll.x402] v2_test_mode = true`.
 */
export const x402v2 = {
  paymentRequiredHeader: (
    cfg: FaresealConfig,
    resource: string,
    error?: string,
  ): string => encodeHeaderJson(buildPaymentRequiredV2(cfg, resource, error)),
  toV1Payment: v2PaymentToV1,
  paymentResponseHeader: (
    cfg: FaresealConfig,
    result: { transaction: string; payer: string | null },
  ): string => encodeHeaderJson(paymentResponseV2(cfg, result)),
};
