// Spec 187 F6 (hono): the optional receipt hooks. Off by default; with them
// on, one receipt per settled payment, verifying with the spec's reference
// verifier against the spec's pinned TEST-ONLY receipt key; a store or log
// failure never touches the response or the settle.
import { buildOffer, verifyProof } from "@tunnelmindai/fareseal-adapter-x402";
import {
  canonicalize,
  FARESEAL_CTY,
  publicKeyOf,
  toBase64Url,
} from "@tunnelmindai/fareseal-core";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  makeAuth,
  PAY_TO,
  PAYER,
  payment,
  signAuth,
} from "../../adapter-x402/test/fixtures/payment.js";
import {
  SPEC187_KEY,
  SPEC187_TRUSTED,
} from "../../core/test/fixtures/spec187-key.js";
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
  newPaidFlowCounters,
  newPaidReceiptCounters,
  type PaidFlowCounters,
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
  extra: {
    arb?: FakeArbiter;
    siteSecret?: Uint8Array;
    flowCounters?: PaidFlowCounters;
  } = {},
) {
  const bot = await makeAgent();
  // The spec's pinned TEST-ONLY key (Opus L2 on #26).
  const secret = SPEC187_KEY.secret;
  const trusted = [
    {
      kid: KID,
      iss: ISS,
      cty: FARESEAL_CTY,
      alg: "ed25519",
      public_key: toBase64Url(await publicKeyOf(secret)),
    },
  ];
  const arb = extra.arb ?? new FakeArbiter();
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
      clientIp: () => "198.51.100.9", // required in arbiter mode
      config: CFG,
      fetchDirectory: dirWith(bot.jwk),
      nowS: () => NOW,
      x402: { buildOffer, verifyProof, settles: true },
      arbiter: {
        client: arb.client,
        verifyLocal: verifyProof,
        requestSignal: "fires-on-disconnect",
        ...(extra.flowCounters ? { counters: extra.flowCounters } : {}),
      },
      ...(extra.siteSecret
        ? {
            siteKeys: {
              secret: extra.siteSecret,
              pub: await publicKeyOf(extra.siteSecret),
            },
          }
        : {}),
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
          // "" sends no payment header (an unpaid agent).
          ...(xPayment !== "" ? { "x-payment": xPayment } : {}),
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

  it("M1 on #26 (the Opus probe P4): a settle that timed out and landed later gets its paid receipt in the isolate that resolves it", async () => {
    const arb = new FakeArbiter();
    const a = await setup({}, undefined, true, { arb });
    const p = pay();
    // A's settle moves the money but its answer is lost: unknown. (Each
    // setup() is a new agent key, so the row is seeded unbound to a key, as
    // in the probe; the binding itself is A's.)
    arb.queue("settle", () => {
      const v = arb.ops("verify")[0]?.body;
      arb.seed(p, {
        state: "unknown",
        binding: String(v?.request_binding),
        thumb: null,
        lands: true,
      });
      return { status: "ok", data: { answer: "unknown" } };
    });
    expect((await a.send(p)).status).toBe(402);
    expect(a.counters.written).toBe(0);
    // Isolate B, no memory: verify (unknown), lookup (moves the row and
    // carries receipt_logged), take, handler, served.
    const b = await setup({}, undefined, true, { arb });
    const before = arb.calls.length;
    const r = await b.send(p);
    expect(r.status).toBe(200);
    expect(arb.calls.slice(before).map((c) => c.op)).toEqual([
      "verify",
      "lookup",
      "retry-slot",
      "served",
      "retry-slot",
    ]);
    expect(b.counters.written).toBe(1);
    expect(b.stored).toHaveLength(1);
    const st = b.stored[0]?.rec.statement as Uint8Array;
    expect(verifyPaidStatement(st, SPEC187_TRUSTED).ok).toBe(true);
    // One receipt per payment: a later retry anywhere writes none.
    const c = await setup({}, undefined, true, { arb });
    await c.send(p);
    expect(c.counters.written).toBe(0);
    expect(a.counters.written + b.counters.written).toBe(1);
  });

  it("M1 on #26: the same isolate's own memory of a timed-out settle also writes the receipt when the retry resolves it", async () => {
    const arb = new FakeArbiter();
    const a = await setup({}, undefined, true, { arb });
    const p = pay();
    arb.queue("settle", () => {
      const v = arb.ops("verify")[0]?.body;
      arb.seed(p, {
        state: "unknown",
        binding: String(v?.request_binding),
        thumb: (v?.agent_thumbprint as string | null) ?? null,
        lands: true,
      });
      return { status: "error" };
    });
    expect((await a.send(p)).status).toBe(402);
    const r = await a.send(p);
    expect(r.status).toBe(200);
    expect(a.counters.written).toBe(1);
  });

  it("Opus L1 / Fable L1 on #26: a receipt key equal to the site key writes nothing, and serving is unchanged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await setup({}, undefined, true, {
      siteSecret: SPEC187_KEY.secret,
    });
    const r = await s.send(pay());
    expect(r.status).toBe(200);
    expect(s.counters.written).toBe(0);
    expect(s.stored).toHaveLength(0);
    expect(err.mock.calls.some((c) => String(c[0]).includes("III.10"))).toBe(
      true,
    );
    err.mockRestore();
  });

  it("Fable L4 on #26: a 204 is released as a 204 and its receipt names 204", async () => {
    const s = await setup({}, () => new Response(null, { status: 204 }));
    const r = await s.send(pay());
    expect(r.status).toBe(204);
    expect(s.stored).toHaveLength(1);
    const v = verifyPaidStatement(
      s.stored[0]?.rec.statement as Uint8Array,
      s.trusted,
    );
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.payload.response.status).toBe(204);
  });

  it("Fable L3 on #26: the writer starts at the settle answer, so a withheld 2xx (served lost) still has its receipt", async () => {
    const s = await setup();
    s.arb.queue("served", {
      status: "ok",
      data: { answer: "already-served" },
    });
    const r = await s.send(pay());
    expect(r.status).toBe(402);
    expect(s.counters.written).toBe(1);
  });

  it("Fable M1 r2 on #26 (Hono): a receipt key that is not 32 bytes turns receipts off; serving is unchanged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await setup({
      key: { secret: new Uint8Array(31).fill(3), kid: KID, iss: ISS },
    });
    expect(
      err.mock.calls.some((c) =>
        String(c[0]).includes("not a 32-byte Ed25519 seed"),
      ),
    ).toBe(true);
    const unpaid = await s.send("");
    expect(unpaid.status).toBe(402);
    expect(
      ((await unpaid.clone().json()) as { accepts?: unknown[] }).accepts,
    ).toHaveLength(1);
    expect(await unpaid.text()).not.toContain("paid content");
    const paid = await s.send(pay());
    expect(paid.status).toBe(200);
    expect(await paid.text()).toBe("paid content");
    expect(s.counters.written).toBe(0);
    expect(s.stored).toHaveLength(0);
    err.mockRestore();
  });

  it("Fable L1 r2 on #25: arbiter mode refuses to start without options.clientIp", () => {
    expect(() =>
      fareseal({
        config: CFG,
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: new FakeArbiter().client,
          verifyLocal: verifyProof,
          requestSignal: "fires-on-disconnect",
        },
      }),
    ).toThrow(/clientIp/);
  });

  it("Opus L-r2-2 on #25: memory-entered retries are counted (they skip the settle bucket by design)", async () => {
    const arb = new FakeArbiter();
    const flowCounters = newPaidFlowCounters();
    const s = await setup({}, undefined, true, { arb, flowCounters });
    const p = pay();
    expect((await s.send(p)).status).toBe(200);
    expect(flowCounters.rememberedRetries).toBe(0);
    await s.send(p); // this isolate remembers it: straight to the lookup
    await s.send(p);
    expect(flowCounters.rememberedRetries).toBe(2);
    expect(arb.ops("settle")).toHaveLength(1);
  });
});
