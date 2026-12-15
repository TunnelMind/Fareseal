// Spec 187 F1 (hono): PASS_PAID and the paid stats come only after a settled
// answer, never at decide(); and E3's agent thumbprint is the verified WBA
// key's RFC 7638 thumbprint. Testnet payments and the in-memory fake arbiter
// only. The dual-adapter acceptance suite is cloudflare/test/paid-flow.test.ts.
import { buildOffer, verifyProof } from "@tunnelmindai/fareseal-adapter-x402";
import {
  decide,
  generateSecretKey,
  parseConfig,
  publicKeyOf,
  type Receipt,
  ReceiptReporter,
} from "@tunnelmindai/fareseal-core";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  makeAuth,
  PAY_TO,
  payment,
  signAuth,
} from "../../adapter-x402/test/fixtures/payment.js";
import {
  dirWith,
  makeAgent,
  NOW,
  signedRequest,
} from "../../core/test/fixtures/wba.js";
import { fareseal } from "../src/index.js";
import { FakeArbiter } from "./fixtures/arbiter.js";

const CFG = `
mode = "toll"
report = true
report_url = "https://log.test/ingest"
report_token = "sekrit"
[toll]
price_usd = "0.001"
[toll.x402]
network = "base-sepolia"
pay_to = "${PAY_TO}"
`;

let n = 0;
const pay = () => {
  n += 1;
  const auth = makeAuth({ nonce: `0x${n.toString(16).padStart(64, "0")}` });
  return payment(auth, signAuth(auth));
};

async function setup() {
  const bot = await makeAgent();
  const secret = generateSecretKey();
  const batches: Receipt[][] = [];
  const reporter = new ReceiptReporter({
    url: "https://log.test/ingest",
    autoFlush: false,
    fetchFn: (async (_u: RequestInfo | URL, init?: RequestInit) => {
      batches.push(
        (JSON.parse(init?.body as string) as { receipts: Receipt[] }).receipts,
      );
      return new Response("", { status: 200 });
    }) as typeof fetch,
  });
  const arb = new FakeArbiter();
  const app = new Hono();
  app.use(
    fareseal({
      config: CFG,
      siteKeys: { secret, pub: await publicKeyOf(secret) },
      reporter,
      fetchDirectory: dirWith(bot.jwk),
      nowS: () => NOW,
      x402: { buildOffer, verifyProof, settles: true },
      arbiter: { client: arb.client, verifyLocal: verifyProof },
    }),
  );
  app.all("*", () => new Response("paid content"));
  const wba = await signedRequest(bot, { expires: NOW + 300 });
  const send = (xPayment: string) =>
    app.request("http://example.com/article", {
      headers: {
        "user-agent": "curl/8.7.1",
        accept: "*/*",
        signature: wba.signature,
        "signature-input": wba.signatureInput,
        "signature-agent": wba.signatureAgent,
        "x-payment": xPayment,
      },
    });
  const paidReceipts = async () => {
    await new Promise((r) => setTimeout(r, 20));
    await reporter.flush();
    return batches.flat().filter((r) => r.type === "PASS_PAID");
  };
  return { bot, arb, send, paidReceipts };
}

describe("spec 187 F1: PASS_PAID only after a settled answer", () => {
  it("a settle that cannot be read emits no PASS_PAID; a settled one emits exactly one", async () => {
    const { bot, arb, send, paidReceipts } = await setup();
    arb.queue("settle", { status: "error" });
    const r1 = await send(pay());
    expect(r1.status).toBe(402);
    expect(await paidReceipts()).toHaveLength(0);

    const r2 = await send(pay());
    expect(r2.status).toBe(200);
    const paid = await paidReceipts();
    expect(paid).toHaveLength(1);
    expect(paid[0]?.agent_key).toBe(bot.jwk.x);
  });

  it("a non-2xx answer emits no PASS_PAID", async () => {
    const { arb, paidReceipts } = await setup();
    const app = new Hono();
    app.use(
      fareseal({
        config: CFG,
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: { client: arb.client, verifyLocal: verifyProof },
        nowS: () => NOW,
      }),
    );
    app.all("*", () => new Response("gone", { status: 404 }));
    const r = await app.request("http://example.com/article", {
      headers: {
        "user-agent": "curl/8.7.1",
        accept: "*/*",
        "x-payment": pay(),
      },
    });
    expect(r.status).toBe(404);
    expect(await paidReceipts()).toHaveLength(0);
    expect(arb.ops("settle")).toHaveLength(0);
  });
});

