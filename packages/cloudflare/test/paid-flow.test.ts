// Spec 187 F1-F5 acceptance: settle after serve with the F0 arbiter, run
// against BOTH adapters (F5: "The F1-F4 tests run against both adapters"):
// the Hono middleware with an injected arbiter client, and the Cloudflare
// Pages wrapper with `arbiter: { url }` over a routed fetch. The arbiter is
// the in-memory fake (hono/test/fixtures/arbiter.ts): testnet payments,
// no chain, no facilitator, no network.
import { buildOffer, verifyProof } from "@tunnelmindai/fareseal-adapter-x402";
import {
  ConfigError,
  requestBinding,
  requestBindingInputOf,
} from "@tunnelmindai/fareseal-core";
import {
  fareseal,
  makeArbiterClient,
  UNCHARGED_PER_PAYMENT,
} from "@tunnelmindai/fareseal-hono";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  makeAuth,
  payment,
  signAuth,
} from "../../adapter-x402/test/fixtures/payment.js";
import { FakeArbiter, TX_A } from "../../hono/test/fixtures/arbiter.js";
import { createPagesMiddleware } from "../src/index.js";
import { agent, toml } from "./helpers.js";

const ARBITER_URL = "https://data.example/v1/fareseal/arbiter";
const SITE = "https://site.example";
const CLAIM = "69hfZ9NKjfBy4Q83VNHAtzOR1hLkhABvUWVXrICDL7k";

const nowS = () => Math.floor(Date.now() / 1000);
let nonceSeq = 0;
/** A valid testnet payment at the price (0.001 = 1000 atomics), unique nonce. */
function pay(o: { value?: string; validBefore?: number; nonce?: string } = {}) {
  nonceSeq += 1;
  const auth = makeAuth({
    value: o.value ?? "1000",
    validAfter: "0",
    validBefore: String(o.validBefore ?? nowS() + 300),
    nonce:
      o.nonce ??
      `0x${nonceSeq.toString(16).padStart(8, "0")}${crypto.randomUUID().replaceAll("-", "")}${"0".repeat(24)}`,
  });
  return payment(auth, signAuth(auth));
}

type Origin = (req: Request) => Response | Promise<Response>;

interface Harness {
  arb: FakeArbiter;
  /** Calls to the origin handler (the order log records "handler"). */
  originCalls: () => number;
  seen: Request[];
  order: string[];
  waits: Promise<unknown>[];
  send(
    path: string,
    headers?: Record<string, string>,
    init?: { method?: string; signal?: AbortSignal },
  ): Promise<Response>;
}

interface Make {
  origin?: Origin;
  arb?: FakeArbiter;
  handlerBudgetMs?: number;
  maxResponseBytes?: number;
}

function hookOrder(arb: FakeArbiter, order: string[]) {
  const inner = arb.client;
  arb.client = async (op, body) => {
    order.push(op);
    return inner(op, body);
  };
}

function honoHarness(m: Make = {}): Harness {
  const arb = m.arb ?? new FakeArbiter();
  const order: string[] = [];
  hookOrder(arb, order);
  const seen: Request[] = [];
  const waits: Promise<unknown>[] = [];
  let calls = 0;
  const origin = m.origin ?? (() => new Response("paid content"));
  const app = new Hono();
  app.use(
    fareseal({
      config: toml(),
      clientIp: (c) => c.req.header("cf-connecting-ip"),
      x402: { buildOffer, verifyProof, settles: true },
      arbiter: {
        client: (op, body) => arb.client(op, body),
        verifyLocal: verifyProof,
        ...(m.handlerBudgetMs ? { handlerBudgetMs: m.handlerBudgetMs } : {}),
        ...(m.maxResponseBytes ? { maxResponseBytes: m.maxResponseBytes } : {}),
      },
    }),
  );
  app.all("*", async (c) => {
    calls += 1;
    order.push("handler");
    seen.push(c.req.raw);
    return origin(c.req.raw);
  });
  return {
    arb,
    order,
    seen,
    waits,
    originCalls: () => calls,
    send: async (path, headers = {}, init = {}) =>
      app.request(
        `${SITE}${path}`,
        {
          method: init.method ?? "GET",
          headers: { ...agent(), ...headers },
          ...(init.signal ? { signal: init.signal } : {}),
        },
        { WAIT_UNTIL: (p: Promise<unknown>) => waits.push(p) },
      ),
  };
}

