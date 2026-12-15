// The spec's pinned TEST-ONLY receipt key (tunnelmind-spec ccf6f153,
// specs/187-fareseal-paid-receipt-1/contracts/fixtures.mjs): an Ed25519 seed
// derived from a PUBLIC label, so anyone can recompute it. Never a real key.
// spec187-vectors.test.ts checks its public half against the vendored
// vectors' trusted_keys.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const SPEC187_PREFIX = "tunnelmind spec 187 TEST-ONLY ";
/** sha256(PREFIX + label): the fixtures' one derivation. */
export const testBytes = (label: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(
    createHash("sha256")
      .update(SPEC187_PREFIX + label)
      .digest(),
  );

export const SPEC187_KEY = Object.freeze({
  secret: testBytes("fareseal issuer key"),
  kid: "tm-fareseal-receipt-TEST-ONLY",
  iss: "https://fareseal.test/TEST-ONLY",
});

interface Vectors {
  trusted_keys: {
    kid: string;
    iss: string;
    cty: string;
    alg: string;
    public_key: string;
  }[];
  cases: {
    name: string;
    expect: string;
    statement_hex: string;
    payload?: Record<string, unknown>;
  }[];
}

const vendor = (f: string): Vectors =>
  JSON.parse(
    readFileSync(new URL(`../vendor/${f}`, import.meta.url), "utf8"),
  ) as Vectors;

export const SPEC187_VALID = vendor("spec187-valid.json");
export const SPEC187_INVALID = vendor("spec187-invalid.json");
/** The vectors' trusted keys: the one TEST-ONLY issuer key. */
export const SPEC187_TRUSTED = SPEC187_VALID.trusted_keys;
