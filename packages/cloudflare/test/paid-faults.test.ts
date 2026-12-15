// Spec 187 Rule B (section 8 F2, constitution II.6 as amended) and F1(i):
// throws in Fareseal's OWN code, injected at named points, on BOTH adapters
// (F5). The injection wraps three exports, for this file only:
//   - core's `decide` (before it runs: a throw in identify/decide; after it
//     returns: a throw after the payment step, e.g. recordPaid/record);
//   - core's `buildOfferBody` and the x402 adapter's `buildOffer` (the
//     offer and its fallbacks);
//   - hono's `makeArbiterClient`, so a Pages arbiter call can throw where
//     the real client never would (the Hono harness throws via the fake).
// Every fault is armed per test and disarmed after it. TEST ONLY.
import { afterEach, describe, expect, it, vi } from "vitest";
import { buyerPayV2 } from "../../adapter-x402/test/fixtures/v2-buyer.js";
import { type FakeArbiter, TX_A } from "../../hono/test/fixtures/arbiter.js";
import { human, toml } from "./helpers.js";
import {
  ADAPTERS,
  bodyOf,
  nowS,
  paidHeader,
  pay,
  SITE,
  tomlV2,
} from "./paid-harness.js";

const bindingOf = async (path: string, method = "GET") => {
  const core = await vi.importActual<
    typeof import("@tunnelmindai/fareseal-core")
  >("@tunnelmindai/fareseal-core");
  return core.requestBinding(
    core.requestBindingInputOf(`${SITE}${path}`, method),
  );
};

const faults = vi.hoisted(() => ({
  beforeDecide: false,
  afterPaidDecide: false,
  /** decide() answers a voucher pass (a stray payment header beside it). */
  voucherPass: false,
  buildOfferBody: false,
  buildOffer: false,
  /** Pages: arbiter ops whose next call throws in the client. */
  clientThrow: [] as string[],
}));

vi.mock("@tunnelmindai/fareseal-core", async (orig) => {
  const m = await orig<typeof import("@tunnelmindai/fareseal-core")>();
  return {
    ...m,
    decide: async (...a: Parameters<typeof m.decide>) => {
      if (faults.beforeDecide) throw new Error("injected: identify/decide");
      const d = await m.decide(...a);
      if (faults.voucherPass)
        return {
          action: "pass" as const,
          reason: "voucher" as const,
          identity: d.identity,
          voucher: "v1.injected",
        };
      if (
        faults.afterPaidDecide &&
        d.action === "pass" &&
        d.reason === "paid" &&
        !d.deferred
      )
        throw new Error("injected: after the paid decision (recordPaid)");
      return d;
    },
    buildOfferBody: (...a: Parameters<typeof m.buildOfferBody>) => {
      if (faults.buildOfferBody) throw new Error("injected: buildOfferBody");
      return m.buildOfferBody(...a);
    },
  };
});

vi.mock("@tunnelmindai/fareseal-adapter-x402", async (orig) => {
  const m = await orig<typeof import("@tunnelmindai/fareseal-adapter-x402")>();
  return {
    ...m,
    buildOffer: (...a: Parameters<typeof m.buildOffer>) => {
      if (faults.buildOffer) throw new Error("injected: buildOffer");
      return m.buildOffer(...a);
    },
  };
});

vi.mock("@tunnelmindai/fareseal-hono", async (orig) => {
  const m = await orig<typeof import("@tunnelmindai/fareseal-hono")>();
  return {
    ...m,
    makeArbiterClient: (o: Parameters<typeof m.makeArbiterClient>[0]) => {
      const inner = m.makeArbiterClient(o);
      return async (
        op: Parameters<typeof inner>[0],
        body: Parameters<typeof inner>[1],
      ) => {
        const i = faults.clientThrow.indexOf(op);
        if (i >= 0) {
          faults.clientThrow.splice(i, 1);
          throw new Error(`injected: ${op} throw`);
        }
        return inner(op, body);
      };
    },
  };
});

