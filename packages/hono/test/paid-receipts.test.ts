// Spec 187 F6 (hono): the optional receipt hooks. Off by default; with them
// on, one receipt per settled payment, verifying with the spec's reference
// verifier against a TEST-ONLY receipt key generated per run; a store or log
// failure never touches the response or the settle.
import { buildOffer, verifyProof } from "@tunnelmindai/fareseal-adapter-x402";
import {
  canonicalize,
  FARESEAL_CTY,
  generateSecretKey,
  publicKeyOf,
  toBase64Url,
} from "@tunnelmindai/fareseal-core";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  makeAuth,
  PAY_TO,
  PAYER,
  payment,
  signAuth,
} from "../../adapter-x402/test/fixtures/payment.js";
import {
  dirWith,
  makeAgent,
  NOW,
  signedRequest,
} from "../../core/test/fixtures/wba.js";
import {
  commitment,
  LABELS,
  verifyPaidStatement,
} from "../../core/test/vendor/spec187-verify.mjs";
import {
  fareseal,
  newPaidReceiptCounters,
  type PaidReceiptHooks,
  type PaidReceiptStoreRecord,
} from "../src/index.js";
import { FakeArbiter, TX_A } from "./fixtures/arbiter.js";

const CFG = `
mode = "toll"
[toll]
price_usd = "0.001"
[toll.x402]
network = "base-sepolia"
pay_to = "${PAY_TO}"
`;
const KID = "tm-fareseal-receipt-TEST-ONLY";
const ISS = "https://fareseal.test/TEST-ONLY";
const enc = new TextEncoder();
const DIGEST_B64 = Buffer.alloc(32, 7).toString("base64");

let n = 0;
const pay = () => {
  n += 1;
  const auth = makeAuth({
    nonce: `0x${(0x1000 + n).toString(16).padStart(64, "0")}`,
  });
  return payment(auth, signAuth(auth));
};

async function setup(
  over: Partial<PaidReceiptHooks> = {},
  origin: () => Response = () =>
    new Response("paid content", {
      headers: { "content-digest": `sha-256=:${DIGEST_B64}:` },
    }),
  hooksOn = true,
) {
  const bot = await makeAgent();
  const secret = generateSecretKey();
  const trusted = [
    {
      kid: KID,
      iss: ISS,
      cty: FARESEAL_CTY,
      alg: "ed25519",
      public_key: toBase64Url(await publicKeyOf(secret)),
    },
  ];
  const arb = new FakeArbiter();
  const stored: { id: string; rec: PaidReceiptStoreRecord }[] = [];
  const posts: Uint8Array[] = [];
  const counters = newPaidReceiptCounters();
  const hooks: PaidReceiptHooks = {
    key: { secret, kid: KID, iss: ISS },
    policy: { id: "fareseal-paid-test", version: 1 },
    routePolicyId: () => "reports",
    store: (id, rec) => {
      stored.push({ id, rec });
    },
    log: {
      url: "https://log.test/v2/statements",
      fetch: async (_u, init) => {
        posts.push(init.body as Uint8Array);
        return new Response(null, { status: 201 });
      },
      backoffMs: [0, 0, 0],
    },
    counters,
    ...over,
  };
  const waits: Promise<unknown>[] = [];
  const app = new Hono();
  app.use(
    fareseal({
      config: CFG,
      fetchDirectory: dirWith(bot.jwk),
      nowS: () => NOW,
      x402: { buildOffer, verifyProof, settles: true },
      arbiter: {
        client: arb.client,
        verifyLocal: verifyProof,
        requestSignal: "fires-on-disconnect",
      },
      ...(hooksOn ? { paidReceipts: hooks } : {}),
    }),
  );
  app.all("*", origin);
  const wba = await signedRequest(bot, { expires: NOW + 300 });
  const send = async (
    xPayment: string,
    init: { method?: string; signal?: AbortSignal } = {},
  ) => {
    const r = await app.request(
      "http://example.com/reports/today?x=1",
      {
        method: init.method ?? "GET",
        headers: {
          "user-agent": "curl/8.7.1",
          accept: "*/*",
          signature: wba.signature,
          "signature-input": wba.signatureInput,
          "signature-agent": wba.signatureAgent,
          "x-payment": xPayment,
        },
        ...(init.signal ? { signal: init.signal } : {}),
      },
      { WAIT_UNTIL: (p: Promise<unknown>) => waits.push(p) },
    );
    await Promise.all(waits);
    return r;
  };
  return { bot, arb, stored, posts, counters, trusted, send };
}