function pagesHarness(m: Make = {}): Harness {
  const arb = m.arb ?? new FakeArbiter();
  const order: string[] = [];
  hookOrder(arb, order);
  const seen: Request[] = [];
  const waits: Promise<unknown>[] = [];
  let calls = 0;
  const origin = m.origin ?? (() => new Response("paid content"));
  const mw = createPagesMiddleware({
    config: toml(),
    arbiter: {
      url: ARBITER_URL,
      ...(m.handlerBudgetMs ? { handlerBudgetMs: m.handlerBudgetMs } : {}),
      ...(m.maxResponseBytes ? { maxResponseBytes: m.maxResponseBytes } : {}),
    },
    fetch: (url, init) => arb.fetch(url, init),
  });
  return {
    arb,
    order,
    seen,
    waits,
    originCalls: () => calls,
    send: async (path, headers = {}, init = {}) => {
      const request = new Request(`${SITE}${path}`, {
        method: init.method ?? "GET",
        headers: { ...agent(), ...headers },
        ...(init.signal ? { signal: init.signal } : {}),
      });
      let nexts = 0;
      const res = await mw({
        request,
        env: { FARESEAL_SETTLE_TOKEN: arb.token },
        next: async (req?: Request) => {
          nexts += 1;
          // F5: context.next() at most once per request.
          expect(nexts).toBe(1);
          calls += 1;
          order.push("handler");
          const r = req ?? request;
          seen.push(r);
          return origin(r);
        },
        waitUntil: (p) => waits.push(p),
      });
      return res;
    },
  };
}

const ADAPTERS = [
  ["hono", honoHarness],
  ["pages", pagesHarness],
] as const;

async function bodyOf(r: Response) {
  return (await r.json()) as { error?: string; accepts?: unknown[] };
}
const paidHeader = (r: Response) => r.headers.get("x-payment-response");