describe("spec 187 E3: the agent thumbprint", () => {
  it("is the verified key's RFC 7638 thumbprint on every arbiter call", async () => {
    const { bot, arb, send } = await setup();
    expect((await send(pay())).status).toBe(200);
    for (const c of arb.calls) expect(c.body.agent_thumbprint).toBe(bot.keyid);
  });
});

describe("spec 187 core: a deferred pass records nothing paid at decide()", () => {
  it("decide() returns pass deferred and does not call recordPaid", async () => {
    const cfg = parseConfig(CFG);
    let recorded = 0;
    const ledger = {
      recordPaid: () => {
        recorded += 1;
      },
    };
    const d = await decide(
      {
        path: "/article",
        authority: "example.com",
        method: "GET",
        userAgent: "curl/8.7.1",
        accept: "*/*",
        hasCookies: false,
        payment: "p",
      },
      cfg,
      {
        fetchDirectory: dirWith(),
        nowS: NOW,
        // biome-ignore lint/suspicious/noExplicitAny: a ledger stub with the one method decide() calls here
        ledger: ledger as any,
        verifyPayment: async () => ({ ok: true, payer: "0x1", deferred: true }),
      },
    );
    expect(d).toMatchObject({ action: "pass", reason: "paid", deferred: true });
    expect(recorded).toBe(0);
  });
});

describe("spec 187 E5: retry with a fresh Web Bot Auth signature", () => {
  it("the old Signature resent on a retry of a K-bound row is a 409 (settle-unconfirmed); a fresh one from K is served once", async () => {
    const bot = await makeAgent();
    const arb = new FakeArbiter();
    let now = NOW;
    let abort: AbortController | null = null;
    const app = new Hono();
    app.use(
      fareseal({
        config: CFG,
        fetchDirectory: dirWith(bot.jwk),
        nowS: () => now,
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: { client: arb.client, verifyLocal: verifyProof },
      }),
    );
    let runs = 0;
    app.all("*", () => {
      runs += 1;
      abort?.abort();
      return new Response("paid content");
    });
    const send = async (
      wba: Awaited<ReturnType<typeof signedRequest>>,
      xPayment: string,
      signal?: AbortSignal,
    ) =>
      app.request("http://example.com/article", {
        headers: {
          "user-agent": "curl/8.7.1",
          accept: "*/*",
          signature: wba.signature,
          "signature-input": wba.signatureInput,
          "signature-agent": wba.signatureAgent,
          "x-payment": xPayment,
        },
        ...(signal ? { signal } : {}),
      });
    const p = pay();
    const first = await signedRequest(bot, { expires: NOW + 60 });
    abort = new AbortController();
    await send(first, p, abort.signal).catch(() => {});
    abort = null;
    // Settled, bound to K, never served (the client left).
    expect(arb.ops("settle")).toHaveLength(1);
    const row = [...arb.rows.values()][0];
    expect(row?.thumb).toBe(bot.keyid);
    expect(row?.served).toBe(false);

    now = NOW + 200; // the old signature is now stale: read as anonymous
    const stale = await send(first, p);
    expect(stale.status).toBe(402);
    expect(((await stale.json()) as { error: string }).error).toMatch(
      /do not sign a new payment/,
    );
    const fresh = await signedRequest(bot, {
      created: now,
      expires: now + 60,
    });
    const ok = await send(fresh, p);
    expect(ok.status).toBe(200);
    expect(runs).toBe(2);
  });
});