afterEach(() => {
  faults.beforeDecide = false;
  faults.afterPaidDecide = false;
  faults.voucherPass = false;
  faults.buildOfferBody = false;
  faults.buildOffer = false;
  faults.clientThrow = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** console.error, silenced, to see which branch answered. */
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
const ruleBFired = (spy: ReturnType<typeof quiet>) =>
  spy.mock.calls.some((c) => String(c[0]).includes("(Rule B)"));

/** Headers.set throws for one header name (a throw in Fareseal's own code). */
function headerThrows(name: string) {
  const real = Headers.prototype.set;
  vi.spyOn(Headers.prototype, "set").mockImplementation(function (
    this: Headers,
    k: string,
    v: string,
  ) {
    if (k.toLowerCase() === name) throw new Error(`injected: set ${name}`);
    return real.call(this, k, v);
  });
}

const decoded = (r: Response) =>
  JSON.parse(atob(paidHeader(r) ?? "")) as { transaction: string };

/**
 * The next `op` call throws in the arbiter client: the fake's own client on
 * Hono, the wrapped makeArbiterClient on Pages (whose real client never
 * throws, so this is the only way to reach these Rule B phases there).
 */
function throwOn(adapter: string, h: { arb: FakeArbiter }, op: string) {
  if (adapter === "hono") h.arb.queue(op as "verify", "throw");
  else faults.clientThrow.push(op);
}

const SIG_ONLY = (p: string) => ({ "payment-signature": p });

for (const [name, make] of ADAPTERS) {
  describe(`spec 187 Rule B faults (${name})`, () => {
    it("H1(a) regression: no arbiter, a throw after a settled verify serves the origin once, never the offer", async () => {
      const h = make({ mode: "settle" });
      faults.afterPaidDecide = true;
      const err = quiet();
      const r = await h.send("/article", { "x-payment": pay() });
      expect(ruleBFired(err)).toBe(true);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("paid content");
      expect(h.settles()).toBe(1);
      expect(h.originCalls()).toBe(1);
      expect(decoded(r).transaction).toBe(TX_A);
    });

    it("H1(b) regression: arbiter POST, a throw after the settle and `served` runs the origin once, never an empty 200", async () => {
      const h = make();
      faults.afterPaidDecide = true;
      const err = quiet();
      const p = pay();
      const r = await h.send("/form", { "x-payment": p }, { method: "POST" });
      expect(ruleBFired(err)).toBe(true);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("paid content");
      expect(h.settles()).toBe(1);
      expect(h.arb.row(p)?.served).toBe(true);
      expect(h.originCalls()).toBe(1);
      expect(decoded(r).transaction).toBe(TX_A);
    });

    it("Rule B: a throw in identify/decide on a paid GET answers the offer; no handler, no settle", async () => {
      const h = make();
      faults.beforeDecide = true;
      const err = quiet();
      const r = await h.send("/article", { "x-payment": pay() });
      expect(ruleBFired(err)).toBe(true);
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).accepts).toBeDefined();
      expect(h.originCalls()).toBe(0);
      expect(h.settles()).toBe(0);
    });

    it("Rule B: when the offer body cannot be built, the static bare 402", async () => {
      const h = make();
      faults.beforeDecide = true;
      faults.buildOfferBody = true;
      quiet();
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(402);
      const b = await bodyOf(r);
      expect(b.error).toBe("payment required");
      expect(b.accepts).toBeUndefined();
      expect(h.originCalls()).toBe(0);
    });

    it("Rule B: when the adapter's buildOffer throws, the static bare 402", async () => {
      const h = make();
      faults.beforeDecide = true;
      faults.buildOffer = true;
      quiet();
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).error).toBe("payment required");
      expect(h.originCalls()).toBe(0);
    });

    it("Rule B: when even the bare 402 cannot be built, a static 503", async () => {
      const h = make();
      faults.beforeDecide = true;
      faults.buildOfferBody = true;
      quiet();
      const Real = Response;
      class No402 extends Real {
        constructor(b?: BodyInit | null, i?: ResponseInit) {
          if (i?.status === 402) throw new Error("injected: 402 Response");
          super(b, i);
        }
      }
      vi.stubGlobal("Response", No402);
      const r = await h.send("/article", { "x-payment": pay() });
      vi.unstubAllGlobals();
      expect(r.status).toBe(503);
      expect(h.originCalls()).toBe(0);
    });

    it("Rule B: v2 off, a lone PAYMENT-SIGNATURE is still a payment header: a throw answers the offer, not the origin", async () => {
      const h = make();
      faults.beforeDecide = true;
      quiet();
      const r = await h.send("/article", SIG_ONLY(pay()));
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).accepts).toBeDefined();
      expect(h.originCalls()).toBe(0);
    });

    it("Rule B: both payment headers, a throw answers the offer, not the origin", async () => {
      const h = make();
      faults.beforeDecide = true;
      quiet();
      const p = pay();
      const r = await h.send("/article", {
        "x-payment": p,
        "payment-signature": p,
      });
      expect(r.status).toBe(402);
      expect(h.originCalls()).toBe(0);
    });

    it("Rule B (F2): observe mode with a payment header fails open to the origin", async () => {
      const h = make({
        config: toml().replace('mode = "toll"', 'mode = "observe"'),
      });
      faults.beforeDecide = true;
      const err = quiet();
      const r = await h.send("/article", { "x-payment": pay() });
      expect(ruleBFired(err)).toBe(false);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("paid content");
      expect(h.settles()).toBe(0);
    });

    it("Rule B (F2): a voucher pass with a stray payment header: a throw after the pass serves the origin", async () => {
      const h = make();
      faults.voucherPass = true;
      headerThrows("fareseal-voucher");
      const err = quiet();
      const r = await h.send("/article", { "x-payment": pay() });
      expect(ruleBFired(err)).toBe(false);
      expect(r.status).toBe(200);
      expect(h.originCalls()).toBe(1);
    });

    it("Rule B (F2): a human HEAD with a payment header passes before step 6; a throw after it serves the origin", async () => {
      const h = make();
      headerThrows("fareseal-voucher"); // not reached: a human pass sets none
      faults.beforeDecide = false;
      const p = pay();
      const r = await h.send(
        "/article",
        { ...human(), "x-payment": p },
        { method: "HEAD" },
      );
      expect(r.status).toBe(200);
      expect(h.settles()).toBe(0);
    });

    it("Fable M1 on #25 (II.7): /robots.txt and a free path with a payment header serve the site when Fareseal throws", async () => {
      for (const path of ["/robots.txt", "/free", "/docs/a"]) {
        const h = make();
        faults.beforeDecide = true;
        const err = quiet();
        const r = await h.send(path, { "x-payment": pay() });
        expect(ruleBFired(err)).toBe(false);
        expect(r.status).toBe(200);
        expect(h.originCalls()).toBe(1);
        expect(h.settles()).toBe(0);
        err.mockRestore();
      }
    });

    it("F1(i): a throw setting the payment-response header after a settled GET still releases the body", async () => {
      const h = make();
      headerThrows("x-payment-response");
      quiet();
      const p = pay();
      const r = await h.send("/article", { "x-payment": p });
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("paid content");
      expect(h.settles()).toBe(1);
      expect(h.arb.row(p)?.served).toBe(true);
    });

    it("F1(i): a throw in the `served` call after an own `settled` still releases the body", async () => {
      const h = make();
      throwOn(name, h, "served");
      quiet();
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(200);
      expect(await r.text()).toBe("paid content");
      expect(decoded(r).transaction).toBe(TX_A);
    });

    it("F2: a throw in the F0 verify call (before any settle) answers the offer", async () => {
      const h = make();
      throwOn(name, h, "verify");
      quiet();
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).accepts).toBeDefined();
      expect(h.originCalls()).toBe(0);
      expect(h.settles()).toBe(0);
    });

    it("F2: a throw while the settle is in flight is settle-unconfirmed, never the offer", async () => {
      const h = make();
      throwOn(name, h, "settle");
      quiet();
      const r = await h.send("/article", { "x-payment": pay() });
      expect(r.status).toBe(402);
      const b = await bodyOf(r);
      expect(b.accepts).toBeUndefined();
      expect(b.error).toMatch(/may have settled|not confirmed|unconfirmed/i);
    });

    it("F2: a throw on the retry path before the lookup answers is settle-unconfirmed", async () => {
      const h = make();
      const p = pay();
      h.arb.seed(p, { state: "settled", binding: await bindingOf("/article") });
      throwOn(name, h, "lookup");
      quiet();
      const r = await h.send("/article", { "x-payment": p });
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).accepts).toBeUndefined();
      expect(h.originCalls()).toBe(0);
    });

    it("Fable L6 on #25: a throw in the slot take (before a binding-checked answer) is settle-unconfirmed", async () => {
      const h = make();
      const p = pay();
      h.arb.seed(p, { state: "settled", binding: await bindingOf("/article") });
      throwOn(name, h, "retry-slot");
      quiet();
      const r = await h.send("/article", { "x-payment": p });
      const b = await bodyOf(r);
      expect(r.status).toBe(402);
      expect(b.accepts).toBeUndefined();
      expect(b.error).not.toMatch(/retry/i);
      expect(h.originCalls()).toBe(0);
    });

    it("F2: a throw after the take answered, for a settled payment, is retry-error, never the offer", async () => {
      const h = make();
      const p = pay();
      h.arb.seed(p, { state: "settled", binding: await bindingOf("/article") });
      throwOn(name, h, "served");
      quiet();
      const r = await h.send("/article", { "x-payment": p });
      expect(r.status).toBe(402);
      const b = await bodyOf(r);
      expect(b.accepts).toBeUndefined();
      expect(b.error).toMatch(/may have settled/);
    });

    it("F2: a memory-entered retry whose lookup says unused, then throws, gets the offer", async () => {
      const h = make();
      const p = pay();
      // First request: the settle cannot be read, so the isolate remembers it.
      h.arb.queue("settle", { status: "error" });
      quiet();
      expect((await h.send("/article", { "x-payment": p })).status).toBe(402);
      // Past the reservation's TTL (55 s), inside the 10 min memory: the
      // retry is memory-entered; the lookup says unused (no row), then F0
      // verify throws.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 60_000);
      throwOn(name, h, "verify");
      const r = await h.send("/article", { "x-payment": p });
      vi.useRealTimers();
      expect(h.arb.ops("lookup").length).toBeGreaterThan(0);
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).accepts).toBeDefined();
    });

    it("E5: a run that throws after a take calls neither keep nor return (the lease converts the slot)", async () => {
      const h = make();
      const p = pay();
      h.arb.seed(p, { state: "settled", binding: await bindingOf("/article") });
      throwOn(name, h, "served");
      quiet();
      const r = await h.send("/article", { "x-payment": p });
      expect(r.status).toBe(402);
      expect((await bodyOf(r)).error).toMatch(/may have settled/);
      const slotCalls = h.arb.ops("retry-slot").map((c) => c.body.action);
      expect(slotCalls).toEqual(["take"]);
      expect(h.arb.row(p)?.slots.size).toBe(1);
    });

    it("F2 (v1): an X-PAYMENT whose F0 verify throws gets the offer; whose settle throws gets settle-unconfirmed", async () => {
      const h = make({ config: tomlV2() });
      throwOn(name, h, "verify");
      quiet();
      const a = await h.send("/article", { "x-payment": pay() });
      expect(a.status).toBe(402);
      expect((await bodyOf(a)).accepts).toBeDefined();
      throwOn(name, h, "settle");
      const b = await h.send("/article", { "x-payment": pay() });
      expect(b.status).toBe(402);
      expect((await bodyOf(b)).accepts).toBeUndefined();
    });

    it("F2 (v2 test mode): a PAYMENT-SIGNATURE whose F0 verify throws gets the offer; whose settle throws gets settle-unconfirmed; a clean one is served", async () => {
      const h = make({ config: tomlV2() });
      const offer = await h.send("/article");
      const required = offer.headers.get("payment-required");
      expect(required).not.toBeNull();
      const v2pay = (hex: string) =>
        buyerPayV2(required, { nowS: nowS(), nonceHex: hex.repeat(32) });
      throwOn(name, h, "verify");
      quiet();
      const a = await h.send("/article", SIG_ONLY(v2pay("a1")));
      expect(a.status).toBe(402);
      expect((await bodyOf(a)).accepts).toBeDefined();
      expect(h.originCalls()).toBe(0);
      throwOn(name, h, "settle");
      const b = await h.send("/article", SIG_ONLY(v2pay("b2")));
      expect(b.status).toBe(402);
      expect((await bodyOf(b)).accepts).toBeUndefined();
      const c = await h.send("/article", SIG_ONLY(v2pay("c3")));
      expect(c.status).toBe(200);
      expect(c.headers.get("payment-response")).not.toBeNull();
    });

    it("F1(c)/F5: an origin (context.next) that throws: no settle, no charge, the origin's error", async () => {
      const h = make({
        origin: () => {
          throw new Error("origin bug");
        },
      });
      quiet();
      const p = pay();
      const r = await h.send("/article", { "x-payment": p }).catch((e) => e);
      expect(h.settles()).toBe(0);
      expect(h.arb.row(p)).toBeUndefined();
      if (r instanceof Response) expect(r.status).toBe(500);
      else expect(String(r)).toMatch(/origin bug/);
    });

    it("Fable L2 on #25: a non-Error throw from the origin after a paid pass propagates, as on main", async () => {
      const h = make({
        mode: "settle",
        origin: () => {
          throw "a string";
        },
      });
      quiet();
      await expect(h.send("/article", { "x-payment": pay() })).rejects.toBe(
        "a string",
      );
      expect(h.settles()).toBe(1);
    });
  });
}
