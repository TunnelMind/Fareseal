// Spec 187 F1 (hono): PASS_PAID and the paid stats come only after a settled
// answer, never at decide(); and E3's agent thumbprint is the verified WBA
// key's RFC 7638 thumbprint. Testnet payments and the in-memory fake arbiter
// only. The dual-adapter acceptance suite is cloudflare/test/paid-flow.test.ts.
import { buildOffer, verifyProof } from "@tunnelmindai/fareseal-adapter-x402";
import {
  decide,
  generateSecretKey,
  OfferLedger,
  parseConfig,
  publicKeyOf,
  type Receipt,
  ReceiptReporter,
  requestBinding,
  requestBindingInputOf,
} from "@tunnelmindai/fareseal-core";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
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
import { fareseal, type X402Adapter } from "../src/index.js";
import { newPaidFlowCounters, PaidFlow } from "../src/paid-flow.js";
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
  const counters = newPaidFlowCounters();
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
      clientIp: () => "198.51.100.9", // required in arbiter mode
      config: CFG,
      siteKeys: { secret, pub: await publicKeyOf(secret) },
      reporter,
      fetchDirectory: dirWith(bot.jwk),
      nowS: () => NOW,
      x402: { buildOffer, verifyProof, settles: true },
      arbiter: {
        client: arb.client,
        verifyLocal: verifyProof,
        requestSignal: "fires-on-disconnect",
        counters,
      },
    }),
  );
  app.all("*", () => new Response("paid content"));
  const wba = await signedRequest(bot, { expires: NOW + 300 });
  const send = (xPayment: string, method = "GET") =>
    app.request("http://example.com/article", {
      method,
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
  const allReceipts = async () => {
    await new Promise((r) => setTimeout(r, 20));
    await reporter.flush();
    return batches.flat();
  };
  const entry = async () => {
    const r = await app.request("http://example.com/_fareseal/report", {
      headers: { authorization: "Bearer sekrit" },
    });
    const body = (await r.json()) as {
      agents: { key: string; requests: number; paths: string[] }[];
    };
    return body.agents.find((a) => a.key === bot.jwk.x);
  };
  return { bot, arb, send, paidReceipts, allReceipts, entry, counters };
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
    // Spec 187 F10: the settle-after-serve PASS_PAID names no agent either,
    // and its window is count 1 at the settle time (never from the ledger).
    expect(paid[0]).toMatchObject({
      agent_key: null,
      claimed_key: null,
      ua: "",
      count: 1,
      window_start: new Date(NOW * 1000).toISOString(),
      window_end: new Date(NOW * 1000).toISOString(),
    });
    expect(JSON.stringify(paid[0])).not.toContain(bot.jwk.x);
  });

  it("a non-2xx answer emits no PASS_PAID", async () => {
    const { arb, paidReceipts } = await setup();
    const app = new Hono();
    app.use(
      fareseal({
        clientIp: () => "198.51.100.9", // required in arbiter mode
        config: CFG,
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: arb.client,
          verifyLocal: verifyProof,
          requestSignal: "fires-on-disconnect",
        },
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
        clientIp: () => "198.51.100.9", // required in arbiter mode
        config: CFG,
        fetchDirectory: dirWith(bot.jwk),
        nowS: () => now,
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: arb.client,
          verifyLocal: verifyProof,
          requestSignal: "fires-on-disconnect",
        },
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

// --- Fix round 1 (Opus + Fable on #25) ------------------------------------

class ThrowingReporter extends ReceiptReporter {
  override noteDropped(): void {
    throw new Error("injected fault after the settle");
  }
}

/** The Opus probe's setup: a verified agent, report on, WAIT_UNTIL null. */
async function probe(mode: "settling" | "arbiter") {
  const bot = await makeAgent();
  const secret = generateSecretKey();
  const reporter = new ThrowingReporter({
    url: "https://log.test/ingest",
    autoFlush: false,
    fetchFn: (async () => new Response("", { status: 200 })) as typeof fetch,
  });
  let settles = 0;
  const arb = new FakeArbiter();
  const app = new Hono();
  app.use(
    fareseal({
      clientIp: () => "198.51.100.9", // required in arbiter mode
      config: CFG,
      siteKeys: { secret, pub: await publicKeyOf(secret) },
      reporter,
      fetchDirectory: dirWith(bot.jwk),
      nowS: () => NOW,
      x402:
        mode === "settling"
          ? {
              buildOffer,
              settles: true,
              verifyProof: (p, cfg) => {
                settles += 1;
                return {
                  ...verifyProof(p, cfg, { nowS: NOW }),
                  transaction: `0x${"cd".repeat(32)}`,
                };
              },
            }
          : { buildOffer, verifyProof, settles: true },
      ...(mode === "arbiter"
        ? {
            arbiter: {
              client: arb.client,
              verifyLocal: verifyProof,
              requestSignal: "fires-on-disconnect" as const,
            },
          }
        : {}),
    }),
  );
  let originRuns = 0;
  app.all("*", () => {
    originRuns += 1;
    return new Response("paid content");
  });
  const wba = await signedRequest(bot, { expires: NOW + 300 });
  const send = (method: string) =>
    app.request(
      "http://example.com/article",
      {
        method,
        headers: {
          "user-agent": "curl/8.7.1",
          accept: "*/*",
          signature: wba.signature,
          "signature-input": wba.signatureInput,
          "signature-agent": wba.signatureAgent,
          "x-payment": pay(),
        },
      },
      { WAIT_UNTIL: null },
    );
  return {
    send,
    arb,
    settles: () => settles,
    originRuns: () => originRuns,
  };
}

describe("spec 187 H1 regressions (the Opus probes P1, P2)", () => {
  it("P1: no arbiter, a settling verifier, a Fareseal throw after the settle: the origin, once, never the offer", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = await probe("settling");
    const r = await h.send("GET");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("paid content");
    expect(h.settles()).toBe(1);
    expect(h.originRuns()).toBe(1);
    expect(r.headers.get("x-payment-response")).not.toBeNull();
    err.mockRestore();
  });

  it("P2: arbiter POST settled and marked served, a Fareseal throw before next(): the origin, once, never an empty 200", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = await probe("arbiter");
    const r = await h.send("POST");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("paid content");
    expect(h.arb.ops("settle")).toHaveLength(1);
    expect([...h.arb.rows.values()][0]?.served).toBe(true);
    expect(h.originRuns()).toBe(1);
    expect(r.headers.get("x-payment-response")).not.toBeNull();
    err.mockRestore();
  });
});

describe("spec 187 M1 regression (the Opus probe P3): arbiter-mode refusals never feed the maze", () => {
  it("six payer-cooldown answers marked noOffer stay offers; without the mark they reach the consequence", async () => {
    const cfg = parseConfig(
      CFG.replace("[toll]", "[maze]\nenabled = true\n[toll]"),
    );
    const bot = await makeAgent();
    const run = async (noOffer: boolean) => {
      const ledger = new OfferLedger(1000);
      const out: string[] = [];
      for (let i = 0; i < 6; i++) {
        const wba = await signedRequest(bot, { expires: NOW + 300 });
        const d = await decide(
          {
            path: "/article",
            authority: "example.com",
            method: "GET",
            userAgent: "curl/8.7.1",
            accept: "*/*",
            hasCookies: false,
            payment: "p",
            signature: wba.signature,
            signatureInput: wba.signatureInput,
            signatureAgent: wba.signatureAgent,
          },
          cfg,
          {
            fetchDirectory: dirWith(bot.jwk),
            nowS: NOW,
            ledger,
            verifyPayment: async () => ({
              ok: false,
              payer: null,
              reason: "payer-cooldown",
              ...(noOffer ? { noOffer: true } : {}),
            }),
          },
        );
        out.push(d.action);
      }
      return out;
    };
    expect(await run(true)).toEqual(Array(6).fill("offer"));
    // Without an arbiter (R004 L-a) the same reason still counts.
    expect(await run(false)).toContain("consequence");
  });

  it("the Hono binding marks payer-cooldown noOffer in arbiter mode: a verified agent is never mazed for waiting", async () => {
    const bot = await makeAgent();
    const arb = new FakeArbiter();
    const app = new Hono();
    app.use(
      fareseal({
        clientIp: () => "198.51.100.9", // required in arbiter mode
        config: CFG.replace("[toll]", "[maze]\nenabled = true\n[toll]"),
        fetchDirectory: dirWith(bot.jwk),
        nowS: () => NOW,
        maze: async () => ({ status: 200, body: "decoy", headers: {} }),
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: arb.client,
          verifyLocal: verifyProof,
          requestSignal: "fires-on-disconnect",
        },
      }),
    );
    app.all("*", () => new Response("paid content"));
    // Three payer faults: the payer is cooling down.
    const send = async () => {
      const wba = await signedRequest(bot, { expires: NOW + 300 });
      return app.request("http://example.com/article", {
        headers: {
          "user-agent": "curl/8.7.1",
          accept: "*/*",
          signature: wba.signature,
          "signature-input": wba.signatureInput,
          "signature-agent": wba.signatureAgent,
          "x-payment": pay(),
        },
      });
    };
    for (let i = 0; i < 3; i++) {
      arb.queue("verify", {
        status: "ok",
        data: { answer: "invalid", reason: "insufficient_funds" },
      });
      await send();
    }
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await send()).status);
    expect(statuses.every((s) => s === 402)).toBe(true);
  });
});

