// Spec 187 F6 (Pages): paid receipts signed with FARESEAL_RECEIPT_KEY, a key
// of its own; never with the site key (constitution III.10). TEST-ONLY keys,
// generated per run; the fake arbiter; no network.
import {
  FARESEAL_CTY,
  generateSecretKey,
  publicKeyOf,
  toBase64Url,
} from "@tunnelmindai/fareseal-core";
import {
  newPaidReceiptCounters,
  type PaidReceiptStoreRecord,
} from "@tunnelmindai/fareseal-hono";
import { describe, expect, it, vi } from "vitest";
import {
  makeAuth,
  payment,
  signAuth,
} from "../../adapter-x402/test/fixtures/payment.js";
import { verifyPaidStatement } from "../../core/test/vendor/spec187-verify.mjs";
import { FakeArbiter } from "../../hono/test/fixtures/arbiter.js";
import { createPagesMiddleware } from "../src/index.js";
import { agent, toml } from "./helpers.js";

const KID = "tm-fareseal-receipt-TEST-ONLY";
const ISS = "https://fareseal.test/TEST-ONLY";
let n = 0;
const pay = () => {
  n += 1;
  const auth = makeAuth({
    validBefore: String(Math.floor(Date.now() / 1000) + 300),
    nonce: `0x${(0x2000 + n).toString(16).padStart(64, "0")}`,
  });
  return payment(auth, signAuth(auth));
};

async function run(receiptSeed: Uint8Array, siteSeed: Uint8Array) {
  const arb = new FakeArbiter();
  const stored: PaidReceiptStoreRecord[] = [];
  const counters = newPaidReceiptCounters();
  const mw = createPagesMiddleware({
    config: toml(),
    arbiter: {
      url: "https://data.example/v1/fareseal/arbiter",
      requestSignal: "fires-on-disconnect",
    },
    fetch: (url, init) =>
      url.startsWith("https://data.example")
        ? arb.fetch(url, init)
        : Promise.resolve(new Response(null, { status: 202 })),
    paidReceipts: {
      kid: KID,
      iss: ISS,
      policy: { id: "fareseal-paid-test", version: 1 },
      store: (_id, rec) => {
        stored.push(rec);
      },
      counters,
    },
  });
  const waits: Promise<unknown>[] = [];
  const r = await mw({
    request: new Request("https://site.example/article", {
      headers: { ...agent(), "x-payment": pay() },
    }),
    env: {
      FARESEAL_SETTLE_TOKEN: arb.token,
      FARESEAL_RECEIPT_KEY: toBase64Url(receiptSeed),
      FARESEAL_SITE_KEY: toBase64Url(siteSeed),
    },
    next: async () => new Response("paid content"),
    waitUntil: (p) => waits.push(p),
  });
  await Promise.all(waits);
  return { r, stored, counters };
}

describe("spec 187 F6 Pages paid receipts", () => {
  it("signs with FARESEAL_RECEIPT_KEY and verifies against that key only", async () => {
    const receipt = generateSecretKey();
    const site = generateSecretKey();
    const { r, stored } = await run(receipt, site);
    expect(r.status).toBe(200);
    expect(stored).toHaveLength(1);
    const pinned = async (seed: Uint8Array) => [
      {
        kid: KID,
        iss: ISS,
        cty: FARESEAL_CTY,
        alg: "ed25519",
        public_key: toBase64Url(await publicKeyOf(seed)),
      },
    ];
    const st = stored[0]?.statement as Uint8Array;
    expect(verifyPaidStatement(st, await pinned(receipt)).ok).toBe(true);
    expect(verifyPaidStatement(st, await pinned(site))).toEqual({
      ok: false,
      code: "signature",
    });
  });

  it("a receipt key equal to the site key writes nothing, and serving is unchanged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const same = generateSecretKey();
    const { r, stored, counters } = await run(same, same);
    expect(r.status).toBe(200);
    expect(stored).toHaveLength(0);
    expect(counters.written).toBe(0);
    err.mockRestore();
  });
});
