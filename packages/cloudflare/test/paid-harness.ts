// Spec 187 F5: one harness for the F1-F4 tests, run against BOTH adapters:
// the Hono middleware with an injected arbiter client, and the Cloudflare
// Pages wrapper with `arbiter: { url }` over a routed fetch. The arbiter is
// the in-memory fake (hono/test/fixtures/arbiter.ts): testnet payments, no
// chain, no facilitator, no network. `mode: "settle"` is the no-arbiter flow
// (today's settle-then-serve): Hono with a settling verifier, Pages with
// `settle: { url }` over a fake settle route. TEST ONLY.
import {
  buildOffer,
  verifyProof,
  x402v2,
} from "@tunnelmindai/fareseal-adapter-x402";
import { fareseal } from "@tunnelmindai/fareseal-hono";
import { Hono } from "hono";
import { expect } from "vitest";
import {
  makeAuth,
  payment,
  signAuth,
} from "../../adapter-x402/test/fixtures/payment.js";
import { FakeArbiter, TX_A } from "../../hono/test/fixtures/arbiter.js";
import { createPagesMiddleware } from "../src/index.js";
import { agent, toml } from "./helpers.js";

export const ARBITER_URL = "https://data.example/v1/fareseal/arbiter";
export const SETTLE_URL = "https://data.example/v1/fareseal/settle";
export const SITE = "https://site.example";
export const CLAIM = "69hfZ9NKjfBy4Q83VNHAtzOR1hLkhABvUWVXrICDL7k";

export const nowS = () => Math.floor(Date.now() / 1000);
let nonceSeq = 0;
/** A valid testnet payment at the price (0.001 = 1000 atomics), unique nonce. */
export function pay(
  o: { value?: string; validBefore?: number; nonce?: string } = {},
) {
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

export type Origin = (req: Request) => Response | Promise<Response>;

export interface Harness {
  arb: FakeArbiter;
  /** Calls to the origin handler (the order log records "handler"). */
  originCalls: () => number;
  /** Settles that moved money: arbiter `settle` calls, or settle-route POSTs. */
  settles: () => number;
  seen: Request[];
  order: string[];
  waits: Promise<unknown>[];
  send(
    path: string,
    headers?: Record<string, string>,
    init?: { method?: string; signal?: AbortSignal },
  ): Promise<Response>;
}

export interface Make {
  origin?: Origin;
  arb?: FakeArbiter;
  handlerBudgetMs?: number;
  maxResponseBytes?: number;
  /** "arbiter" (default): spec 187's flow. "settle": today's, no arbiter. */
  mode?: "arbiter" | "settle";
  /** The runtime keep-alive (default: collect into `waits`). */
  waitUntil?: (p: Promise<unknown>) => void;
  /** Extra TOML appended to the config (e.g. `mode = "observe"` overrides). */
  config?: string;
}

function hookOrder(arb: FakeArbiter, order: string[]) {
  const inner = arb.client;
  arb.client = async (op, body) => {
    order.push(op);
    return inner(op, body);
  };
}

export function honoHarness(m: Make = {}): Harness {
  const arb = m.arb ?? new FakeArbiter();
  const order: string[] = [];
  hookOrder(arb, order);
  const seen: Request[] = [];
  const waits: Promise<unknown>[] = [];
  let calls = 0;
  let routeSettles = 0;
  const origin = m.origin ?? (() => new Response("paid content"));
  const app = new Hono();
  app.use(
    fareseal({
      config: m.config ?? toml(),
      clientIp: (c) => c.req.header("cf-connecting-ip"),
      ...(m.mode === "settle"
        ? {
            x402: {
              buildOffer,
              settles: true,
              verifyProof: (p, cfg, o) => {
                const r = verifyProof(p, cfg, o);
                if (!r.ok) return r;
                routeSettles += 1;
                order.push("settle");
                return { ...r, transaction: TX_A };
              },
            },
          }
        : {
            // v2 as the Pages binding wires it: read only under
            // [toll.x402] v2_test_mode.
            x402: { buildOffer, verifyProof, settles: true, v2: x402v2 },
            arbiter: {
              client: (op, body) => arb.client(op, body),
              verifyLocal: verifyProof,
              requestSignal: "fires-on-disconnect" as const,
              ...(m.handlerBudgetMs
                ? { handlerBudgetMs: m.handlerBudgetMs }
                : {}),
              ...(m.maxResponseBytes
                ? { maxResponseBytes: m.maxResponseBytes }
                : {}),
            },
          }),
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
    settles: () => arb.ops("settle").length + routeSettles,
    send: async (path, headers = {}, init = {}) =>
      app.request(
        `${SITE}${path}`,
        {
          method: init.method ?? "GET",
          headers: { ...agent(), ...headers },
          ...(init.signal ? { signal: init.signal } : {}),
        },
        { WAIT_UNTIL: m.waitUntil ?? ((p: Promise<unknown>) => waits.push(p)) },
      ),
  };
}

export function pagesHarness(m: Make = {}): Harness {
  const arb = m.arb ?? new FakeArbiter();
  const order: string[] = [];
  hookOrder(arb, order);
  const seen: Request[] = [];
  const waits: Promise<unknown>[] = [];
  let calls = 0;
  let routeSettles = 0;
  const origin = m.origin ?? (() => new Response("paid content"));
  const settleRoute = async (): Promise<Response> => {
    routeSettles += 1;
    order.push("settle");
    return new Response(
      JSON.stringify({
        ok: true,
        data: { settled: true, payer: "0xabc", tx: TX_A },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const mw = createPagesMiddleware({
    config: m.config ?? toml(),
    ...(m.mode === "settle"
      ? { settle: { url: SETTLE_URL } }
      : {
          arbiter: {
            url: ARBITER_URL,
            requestSignal: "fires-on-disconnect" as const,
            ...(m.handlerBudgetMs
              ? { handlerBudgetMs: m.handlerBudgetMs }
              : {}),
            ...(m.maxResponseBytes
              ? { maxResponseBytes: m.maxResponseBytes }
              : {}),
          },
        }),
    fetch: (url, init) =>
      url === SETTLE_URL ? settleRoute() : arb.fetch(url, init),
  });
  return {
    arb,
    order,
    seen,
    waits,
    originCalls: () => calls,
    settles: () => arb.ops("settle").length + routeSettles,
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
        waitUntil: m.waitUntil ?? ((p) => waits.push(p)),
      });
      return res;
    },
  };
}

export const ADAPTERS = [
  ["hono", honoHarness],
  ["pages", pagesHarness],
] as const;

export async function bodyOf(r: Response) {
  return (await r.json()) as { error?: string; accepts?: unknown[] };
}
export const paidHeader = (r: Response) => r.headers.get("x-payment-response");

/** toml() with [toll.x402] v2_test_mode on (base-sepolia only). */
export const tomlV2 = () =>
  toml().replace(/(pay_to = .*)/, "$1\nv2_test_mode = true");

/** A gate: `wait` resolves once `open` is called. */
export function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { wait, open };
}
