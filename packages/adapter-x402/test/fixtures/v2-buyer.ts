// A spec-shaped x402 v2 buyer, written from the x402 Foundation spec
// (specs/transports-v2/http.md, specs/x402-specification-v2.md sec. 5,
// specs/schemes/exact/scheme_exact_evm.md) and NOT from fareseal's adapter:
// it reads only the PAYMENT-REQUIRED header (the reference client reads that
// header first: typescript/packages/core/src/http/x402HTTPClient.ts), builds
// the EIP-712 TransferWithAuthorization digest from the header's own fields
// (CAIP-2 chain id, asset as verifying contract, extra.name/version), signs
// with the fixed test key, and returns the PAYMENT-SIGNATURE value. If the
// 402 left out anything a buyer needs, this cannot produce a payment that
// fareseal's verifier accepts.
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { PAYER, signDigestAsPayer } from "./payment.js";

export interface DecodedPaymentRequired {
  x402Version: number;
  error?: string;
  resource: { url: string; description?: string; mimeType?: string };
  accepts: {
    scheme: string;
    network: string;
    amount: string;
    asset: string;
    payTo: string;
    maxTimeoutSeconds: number;
    extra?: { name?: string; version?: string };
  }[];
  extensions?: Record<string, unknown>;
}

/** base64 JSON header -> object (what x402 clients do with PAYMENT-*). */
export function decodeHeader<T>(value: string | null): T {
  if (value === null) throw new Error("header missing");
  const bin = atob(value);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

const pad32 = (b: Uint8Array) => concatBytes(new Uint8Array(32 - b.length), b);
const word = (n: bigint) => {
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  return pad32(hexToBytes(hex));
};
const addr = (a: string) => pad32(hexToBytes(a.slice(2)));
const kText = (t: string) => keccak_256(utf8ToBytes(t));

export function buyerPayV2(
  paymentRequiredHeader: string | null,
  opts: {
    nowS: number;
    nonceHex?: string;
    /** validAfter (epoch s); 0 when absent. */
    validAfterS?: number;
    mutate?: (p: Record<string, unknown>) => void;
  },
): string {
  const pr = decodeHeader<DecodedPaymentRequired>(paymentRequiredHeader);
  if (pr.x402Version !== 2) throw new Error(`not v2: ${pr.x402Version}`);
  const accepted = pr.accepts.find(
    (a) => a.scheme === "exact" && a.network.startsWith("eip155:"),
  );
  if (!accepted) throw new Error("no exact EVM option offered");
  const chainId = BigInt(accepted.network.split(":")[1] ?? "");
  const name = accepted.extra?.name;
  const version = accepted.extra?.version;
  if (!name || !version) throw new Error("extra.name/version missing");
  const authorization = {
    from: PAYER,
    to: accepted.payTo,
    value: accepted.amount,
    validAfter: String(opts.validAfterS ?? 0),
    validBefore: String(opts.nowS + accepted.maxTimeoutSeconds),
    nonce: `0x${opts.nonceHex ?? "22".repeat(32)}`,
  };
  const domain = keccak_256(
    concatBytes(
      kText(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
      ),
      kText(name),
      kText(version),
      word(chainId),
      addr(accepted.asset),
    ),
  );
  const struct = keccak_256(
    concatBytes(
      kText(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)",
      ),
      addr(authorization.from),
      addr(authorization.to),
      word(BigInt(authorization.value)),
      word(BigInt(authorization.validAfter)),
      word(BigInt(authorization.validBefore)),
      pad32(hexToBytes(authorization.nonce.slice(2))),
    ),
  );
  const digest = keccak_256(
    concatBytes(Uint8Array.from([0x19, 0x01]), domain, struct),
  );
  const payload: Record<string, unknown> = {
    x402Version: 2,
    resource: pr.resource,
    accepted,
    payload: { signature: signDigestAsPayer(digest), authorization },
    // Spec 5.1.2: the client echoes at least the extensions it received.
    ...(pr.extensions ? { extensions: pr.extensions } : {}),
  };
  opts.mutate?.(payload);
  return b64JsonEscaped(payload);
}

/**
 * base64 of JSON whose non-Latin-1 characters are written as \uXXXX escapes,
 * so the header itself is plain ASCII but JSON.parse on the server yields
 * characters above U+00FF (the Fable F1 repro shape: btoa then throws).
 */
export function b64JsonEscaped(value: unknown): string {
  return btoa(
    JSON.stringify(value).replace(
      /[Ā-￿]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ),
  );
}