describe("spec 187 F6 paid receipts (hono)", () => {
  it("off by default: no receipt work runs", async () => {
    const s = await setup({}, undefined, false);
    expect((await s.send(pay())).status).toBe(200);
    expect(s.stored).toHaveLength(0);
    expect(s.posts).toHaveLength(0);
    expect(s.counters.written).toBe(0);
  });

  it("one receipt per settled GET: verifies, opens with the stored values, names the settle's tx", async () => {
    const s = await setup();
    expect((await s.send(pay())).status).toBe(200);
    expect(s.counters).toMatchObject({ written: 1, stored: 1, logged: 1 });
    expect(s.stored).toHaveLength(1);
    const { id, rec } = s.stored[0] as {
      id: string;
      rec: PaidReceiptStoreRecord;
    };
    expect(s.posts[0]).toEqual(rec.statement);
    const v = verifyPaidStatement(rec.statement, s.trusted);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.payload.receipt_id).toBe(id);
    expect(v.payload.identity).toMatchObject({
      state: "verified",
      key: s.bot.jwk.x,
      key_id: s.bot.keyid,
      directory: "https://signature-agent.test",
      components: ["@authority", "signature-agent"],
      nonce: false,
    });
    expect(rec.transaction).toBe(TX_A);
    expect(rec.payer).toBe(PAYER.toLowerCase());
    expect(rec.digest).toBe(`sha256:${"07".repeat(32)}`);
    expect(v.payload.payment.settlement_commitment).toBe(
      commitment(LABELS.settlement, rec.salts.settlement, enc.encode(TX_A)),
    );
    expect(v.payload.payment.payer_commitment).toBe(
      commitment(LABELS.payer, rec.salts.payer, enc.encode(rec.payer)),
    );
    expect(v.payload.request_commitment).toBe(
      commitment(
        LABELS.request,
        rec.salts.request,
        enc.encode(
          canonicalize({
            authority: "example.com",
            method: "GET",
            path: "/reports/today?x=1",
          }),
        ),
      ),
    );
    expect(v.payload.response).toEqual({
      status: 200,
      commitment: commitment(
        LABELS.response,
        rec.salts.response as Uint8Array,
        enc.encode(rec.digest as string),
      ),
    });
  });

  it("a response without a usable Content-Digest gives response: {status}", async () => {
    const s = await setup(
      {},
      () =>
        new Response("x", { headers: { "content-digest": "sha-256=:bad:" } }),
    );
    expect((await s.send(pay())).status).toBe(200);
    const v = verifyPaidStatement(
      s.stored[0]?.rec.statement as Uint8Array,
      s.trusted,
    );
    expect(v.ok && v.payload.response).toEqual({ status: 200 });
  });

  it("no receipt for a non-2xx or a failed settle", async () => {
    const s404 = await setup({}, () => new Response("gone", { status: 404 }));
    expect((await s404.send(pay())).status).toBe(404);
    const sFail = await setup();
    sFail.arb.queue("settle", { status: "error" });
    expect((await sFail.send(pay())).status).toBe(402);
    for (const s of [s404, sFail]) {
      expect(s.stored).toHaveLength(0);
      expect(s.counters.written).toBe(0);
    }
  });

  it("an abort after the settle still writes the receipt (the money moved)", async () => {
    const ac = new AbortController();
    const s = await setup({}, () => {
      ac.abort();
      return new Response("paid content");
    });
    await s.send(pay(), { signal: ac.signal }).catch(() => {});
    expect(s.counters.written).toBe(1);
  });

  it("a store or log that throws leaves the response and the settle untouched", async () => {
    const s = await setup({
      store: () => {
        throw new Error("store down");
      },
      log: {
        url: "https://log.test",
        fetch: () => Promise.reject(new Error("log down")),
        backoffMs: [0, 0, 0],
      },
    });
    const r = await s.send(pay());
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("paid content");
    expect(s.arb.ops("settle")).toHaveLength(1);
    expect(s.counters).toMatchObject({
      written: 1,
      storeFailed: 1,
      unsealed: 1,
    });
  });

  it("a 500 from the log is retried 3 times and counted unsealed; a duplicate counts as logged", async () => {
    let calls = 0;
    const s = await setup({
      log: {
        url: "https://log.test",
        fetch: async () => {
          calls += 1;
          return new Response("oops", { status: 500 });
        },
        backoffMs: [0, 0, 0],
      },
    });
    await s.send(pay());
    expect(calls).toBe(4);
    expect(s.counters.unsealed).toBe(1);

    const d = await setup({
      log: {
        url: "https://log.test",
        fetch: async () =>
          new Response(JSON.stringify({ error: { code: "duplicate" } }), {
            status: 409,
          }),
        backoffMs: [0, 0, 0],
      },
    });
    await d.send(pay());
    expect(d.counters).toMatchObject({ duplicate: 1, unsealed: 0 });
  });

  it("a non-GET settled before its handler gets one receipt for its 2xx", async () => {
    const s = await setup();
    expect((await s.send(pay(), { method: "POST" })).status).toBe(200);
    expect(s.counters.written).toBe(1);
    const v = verifyPaidStatement(
      s.stored[0]?.rec.statement as Uint8Array,
      s.trusted,
    );
    expect(v.ok).toBe(true);
  });

  it("a route id that is not a policy id is skipped and counted, never the raw path", async () => {
    const s = await setup({ routePolicyId: (p) => p });
    expect((await s.send(pay())).status).toBe(200);
    expect(s.counters).toMatchObject({ written: 0, skipped: 1 });
  });
});