for (const [name, make] of ADAPTERS) {
  describe(`spec 187 settle after serve (${name})`, () => {
    it("F1(a)(e): a 200 gives one settle after the handler, then the body with the payment response", async () => {
      const h = make();
      const p = pay();
      const r = await h.send("/article", { "x-payment": p });
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("paid content");
      const pr = JSON.parse(atob(paidHeader(r) ?? "")) as {
        transaction: string;
        success: boolean;
      };
      expect(pr).toMatchObject({ success: true, transaction: TX_A });
      expect(h.arb.ops("settle")).toHaveLength(1);
      // verify, then the handler, then settle, then the served compare-and-set.
      expect(h.order).toEqual(["verify", "handler", "settle", "served"]);
      expect(h.arb.row(p)?.served).toBe(true);
    });

    it("E3: the binding, thumbprint and claim hash go on verify, settle and served", async () => {
      const h = make();
      const p = pay();
      await h.send("/article?x=1", { "x-payment": p, "fareseal-claim": CLAIM });
      const binding = await requestBinding(
        requestBindingInputOf(`${SITE}/article?x=1`, "GET"),
      );
      for (const op of ["verify", "settle", "served"] as const) {
        const b = h.arb.ops(op)[0]?.body;
        expect(b).toMatchObject({
          request_binding: binding,
          agent_thumbprint: null,
          claim_hash:
            "sha256:c6fc2f9fd0b9ff7b748f22c535c165b21a996d0aef09365cef72220ff3f2749c",
          price_usd: "0.001",
          payment: p,
        });
      }
      // The origin never sees the claim token.
      expect(h.seen[0]?.headers.get("fareseal-claim")).toBeNull();
    });

    it("E3: a malformed claim token on the payment step is a 400; on a free path it is just stripped", async () => {
      const h = make();
      const r = await h.send("/article", {
        "x-payment": pay(),
        "fareseal-claim": "short",
      });
      expect(r.status).toBe(400);
      expect(h.originCalls()).toBe(0);
      const free = await h.send("/free", { "fareseal-claim": "short" });
      expect(free.status).toBe(200);
      expect(h.seen[0]?.headers.get("fareseal-claim")).toBeNull();
    });

    it("F1(b): non-2xx passes uncharged; the 4th 3xx/4xx of one payment is refused before the handler; 5xx is not counted", async () => {
      let status = 404;
      const h = make({ origin: () => new Response("nope", { status }) });
      const p = pay();
      for (let i = 0; i < UNCHARGED_PER_PAYMENT; i++) {
        const r = await h.send("/article", { "x-payment": p });
        expect(r.status).toBe(404);
        expect(paidHeader(r)).toBeNull();
      }
      const fourth = await h.send("/article", { "x-payment": p });
      expect(fourth.status).toBe(402);
      expect((await bodyOf(fourth)).accepts).toBeUndefined();
      expect(h.originCalls()).toBe(UNCHARGED_PER_PAYMENT);
      expect(h.arb.ops("settle")).toHaveLength(0);

      status = 500;
      const q = pay();
      for (let i = 0; i < 5; i++)
        expect((await h.send("/article", { "x-payment": q })).status).toBe(500);
      status = 200;
      const ok = await h.send("/article", { "x-payment": q });
      expect(ok.status).toBe(200);
      expect(h.arb.ops("settle")).toHaveLength(1);
    });

    it("F1(d)/F2: a settle that cannot be read withholds the body: error-only settle-unconfirmed, and the same payment never gets an offer", async () => {
      const arb = new FakeArbiter().queue("settle", { status: "error" });
      const h = make({ arb });
      const p = pay();
      const r = await h.send("/article", { "x-payment": p });
      expect(r.status).toBe(402);
      const b = await bodyOf(r);
      expect(b.accepts).toBeUndefined();
      expect(b.error).toMatch(/do not sign a new payment/);
      expect(paidHeader(r)).toBeNull();
      // The row is in doubt now (a pending tx): every retry is in doubt too.
      arb.seed(p, {
        state: "unknown",
        binding: String(arb.ops("verify")[0]?.body.request_binding),
      });
      const again = await h.send("/article", { "x-payment": p });
      expect(again.status).toBe(402);
      expect((await bodyOf(again)).accepts).toBeUndefined();
      expect(h.originCalls()).toBe(1);
    });

    it("F1(f): over- and underpay are refused before the handler", async () => {
      const h = make();
      const over = await h.send("/article", {
        "x-payment": pay({ value: "1001" }),
      });
      expect(over.status).toBe(402);
      expect((await bodyOf(over)).error).toMatch(/equal the price exactly/);
      // Underpay is already refused by local verifyProof (today's reason).
      const under = await h.send("/article", {
        "x-payment": pay({ value: "999" }),
      });
      expect(under.status).toBe(402);
      expect((await bodyOf(under)).error).toMatch(/amount too low/);
      expect(h.originCalls()).toBe(0);
      expect(h.arb.calls).toHaveLength(0);
    });

    it("F1(f): validBefore too close with no row: valid-before-too-close and a fresh offer", async () => {
      const h = make();
      const r = await h.send("/article", {
        "x-payment": pay({ validBefore: nowS() + 20 }),
      });
      expect(r.status).toBe(402);
      const b = await bodyOf(r);
      expect(b.error).toMatch(/expires too soon/);
      expect(b.accepts).toHaveLength(1);
      expect(h.originCalls()).toBe(0);
    });

    it("F1(f)/Q-1: past validBefore with no row: expired with an offer; arbiter unreachable: error-only", async () => {
      const h = make();
      const old = pay({ validBefore: nowS() - 60 });
      const r = await h.send("/article", { "x-payment": old });
      expect(r.status).toBe(402);
      const b = await bodyOf(r);
      expect(b.error).toMatch(/expired/);
      expect(b.accepts).toHaveLength(1);
      expect(h.arb.ops("verify")).toHaveLength(1);

      h.arb.queue("verify", { status: "error" });
      const down = await h.send("/article", {
        "x-payment": pay({ validBefore: nowS() - 60 }),
      });
      expect(down.status).toBe(402);
      expect((await bodyOf(down)).accepts).toBeUndefined();
    });

    it("F4/Q-1: a settled, unserved row past validBefore is served once on retry", async () => {
      const h = make();
      const old = pay({ validBefore: nowS() - 60 });
      const binding = await requestBinding(
        requestBindingInputOf(`${SITE}/article`, "GET"),
      );
      h.arb.seed(old, { state: "settled", binding });
      const r = await h.send("/article", { "x-payment": old });
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("paid content");
      expect(h.arb.ops("settle")).toHaveLength(0);
      const again = await h.send("/article", { "x-payment": old });
      expect(again.status).toBe(402);
      expect((await bodyOf(again)).error).toMatch(/already served/);
    });

    it("F1(g): HEAD with a payment gets 402, no handler, no settle; a POST is settled before its handler", async () => {
      const h = make();
      const head = await h.send(
        "/article",
        { "x-payment": pay() },
        { method: "HEAD" },
      );
      expect(head.status).toBe(402);
      expect(h.originCalls()).toBe(0);
      expect(h.arb.calls).toHaveLength(0);

      const post = await h.send(
        "/article",
        { "x-payment": pay() },
        { method: "POST" },
      );
      expect(post.status).toBe(200);
      expect(h.order).toEqual(["verify", "settle", "served", "handler"]);
      expect(paidHeader(post)).not.toBeNull();
    });

    it("F1: Upgrade on a paid request is refused before the handler", async () => {
      const h = make();
      const r = await h.send("/article", {
        "x-payment": pay(),
        upgrade: "websocket",
      });
      expect(r.status).toBe(402);
      expect(h.originCalls()).toBe(0);
    });

    it("F1(h): Range and If-Range are stripped; the 200 is charged once", async () => {
      const h = make();
      const r = await h.send("/article", {
        "x-payment": pay(),
        range: "bytes=0-1",
        "if-range": '"e1"',
      });
      expect(r.status).toBe(200);
      expect(h.seen[0]?.headers.get("range")).toBeNull();
      expect(h.seen[0]?.headers.get("if-range")).toBeNull();
      expect(h.arb.ops("settle")).toHaveLength(1);
    });

    it("F1(k): the race: A unknown, B already-settled wins served once, a third attempt is already-served", async () => {
      const arb = new FakeArbiter();
      const a = make({ arb });
      const p = pay();
      arb.queue("settle", { status: "ok", data: { answer: "unknown" } });
      const ra = await a.send("/article", { "x-payment": p });
      expect(ra.status).toBe(402);
      expect((await bodyOf(ra)).accepts).toBeUndefined();
      // The tx is pending; it lands during B's settle.
      const binding = String(arb.ops("verify")[0]?.body.request_binding);
      arb.seed(p, { state: "unknown", binding });
      // Isolate B (no memory): F0 verify says unknown, so the retry path answers
      // in doubt until the tx lands...
      const b = make({ arb });
      const rb1 = await b.send("/article", { "x-payment": p });
      expect(rb1.status).toBe(402);
      expect((await bodyOf(rb1)).error).toMatch(/do not sign a new payment/);
      // ...then it is served once.
      const row = arb.row(p);
      if (row) row.lands = true;
      const rb2 = await b.send("/article", { "x-payment": p });
      expect(rb2.status).toBe(200);
      const rc = await make({ arb }).send("/article", { "x-payment": p });
      expect(rc.status).toBe(402);
      expect((await bodyOf(rc)).error).toMatch(/already served/);
    });

    it("F1(l): in_flight gives payment-in-flight and unknown gives settle-unconfirmed; neither offers", async () => {
      const h = make();
      h.arb.queue("settle", { status: "ok", data: { answer: "in_flight" } });
      const r1 = await h.send("/article", { "x-payment": pay() });
      expect((await bodyOf(r1)).error).toMatch(
        /being settled by another request/,
      );
      h.arb.queue("settle", { status: "ok", data: { answer: "unknown" } });
      const r2 = await h.send("/article", { "x-payment": pay() });
      const b2 = await bodyOf(r2);
      expect(b2.error).toMatch(/do not sign a new payment/);
      expect(b2.accepts).toBeUndefined();
    });

    it("F1(m): a fresh release sets served; a retry of the same payment is already-served", async () => {
      const h = make();
      const p = pay();
      expect((await h.send("/article", { "x-payment": p })).status).toBe(200);
      const again = await h.send("/article", { "x-payment": p });
      expect(again.status).toBe(402);
      expect((await bodyOf(again)).error).toMatch(/already served/);
      expect(h.originCalls()).toBe(1);
      expect(h.arb.ops("settle")).toHaveLength(1);
    });

    it("E5: every 409 maps to settle-unconfirmed, never an offer", async () => {
      const h = make();
      h.arb.queue("settle", { status: "conflict" });
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(402);
      const b = await bodyOf(r);
      expect(b.error).toMatch(/do not sign a new payment/);
      expect(b.accepts).toBeUndefined();
    });

    it("E3: the same payment on another URL is a request mismatch: settle-unconfirmed, no handler", async () => {
      const h = make();
      const p = pay();
      expect((await h.send("/article", { "x-payment": p })).status).toBe(200);
      const other = await h.send("/other", { "x-payment": p });
      expect(other.status).toBe(402);
      expect((await bodyOf(other)).error).toMatch(/do not sign a new payment/);
      expect(h.originCalls()).toBe(1);
    });

    it("E5: an unknown answer value is in doubt", async () => {
      const h = make();
      h.arb.queue("settle", { status: "ok", data: { answer: "maybe" } });
      const r = await h.send("/article", { "x-payment": pay() });
      expect((await bodyOf(r)).error).toMatch(/do not sign a new payment/);
    });

    it("E2/E5: operator_fault on settle answers the operator-fault text, not cached or counted", async () => {
      const h = make();
      const p = pay();
      h.arb.queue("settle", {
        status: "ok",
        data: { answer: "operator_fault" },
      });
      const r = await h.send("/article", { "x-payment": p });
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).accepts).toBeUndefined();
      // Not cached as a payer fault: the same payment is tried again.
      const again = await h.send("/article", { "x-payment": p });
      expect(again.status).toBe(200);
    });

    it("E5: receipt_logged:false still serves as settled and warns the operator once", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const h = make();
      h.arb.receiptLogged = false;
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(200);
      expect(
        warn.mock.calls.filter((c) =>
          String(c[0]).includes("receipt_logged:false"),
        ),
      ).toHaveLength(1);
      warn.mockRestore();
    });

    it("E5: an absent or non-boolean receipt_logged serves as settled", async () => {
      const h = make();
      h.arb.queue(
        "settle",
        { status: "ok", data: { answer: "settled", tx: TX_A } },
        {
          status: "ok",
          data: { answer: "settled", tx: TX_A, receipt_logged: "no" },
        },
      );
      expect((await h.send("/article", { "x-payment": pay() })).status).toBe(
        200,
      );
      expect((await h.send("/article", { "x-payment": pay() })).status).toBe(
        200,
      );
    });

    it("F4: burned answers nonce-used (safe to sign); expired answers expired", async () => {
      const h = make();
      const p = pay();
      h.arb.queue("verify", { status: "ok", data: { answer: "burned" } });
      const r = await h.send("/article", { "x-payment": p });
      expect((await bodyOf(r)).error).toMatch(
        /can never be settled.*safe to sign/,
      );
      expect(h.originCalls()).toBe(0);
    });

    it("F4: a 500 then the same payment with a 200 gives one settle in total", async () => {
      let status = 500;
      const h = make({ origin: () => new Response("x", { status }) });
      const p = pay();
      expect((await h.send("/article", { "x-payment": p })).status).toBe(500);
      status = 200;
      expect((await h.send("/article", { "x-payment": p })).status).toBe(200);
      expect(h.arb.ops("settle")).toHaveLength(1);
    });

    it("F4 P-L3: two concurrent requests with one payment: one handler run, one settle, the other payment-in-use", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const h = make({
        origin: async () => {
          await gate;
          return new Response("paid content");
        },
      });
      const p = pay();
      const first = h.send("/article", { "x-payment": p });
      await vi.waitFor(() => expect(h.originCalls()).toBe(1));
      const second = await h.send("/article", { "x-payment": p });
      expect(second.status).toBe(402);
      const b = await bodyOf(second);
      expect(b.error).toMatch(/in use by another request/);
      expect(b.accepts).toBeUndefined();
      release();
      expect((await first).status).toBe(200);
      expect(h.arb.ops("settle")).toHaveLength(1);
    });

    it("F4: an abort after the settle leaves served unset, and the retry is served once", async () => {
      const ac = new AbortController();
      let abort = true;
      const h = make({
        origin: () => {
          if (abort) ac.abort();
          return new Response("paid content");
        },
      });
      const p = pay();
      await h
        .send("/article", { "x-payment": p }, { signal: ac.signal })
        .catch(() => {});
      await Promise.all(h.waits);
      expect(h.arb.ops("settle")).toHaveLength(1);
      expect(h.arb.row(p)?.state).toBe("settled");
      expect(h.arb.row(p)?.served).toBe(false);
      abort = false;
      const retry = await h.send("/article", { "x-payment": p });
      expect(retry.status).toBe(200);
      expect(await retry.text()).toBe("paid content");
      expect(h.arb.ops("settle")).toHaveLength(1);
      // The retry path takes a slot before `served`, and gives it back.
      const ops = h.arb.calls.map((c) =>
        c.op === "retry-slot" ? `slot:${c.body.action}` : c.op,
      );
      expect(ops.indexOf("slot:take")).toBeLessThan(ops.lastIndexOf("served"));
      expect(ops.at(-1)).toBe("slot:return");
    });

    it("F4: a retry whose handler answers 404 leaves the row unserved; a later 200 is served once", async () => {
      let status = 404;
      const h = make({ origin: () => new Response("x", { status }) });
      const p = pay();
      const binding = await requestBinding(
        requestBindingInputOf(`${SITE}/article`, "GET"),
      );
      h.arb.seed(p, { state: "settled", binding });
      expect((await h.send("/article", { "x-payment": p })).status).toBe(404);
      expect(h.arb.row(p)?.served).toBe(false);
      expect(h.arb.row(p)?.slots.size).toBe(0);
      status = 200;
      expect((await h.send("/article", { "x-payment": p })).status).toBe(200);
      expect(h.arb.row(p)?.served).toBe(true);
    });

    it("F4 P-L2: three retries that find the client gone keep 3 slots; the 4th is retry-limit with no handler run", async () => {
      const p = pay();
      const binding = await requestBinding(
        requestBindingInputOf(`${SITE}/article`, "GET"),
      );
      const arb = new FakeArbiter();
      arb.seed(p, { state: "settled", binding });
      for (let i = 0; i < 3; i++) {
        const ac = new AbortController();
        const h = make({
          arb,
          origin: () => {
            ac.abort();
            return new Response("paid content");
          },
        });
        await h
          .send("/article", { "x-payment": p }, { signal: ac.signal })
          .catch(() => {});
      }
      expect(arb.row(p)?.kept).toBe(3);
      const h = make({ arb });
      const r = await h.send("/article", { "x-payment": p });
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).error).toMatch(/retry limit/);
      expect(h.originCalls()).toBe(0);
    });

    it("E5: a retry slot held by another retry answers payment-in-flight", async () => {
      const p = pay();
      const binding = await requestBinding(
        requestBindingInputOf(`${SITE}/article`, "GET"),
      );
      const h = make();
      h.arb.seed(p, { state: "settled", binding }).slots.add("f".repeat(32));
      const r = await h.send("/article", { "x-payment": p });
      expect((await bodyOf(r)).error).toMatch(
        /being settled by another request/,
      );
      expect(h.originCalls()).toBe(0);
    });

    it("E3 L5 / Q13: a settled payment is never re-run for a non-GET: retry-not-served, no handler", async () => {
      const p = pay();
      const binding = await requestBinding(
        requestBindingInputOf(`${SITE}/article`, "POST"),
      );
      const h = make();
      h.arb.seed(p, { state: "settled", binding });
      const r = await h.send(
        "/article",
        { "x-payment": p },
        { method: "POST" },
      );
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).error).toMatch(
        /other than GET is not run again/,
      );
      expect(h.originCalls()).toBe(0);
    });

    it("F4 disagreement: verify says settled, lookup says unused: settle-unconfirmed, never nonce-used", async () => {
      const h = make();
      h.arb.queue("verify", { status: "ok", data: { answer: "settled" } });
      const r = await h.send("/article", { "x-payment": pay() });
      const b = await bodyOf(r);
      expect(b.error).toMatch(/do not sign a new payment/);
      expect(b.accepts).toBeUndefined();
    });

    it("F4 P-1: an unknown row with validBefore too close is settle-unconfirmed, never an offer", async () => {
      const h = make();
      const p = pay({ validBefore: nowS() + 5 });
      const binding = await requestBinding(
        requestBindingInputOf(`${SITE}/article`, "GET"),
      );
      h.arb.seed(p, { state: "unknown", binding });
      const r = await h.send("/article", { "x-payment": p });
      const b = await bodyOf(r);
      expect(b.error).toMatch(/do not sign a new payment/);
      expect(b.accepts).toBeUndefined();
    });

    it("F3: a Content-Length over the cap is refused without reading; a stream over the cap is cancelled", async () => {
      let cancelled = false;
      let mode: "declared" | "stream" = "declared";
      const h = make({
        maxResponseBytes: 1024,
        origin: () => {
          if (mode === "declared")
            return new Response("x".repeat(2048), {
              headers: { "content-length": "2048" },
            });
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(c) {
                c.enqueue(new Uint8Array(512));
              },
              cancel() {
                cancelled = true;
              },
            }),
          );
        },
      });
      const r1 = await h.send("/article", { "x-payment": pay() });
      expect(r1.status).toBe(402);
      expect((await bodyOf(r1)).error).toMatch(/size or time limit/);
      mode = "stream";
      const r2 = await h.send("/article", { "x-payment": pay() });
      expect(r2.status).toBe(402);
      expect(cancelled).toBe(true);
      expect(h.arb.ops("settle")).toHaveLength(0);
    });

    it("F3: a handler slower than its budget gets response-too-large and no settle", async () => {
      const h = make({
        handlerBudgetMs: 1000,
        origin: async () => {
          await new Promise((r) => setTimeout(r, 1500));
          return new Response("late");
        },
      });
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).error).toMatch(/size or time limit/);
      expect(h.arb.ops("settle")).toHaveLength(0);
    });

    it("F5: a withheld response carries none of the origin's headers", async () => {
      const h = make({
        origin: () =>
          new Response("secret", {
            headers: {
              "cache-control": "public, max-age=600",
              etag: '"e1"',
              "content-digest":
                "sha-256=:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=:",
              "set-cookie": "s=1",
            },
          }),
      });
      h.arb.queue("settle", { status: "error" });
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(402);
      expect(r.headers.get("cache-control")).toBe("no-store");
      for (const name of ["etag", "content-digest", "set-cookie"])
        expect(r.headers.get(name)).toBeNull();
      expect(await r.text()).not.toContain("secret");
    });

    it("F5: a released response keeps the origin's own headers", async () => {
      const h = make({
        origin: () => new Response("ok", { headers: { etag: '"e1"' } }),
      });
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(200);
      expect(r.headers.get("etag")).toBe('"e1"');
    });

    it("F1 point of no return: after its own settled answer, a lost or unreadable served mark still releases", async () => {
      const h = make();
      h.arb.queue("served", { status: "conflict" }, { status: "error" });
      const r1 = await h.send("/article", { "x-payment": pay() });
      expect(r1.status).toBe(200);
      expect(await r1.text()).toBe("paid content");
      const r2 = await h.send("/article", { "x-payment": pay() });
      expect(r2.status).toBe(200);
      const post = await h.send(
        "/article",
        { "x-payment": pay() },
        { method: "POST" },
      );
      expect(post.status).toBe(200);
    });

    it("E3 L1: request mismatches are throttled per client IP, never per payer", async () => {
      const h = make();
      for (let i = 0; i < 10; i++)
        h.arb.queue("verify", { status: "conflict" });
      const ip = { "cf-connecting-ip": "198.51.100.7" };
      for (let i = 0; i < 10; i++)
        expect(
          (await h.send("/article", { ...ip, "x-payment": pay() })).status,
        ).toBe(402);
      const throttled = await h.send("/article", { ...ip, "x-payment": pay() });
      expect((await bodyOf(throttled)).error).toMatch(/settlement is busy/);
      // Another client paying with the same payer is not locked out.
      const other = await h.send("/article", {
        "cf-connecting-ip": "203.0.113.9",
        "x-payment": pay(),
      });
      expect(other.status).toBe(200);
    });

    it("F2: a free path with a payment header passes, and a human is unaffected", async () => {
      const h = make();
      expect((await h.send("/free", { "x-payment": pay() })).status).toBe(200);
      expect(h.arb.calls).toHaveLength(0);
    });
  });
}

