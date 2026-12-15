// Spec 187 F6 (Opus L2 on #26): Fareseal's builder against the spec's own
// conformance vectors, vendored byte for byte and hash-pinned:
//   - valid.json and invalid.json, from tunnelmind-spec ccf6f153
//     contracts/vectors, verify (or refuse with exactly `expect`) under the
//     vendored reference verifier;
//   - every valid case Fareseal can write (state settled) is rebuilt by
//     buildPaidReceipt from the fixtures' TEST-ONLY inputs, signed with the
//     pinned TEST-ONLY key, and must equal the spec's statement byte for byte.
// The one valid case Fareseal never writes (payment.state "authorized") is
// checked to be out of the writer's reach.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canonicalize,
  type PaidIdentity,
  publicKeyOf,
  toBase64Url,
} from "../src/index.js";
import { signPaidReceipt } from "../src/paid-receipt.js";
import {
  SPEC187_INVALID,
  SPEC187_KEY,
  SPEC187_TRUSTED,
  SPEC187_VALID,
  testBytes,
} from "./fixtures/spec187-key.js";
import { verifyPaidStatement } from "./vendor/spec187-verify.mjs";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const sha = (b: Uint8Array | string) =>
  createHash("sha256").update(b).digest("hex");

describe("spec 187 conformance vectors (vendored, hash-pinned)", () => {
  it("valid.json and invalid.json are byte-identical to tunnelmind-spec ccf6f153", () => {
    const pin = (f: string) =>
      sha(readFileSync(new URL(`./vendor/${f}`, import.meta.url)));
    expect(pin("spec187-valid.json")).toBe(
      "c98954a44a4b0c2117c7870857fe87a1985a69d719c5846dbf8d98aa7fbb9400",
    );
    expect(pin("spec187-invalid.json")).toBe(
      "21cb987bc095b449eb901c7a87bd23ccd3f0dcc50018e519862ad0007967e50e",
    );
  });

  it("the pinned TEST-ONLY key's public half is the vectors' trusted key", async () => {
    expect(SPEC187_TRUSTED).toHaveLength(1);
    expect(SPEC187_TRUSTED[0]?.kid).toBe(SPEC187_KEY.kid);
    expect(SPEC187_TRUSTED[0]?.iss).toBe(SPEC187_KEY.iss);
    expect(SPEC187_TRUSTED[0]?.public_key).toBe(
      toBase64Url(await publicKeyOf(SPEC187_KEY.secret)),
    );
  });

  it("every valid case verifies; every invalid case is refused with exactly its code", () => {
    for (const c of SPEC187_VALID.cases)
      expect(
        verifyPaidStatement(
          Buffer.from(c.statement_hex, "hex"),
          SPEC187_TRUSTED,
        ),
        c.name,
      ).toMatchObject({ ok: true });
    expect(SPEC187_INVALID.cases.length).toBeGreaterThan(30);
    for (const c of SPEC187_INVALID.cases)
      expect(
        verifyPaidStatement(
          Buffer.from(c.statement_hex, "hex"),
          SPEC187_TRUSTED,
        ),
        c.name,
      ).toEqual({ ok: false, code: c.expect });
  });

  it("Fareseal's signer rebuilds every settled valid case byte for byte", async () => {
    let rebuilt = 0;
    for (const c of SPEC187_VALID.cases) {
      const p = c.payload as {
        receipt_id: string;
        issued_at_ms: number;
        policy_id: string;
        policy_version: number;
        config_hash: string;
        route_policy_id: string;
        identity: PaidIdentity;
        quote: { amount_atomic: string; network: string; offer_ref: string };
        payment: { state: string; x402_version: 1 | 2; amount_atomic: string };
        response: { status: number; commitment?: string };
      };
      if (p.payment.state !== "settled") continue;
      const n = c.name;
      // The fixtures' TEST-ONLY disclosure (contracts/fixtures.mjs).
      const digest =
        p.response.commitment !== undefined
          ? `sha256:${sha('{"report":"TEST-ONLY body","n":1}\n')}`
          : null;
      const r = await signPaidReceipt(
        {
          issuedAtMs: p.issued_at_ms,
          policyId: p.policy_id,
          policyVersion: p.policy_version,
          configHash: p.config_hash,
          routePolicyId: p.route_policy_id,
          identity: p.identity,
          amountAtomic: p.quote.amount_atomic,
          network: p.quote.network,
          offerRef: p.quote.offer_ref,
          x402Version: p.payment.x402_version,
          payer: `0x${hex(testBytes(`${n} payer`).subarray(0, 20))}`,
          transaction: `0x${hex(testBytes(`${n} tx`))}`,
          request: {
            authority: "paid.fareseal.test",
            method: "GET",
            path: "/reports/today",
          },
          status: p.response.status,
          digest,
        },
        SPEC187_KEY,
        {
          request: testBytes(`${n} salt request`),
          payer: testBytes(`${n} salt payer`),
          settlement: testBytes(`${n} salt settlement`),
          ...(digest !== null
            ? { response: testBytes(`${n} salt response`) }
            : {}),
        },
        p.receipt_id,
      );
      expect(canonicalize(JSON.parse(r.payload)), n).toBe(canonicalize(p));
      expect(hex(r.statement), n).toBe(c.statement_hex);
      rebuilt += 1;
    }
    expect(rebuilt).toBe(6);
  });

  it("the one unsettled valid case (state authorized) is out of the writer's reach", () => {
    const unsettled = SPEC187_VALID.cases.filter(
      (c) =>
        (c.payload as { payment: { state: string } }).payment.state !==
        "settled",
    );
    expect(unsettled.map((c) => c.name)).toEqual(["verified-unsettled"]);
    // buildPaidReceipt has no state input: every statement it signs says
    // settled (F6: the writer never emits `authorized`; paid-receipt.test.ts).
  });

  it("Fable low on #26: the fixed-salt signer is not on the package's surface", async () => {
    const pkg = await import("../src/index.js");
    expect("signPaidReceipt" in pkg).toBe(false);
    expect(pkg.buildPaidReceipt.length).toBe(2);
  });
});