describe("spec 187 F1(k) (unit): another request's already-settled leaves this isolate's memory alone", () => {
  it("payerFails and seenPayments are unchanged by an already-settled answer", async () => {
    const arb = new FakeArbiter();
    const flow = new PaidFlow({ client: arb.client, verifyLocal: verifyProof });
    const cfg = parseConfig(CFG);
    const p = pay();
    const url = "http://example.com/article";
    const input = {
      xPayment: p,
      method: "GET",
      url,
      identity: { kind: "anonymous-agent", via: [] } as never,
      claimToken: undefined,
      clientIp: "198.51.100.1",
      upgrade: false,
      nowS: NOW,
    };
    const phase = { v: "fresh" as const } as { v: "fresh" };
    const c = await flow.check(input, cfg, phase as never);
    if (c.kind !== "serve") throw new Error(`expected serve, got ${c.kind}`);
    // Another isolate's settle lands first.
    arb.seed(p, {
      state: "settled",
      binding: String(arb.ops("verify")[0]?.body.request_binding),
    });
    const before = flow._sizes();
    const f = await flow.finish(
      c.plan,
      {
        status: 200,
        error: false,
        headers: new Headers(),
        body: new Response("paid content").body,
      },
      {
        connected: () => true,
        waitUntil: undefined,
        deadlineMs: Date.now() + 5000,
      },
      phase as never,
    );
    expect(arb.ops("settle").at(-1)?.body).toBeDefined();
    expect(f.kind).toBe("release");
    const after = flow._sizes();
    expect(after.seen).toBe(before.seen);
    expect(after.payerFails).toBe(before.payerFails);
  });
});

