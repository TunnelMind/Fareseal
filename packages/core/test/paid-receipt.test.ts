// Spec 187 F6: every statement core builds verifies with the spec's reference
// verifier (test/vendor/spec187-verify.mjs, byte-identical to
// tunnelmind-spec ccf6f153 contracts/verify.mjs), and every commitment opens
// with the salts handed back. Signed with the spec's pinned TEST-ONLY key.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildPaidReceipt,
  canonicalize,
  FARESEAL_CTY,
  generateSecretKey,
  type PaidIdentity,
  type PaidReceiptInput,
  publicKeyOf,
  toBase64Url,
} from "../src/index.js";
import { SPEC187_KEY } from "./fixtures/spec187-key.js";
import {
  commitment,
  LABELS,
  verifyPaidStatement,
} from "./vendor/spec187-verify.mjs";

const enc = new TextEncoder();
const KID = "tm-fareseal-receipt-TEST-ONLY";
const ISS = "https://fareseal.test/TEST-ONLY";

/** The spec's pinned TEST-ONLY key (Opus L2 on #26); `false`: a fresh one. */
async function testKey(pinned = true) {
  const secret = pinned ? SPEC187_KEY.secret : generateSecretKey();
  const pub = toBase64Url(await publicKeyOf(secret));
  return {
    key: { secret, kid: KID, iss: ISS },
    trusted: [
      {
        kid: KID,
        iss: ISS,
        cty: FARESEAL_CTY,
        alg: "ed25519",
        public_key: pub,
      },
    ],
  };
}

const PAYER = `0x${"1a".repeat(20)}`;
const TX = `0x${"2b".repeat(32)}`;
const DIGEST = `sha256:${"3c".repeat(32)}`;

function input(over: Partial<PaidReceiptInput> = {}): PaidReceiptInput {
  return {
    issuedAtMs: 1_800_000_000_000,
    policyId: "fareseal-paid-test",
    policyVersion: 1,
    configHash: `sha256:${"44".repeat(32)}`,
    routePolicyId: "reports",
    identity: { state: "none" },
    amountAtomic: "1000",
    network: "eip155:84532",
    offerRef: `sha256:${"55".repeat(32)}`,
    x402Version: 1,
    payer: PAYER,
    transaction: TX,
    request: {
      authority: "paid.fareseal.test",
      method: "GET",
      path: "/reports/today",
    },
    status: 200,
    digest: DIGEST,
    ...over,
  };
}

describe("spec 187 F6: paid receipts verify with the reference verifier", () => {
  it("the vendored verifier is the spec's file, byte for byte", () => {
    const raw = readFileSync(
      new URL("./vendor/spec187-verify.mjs", import.meta.url),
    );
    expect(createHash("sha256").update(raw).digest("hex")).toBe(
      "9daef968e8613fc2ce5b61b7b1b38462a1a01307453b4ee141d084f60c4555fb",
    );
  });

  const agentKey = generateSecretKey();
  const identities: [string, () => Promise<PaidIdentity>][] = [
    ["none", async () => ({ state: "none" })],
    ["unverifiable", async () => ({ state: "unverifiable", reason: "stale" })],
    [
      "verified",
      async () => {
        const x = toBase64Url(await publicKeyOf(agentKey));
        const thumb = createHash("sha256")
          .update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)
          .digest("base64url");
        return {
          state: "verified",
          key: x,
          key_id: thumb,
          directory: "https://agent.example",
          alg: "ed25519",
          components: ["@authority", "signature-agent"],
          created: 1_800_000_000,
          expires: 1_800_000_060,
          nonce: false,
        };
      },
    ],
  ];

  for (const [name, id] of identities)
    for (const digest of [DIGEST, null])
      for (const x402Version of [1, 2] as const)
        it(`${name}, digest ${digest ? "present" : "absent"}, x402 v${x402Version}`, async () => {
          const { key, trusted } = await testKey();
          const r = await buildPaidReceipt(
            input({ identity: await id(), digest, x402Version }),
            key,
          );
          const v = verifyPaidStatement(r.statement, trusted);
          expect(v).toMatchObject({ ok: true, kid: KID, iss: ISS });
          if (!v.ok) return;
          expect(r.receiptId).toMatch(/^fpr-[0-9a-f]{32}$/);
          expect(v.payload.receipt_id).toBe(r.receiptId);
          // Every commitment opens with the salt handed back, and nothing in
          // the payload names the payer, the tx or the request in clear.
          expect(v.payload.payment.payer_commitment).toBe(
            commitment(LABELS.payer, r.salts.payer, enc.encode(PAYER)),
          );
          expect(v.payload.payment.settlement_commitment).toBe(
            commitment(LABELS.settlement, r.salts.settlement, enc.encode(TX)),
          );
          expect(v.payload.request_commitment).toBe(
            commitment(
              LABELS.request,
              r.salts.request,
              enc.encode(
                canonicalize({
                  authority: "paid.fareseal.test",
                  method: "GET",
                  path: "/reports/today",
                }),
              ),
            ),
          );
          if (digest && r.salts.response)
            expect(v.payload.response.commitment).toBe(
              commitment(LABELS.response, r.salts.response, enc.encode(digest)),
            );
          else expect(v.payload.response).toEqual({ status: 200 });
          expect(r.payload).not.toContain(PAYER.slice(2));
          expect(r.payload).not.toContain(TX.slice(2));
          expect(r.payload).not.toContain("/reports/today");
        });

  it("fresh salts and receipt ids every time", async () => {
    const { key } = await testKey();
    const a = await buildPaidReceipt(input(), key);
    const b = await buildPaidReceipt(input(), key);
    expect(a.receiptId).not.toBe(b.receiptId);
    expect(toBase64Url(a.salts.payer)).not.toBe(toBase64Url(b.salts.payer));
    expect(toBase64Url(a.salts.request)).not.toBe(toBase64Url(a.salts.payer));
  });

  it("refuses to write a non-2xx, a bad payer or a bad tx", async () => {
    const { key } = await testKey();
    await expect(
      buildPaidReceipt(input({ status: 404 }), key),
    ).rejects.toThrow();
    await expect(
      buildPaidReceipt(input({ payer: "0xABC" }), key),
    ).rejects.toThrow();
    await expect(
      buildPaidReceipt(input({ transaction: "0x12" }), key),
    ).rejects.toThrow();
  });

  it("a statement signed by another key is refused by the pinned set", async () => {
    const { key } = await testKey();
    const other = await testKey(false);
    const r = await buildPaidReceipt(input(), key);
    expect(verifyPaidStatement(r.statement, other.trusted)).toEqual({
      ok: false,
      code: "signature",
    });
  });
});