describe("spec 187 (hono only)", () => {
  it("F1(c): a handler throw is the origin's error: zero settles, no charge", async () => {
    const h = honoHarness({
      origin: () => {
        throw new Error("origin bug");
      },
    });
    const r = await h.send("/article", { "x-payment": pay() });
    expect(r.status).toBe(500);
    expect(h.arb.ops("settle")).toHaveLength(0);
  });

  it("F1(c)/F5: an error handler that answers 200 while c.error is set is withheld: handler-error", async () => {
    const arb = new FakeArbiter();
    const app = new Hono();
    app.onError((_e, c) => c.text("looks fine", 200));
    app.use(
      fareseal({
        config: toml(),
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: { client: arb.client, verifyLocal: verifyProof },
      }),
    );
    app.get("*", () => {
      throw new Error("origin bug");
    });
    const r = await app.request(`${SITE}/article`, {
      headers: { ...agent(), "x-payment": pay() },
    });
    expect(r.status).toBe(402);
    expect(((await r.json()) as { error: string }).error).toMatch(
      /site answered with an error/,
    );
    expect(arb.ops("settle")).toHaveLength(0);
  });

  it("F2: a throw on the retry path before the lookup answers: settle-unconfirmed", async () => {
    const h = honoHarness();
    h.arb.queue("verify", { status: "ok", data: { answer: "unknown" } });
    h.arb.queue("lookup", "throw");
    const r = await h.send("/article", { "x-payment": pay() });
    expect(r.status).toBe(402);
    const b = await bodyOf(r);
    expect(b.error).toMatch(/do not sign a new payment/);
    expect(b.accepts).toBeUndefined();
  });

  it("F2: a throw on the retry path for a settled payment: retry-error, never the offer", async () => {
    const h = honoHarness();
    const p = pay();
    const binding = await requestBinding(
      requestBindingInputOf(`${SITE}/article`, "GET"),
    );
    h.arb.seed(p, { state: "settled", binding });
    h.arb.queue("retry-slot", "throw");
    const r = await h.send("/article", { "x-payment": p });
    expect(r.status).toBe(402);
    const b = await bodyOf(r);
    expect(b.error).toMatch(/may have settled/);
    expect(b.accepts).toBeUndefined();
  });

  it("E5: a run that throws after a take calls neither keep nor return", async () => {
    const h = honoHarness();
    const p = pay();
    const binding = await requestBinding(
      requestBindingInputOf(`${SITE}/article`, "GET"),
    );
    h.arb.seed(p, { state: "settled", binding });
    h.arb.queue("served", "throw");
    const r = await h.send("/article", { "x-payment": p });
    expect(r.status).toBe(402);
    expect((await bodyOf(r)).error).toMatch(/may have settled/);
    const slotCalls = h.arb.ops("retry-slot").map((c) => c.body.action);
    expect(slotCalls).toEqual(["take"]);
    // The slot stays held until its lease converts it.
    expect(h.arb.row(p)?.slots.size).toBe(1);
  });

  it("F2: a throw in the F0 verify call (before any settle) answers the offer", async () => {
    const h = honoHarness();
    h.arb.queue("verify", "throw");
    const r = await h.send("/article", { "x-payment": pay() });
    expect(r.status).toBe(402);
    expect((await bodyOf(r)).accepts).toHaveLength(1);
    expect(h.originCalls()).toBe(0);
  });

  it("F2: a throw while the settle is in flight is settle-unconfirmed", async () => {
    const h = honoHarness();
    h.arb.queue("settle", "throw");
    const r = await h.send("/article", { "x-payment": pay() });
    expect(r.status).toBe(402);
    const b = await bodyOf(r);
    expect(b.error).toMatch(/do not sign a new payment/);
    expect(b.accepts).toBeUndefined();
  });

  it("F1(i): a throw after a settled answer (served CAS) still releases the body", async () => {
    const h = honoHarness();
    h.arb.queue("served", "throw");
    const r = await h.send("/article", { "x-payment": pay() });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("paid content");
  });

  it("F2: a verifyLocal that throws gives the normal offer, no handler, no settle", async () => {
    const arb = new FakeArbiter();
    const app = new Hono();
    let calls = 0;
    app.use(
      fareseal({
        config: toml(),
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: arb.client,
          verifyLocal: () => {
            throw new Error("adapter bug");
          },
        },
      }),
    );
    app.get("*", () => {
      calls += 1;
      return new Response("content");
    });
    const r = await app.request(`${SITE}/article`, {
      headers: { ...agent(), "x-payment": pay() },
    });
    expect(r.status).toBe(402);
    expect(((await r.json()) as { accepts?: unknown[] }).accepts).toHaveLength(
      1,
    );
    expect(calls).toBe(0);
    expect(arb.calls).toHaveLength(0);
  });

  it("makeArbiterClient: 200 envelope is ok, 409 is conflict, anything else is error, never a throw", async () => {
    const arb = new FakeArbiter();
    const c = makeArbiterClient({
      url: `${ARBITER_URL}/`,
      token: arb.token,
      fetch: arb.fetch,
    });
    expect(await c("lookup", { payment: pay(), price_usd: "0.001" })).toEqual({
      status: "ok",
      data: { answer: "unused" },
    });
    arb.queue("verify", { status: "conflict" });
    expect(await c("verify", {})).toEqual({ status: "conflict" });
    const bad = makeArbiterClient({
      url: ARBITER_URL,
      token: "wrong",
      fetch: arb.fetch,
    });
    expect(await bad("lookup", {})).toEqual({ status: "error" });
    const thrown = makeArbiterClient({
      url: ARBITER_URL,
      token: "t",
      fetch: () => Promise.reject(new Error("down")),
    });
    expect(await thrown("settle", {})).toEqual({ status: "error" });
    const notEnvelope = makeArbiterClient({
      url: ARBITER_URL,
      token: "t",
      fetch: async () =>
        new Response(JSON.stringify({ data: { answer: "settled" } })),
    });
    expect(await notEnvelope("settle", {})).toEqual({ status: "error" });
  });

  it("F1(j): with no arbiter configured the flow is today's settle-then-serve", async () => {
    const app = new Hono();
    const order: string[] = [];
    app.use(
      fareseal({
        config: toml(),
        x402: {
          buildOffer,
          verifyProof: (xp, cfg, o) => {
            order.push("verify+settle");
            return { ...verifyProof(xp, cfg, o), transaction: TX_A };
          },
          settles: true,
        },
      }),
    );
    app.get("*", () => {
      order.push("handler");
      return new Response("content");
    });
    const r = await app.request(`${SITE}/article`, {
      headers: { ...agent(), "x-payment": pay() },
    });
    expect(r.status).toBe(200);
    expect(order).toEqual(["verify+settle", "handler"]);
  });
});