describe("spec 187 E3 M1, second direction: a null-bound row and a retry that verifies as K", () => {
  it("is served once; the row stays bound as it was", async () => {
    const bot = await makeAgent();
    const arb = new FakeArbiter();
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
        },
      }),
    );
    let runs = 0;
    app.all("*", () => {
      runs += 1;
      return new Response("paid content");
    });
    const p = pay();
    arb.seed(p, {
      state: "settled",
      binding: String(
        await requestBinding(
          requestBindingInputOf("http://example.com/article", "GET"),
        ),
      ),
      thumb: null,
    });
    const wba = await signedRequest(bot, { expires: NOW + 300 });
    const send = () =>
      app.request("http://example.com/article", {
        headers: {
          "user-agent": "curl/8.7.1",
          accept: "*/*",
          signature: wba.signature,
          "signature-input": wba.signatureInput,
          "signature-agent": wba.signatureAgent,
          "x-payment": p,
        },
      });
    expect((await send()).status).toBe(200);
    expect(arb.ops("served").at(-1)?.body.agent_thumbprint).toBe(bot.keyid);
    const again = await send();
    expect(again.status).toBe(402);
    expect(runs).toBe(1);
    expect([...arb.rows.values()][0]?.thumb).toBeNull();
  });
});

describe("spec 187 Opus L3 on #25: a verified key is its own throttle client", () => {
  it("another client's mismatches behind the same IP do not throttle a verified key", async () => {
    const bot = await makeAgent();
    const arb = new FakeArbiter();
    const app = new Hono();
    app.use(
      fareseal({
        config: CFG,
        fetchDirectory: dirWith(bot.jwk),
        nowS: () => NOW,
        clientIp: () => "198.51.100.7",
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: arb.client,
          verifyLocal: verifyProof,
          requestSignal: "fires-on-disconnect",
        },
      }),
    );
    app.all("*", () => new Response("paid content"));
    const anon = (x: string) =>
      app.request("http://example.com/article", {
        headers: { "user-agent": "curl/8.7.1", accept: "*/*", "x-payment": x },
      });
    for (let i = 0; i < 10; i++) {
      arb.queue("verify", { status: "conflict" });
      await anon(pay());
    }
    expect(
      ((await (await anon(pay())).json()) as { error: string }).error,
    ).toMatch(/settlement is busy/);
    const wba = await signedRequest(bot, { expires: NOW + 300 });
    const r = await app.request("http://example.com/article", {
      headers: {
        "user-agent": "curl/8.7.1",
        accept: "*/*",
        signature: wba.signature,
        "signature-input": wba.signatureInput,
        "signature-agent": wba.signatureAgent,
        "x-payment": pay(),
      },
    });
    expect(r.status).toBe(200);
  });
});

