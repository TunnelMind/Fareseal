// Spec 187 F6 (Pages): paid receipts signed with FARESEAL_RECEIPT_KEY, a key
// of its own; never with the site key (constitution III.10). The spec's
// pinned TEST-ONLY receipt key; the fake arbiter; no network.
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
import {
  SPEC187_KEY,
  SPEC187_TRUSTED,
} from "../../core/test/fixtures/spec187-key.js";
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

/** Seeds as bytes (written base64url) or as the exact env text. */
async function run(
  receiptSeed: Uint8Array | string,
  siteSeed: Uint8Array | string,
  paid = true,
) {
  const text = (x: Uint8Array | string) =>
    typeof x === "string" ? x : toBase64Url(x);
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
      headers: { ...agent(), ...(paid ? { "x-payment": pay() } : {}) },
    }),
    env: {
      FARESEAL_SETTLE_TOKEN: arb.token,
      FARESEAL_RECEIPT_KEY: text(receiptSeed),
      FARESEAL_SITE_KEY: text(siteSeed),
    },
    next: async () => new Response("paid content"),
    waitUntil: (p) => waits.push(p),
  });
  await Promise.all(waits);
  return { r, stored, counters };
}

describe("spec 187 F6 Pages paid receipts", () => {
  it("signs with FARESEAL_RECEIPT_KEY and verifies against that key only", async () => {
    // The spec's pinned TEST-ONLY key (Opus L2 on #26).
    const receipt = SPEC187_KEY.secret;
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
    expect(verifyPaidStatement(st, SPEC187_TRUSTED).ok).toBe(true);
    expect(verifyPaidStatement(st, await pinned(site))).toEqual({
      ok: false,
      code: "signature",
    });
  });

  it("Fable L1 on #26: one seed written two ways (base64url vs padded standard base64) is still the site key", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const seed = new Uint8Array(32).fill(0xfb); // +/ in standard base64
    const std = Buffer.from(seed).toString("base64");
    expect(std).not.toBe(toBase64Url(seed));
    const { r, stored, counters } = await run(toBase64Url(seed), std);
    expect(r.status).toBe(200);
    expect(stored).toHaveLength(0);
    expect(counters.written).toBe(0);
    err.mockRestore();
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

  it("M1 on #26 (the Opus probe P4): a settle that timed out and landed later gets its paid receipt in the isolate that resolves it", async () => {
    const arb = new FakeArbiter();
    /** One Pages isolate over the shared fake arbiter. */
    const isolate = () => {
      const stored: PaidReceiptStoreRecord[] = [];
      const counters = newPaidReceiptCounters();
      const mw = createPagesMiddleware({
        config: toml(),
        arbiter: {
          url: "https://data.example/v1/fareseal/arbiter",
          requestSignal: "fires-on-disconnect",
        },
        fetch: (url, init) => arb.fetch(url, init),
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
      const send = async (x: string) => {
        const waits: Promise<unknown>[] = [];
        const r = await mw({
          request: new Request("https://site.example/article", {
            headers: { ...agent(), "x-payment": x },
          }),
          env: {
            FARESEAL_SETTLE_TOKEN: arb.token,
            FARESEAL_RECEIPT_KEY: toBase64Url(SPEC187_KEY.secret),
          },
          next: async () => new Response("paid content"),
          waitUntil: (p) => waits.push(p),
        });
        await Promise.all(waits);
        return r;
      };
      return { stored, counters, send };
    };
    const a = isolate();
    const p = pay();
    arb.queue("settle", () => {
      const v = arb.ops("verify")[0]?.body;
      arb.seed(p, {
        state: "unknown",
        binding: String(v?.request_binding),
        lands: true,
      });
      return { status: "ok", data: { answer: "unknown" } };
    });
    expect((await a.send(p)).status).toBe(402);
    const b = isolate();
    const r = await b.send(p);
    expect(r.status).toBe(200);
    expect(b.counters.written).toBe(1);
    const st = b.stored[0]?.statement as Uint8Array;
    expect(verifyPaidStatement(st, SPEC187_TRUSTED).ok).toBe(true);
    expect(a.counters.written).toBe(0);
  });

  it("Fable M1 r2 on #26: a malformed FARESEAL_RECEIPT_KEY turns receipts off and never touches serving", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const site = generateSecretKey();
    for (const bad of [
      "!!!not base64!!!",
      toBase64Url(new Uint8Array(31).fill(2)),
      toBase64Url(new Uint8Array(64).fill(2)),
    ]) {
      err.mockClear();
      // An unpaid agent on a paid route still gets the 402 offer.
      const unpaid = await run(bad, site, false);
      expect(unpaid.r.status).toBe(402);
      expect(await unpaid.r.text()).not.toContain("paid content");
      // A paid one is served, with no receipt written.
      const paid = await run(bad, site);
      expect(paid.r.status).toBe(200);
      expect(await paid.r.text()).toBe("paid content");
      expect(paid.stored).toHaveLength(0);
      expect(paid.counters.written).toBe(0);
      expect(
        err.mock.calls.filter((c) =>
          String(c[0]).includes("FARESEAL_RECEIPT_KEY is not"),
        ).length,
      ).toBeGreaterThan(0);
      expect(
        err.mock.calls.some((c) => String(c[0]).includes("failed open")),
      ).toBe(false);
    }
    err.mockRestore();
  });
});