describe("spec 187 Pages broken state (II.6/II.7)", () => {
  const broken = () =>
    createPagesMiddleware({
      config: () => {
        throw new ConfigError("bad toml");
      },
      arbiter: { url: ARBITER_URL },
      fetch: async () => new Response("{}"),
    });
  const run = (path: string, headers: Record<string, string>) => {
    let nexts = 0;
    return broken()({
      request: new Request(`${SITE}${path}`, {
        headers: { ...agent(), ...headers },
      }),
      env: {},
      next: async () => {
        nexts += 1;
        expect(nexts).toBe(1);
        return new Response("origin");
      },
    });
  };

  it("/robots.txt passes with a ConfigError, payment header or not", async () => {
    expect((await run("/robots.txt", {})).status).toBe(200);
    expect((await run("/robots.txt", { "x-payment": pay() })).status).toBe(200);
  });

  it("a payment header on any other path (a free path included) gets 503", async () => {
    for (const path of ["/article", "/free"])
      for (const h of ["x-payment", "payment-signature"]) {
        const r = await run(path, { [h]: pay() });
        expect(r.status).toBe(503);
        expect(await r.text()).not.toBe("origin");
      }
  });

  it("no payment header: the ConfigError still surfaces", async () => {
    await expect(run("/article", {})).rejects.toThrow(ConfigError);
  });
});
