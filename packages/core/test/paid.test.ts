// Spec 187 shared building blocks (core/src/paid.ts). The request-binding
// vectors are vendored BYTE-IDENTICAL from tunnelmind-spec master ccf6f153,
// specs/187-fareseal-paid-receipt-1/contracts/vectors/request-binding.json
// (sha256 16a2bf42c2941a74e1f29f7c0b76b0a098748ca19262297d1b1013a060195a7e):
// Fareseal computes the same bytes as the spec's reference and data-api.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  bindingInput,
  CLAIM_TOKEN,
  claimHash,
  parseContentDigest,
  requestBinding,
  requestBindingInputOf,
  thumbprintOfKey,
} from "../src/index.js";

interface Vector {
  name: string;
  routed_url: string;
  method_received: string;
  target_received: string;
  input: { authority: string; method: string; path: string };
  request_binding: string;
}
const RAW = readFileSync(
  new URL("./vectors/request-binding.json", import.meta.url),
);
const V = JSON.parse(RAW.toString("utf8")) as {
  same: Vector[];
  different: Vector[];
  claim: { token: string; claim_hash: string };
};

describe("spec 187 E3 request binding (vendored vectors)", () => {
  it("is the vendored file, byte for byte", () => {
    expect(createHash("sha256").update(RAW).digest("hex")).toBe(
      "16a2bf42c2941a74e1f29f7c0b76b0a098748ca19262297d1b1013a060195a7e",
    );
  });

  for (const v of [...V.same, ...V.different])
    it(`${v.name}: the inputs and the hash match the reference`, async () => {
      const input = bindingInput(
        v.routed_url,
        v.method_received,
        v.target_received,
      );
      expect(input).toEqual(v.input);
      expect(await requestBinding(input)).toBe(v.request_binding);
    });

  it("every `same` vector gives one hash, and no `different` vector gives it", () => {
    const base = V.same[0]?.request_binding;
    for (const v of V.same) expect(v.request_binding).toBe(base);
    for (const v of V.different) expect(v.request_binding).not.toBe(base);
  });

  it("requestBindingInputOf (the one adapter function) takes the target from the routed URL", async () => {
    for (const v of V.same) {
      const u = new URL(v.routed_url);
      if (`${u.pathname}${u.search}` !== v.target_received) continue;
      expect(
        await requestBinding(
          requestBindingInputOf(v.routed_url, v.method_received),
        ),
      ).toBe(v.request_binding);
    }
  });

  it("the claim hash of the vector token", async () => {
    expect(CLAIM_TOKEN.test(V.claim.token)).toBe(true);
    expect(await claimHash(V.claim.token)).toBe(V.claim.claim_hash);
  });

  it("no token is null; a malformed token throws (refused, never read as absent)", async () => {
    expect(await claimHash(undefined)).toBeNull();
    for (const bad of [
      "",
      "short",
      `${V.claim.token}A`,
      `${V.claim.token.slice(1)}=`,
      `${V.claim.token.slice(1)}+`,
    ])
      await expect(claimHash(bad)).rejects.toThrow();
  });

  it("thumbprintOfKey is RFC 7638 over the Ed25519 JWK (RFC 8037 A.3)", async () => {
    expect(
      await thumbprintOfKey("11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"),
    ).toBe("kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k");
  });
});

describe("spec 187 3.2 Content-Digest", () => {
  const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
  const zero = b64(new Array(32).fill(0));
  const hex0 = `sha256:${"00".repeat(32)}`;

  it("reads the sha-256 member, 32 bytes, as sha256:hex", () => {
    expect(parseContentDigest(`sha-256=:${zero}:`)).toBe(hex0);
    expect(
      parseContentDigest(
        `sha-512=:${b64(new Array(64).fill(1))}:, sha-256=:${zero}:`,
      ),
    ).toBe(hex0);
    expect(parseContentDigest(`sha-256=:${zero}:;p=1`)).toBe(hex0);
  });

  it("is absent (null), never a throw, on anything else", () => {
    for (const v of [
      undefined,
      null,
      "",
      "sha-512=:AAAA:",
      `sha-256=:${b64(new Array(31).fill(0))}:`,
      "sha-256=AAAA",
      "sha-256=:not base64!:",
      "garbage",
      `sha-256=:${zero}:,`,
      "x".repeat(5000),
    ])
      expect(parseContentDigest(v as string | null | undefined)).toBeNull();
  });
});