describe("spec 187 F1(i): a throw in recordPaid after the release (verified agent)", () => {
  it("the body is still released and the fault is counted", async () => {
    const spy = vi
      .spyOn(OfferLedger.prototype, "recordPaid")
      .mockImplementation(() => {
        throw new Error("injected recordPaid fault");
      });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { send } = await setup();
    const r = await send(pay());
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("paid content");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    err.mockRestore();
  });
});

describe("spec 187 Fable M3 / Opus L4 on #25: the request signal", () => {
  it("arbiter mode without requestSignal refuses to start", () => {
    expect(() =>
      fareseal({
        clientIp: () => "198.51.100.9", // required in arbiter mode
        config: CFG,
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: new FakeArbiter().client,
          verifyLocal: verifyProof,
        } as never,
      }),
    ).toThrow(/requestSignal/);
  });
});

// Spec 187 F10 N3 (Fable r2 on #28; Opus delta M1): a deferred paid pass is
// left out of the per-key stats at decide(). When it ends unpaid (the
// handler runs past its budget, the origin answers non-2xx, or the settle is
// refused with a definite answer) it is counted as the unpaid request it was.
// A pass whose payment settled, or whose settle is in doubt, is never
// counted, even when its body is withheld: that would put a paid request
// back in the key's snapshot entry (H2).
describe("spec 187 F10 N3: a deferred pass that ends unpaid counts as unpaid", () => {
  async function n3Setup() {
    const bot = await makeAgent();
    const secret = generateSecretKey();
    const arb = new FakeArbiter();
    let abort: AbortController | null = null;
    const app = new Hono();
    app.use(
      fareseal({
        clientIp: () => "198.51.100.9", // required in arbiter mode
        config: CFG,
        siteKeys: { secret, pub: await publicKeyOf(secret) },
        fetchDirectory: dirWith(bot.jwk),
        nowS: () => NOW,
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: arb.client,
          verifyLocal: verifyProof,
          requestSignal: "fires-on-disconnect",
          handlerBudgetMs: 1_000,
        },
      }),
    );
    app.get("/missing", () => new Response("gone", { status: 404 }));
    app.get("/slow", async () => {
      await new Promise((r) => setTimeout(r, 1_200));
      return new Response("late");
    });
    // The client leaves while the handler runs (E5's abort-in-handler).
    app.get("/leave", () => {
      abort?.abort();
      return new Response("paid content");
    });
    // One path for the retry case: what its handler does is set per request.
    let onceMode: "leave" | "404" | "slow" = "leave";
    app.get("/once", async () => {
      if (onceMode === "404") return new Response("gone", { status: 404 });
      if (onceMode === "slow") {
        await new Promise((r) => setTimeout(r, 1_200));
        return new Response("late");
      }
      abort?.abort();
      return new Response("paid content");
    });
    app.all("*", () => new Response("paid content"));
    const wba = await signedRequest(bot, { expires: NOW + 300 });
    const send = async (path: string, signal?: AbortSignal, xPayment = pay()) =>
      app.request(`http://example.com${path}`, {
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
    const entry = async () => {
      const r = await app.request("http://example.com/_fareseal/report", {
        headers: { authorization: "Bearer sekrit" },
      });
      const body = (await r.json()) as {
        agents: { key: string; requests: number; paths: string[] }[];
      };
      return body.agents.find((a) => a.key === bot.jwk.x);
    };
    const leave = async () => {
      abort = new AbortController();
      await send("/leave", abort.signal).catch(() => {});
      abort = null;
    };
    const setOnce = (m: "leave" | "404" | "slow") => {
      onceMode = m;
    };
    const sendLeaving = async (path: string, xPayment: string) => {
      abort = new AbortController();
      await send(path, abort.signal, xPayment).catch(() => {});
      abort = null;
    };
    return { arb, send, entry, leave, setOnce, sendLeaving };
  }

  it("non-2xx, a definite settle refusal and a late handler are counted; a settled pass is not", async () => {
    const { arb, send, entry } = await n3Setup();
    // A settled pass: paid, so not in the per-key stats (H2).
    expect((await send("/paid")).status).toBe(200);
    expect(await entry()).toBeUndefined();

    // The origin's non-2xx: uncharged, counted as unpaid.
    expect((await send("/missing")).status).toBe(404);
    expect(await entry()).toMatchObject({ requests: 1, paths: ["/missing"] });

    // A settle refused with a definite answer (the authorization expired):
    // no money moved, counted.
    arb.queue("settle", { status: "ok", data: { answer: "expired" } });
    expect((await send("/article")).status).toBe(402);
    expect(await entry()).toMatchObject({
      requests: 2,
      paths: ["/missing", "/article"],
    });

    // A handler past its budget (response-too-large): unpaid, counted.
    expect((await send("/slow")).status).toBe(402);
    expect(await entry()).toMatchObject({
      requests: 3,
      paths: ["/missing", "/article", "/slow"],
    });

    // Another settled pass still adds nothing.
    expect((await send("/paid")).status).toBe(200);
    expect(await entry()).toMatchObject({ requests: 3 });
  }, 15_000);

  it("a settle in doubt (settle-unconfirmed) adds nothing", async () => {
    const { arb, send, entry } = await n3Setup();
    arb.queue("settle", { status: "error" });
    expect((await send("/article")).status).toBe(402);
    expect(await entry()).toBeUndefined();
  });

  it("settled, then the client left before the release (retry-error), adds nothing", async () => {
    const { arb, entry, leave } = await n3Setup();
    await leave();
    // The payment settled once and the body was never served.
    expect(arb.ops("settle")).toHaveLength(1);
    expect([...arb.rows.values()][0]?.served).toBe(false);
    expect(await entry()).toBeUndefined();
  });

  // Opus delta M1 at c36e29c: on the retry path (plan.mode "retry") the row
  // settled on an earlier request and onSettled need not fire, so the guard
  // is the plan's mode, not settledHere.
  it("a retry of a settled payment adds nothing", async () => {
    const { arb, send, entry, setOnce, sendLeaving } = await n3Setup();
    const p = pay();
    // Settled, never served: the client left (E5).
    setOnce("leave");
    await sendLeaving("/once", p);
    expect(arb.ops("settle")).toHaveLength(1);
    expect([...arb.rows.values()][0]?.served).toBe(false);
    expect(await entry()).toBeUndefined();

    // The retry of the same payment meets the origin's 404 (exit `pass`).
    setOnce("404");
    expect((await send("/once", undefined, p)).status).toBe(404);
    expect(await entry()).toBeUndefined();

    // The client leaves again on the next retry (exit `refuse`).
    setOnce("leave");
    await sendLeaving("/once", p);
    expect(await entry()).toBeUndefined();

    // A retry whose handler runs past its budget (the `late` exit).
    setOnce("slow");
    expect((await send("/once", undefined, p)).status).toBe(402);
    expect(await entry()).toBeUndefined();
    // No second settle: the payment moved once.
    expect(arb.ops("settle")).toHaveLength(1);
  }, 15_000);
});

// Opus L1 on #28 (final pass), Fable r1 on #29: a request refused before its
// handler runs is never a pass. It is refused at decide and counted under its
// key as an unpaid request, whatever payment it carries (for example
// already-served, nonce-used, retry-limit, retry-not-served,
// payment-in-flight, or a settle in doubt answered from memory or a lookup).
// Deliberate: anyone holding a spent or captured payment header can cause
// these refusals, so not counting them would let a key hide its requests
// behind it. The one exception is this request's own settle answered in
// doubt (settle-then-serve), below.
describe("spec 187 F10: a refusal before the handler counts under the key", () => {
  it("five resends of a served payment give requests 5 and no keyed receipt", async () => {
    const { bot, send, allReceipts, entry } = await setup();
    const p = pay();
    expect((await send(p)).status).toBe(200);
    // The paid pass itself adds nothing (H2).
    expect(await entry()).toBeUndefined();

    // Five, past offer_grace (3): a resend that ever fed the ledger would
    // reach the consequence and sign a keyed TOLL_IGNORED (Fable L2).
    for (let i = 0; i < 5; i += 1) {
      const r = await send(p);
      expect(r.status).toBe(402);
      expect(((await r.json()) as { error: string }).error).toMatch(
        /already served once/,
      );
    }
    expect(await entry()).toMatchObject({ requests: 5, paths: ["/article"] });

    const receipts = await allReceipts();
    // One PASS_PAID for the one settled payment, naming no agent.
    expect(receipts.filter((r) => r.type === "PASS_PAID")).toHaveLength(1);
    // No keyed receipt from any resend.
    expect(receipts.filter((r) => r.agent_key !== null)).toEqual([]);
    expect(JSON.stringify(receipts)).not.toContain(bot.jwk.x);
  });

  // Fable L3: the two in-doubt rows a resend meets after a lost answer.
  it("a resend that meets an unknown row or an in_flight row is counted, with no keyed receipt", async () => {
    const { bot, arb, send, allReceipts, entry } = await setup();
    const binding = String(
      await requestBinding(
        requestBindingInputOf("http://example.com/article", "GET"),
      ),
    );
    const unknown = pay();
    arb.seed(unknown, { state: "unknown", binding });
    const r1 = await send(unknown);
    expect(r1.status).toBe(402);
    expect(((await r1.json()) as { error: string }).error).toMatch(
      /settlement status unconfirmed/,
    );
    expect(await entry()).toMatchObject({ requests: 1 });

    const inFlight = pay();
    arb.seed(inFlight, { state: "in_flight", binding });
    const r2 = await send(inFlight);
    expect(r2.status).toBe(402);
    expect(((await r2.json()) as { error: string }).error).toMatch(
      /being settled by another request/,
    );
    expect(await entry()).toMatchObject({ requests: 2 });

    const receipts = await allReceipts();
    expect(receipts.filter((r) => r.agent_key !== null)).toEqual([]);
    expect(JSON.stringify(receipts)).not.toContain(bot.jwk.x);
  });

  // Fable M2 on #29 (coordinator's call under Josh's F10 word): a settle in
  // doubt is never counted. Settle-then-serve (every method but GET with an
  // arbiter) sends the settle before the handler; when that request's own
  // settle answers in doubt, the money may have moved, so it adds nothing.
  // The resend of that payment is answered from memory and is counted.
  it("an arbiter POST whose own settle is in doubt adds nothing; its resend is counted", async () => {
    const { arb, send, entry } = await setup();
    const p = pay();
    arb.queue("settle", { status: "error" });
    const r1 = await send(p, "POST");
    expect(r1.status).toBe(402);
    expect(((await r1.json()) as { error: string }).error).toMatch(
      /settlement status unconfirmed/,
    );
    expect(arb.ops("settle")).toHaveLength(1);
    expect(await entry()).toBeUndefined();

    // The resend (Fable L3 on #29): the lookup answers unused, so it is
    // treated as a fresh request, and the reservation the first POST still
    // holds refuses it (payment-in-use). Counted under the key.
    const r2 = await send(p, "POST");
    expect(r2.status).toBe(402);
    expect(((await r2.json()) as { error: string }).error).toMatch(
      /this payment is in use by another request/,
    );
    expect(await entry()).toMatchObject({ requests: 1 });
  });

  // Opus L1 on #29: a non-GET whose own settle answered `settled` and whose
  // served mark is then lost (already-served) is withheld. The money moved
  // by this request, so it is not counted under the key. Its receipts: see
  // the PR (a paid receipt needs the origin's 2xx, and the handler never
  // ran; a withheld request emits no PASS_PAID, as for GET).
  it("an arbiter POST that settles and then loses the served mark adds nothing", async () => {
    const { bot, arb, send, entry, paidReceipts, counters } = await setup();
    // A normal POST settles and is served: no count on the gap counter.
    expect((await send(pay(), "POST")).status).toBe(200);
    expect(counters.settledNotServed).toBe(0);
    arb.queue("served", { status: "ok", data: { answer: "already-served" } });
    const r = await send(pay(), "POST");
    expect(r.status).toBe(402);
    expect(((await r.json()) as { error: string }).error).toMatch(
      /already served once/,
    );
    expect(arb.ops("settle")).toHaveLength(2);
    expect(arb.ops("served")).toHaveLength(2);
    // Fable L1 on #30: the operator's signal for this gap.
    expect(counters.settledNotServed).toBe(1);
    expect(await entry()).toBeUndefined();
    // One PASS_PAID, for the served POST; none for the withheld one.
    const paid = await paidReceipts();
    expect(paid).toHaveLength(1);
    expect(JSON.stringify(paid)).not.toContain(bot.jwk.x);
  });
});

// Opus M1 and Fable M2 on #29: a settling verifier. When this request's own
// settle call answers in doubt (settleSent: true), the money may have moved,
// so the request adds nothing; the same answer from the verifier's memory
// (a resend, no settleSent) is counted. A verifier that throws is answered
// by Rule B (error-only, settle-unconfirmed) before record() runs, so it
// adds nothing either.
describe("spec 187 F10: a settle in doubt at verify", () => {
  async function verifySetup(verify: X402Adapter["verifyProof"]) {
    const bot = await makeAgent();
    const secret = generateSecretKey();
    const reporter = new ReceiptReporter({
      url: "https://log.test/ingest",
      autoFlush: false,
      fetchFn: (async () => new Response("", { status: 200 })) as typeof fetch,
    });
    const app = new Hono();
    app.use(
      fareseal({
        config: CFG,
        siteKeys: { secret, pub: await publicKeyOf(secret) },
        reporter,
        fetchDirectory: dirWith(bot.jwk),
        nowS: () => NOW,
        x402: { buildOffer, verifyProof: verify, settles: true },
      }),
    );
    app.all("*", () => new Response("paid content"));
    const wba = await signedRequest(bot, { expires: NOW + 300 });
    const send = () =>
      app.request("http://example.com/article", {
        headers: {
          "user-agent": "curl/8.7.1",
          accept: "*/*",
          signature: wba.signature,
          "signature-input": wba.signatureInput,
          "signature-agent": wba.signatureAgent,
          "x-payment": pay(),
        },
      });
    const entry = async () => {
      const r = await app.request("http://example.com/_fareseal/report", {
        headers: { authorization: "Bearer sekrit" },
      });
      const body = (await r.json()) as {
        agents: { key: string; requests: number }[];
      };
      return body.agents.find((a) => a.key === bot.jwk.x);
    };
    return { send, entry };
  }

  const unconfirmedText = /settlement status unconfirmed/;
  const noTxText = /no transaction id/;

  it("this request's own settle in doubt adds nothing", async () => {
    for (const [reason, text] of [
      ["settle-unconfirmed", unconfirmedText],
      ["no-transaction-id", noTxText],
    ] as const) {
      const own = await verifySetup(async () => ({
        ok: false,
        payer: null,
        reason,
        settleSent: true,
      }));
      const r = await own.send();
      expect(r.status).toBe(402);
      expect(((await r.json()) as { error: string }).error).toMatch(text);
      expect(await own.entry()).toBeUndefined();
    }
  });

  it("the same answer from memory or a lookup (a resend) is counted", async () => {
    for (const [reason, text] of [
      ["settle-unconfirmed", unconfirmedText],
      ["no-transaction-id", noTxText],
    ] as const) {
      const memory = await verifySetup(async () => ({
        ok: false,
        payer: null,
        reason,
      }));
      const r = await memory.send();
      expect(r.status).toBe(402);
      expect(((await r.json()) as { error: string }).error).toMatch(text);
      expect(await memory.entry()).toMatchObject({ requests: 1 });
    }
  });

  it("a verifier that throws adds nothing", async () => {
    // The verifier throws: Rule B answers before anything is counted.
    const thrown = await verifySetup(async () => {
      throw new Error("facilitator unreachable");
    });
    const r = await thrown.send();
    expect(r.status).toBe(402);
    expect(((await r.json()) as { error: string }).error).toMatch(
      unconfirmedText,
    );
    expect(await thrown.entry()).toBeUndefined();
  });
});
