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
  toBase64Url,
} from "@tunnelmindai/fareseal-core";
import {
  fareseal,
  makeArbiterClient,
  UNCHARGED_PER_PAYMENT,
} from "@tunnelmindai/fareseal-hono";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeArbiter, TX_A } from "../../hono/test/fixtures/arbiter.js";
import { createPagesMiddleware } from "../src/index.js";
import { agent, toml } from "./helpers.js";
import {
  ADAPTERS,
  ARBITER_URL,
  bodyOf,
  CLAIM,
  gate,
  nowS,
  pagesHarness,
  paidHeader,
  pay,
  SITE,
} from "./paid-harness.js";

const bindingOf = (path: string, method = "GET") =>
  requestBinding(requestBindingInputOf(`${SITE}${path}`, method));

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

    it("F1(k)/F4: A unknown, the tx lands, B resolves it through the lookup (data-api's path) and is served once; a third attempt is already-served", async () => {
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

    it("F1 point of no return: after its own settled answer, an unreadable served mark still releases", async () => {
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

    it("L1 decision on #25 (7.3 table, E3): after its own settled answer, a definite already-served withholds", async () => {
      const h = make();
      h.arb.queue(
        "served",
        { status: "ok", data: { answer: "already-served" } },
        { status: "ok", data: { answer: "already-served" } },
      );
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).error).toMatch(/already served/);
      const post = await h.send(
        "/form",
        { "x-payment": pay() },
        { method: "POST" },
      );
      expect(post.status).toBe(402);
      expect(h.originCalls()).toBe(1); // the GET ran; the POST never did
    });

    it("F1(k): the real already-settled path: B's own settle answers already-settled, B wins served; B's memory is unchanged", async () => {
      const arb = new FakeArbiter();
      const ga = gate();
      const gb = gate();
      // Each origin opens its "reached" gate: an origin runs only after its
      // F0 verify answered, so both reached = both past verify (Fable L2 /
      // Opus L-r2-1 r2 on #25: no sleep).
      const reachedA = gate();
      const reachedB = gate();
      const a = make({
        arb,
        origin: async () => {
          reachedA.open();
          await ga.wait;
          return new Response("paid content");
        },
      });
      const b = make({
        arb,
        origin: async () => {
          reachedB.open();
          await gb.wait;
          return new Response("paid content");
        },
      });
      const p = pay();
      const binding = await bindingOf("/article");
      // A's settle lands on chain but its answer is lost (unknown).
      arb.queue("settle", () => {
        arb.seed(p, { state: "settled", binding });
        return { status: "ok", data: { answer: "unknown" } };
      });
      const pa = a.send("/article", { "x-payment": p });
      const pb = b.send("/article", { "x-payment": p });
      await Promise.all([reachedA.wait, reachedB.wait]); // both past F0 verify
      expect(arb.ops("verify")).toHaveLength(2);
      ga.open();
      const ra = await pa;
      expect(ra.status).toBe(402);
      expect((await bodyOf(ra)).accepts).toBeUndefined();
      gb.open();
      const rb = await pb;
      expect(rb.status).toBe(200);
      expect(await rb.text()).toBe("paid content");
      expect(arb.ops("settle")).toHaveLength(2);
      expect(arb.row(p)?.served).toBe(true);
      // B's seenPayments was not written by another request's settle: its
      // next attempt starts at F0 verify, not at its memory's lookup.
      const before = arb.calls.length;
      const again = await b.send("/article", { "x-payment": p });
      expect(arb.calls[before]?.op).toBe("verify");
      expect((await bodyOf(again)).error).toMatch(/already served/);
    });

    it("Fable M2 on #25: a paid GET whose origin answers 204 or 205 is released with its own status and the payment response", async () => {
      for (const status of [204, 205]) {
        const h = make({
          origin: () =>
            new Response(null, { status, headers: { "x-origin": "kept" } }),
        });
        const p = pay();
        const r = await h.send("/article", { "x-payment": p });
        expect(r.status).toBe(status);
        expect(r.headers.get("x-origin")).toBe("kept");
        expect(JSON.parse(atob(paidHeader(r) ?? ""))).toMatchObject({
          success: true,
          transaction: TX_A,
        });
        expect(h.arb.row(p)?.served).toBe(true);
      }
    });

    it("F1(j): with no arbiter configured the flow is today's settle-then-serve", async () => {
      const h = make({ mode: "settle" });
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(200);
      expect(h.order).toEqual(["settle", "handler"]);
      expect(h.arb.calls).toHaveLength(0);
      expect(JSON.parse(atob(paidHeader(r) ?? ""))).toMatchObject({
        transaction: TX_A,
      });
    });

    it("E2: a settle answering failed with cause operator_fault is settle-unconfirmed, never a payer fault", async () => {
      const h = make();
      h.arb.queue("settle", {
        status: "ok",
        data: { answer: "failed", cause: "operator_fault", reason: "x" },
      });
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(402);
      const b = await bodyOf(r);
      expect(b.accepts).toBeUndefined();
      expect(b.error).toMatch(/do not sign a new payment/);
    });

    it("E5: not-settled from the take or from `served` maps to settle-unconfirmed", async () => {
      const h = make();
      const p = pay();
      h.arb.seed(p, { state: "settled", binding: await bindingOf("/article") });
      h.arb.queue("retry-slot", {
        status: "ok",
        data: { answer: "not-settled" },
      });
      const a = await h.send("/article", { "x-payment": p });
      expect((await bodyOf(a)).error).toMatch(/do not sign a new payment/);
      h.arb.queue("served", { status: "ok", data: { answer: "not-settled" } });
      const b = await h.send("/article", { "x-payment": p });
      expect(b.status).toBe(402);
      expect((await bodyOf(b)).error).toMatch(/do not sign a new payment/);
    });

    it("E3 / Fable L4: the real observer sequence: verify settled, lookup, take 409; the agent is served once", async () => {
      const h = make();
      const p = pay();
      const r = await h.send("/article", {
        "x-payment": p,
        "fareseal-claim": CLAIM,
      });
      expect(r.status).toBe(200);
      for (const claim of [undefined, "A".repeat(43)]) {
        const before = h.arb.calls.length;
        const o = await make({ arb: h.arb }).send("/article", {
          "x-payment": p,
          ...(claim ? { "fareseal-claim": claim } : {}),
        });
        expect(o.status).toBe(402);
        expect((await bodyOf(o)).error).toMatch(/do not sign a new payment/);
        expect(h.arb.calls.slice(before).map((c) => c.op)).toEqual([
          "verify",
          "lookup",
          "retry-slot",
        ]);
      }
      expect(h.originCalls()).toBe(1);
    });

    it("F3: the 64 MiB per-isolate hold cap: with two 30 MiB bodies held, a third declared 30 MiB is refused without reading", async () => {
      const g = gate();
      let n = 0;
      const MB30 = 30 * 1024 * 1024;
      // A stream's second pull means its first 30 MiB chunk was read: both
      // second pulls reached = both holding 30 MiB (no sleep).
      const consumed = [gate(), gate()];
      const h = make({
        maxResponseBytes: 32 * 1024 * 1024,
        origin: () => {
          n += 1;
          const mine = consumed[n - 1];
          let pulls = 0;
          if (n <= 2)
            return new Response(
              new ReadableStream({
                async pull(ctl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctl.enqueue(new Uint8Array(MB30));
                    return;
                  }
                  mine?.open();
                  await g.wait;
                  ctl.close();
                },
              }),
            );
          return new Response("small", {
            headers: { "content-length": String(MB30) },
          });
        },
      });
      const one = h.send("/a", { "x-payment": pay() });
      const two = h.send("/b", { "x-payment": pay() });
      await Promise.all(consumed.map((c) => c.wait)); // both holding 30 MiB
      await new Promise((r) => setImmediate(r)); // let both counts land
      const three = await h.send("/c", { "x-payment": pay() });
      expect(three.status).toBe(402);
      expect((await bodyOf(three)).error).toMatch(/exceeded the size/);
      g.open();
      expect((await one).status).toBe(200);
      expect((await two).status).toBe(200);
      expect(h.arb.ops("settle")).toHaveLength(2);
    });

    it("F4: concurrent retries in two isolates: the second gets payment-in-flight while the first holds the slot, then already-served", async () => {
      const arb = new FakeArbiter();
      const g = gate();
      const reached = gate(); // A's origin runs only after A took the slot
      const a = make({
        arb,
        origin: async () => {
          reached.open();
          await g.wait;
          return new Response("paid content");
        },
      });
      const b = make({ arb });
      const p = pay();
      arb.seed(p, { state: "settled", binding: await bindingOf("/article") });
      const pa = a.send("/article", { "x-payment": p });
      await reached.wait;
      const rb1 = await b.send("/article", { "x-payment": p });
      expect((await bodyOf(rb1)).error).toMatch(/being settled by another/);
      g.open();
      expect((await pa).status).toBe(200);
      const rb2 = await b.send("/article", { "x-payment": p });
      expect((await bodyOf(rb2)).error).toMatch(/already served/);
      expect(b.originCalls()).toBe(0);
    });

    it("F4: payer-cooldown and settle-throttled on a payment whose row is unknown are error-only, never the offer", async () => {
      const h = make();
      // Three payer faults put the payer in cooldown.
      for (let i = 0; i < 3; i++) {
        h.arb.queue("verify", {
          status: "ok",
          data: { answer: "invalid", reason: "insufficient_funds" },
        });
        await h.send("/article", { "x-payment": pay() });
      }
      const p = pay();
      h.arb.seed(p, { state: "unknown", binding: await bindingOf("/article") });
      const cool = await h.send("/article", { "x-payment": p });
      expect(cool.status).toBe(402);
      const cb = await bodyOf(cool);
      expect(cb.accepts).toBeUndefined();
      expect(cb.error).toMatch(/cooling down|retry the same payment/);

      // Drain the settle bucket (20 tokens, 5/s) with operator faults. The
      // clock is frozen so a slow runner cannot refill it mid-drain (CI
      // failed here once on c7f96c2: 25 sends took over a second).
      vi.useFakeTimers({ toFake: ["Date"] });
      const t = make();
      for (let i = 0; i < 25; i++) {
        t.arb.queue("verify", {
          status: "ok",
          data: { answer: "operator_fault" },
        });
        await t.send("/article", { "x-payment": pay() });
      }
      const q = pay();
      t.arb.seed(q, { state: "unknown", binding: await bindingOf("/article") });
      t.arb.script.verify = [];
      const busy = await t.send("/article", { "x-payment": q });
      expect(busy.status).toBe(402);
      const bb = await bodyOf(busy);
      expect(bb.accepts).toBeUndefined();
      expect(bb.error).toMatch(/settlement is busy/);
      vi.useRealTimers();
    });

    it("F4 P-L1: this isolate's own already-settled memory enters the retry path at the lookup", async () => {
      const h = make();
      const p = pay();
      expect((await h.send("/article", { "x-payment": p })).status).toBe(200);
      const before = h.arb.calls.length;
      const r = await h.send("/article", { "x-payment": p });
      expect(h.arb.calls.slice(before).map((c) => c.op)).toEqual([
        "lookup",
        "retry-slot",
      ]);
      expect((await bodyOf(r)).error).toMatch(/already served/);
    });

    it("F4: a retry past validBefore on an unknown row is settle-unconfirmed, never expired", async () => {
      const h = make();
      const p = pay({ validBefore: nowS() - 10 });
      h.arb.seed(p, { state: "unknown", binding: await bindingOf("/article") });
      const r = await h.send("/article", { "x-payment": p });
      expect(r.status).toBe(402);
      const b = await bodyOf(r);
      expect(b.accepts).toBeUndefined();
      expect(b.error).toMatch(/do not sign a new payment/);
    });

    it("F4 P-L2: three retries answered 404 or 500 keep no slot; the payment is still served once", async () => {
      let status = 404;
      const h = make({ origin: () => new Response("x", { status }) });
      const p = pay();
      h.arb.seed(p, { state: "settled", binding: await bindingOf("/article") });
      for (const s of [404, 500, 404]) {
        status = s;
        expect((await h.send("/article", { "x-payment": p })).status).toBe(s);
      }
      expect(h.arb.row(p)?.kept).toBe(0);
      expect(h.arb.row(p)?.slots.size).toBe(0);
      status = 200;
      expect((await h.send("/article", { "x-payment": p })).status).toBe(200);
      expect(h.arb.row(p)?.served).toBe(true);
    });

    it("Opus M2 on #25: the retry path's release never waits on the slot's return call", async () => {
      const h = make();
      const p = pay();
      h.arb.seed(p, { state: "settled", binding: await bindingOf("/article") });
      const inner = h.arb.client;
      h.arb.client = (op, body) =>
        op === "retry-slot" && body.action === "return"
          ? new Promise(() => {}) // never answers
          : inner(op, body);
      const r = await Promise.race([
        h.send("/article", { "x-payment": p }),
        new Promise<"stuck">((res) => setTimeout(() => res("stuck"), 1000)),
      ]);
      expect(r).not.toBe("stuck");
      expect((r as Response).status).toBe(200);
      expect(h.arb.row(p)?.served).toBe(true);
    });

    it("Fable L5 on #25: an observer's rebuilt header holds no reservation while its take is unanswered", async () => {
      const h = make();
      const p = pay();
      const first = await h.send("/article", {
        "x-payment": p,
        "fareseal-claim": CLAIM,
      });
      expect(first.status).toBe(200);
      // A second, settled-unserved payment the agent will retry.
      const q = pay();
      h.arb.seed(q, {
        state: "settled",
        binding: await bindingOf("/article"),
        claim: String(h.arb.ops("verify")[0]?.body.claim_hash),
      });
      const g = gate();
      const holding = gate();
      const inner = h.arb.client;
      let held = false;
      h.arb.client = async (op, body) => {
        if (op === "retry-slot" && body.claim_hash === null && !held) {
          held = true;
          holding.open();
          await g.wait;
        }
        return inner(op, body);
      };
      const observer = h.send("/article", { "x-payment": q }); // no claim
      await holding.wait;
      const agentRetry = await h.send("/article", {
        "x-payment": q,
        "fareseal-claim": CLAIM,
      });
      expect(agentRetry.status).toBe(200);
      g.open();
      expect((await observer).status).toBe(402);
    });

    it("Fable L5 on #25: with no client IP and no verified key, mismatches share one anonymous throttle key", async () => {
      const h = make();
      for (let i = 0; i < 10; i++)
        h.arb.queue("served", { status: "conflict" });
      for (let i = 0; i < 10; i++) {
        const p = pay();
        h.arb.seed(p, { state: "settled", binding: await bindingOf("/x") });
        await h.send("/article", { "x-payment": p });
      }
      const r = await h.send("/article", { "x-payment": pay() });
      expect((await bodyOf(r)).error).toMatch(/settlement is busy/);
      const withIp = await h.send("/article", {
        "cf-connecting-ip": "203.0.113.9",
        "x-payment": pay(),
      });
      expect(withIp.status).toBe(200);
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

// Hono only, and why: the custom onError is a Hono app's own; the Pages
// binding's verifyLocal is the package's verifyProof, never operator code;
// makeArbiterClient is the client itself. Every other throw case runs on both
// adapters in paid-faults.test.ts.
// A test that freezes Date never leaks it into the next one.
afterEach(() => {
  vi.useRealTimers();
});

describe("spec 187 (hono only)", () => {
  it("F1(c)/F5: an error handler that answers 200 while c.error is set is withheld: handler-error", async () => {
    const arb = new FakeArbiter();
    const app = new Hono();
    app.onError((_e, c) => c.text("looks fine", 200));
    app.use(
      fareseal({
        clientIp: () => "198.51.100.9", // required in arbiter mode
        config: toml(),
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: arb.client,
          verifyLocal: verifyProof,
          requestSignal: "fires-on-disconnect",
        },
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

  it("F2: a verifyLocal that throws gives the normal offer, no handler, no settle", async () => {
    const arb = new FakeArbiter();
    const app = new Hono();
    let calls = 0;
    app.use(
      fareseal({
        clientIp: () => "198.51.100.9", // required in arbiter mode
        config: toml(),
        x402: { buildOffer, verifyProof, settles: true },
        arbiter: {
          client: arb.client,
          verifyLocal: () => {
            throw new Error("adapter bug");
          },
          requestSignal: "fires-on-disconnect",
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
});

describe("spec 187 F2 (pages, the real client): a settle that times out", () => {
  it("is settle-unconfirmed; when the tx lands, the retry resolves it at the lookup and is served once", async () => {
    const h = pagesHarness();
    const real = h.arb.fetch;
    let timeouts = 0;
    h.arb.fetch = async (url, init) => {
      if (url.endsWith("/settle")) {
        timeouts += 1;
        // The row is written and the tx is pending; the answer never comes.
        const body = JSON.parse(String(init?.body)) as {
          payment: string;
          request_binding: string;
        };
        h.arb.seed(body.payment, {
          state: "unknown",
          binding: body.request_binding,
          lands: true,
        });
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return real(url, init);
    };
    const p = pay();
    const first = await h.send("/article", { "x-payment": p });
    expect(timeouts).toBe(1);
    expect(first.status).toBe(402);
    const b = await bodyOf(first);
    expect(b.accepts).toBeUndefined();
    expect(b.error).toMatch(/do not sign a new payment/);
    // The retry: this isolate remembers the unconfirmed settle, so it goes
    // to the lookup, which resolves the row; then take, handler, served.
    const before = h.arb.calls.length;
    const retry = await h.send("/article", { "x-payment": p });
    expect(retry.status).toBe(200);
    expect(await retry.text()).toBe("paid content");
    expect(h.arb.calls.slice(before).map((c) => c.op)).toEqual([
      "lookup",
      "retry-slot",
      "served",
      "retry-slot",
    ]);
    expect(timeouts).toBe(1);
    expect(h.arb.row(p)?.served).toBe(true);
  });
});

describe("spec 187 Pages broken state (II.6/II.7)", () => {
  const broken = () =>
    createPagesMiddleware({
      config: () => {
        throw new ConfigError("bad toml");
      },
      arbiter: { url: ARBITER_URL, requestSignal: "fires-on-disconnect" },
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

  it("Fable L3 on #25: Fareseal-Claim never reaches the origin on the broken-state /robots.txt path", async () => {
    let seen: Request | undefined;
    const request = new Request(`${SITE}/robots.txt`, {
      headers: { ...agent(), "fareseal-claim": CLAIM },
    });
    const r = await broken()({
      request,
      env: {},
      next: async (req?: Request) => {
        // context.next() with no argument forwards the original request.
        seen = req ?? request;
        return new Response("origin");
      },
    });
    expect(r.status).toBe(200);
    expect(seen?.headers.get("fareseal-claim") ?? null).toBeNull();
  });

  it("Fable M3 on #25: arbiter mode without requestSignal refuses to start: a payment header gets 503, robots passes", async () => {
    const mw = createPagesMiddleware({
      config: toml(),
      arbiter: { url: ARBITER_URL } as never,
      fetch: async () => new Response("{}"),
    });
    const call = (path: string, headers: Record<string, string>) =>
      mw({
        request: new Request(`${SITE}${path}`, {
          headers: { ...agent(), ...headers },
        }),
        env: { FARESEAL_SETTLE_TOKEN: "t" },
        next: async () => new Response("origin"),
      });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call("/article", { "x-payment": pay() })).status).toBe(503);
    expect((await call("/robots.txt", { "x-payment": pay() })).status).toBe(
      200,
    );
    await expect(call("/article", {})).rejects.toThrow(/requestSignal/);
    err.mockRestore();
  });

  it("no payment header: the ConfigError still surfaces", async () => {
    await expect(run("/article", {})).rejects.toThrow(ConfigError);
  });

  it("Fable M1 r2 on #26: a malformed FARESEAL_SITE_KEY is the broken state, never fail-open", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // Not base64 at all; valid base64 of 31 bytes; valid base64 of 33 bytes.
    for (const bad of [
      "!!!not base64!!!",
      toBase64Url(new Uint8Array(31).fill(1)),
      toBase64Url(new Uint8Array(33).fill(1)),
    ]) {
      const mw = createPagesMiddleware({
        config: toml(),
        arbiter: { url: ARBITER_URL, requestSignal: "fires-on-disconnect" },
        fetch: async () => new Response("{}"),
      });
      let origin = 0;
      const call = (path: string, headers: Record<string, string>) =>
        mw({
          request: new Request(`${SITE}${path}`, {
            headers: { ...agent(), ...headers },
          }),
          env: { FARESEAL_SETTLE_TOKEN: "t", FARESEAL_SITE_KEY: bad },
          next: async () => {
            origin += 1;
            return new Response("paid content");
          },
        });
      expect((await call("/article", { "x-payment": pay() })).status).toBe(503);
      expect((await call("/robots.txt", {})).status).toBe(200);
      expect(origin).toBe(1); // robots only
      // An unpaid agent on a paid route: the ConfigError surfaces; the
      // origin is never reached (on main this served the content).
      await expect(call("/article", {})).rejects.toThrow(/FARESEAL_SITE_KEY/);
      expect(origin).toBe(1);
    }
    err.mockRestore();
  });
});
