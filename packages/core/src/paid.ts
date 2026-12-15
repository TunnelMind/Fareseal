// SPDX-License-Identifier: MIT
// Spec 187 (`fareseal.paid_request/1`) building blocks that both bindings
// share, so the fresh path and every retry compute the same bytes (Erratum 1
// E3; Fable N5 on tunnelmind-spec#123: ONE canonicalisation function for every
// adapter). Pure and runtime-neutral: WebCrypto only, never throws except
// where a malformed claim token must be refused rather than read as absent.
import { canonicalize } from "./canonicalize.js";

const enc = new TextEncoder();
const hex = (b: ArrayBuffer): string =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** "sha256:" || lowercase hex of SHA-256(bytes). */
export async function sha256Id(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string> {
  return `sha256:${hex(await crypto.subtle.digest("SHA-256", bytes))}`;
}

export interface BindingInput {
  authority: string;
  method: string;
  path: string;
}

const DEFAULT_PORTS: Record<string, string> = {
  "http:": "80",
  "https:": "443",
};

/**
 * The three request-binding inputs (spec 187 Erratum 1 E3, L3), exactly as
 * the spec's reference `contracts/request-binding.mjs` `bindingInput`:
 * `authority` is the host of the ROUTED request URL (never X-Forwarded-Host),
 * lower case, with the port only when it is not the scheme's default;
 * `method` is upper case; `path` is the target as received (no
 * normalisation), without a fragment.
 */
export function bindingInput(
  routedUrl: string,
  method: string,
  target: string,
): BindingInput {
  const u = new URL(routedUrl);
  const host = u.hostname.toLowerCase();
  const port =
    u.port && u.port !== DEFAULT_PORTS[u.protocol] ? `:${u.port}` : "";
  const hash = target.indexOf("#");
  return {
    authority: host + port,
    method: method.toUpperCase(),
    path: hash < 0 ? target : target.slice(0, hash),
  };
}

/**
 * The one function every adapter calls (Fable N5): the target is the routed
 * URL's path plus query as the platform reports it. Workers and Node hand
 * the binding a parsed URL, not the raw request line, so the fresh path and
 * the retry agree whatever the platform normalises.
 */
export function requestBindingInputOf(
  routedUrl: string,
  method: string,
): BindingInput {
  const u = new URL(routedUrl);
  return bindingInput(routedUrl, method, `${u.pathname}${u.search}`);
}

/** request_binding = "sha256:" || hex(SHA-256(JCS({authority, method, path}))). */
export function requestBinding(input: BindingInput): Promise<string> {
  return sha256Id(
    enc.encode(
      canonicalize({
        authority: input.authority,
        method: input.method,
        path: input.path,
      }),
    ),
  );
}

/** `Fareseal-Claim`: 43 base64url characters, which is 32 random bytes. */
export const CLAIM_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * claim_hash = "sha256:" || hex(SHA-256(token as ASCII)); null when no token
 * was sent. A malformed token THROWS: it is refused (an error-only 400 on a
 * request that reaches the payment step), never treated as absent.
 */
export async function claimHash(
  token: string | undefined | null,
): Promise<string | null> {
  if (token === undefined || token === null) return null;
  if (!CLAIM_TOKEN.test(token)) throw new Error("malformed Fareseal-Claim");
  return sha256Id(enc.encode(token));
}

/** RFC 7638 thumbprint of a raw Ed25519 key (base64url x), as WBA's keyid. */
export async function thumbprintOfKey(x: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    enc.encode(JSON.stringify({ crv: "Ed25519", kty: "OKP", x })),
  );
  let bin = "";
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const SF_KEY = /^[a-z*][a-z0-9_.*-]*$/;
const SF_BYTES = /^:([A-Za-z0-9+/]*={0,2}):$/;

/**
 * The origin's body digest from RFC 9530 `Content-Digest` (spec 187 3.2): the
 * `sha-256` member only, decoded from base64, exactly 32 bytes, written as
 * "sha256:" + lowercase hex. A missing header, no `sha-256` member, any parse
 * failure or a wrong length all return null ("absent"). Never throws: it runs
 * past the point of no return and can never withhold a paid response.
 */
export function parseContentDigest(
  value: string | null | undefined,
): string | null {
  try {
    if (typeof value !== "string" || value.length > 4096) return null;
    let found: string | null = null;
    for (const raw of value.split(",")) {
      const member = raw.trim();
      if (member === "") return null;
      const eq = member.indexOf("=");
      if (eq < 1) return null;
      const key = member.slice(0, eq);
      if (!SF_KEY.test(key)) return null;
      // Parameters after the item (";a=b") are allowed and ignored.
      const item = (member.slice(eq + 1).split(";")[0] ?? "").trim();
      if (key !== "sha-256") continue;
      const m = SF_BYTES.exec(item);
      if (!m) return null;
      const bin = atob(m[1] ?? "");
      if (bin.length !== 32) {
        found = null;
        continue; // a later duplicate member wins, as in an SF dictionary
      }
      let out = "";
      for (let i = 0; i < bin.length; i++)
        out += bin.charCodeAt(i).toString(16).padStart(2, "0");
      found = `sha256:${out}`;
    }
    return found;
  } catch {
    return null;
  }
}
