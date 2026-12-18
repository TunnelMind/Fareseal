// SPDX-License-Identifier: MIT
// Spec 187 F1-F5: settle after serve, with the F0 arbiter (tunnelmind-spec
// specs/187-fareseal-paid-receipt-1/spec.md, sections 7.3, 8 and Erratum 1).
// ON ONLY WHEN AN ARBITER IS CONFIGURED (7.3 "Other operators"; constitution
// I.1): without one, the binding keeps today's settle-then-serve.
//
// The money rule under every branch (7.3): an agent is offered, or told "a new
// payment is safe to sign", only when the arbiter shows that no settle of this
// authorization can still land. Anything in doubt answers error-only. Where
// the spec is silent the choice is the fail-closed one and says FAIL-CLOSED.
//
// Shape: `check()` is pipeline step 6 for one request (everything that runs
// BEFORE the handler, 7.3 "Pre-handler checks"); `finish()` runs after the
// handler for a GET (hold the 2xx, settle, `served`, release). The binding
// (index.ts) turns the reasons returned here into responses.
import {
  claimHash,
  type FaresealConfig,
  type Identity,
  requestBinding,
  requestBindingInputOf,
  thumbprintOfKey,
} from "@tunnelmindai/fareseal-core";
import type { ArbiterClient, ArbiterReply } from "./arbiter.js";
import {
  ARBITER_CALL_TIMEOUT_MS,
  ARBITER_SETTLE_TIMEOUT_MS,
} from "./arbiter.js";

/** Local x402 check: @tunnelmindai/fareseal-adapter-x402's verifyProof. */
export type LocalVerify = (
  xPayment: string,
  cfg: FaresealConfig,
  opts?: { nowS?: number },
) => { ok: boolean; payer: string | null; reason?: string };

export interface PaidFlowOptions {
  /** The F0 arbiter (makeArbiterClient). Its presence turns this flow on. */
  client: ArbiterClient;
  /**
   * Where the flow counts (filled in place, per isolate): pass your own
   * object (newPaidFlowCounters()) to read them. Counts only, no payer.
   */
  counters?: PaidFlowCounters;
  /** Local verifyProof: signature, recipient, value, asset, network, window. */
  verifyLocal: LocalVerify;
  /**
   * The operator's time cap for the handler plus reading its body (F1
   * "Budgets", F3). Default 10 s, NOT MEASURED: a judgment that a page an
   * agent pays a micro-price for is served well inside it, and it keeps
   * RESERVATION_TTL (budget + settle + 20 s = 55 s) under a minute. 1-60 s.
   */
  handlerBudgetMs?: number;
  /** Per-response hold cap (F3, 7.3). Default 8 MiB, at most 32 MiB. */
  maxResponseBytes?: number;
}

export const HANDLER_BUDGET_MS_DEFAULT = 10_000;
export const RESPONSE_CAP_DEFAULT = 8 * 1024 * 1024;
export const RESPONSE_CAP_MAX = 32 * 1024 * 1024;
/** Per isolate: held paid responses at once (7.3 buffer caps). */
export const ISOLATE_HOLD_CAP = 64 * 1024 * 1024;
/** 7.3 status classes: uncharged 3xx/304/4xx passes per signed payment. */
export const UNCHARGED_PER_PAYMENT = 3;
/** ... and per payer per UNCHARGED_WINDOW_MS per isolate (Opus L-h). */
export const UNCHARGED_PER_PAYER = 20;
export const UNCHARGED_WINDOW_MS = 600_000;
/**
 * E3 L1: request-mismatch answers per CLIENT, never per payer: a per-payer
 * limit would let an observer lock the paying agent out. A verified key is
 * the client when there is one (Opus L3 on #25: a shared egress IP must not
 * throttle it), else the IP, else one isolate-wide anonymous key (Fable L5).
 * 10 per 10 min per isolate is a judgment, NOT MEASURED; every 409 counts
 * (the arbiter's two 409s are not told apart here).
 */
export const MISMATCH_LIMIT = 10;
export const MISMATCH_WINDOW_MS = 600_000;
/**
 * The slot lease covers the handler budget plus the worst case of the calls
 * after it (Opus L2 on #25): `served`, then the slot's `return`, each up to
 * ARBITER_CALL_TIMEOUT_MS, plus 10 s of slack. 50 s with today's timeouts.
 */
export const RELEASE_MARGIN_MS = 2 * ARBITER_CALL_TIMEOUT_MS + 10_000;
// Damping, as the Cloudflare binding's settle-then-serve (ADR-004).
const DAMP_CAP = 512;
const PAYER_FAIL_LIMIT = 3;
const PAYER_COOLDOWN_MS = 600_000;
const BUCKET_CAP = 20;
const BUCKET_REFILL_PER_S = 5;
const UNCONFIRMED_TTL_MS = 600_000;

/** Rule B time phases (spec 187 section 8, F2): what a throw answers. */
export type Phase =
  /** Not yet known to reach the payment step, or fresh before the settle: offer. */
  | "fresh"
  /** Settle sent until parsed; retry path until the lookup answers; unknown: settle-unconfirmed. */
  | "doubt"
  /** Retry path after the lookup said settled: retry-error. */
  | "retry-settled"
  /** After the point of no return: the response is released whatever throws. */
  | "released";

export interface PaidInput {
  /** The v1 X-PAYMENT value (a v2 PAYMENT-SIGNATURE already turned into it). */
  xPayment: string;
  method: string;
  /** The routed request URL (spec 187 E3 L3: never X-Forwarded-Host). */
  url: string;
  identity: Identity;
  /** The raw Fareseal-Claim value, read only here (Fable N1). */
  claimToken: string | undefined;
  clientIp: string | undefined;
  /** The request asked for a protocol upgrade (refused before the handler). */
  upgrade: boolean;
  /** Payment clock, epoch seconds (tests); else wall time. */
  nowS?: number;
  /** Runtime keep-alive, so a settle before a non-GET handler survives an abort. */
  waitUntil?: ((p: Promise<unknown>) => void) | undefined;
}

interface Wire {
  request_binding: string;
  agent_thumbprint: string | null;
  claim_hash: string | null;
}

export interface Plan {
  mode: "fresh" | "retry";
  key: string;
  payer: string;
  xPayment: string;
  priceUsd: string;
  wire: Wire;
  /** The method that was hashed into the binding (Fable L4 on data-api#208). */
  method: string;
  /** Retry path: the slot id `take` returned (E4, E5). */
  slot?: string;
  /** Retry path: the tx the lookup named. */
  transaction?: string;
  /** Releases this request's reservation (idempotent). */
  release(): void;
  /** Client keys for the mismatch throttle. */
  clients: string[];
  /**
   * Set once this request's own settle answered `settled` (F1 point of no
   * return): a throw in Fareseal's code after this releases these bytes.
   */
  releasable?: { body: Uint8Array<ArrayBuffer>; transaction: string };
}

export type Check =
  /**
   * settleSent: this request's own settle call answered (settle-then-serve),
   * in doubt, or settled and then lost the served mark, so the money may
   * have moved or did (Fable M2 on #29, Opus L1 on #29).
   */
  | { kind: "refuse"; reason: string; settleSent?: true }
  /** GET: run the handler, hold its answer, then `finish`. */
  | { kind: "serve"; plan: Plan }
  /** Not GET (Q13 default): settled before the handler and marked served. */
  | { kind: "settled-before"; plan: Plan; transaction: string };

export type Finish =
  /** The origin's non-2xx passes through uncharged. */
  | { kind: "pass" }
  | { kind: "refuse"; reason: string }
  /** The point of no return: release the held body with the payment response. */
  | {
      kind: "release";
      body: Uint8Array<ArrayBuffer>;
      transaction: string;
      payer: string;
    };

export interface HeldResponse {
  status: number;
  /** c.error was set: the handler threw and the platform answered (F1(c)). */
  error: boolean;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}

export interface FinishContext {
  /** Is the client still connected (checked just before `served`)? */
  connected: () => boolean;
  /** Runtime keep-alive for the settle and its bookkeeping (F1 "waitUntil"). */
  waitUntil: ((p: Promise<unknown>) => void) | undefined;
  /** The handler deadline (ms since epoch), started before next(). */
  deadlineMs: number;
  /**
   * Spec 187 F6: called once when this request's settle answered (settled,
   * or already-settled), from inside the settle's own waitUntil promise,
   * whether or not the client is still there: the money moved, so the
   * receipt is written even when nothing is released (F4). On the retry
   * path, called once the run holds a 2xx for a payment whose row this
   * isolate's verify or lookup moved to settled (receiptLogged set). Must
   * not throw; a throw is swallowed.
   */
  onSettled?: (s: {
    own: boolean;
    transaction: string;
    receiptLogged?: boolean;
  }) => void;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const TX = /^0x[0-9a-fA-F]{64}$/;
const SLOT = /^[0-9a-f]{32}$/;
const REASON_TEXT = /^[a-z0-9_]{1,64}$/;

/** USD decimal string to 6-decimal atomics (the adapter's usdToAtomic; D-7 keeps this layer free of it). */
export function priceAtomic(price: string): bigint {
  const [whole = "0", frac = ""] = price.split(".");
  return (
    BigInt(whole) * 1_000_000n + BigInt(`${frac}000000`.slice(0, 6) || "0")
  );
}

interface Auth {
  from: string;
  nonce: string;
  value: bigint;
  validBefore: bigint;
}

/** The authorization of an X-PAYMENT value local verifyProof already parsed; null on any surprise. */
function authOf(xPayment: string): Auth | null {
  try {
    const a = (
      JSON.parse(atob(xPayment)) as {
        payload?: { authorization?: Record<string, unknown> };
      }
    ).payload?.authorization;
    if (!a || typeof a.from !== "string" || !ADDR.test(a.from)) return null;
    if (typeof a.nonce !== "string" || !/^0x[0-9a-fA-F]*$/.test(a.nonce))
      return null;
    return {
      from: a.from.toLowerCase(),
      nonce: a.nonce,
      value: BigInt(String(a.value)),
      validBefore: BigInt(String(a.validBefore)),
    };
  } catch {
    return null;
  }
}

const remember = <K, V>(map: Map<K, V>, k: K, v: V, cap = DAMP_CAP): void => {
  map.delete(k);
  map.set(k, v);
  if (map.size > cap) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
};

const answerOf = (r: ArbiterReply): string | undefined =>
  r.status === "ok" && typeof r.data.answer === "string"
    ? r.data.answer
    : undefined;

/** Per-isolate counters an operator reads (no payer, no key: counts only). */
export interface PaidFlowCounters {
  /** E5: settle answers with receipt_logged:false (data-api's record is behind). */
  receiptLoggedFalse: number;
  /**
   * F6 (Opus/Fable M1 on #26): verify or lookup answers here that moved a row
   * to settled (they carry receipt_logged), so this isolate owes the receipt.
   */
  receiptsOwed: number;
  /** ... of which a retry run here held a 2xx and handed the receipt on. */
  receiptsOwedWritten: number;
  /** F1 point of no return: throws after a settled answer that were logged and swallowed. */
  afterSettleFaults: number;
  /**
   * F4 (Opus L-r2-2 on #25): retries entered from this isolate's memory
   * (already-settled or settle-unconfirmed). By design they make no settle
   * call, so they skip the settle bucket and the payer cooldown; only the
   * arbiter's retry slot and the mismatch throttle bound them. A rate that
   * climbs here is a client hammering lookup/take with one payment.
   */
  rememberedRetries: number;
  /**
   * Spec 187 F10 (Fable L1 on #30): a non-GET whose own settle answered
   * `settled` and whose served mark was then lost (a definite
   * already-served). The payer was charged and not served, and no paid
   * receipt or PASS_PAID is written for it; this is the operator's signal.
   */
  settledNotServed: number;
}

/** A zeroed PaidFlowCounters, to pass as `arbiter.counters` and read. */
export const newPaidFlowCounters = (): PaidFlowCounters => ({
  receiptLoggedFalse: 0,
  receiptsOwed: 0,
  receiptsOwedWritten: 0,
  afterSettleFaults: 0,
  rememberedRetries: 0,
  settledNotServed: 0,
});

export class PaidFlow {
  readonly budgetMs: number;
  readonly capBytes: number;
  readonly counters: PaidFlowCounters;
  private readonly client: ArbiterClient;
  private readonly verifyLocal: LocalVerify;
  // Keyed `${payer}:${nonce as a number}`, the EIP-3009 identity.
  private readonly seen = new Map<string, string>();
  private readonly unconfirmed = new Map<string, number>();
  private readonly payerFails = new Map<
    string,
    { n: number; untilMs: number }
  >();
  private readonly inflight = new Map<string, number>();
  private readonly payerInflight = new Map<string, { atMs: number }[]>();
  private readonly bucket = { tokens: BUCKET_CAP, atMs: Date.now() };
  private readonly unchargedByPayment = new Map<string, number>();
  private readonly unchargedByPayer = new Map<
    string,
    { n: number; startMs: number }
  >();
  private readonly mismatches = new Map<
    string,
    { n: number; startMs: number }
  >();
  private held = 0;
  /**
   * F6 / Q5: payments whose row a verify or lookup answer of THIS isolate
   * moved to settled (only that call carries receipt_logged): the receipt is
   * written by the first retry run here that holds a 2xx for it.
   */
  private readonly receiptOwed = new Map<string, boolean>();

  constructor(opts: PaidFlowOptions) {
    this.counters = opts.counters ?? newPaidFlowCounters();
    this.client = opts.client;
    this.verifyLocal = opts.verifyLocal;
    const budget = opts.handlerBudgetMs ?? HANDLER_BUDGET_MS_DEFAULT;
    if (!Number.isSafeInteger(budget) || budget < 1_000 || budget > 60_000)
      throw new Error("paid flow: handlerBudgetMs must be 1000-60000");
    const cap = opts.maxResponseBytes ?? RESPONSE_CAP_DEFAULT;
    if (!Number.isSafeInteger(cap) || cap < 1 || cap > RESPONSE_CAP_MAX)
      throw new Error("paid flow: maxResponseBytes must be 1 byte to 32 MiB");
    this.budgetMs = budget;
    this.capBytes = cap;
  }

  /** F1 "Budgets": handler budget + settle timeout + 20 s. */
  get reservationTtlMs(): number {
    return this.budgetMs + ARBITER_SETTLE_TIMEOUT_MS + 20_000;
  }

  /** Note an answer that moved a row to settled (it carries receipt_logged). */
  private oweReceipt(key: string, data: Record<string, unknown>): void {
    if (typeof data.receipt_logged !== "boolean") return;
    if (!this.receiptOwed.has(key)) this.counters.receiptsOwed += 1;
    remember(this.receiptOwed, key, data.receipt_logged);
  }

  /** @internal test hook: the sizes of the per-isolate maps. */
  _sizes() {
    return {
      seen: this.seen.size,
      unconfirmed: this.unconfirmed.size,
      payerFails: this.payerFails.size,
      inflight: this.inflight.size,
      payerInflight: this.payerInflight.size,
      held: this.held,
    };
  }

  private keyOf(payer: string, nonce: string): string {
    return `${payer}:${BigInt(`0x${nonce.slice(2) || "0"}`).toString(16)}`;
  }

  private unconfirmedNow(key: string): boolean {
    const since = this.unconfirmed.get(key);
    if (since === undefined) return false;
    if (Date.now() - since < UNCONFIRMED_TTL_MS) return true;
    this.unconfirmed.delete(key);
    return false;
  }

  private liveReservations(payer: string, now: number): { atMs: number }[] {
    const live = (this.payerInflight.get(payer) ?? []).filter(
      (r) => now - r.atMs < this.reservationTtlMs,
    );
    if (live.length > 0) this.payerInflight.set(payer, live);
    else this.payerInflight.delete(payer);
    return live;
  }

  /** A payer-class failure: cached for the nonce, counted toward the cooldown. */
  private payerFault(key: string, payer: string, reason: string): string {
    remember(this.seen, key, reason);
    const cur = this.payerFails.get(payer);
    const t = Date.now();
    remember(this.payerFails, payer, {
      n: (cur && t < cur.untilMs ? cur.n : 0) + 1,
      untilMs: t + PAYER_COOLDOWN_MS,
    });
    return reason;
  }

  private noteMismatch(clients: string[]): void {
    const t = Date.now();
    for (const c of clients) {
      const cur = this.mismatches.get(c);
      if (cur && t - cur.startMs < MISMATCH_WINDOW_MS) cur.n += 1;
      else remember(this.mismatches, c, { n: 1, startMs: t });
    }
  }

  private mismatchThrottled(clients: string[]): boolean {
    const t = Date.now();
    return clients.some((c) => {
      const cur = this.mismatches.get(c);
      return (
        cur !== undefined &&
        t - cur.startMs < MISMATCH_WINDOW_MS &&
        cur.n >= MISMATCH_LIMIT
      );
    });
  }

  private body(plan: Pick<Plan, "xPayment" | "priceUsd" | "wire">) {
    return {
      payment: plan.xPayment,
      price_usd: plan.priceUsd,
      request_binding: plan.wire.request_binding,
      agent_thumbprint: plan.wire.agent_thumbprint,
      claim_hash: plan.wire.claim_hash,
    };
  }

  /**
   * Pipeline step 6 for one request with a payment header, in toll mode, on a
   * site with x402 and an arbiter. Every check of 7.3 that runs before the
   * handler (F1 "Order"). Never throws on its own account; `phase` says what a
   * throw from here would have to answer (Rule B).
   */
  async check(
    input: PaidInput,
    cfg: FaresealConfig,
    phase: { v: Phase },
  ): Promise<Check> {
    phase.v = "fresh";
    const refuse = (reason: string): Check => ({ kind: "refuse", reason });
    // E3: the claim token's value is read only on a request that reaches the
    // payment step (Fable N1); malformed is refused, never read as absent.
    let claim: string | null;
    try {
      claim = await claimHash(input.claimToken);
    } catch {
      return refuse("malformed-claim");
    }
    const method = input.method.toUpperCase();
    // 7.3: a HEAD that reaches the payment step never runs the handler or
    // settles; an Upgrade cannot be withheld. FAIL-CLOSED: both answer
    // error-only (the payment is not read, so it may be one in doubt, P-1).
    if (method === "HEAD") return refuse("head-not-paid");
    if (input.upgrade) return refuse("upgrade-not-paid");

    // 1. Local verifyProof and the exact price. `expired` is held back until
    //    the arbiter row has been read (Q-1): the remaining tests run at the
    //    payment's own validBefore, as R020 does.
    const nowS = input.nowS ?? Math.floor(Date.now() / 1000);
    let local = this.verifyLocal(input.xPayment, cfg, { nowS });
    let heldExpired = false;
    if (!local.ok && local.reason === "expired") {
      const vb = authOf(input.xPayment)?.validBefore;
      const at = vb === undefined ? Number.NaN : Number(vb);
      if (!Number.isSafeInteger(at)) return refuse("expired");
      local = this.verifyLocal(input.xPayment, cfg, { nowS: at });
      if (!local.ok) return refuse(local.reason ?? "malformed");
      heldExpired = true;
    }
    if (!local.ok || local.payer === null)
      return refuse(local.reason ?? "malformed");
    const auth = authOf(input.xPayment);
    if (auth === null) return refuse("malformed");
    // 7.3 exact price (Fable H4): never more, never less.
    if (auth.value !== priceAtomic(cfg.toll.price_usd))
      return refuse("amount-not-price");
    const payer = local.payer;
    const key = this.keyOf(payer, auth.nonce);

    // E3: the request binding, computed by the one shared function (N5),
    // and the thumbprint only for a verified identity.
    const wire: Wire = {
      request_binding: await requestBinding(
        requestBindingInputOf(input.url, method),
      ),
      agent_thumbprint:
        input.identity.kind === "agent"
          ? await thumbprintOfKey(input.identity.agentKey)
          : null,
      claim_hash: claim,
    };
    const clients = wire.agent_thumbprint
      ? [`key:${wire.agent_thumbprint}`]
      : input.clientIp
        ? [`ip:${input.clientIp}`]
        : ["anonymous"];
    let released = false;
    const plan: Plan = {
      mode: "fresh",
      key,
      payer,
      xPayment: input.xPayment,
      priceUsd: cfg.toll.price_usd,
      wire,
      method,
      clients,
      release: () => {},
    };
    // E3 L1: a client walking rebuilt headers over URLs is throttled.
    if (this.mismatchThrottled(clients)) return refuse("settle-throttled");

    // 2. This isolate's memory (F4 entry points), then P-L3.
    let entered: "memory" | "seen" | "verify" | null = null;
    const seen = this.seen.get(key);
    if (seen === "already-settled") entered = "seen";
    else if (seen !== undefined) return refuse(seen);
    else if (this.unconfirmedNow(key)) entered = "memory";
    // F4: entered from memory, go straight to the lookup, before the
    // reservation (Fable L5 on #25): a rebuilt header must not hold payer-
    // keyed state before a binding-checked call has answered. The retry
    // slot (arbiter-side) serialises retries instead, and the retry path
    // makes no settle call, so neither the cooldown nor the settle bucket
    // (which protect the settle) applies to it.
    if (entered === "seen" || entered === "memory") {
      this.counters.rememberedRetries += 1;
      const r = await this.retryPath(plan, entered, phase);
      if (r !== "fresh") return r;
      phase.v = "fresh"; // memory-entered and the lookup said unused (F2)
      entered = null;
    }

    const now = Date.now();
    const pending = this.inflight.get(key);
    if (pending !== undefined && now - pending < this.reservationTtlMs)
      return refuse("payment-in-use");

    // 2b. payer-cooldown and the settle-bucket token, error-only with no
    //     offer: they run before F0 verify, to protect it (P-1).
    const fails = this.payerFails.get(payer);
    const live = fails && now < fails.untilMs ? fails.n : 0;
    if (live + this.liveReservations(payer, now).length >= PAYER_FAIL_LIMIT)
      return refuse("payer-cooldown");
    this.bucket.tokens = Math.min(
      BUCKET_CAP,
      this.bucket.tokens +
        ((now - this.bucket.atMs) / 1000) * BUCKET_REFILL_PER_S,
    );
    this.bucket.atMs = now;
    if (this.bucket.tokens < 1) return refuse("settle-throttled");
    this.bucket.tokens -= 1;

    // The reservation (F1 step 4): in the same synchronous run as the checks
    // above. A row F0 verify then reports gives it back before the retry
    // path (Fable L5 on #25): there the arbiter's retry slot is the lock.
    for (const p of this.payerInflight.keys()) this.liveReservations(p, now);
    for (const [k, at] of this.inflight)
      if (now - at >= this.reservationTtlMs) this.inflight.delete(k);
    this.inflight.set(key, now);
    const reservation = { atMs: now };
    this.payerInflight.set(payer, [
      ...(this.payerInflight.get(payer) ?? []),
      reservation,
    ]);
    plan.release = () => {
      if (released) return;
      released = true;
      if (this.inflight.get(key) === now) this.inflight.delete(key);
      const left = (this.payerInflight.get(payer) ?? []).filter(
        (r) => r !== reservation,
      );
      if (left.length > 0) this.payerInflight.set(payer, left);
      else this.payerInflight.delete(payer);
    };
    const done = (c: Check): Check => {
      // Every answer but a go-ahead gives the reservation back. A go-ahead
      // keeps it until finish() (or the TTL, on a throw mid-settle: F2).
      if (c.kind === "refuse") plan.release();
      return c;
    };

    // 3. F0 verify, row-aware (P-1). Never a local verifyProof only.
    const v = await this.client("verify", this.body(plan));
    if (v.status === "conflict") {
      this.noteMismatch(clients);
      return done(refuse("settle-unconfirmed"));
    }
    if (v.status === "error") return done(refuse("settle-unconfirmed"));
    switch (answerOf(v)) {
      case "valid":
        break;
      case "invalid": {
        if (heldExpired) return done(refuse("expired"));
        const r = v.status === "ok" ? v.data.reason : undefined;
        const reason =
          typeof r === "string" && REASON_TEXT.test(r) ? r : "settle-failed";
        return done(refuse(this.payerFault(key, payer, reason)));
      }
      case "operator_fault":
        return done(refuse("operator-fault"));
      case "settled":
        // A row released failed whose transfer then landed is moved by this
        // verify call, which then carries receipt_logged (data-api).
        if (v.status === "ok") this.oweReceipt(key, v.data);
        entered = "verify";
        break;
      case "unknown":
      case "in_flight":
        entered = "verify";
        break;
      case "burned":
        return done(refuse("nonce-used"));
      case "expired":
        return done(refuse("expired"));
      default:
        return done(refuse("settle-unconfirmed")); // E2/E5: an unknown value
    }
    if (entered === "verify") {
      // The row exists: the retry path, without this request's reservation
      // (Fable L5 on #25; the arbiter's slot serialises retries).
      plan.release();
      const r = await this.retryPath(plan, "verify", phase);
      return done(r === "fresh" ? refuse("settle-unconfirmed") : r);
    }
    // Only now, with no row (or one released failed/operator_fault), is a
    // held-back `expired` answered, with today's offer (Q-1).
    if (heldExpired) return done(refuse("expired"));

    // 5. Uncharged passes (7.3): before the handler.
    const t = Date.now();
    const byPayer = this.unchargedByPayer.get(payer);
    const payerCount =
      byPayer && t - byPayer.startMs < UNCHARGED_WINDOW_MS ? byPayer.n : 0;
    if (
      (this.unchargedByPayment.get(key) ?? 0) >= UNCHARGED_PER_PAYMENT ||
      payerCount >= UNCHARGED_PER_PAYER
    )
      return done(refuse("uncharged-pass-limit"));
    // 6. validBefore >= now + handler budget + settle timeout.
    const needS = BigInt(
      Math.ceil((this.budgetMs + ARBITER_SETTLE_TIMEOUT_MS) / 1000),
    );
    if (auth.validBefore < BigInt(nowS) + needS)
      return done(refuse("valid-before-too-close"));

    if (method === "GET") return { kind: "serve", plan };
    // Q13 default: every other method keeps settle-then-serve, through the
    // same arbiter row, so one authorization settles at most once across
    // methods and isolates. FAIL-CLOSED choice (the spec names only GET): the
    // row is marked served before the handler runs, and a settled non-GET is
    // never re-run (E3 L5: retry-not-served).
    const s = await this.settle(plan, phase, input.waitUntil);
    if (s.kind === "refuse")
      return s.reason === "settle-unconfirmed"
        ? { ...s, settleSent: true }
        : done(s);
    if (s.kind === "already") {
      const r = await this.retrySettled(plan, phase);
      return done(r.kind === "serve" ? refuse("retry-not-served") : r);
    }
    // This request's own settle answered `settled`: the point of no return
    // (F1). The mark is best effort: a non-GET is never re-run from the
    // retry path (E3 L5), so whatever `served` answers, the handler runs.
    phase.v = "released";
    plan.release();
    try {
      const cas = await this.client("served", this.body(plan));
      const a = answerOf(cas);
      // Coordinator's L1 decision on #25 (7.3 table, E3): a definite loss
      // withholds; only a throw or an unreadable answer still releases.
      if (a === "already-served") {
        phase.v = "retry-settled";
        this.counters.settledNotServed += 1;
        // This request's own settle moved the money (Opus L1 on #29): the
        // refusal is flagged, so it is not counted under the key.
        return { kind: "refuse", reason: "already-served", settleSent: true };
      }
      if (a !== "served") this.counters.afterSettleFaults += 1;
    } catch {
      this.counters.afterSettleFaults += 1;
    }
    return { kind: "settled-before", plan, transaction: s.transaction };
  }

  /**
   * F4's retry path, after local verifyProof. "fresh" means: entered from
   * this isolate's memory of an unconfirmed settle, and the lookup says
   * unused, so the request is a fresh one.
   */
  private async retryPath(
    plan: Plan,
    entered: "memory" | "seen" | "verify",
    phase: { v: Phase },
  ): Promise<Check | "fresh"> {
    phase.v = "doubt"; // in doubt until the lookup answers (Rule B)
    const refuse = (reason: string): Check => ({ kind: "refuse", reason });
    const l = await this.client("lookup", {
      payment: plan.xPayment,
      price_usd: plan.priceUsd,
    });
    if (l.status !== "ok") {
      if (l.status === "conflict") this.noteMismatch(plan.clients);
      return refuse("settle-unconfirmed");
    }
    switch (answerOf(l)) {
      case "settled": {
        const tx = l.data.tx;
        if (typeof tx === "string" && TX.test(tx)) plan.transaction = tx;
        // A settle that timed out and landed later is resolved here, by the
        // lookup, which then carries receipt_logged (M1 on #26).
        this.oweReceipt(plan.key, l.data);
        return this.retrySettled(plan, phase);
      }
      case "burned":
        return refuse("nonce-used");
      case "expired":
        return refuse("expired");
      case "unused":
        // The two answers disagree unless this isolate only remembered an
        // unconfirmed settle: in doubt (F4 "Disagreement").
        return entered === "memory" ? "fresh" : refuse("settle-unconfirmed");
      case "unknown":
        return refuse(
          l.data.state === "in_flight"
            ? "payment-in-flight"
            : "settle-unconfirmed",
        );
      default:
        return refuse("settle-unconfirmed");
    }
  }

  /**
   * The lookup said `settled`. Take a retry slot FIRST: the take is
   * binding-checked, so nothing about the row (its served bit included)
   * reaches the agent before a binding-checked call has answered (Fable L1,
   * Opus low 1 on data-api#208), and the retry path never calls `served`
   * without a slot (Opus low 2).
   */
  private async retrySettled(plan: Plan, phase: { v: Phase }): Promise<Check> {
    // Fable L6 on #25: nothing says "settled" before a binding-checked call
    // has answered, so a throw before the take answers is still in doubt.
    phase.v = "doubt";
    const refuse = (reason: string): Check => ({ kind: "refuse", reason });
    const t = await this.client("retry-slot", {
      ...this.body(plan),
      action: "take",
      method: plan.method,
      lease_ms: Math.min(300_000, this.budgetMs + RELEASE_MARGIN_MS),
    });
    if (t.status === "conflict") {
      this.noteMismatch(plan.clients);
      return refuse("settle-unconfirmed");
    }
    if (t.status === "error") return refuse("settle-unconfirmed");
    phase.v = "retry-settled";
    switch (answerOf(t)) {
      case "taken": {
        const slot = t.status === "ok" ? t.data.slot : undefined;
        // A slot we cannot name cannot be given back; its lease converts it.
        if (typeof slot !== "string" || !SLOT.test(slot))
          return refuse("retry-error"); // binding-checked: taken
        plan.slot = slot;
        plan.mode = "retry";
        if (plan.method !== "GET") {
          // The arbiter answers retry-not-served for a non-GET take; a slot
          // here is unexpected, so it goes straight back.
          await this.endSlot(plan, "return");
          return refuse("retry-not-served");
        }
        return { kind: "serve", plan };
      }
      case "busy":
        return refuse("payment-in-flight");
      case "retry-limit":
        return refuse("retry-limit");
      case "already-served":
        return refuse("already-served");
      case "retry-not-served":
        return refuse("retry-not-served");
      default:
        return refuse("settle-unconfirmed"); // not-settled, or any other value
    }
  }

  private async endSlot(plan: Plan, action: "keep" | "return"): Promise<void> {
    if (plan.slot === undefined) return;
    const slot = plan.slot;
    plan.slot = undefined;
    await this.client("retry-slot", {
      payment: plan.xPayment,
      price_usd: plan.priceUsd,
      action,
      slot,
    });
  }

  /**
   * The settle call and ALL of its bookkeeping, as one promise the caller
   * hands to waitUntil: a client abort cannot cancel a settle that started,
   * nor the memory it leaves (F1, F4).
   */
  private settle(
    plan: Plan,
    phase: { v: Phase },
    waitUntil?: (p: Promise<unknown>) => void,
    onSettled?: FinishContext["onSettled"],
  ): Promise<
    | { kind: "settled"; transaction: string; receiptLogged?: boolean }
    | { kind: "already"; transaction: string; receiptLogged?: boolean }
    | { kind: "refuse"; reason: string }
  > {
    phase.v = "doubt"; // from the settle request until its answer is parsed (F2)
    const work = (async () => {
      const refuse = (reason: string) => ({ kind: "refuse" as const, reason });
      const unconfirmed = () => {
        remember(this.unconfirmed, plan.key, Date.now());
        return refuse("settle-unconfirmed");
      };
      const r = await this.client("settle", this.body(plan));
      if (r.status === "conflict") {
        this.noteMismatch(plan.clients);
        return refuse("settle-unconfirmed"); // E5: not cached, not counted
      }
      if (r.status === "error") return unconfirmed();
      const a = answerOf(r);
      if (a === "settled" || a === "already-settled") {
        const tx = r.data.tx;
        if (typeof tx !== "string" || !TX.test(tx)) return unconfirmed();
        // Only this request's own `settled` moves the isolate's memory: an
        // `already-settled` (another request's settle) leaves seenPayments
        // and payerFails as they were (F1(k)).
        if (a === "settled") {
          remember(this.seen, plan.key, "already-settled");
          this.payerFails.delete(plan.payer);
        }
        this.unconfirmed.delete(plan.key);
        // E5: decided on `answer` alone; false only warns the operator.
        if (r.data.receipt_logged === false) {
          this.counters.receiptLoggedFalse += 1;
          console.warn(
            "fareseal: arbiter settled a payment but its payment record write failed (receipt_logged:false); data-api's record is behind",
          );
        }
        // Present only on the call that moved the row into settled (F0).
        const logged =
          typeof r.data.receipt_logged === "boolean"
            ? { receiptLogged: r.data.receipt_logged }
            : {};
        // F6 (Fable L2 on #26): the receipt starts here, inside the promise
        // the runtime keeps alive, so a client abort cannot stop it.
        try {
          onSettled?.({
            own: a === "settled",
            transaction: tx.toLowerCase(),
            ...logged,
          });
        } catch {
          this.counters.afterSettleFaults += 1;
        }
        return a === "settled"
          ? {
              kind: "settled" as const,
              transaction: tx.toLowerCase(),
              ...logged,
            }
          : {
              kind: "already" as const,
              transaction: tx.toLowerCase(),
              ...logged,
            };
      }
      switch (a) {
        case "unknown":
          return unconfirmed();
        case "in_flight":
          return refuse("payment-in-flight");
        case "burned":
          return refuse("nonce-used");
        case "expired":
          return refuse("expired");
        case "failed": {
          // E2 belt and braces: payer fault only with cause `failed`.
          if (r.data.cause !== "failed") return unconfirmed();
          const why = r.data.reason;
          const reason =
            typeof why === "string" && REASON_TEXT.test(why)
              ? why
              : "settle-failed";
          return refuse(this.payerFault(plan.key, plan.payer, reason));
        }
        case "operator_fault":
          return refuse("operator-fault"); // E2: not cached, not counted
        default:
          return unconfirmed(); // any value not in 7.3's table
      }
    })();
    // Never rejects: an unexpected throw in the bookkeeping is in doubt.
    const safe = work.catch(() => ({
      kind: "refuse" as const,
      reason: "settle-unconfirmed",
    }));
    waitUntil?.(safe);
    return safe;
  }

  /** Read a held 2xx up to the caps and the deadline; null when over. */
  private async hold(
    res: HeldResponse,
    deadlineMs: number,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (
      !Number.isFinite(declared) ||
      declared > this.capBytes ||
      this.held + Math.max(0, declared) > ISOLATE_HOLD_CAP ||
      this.held >= ISOLATE_HOLD_CAP
    ) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (res.body === null) return new Uint8Array(0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let n = 0;
    try {
      for (;;) {
        const left = deadlineMs - Date.now();
        if (left <= 0) throw new Error("budget");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const step = await Promise.race([
          reader.read(),
          new Promise<"late">((r) => {
            timer = setTimeout(() => r("late"), left);
          }),
        ]).finally(() => clearTimeout(timer));
        if (step === "late") throw new Error("budget");
        if (step.done) break;
        n += step.value.byteLength;
        this.held += step.value.byteLength;
        if (n > this.capBytes || this.held > ISOLATE_HOLD_CAP)
          throw new Error("cap");
        chunks.push(step.value);
      }
    } catch {
      this.held -= n;
      await reader.cancel().catch(() => {});
      return null;
    }
    const out = new Uint8Array(n);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }

  /**
   * A plan that ends before finish() (the handler overran its budget, or a
   * Fareseal throw before the release): its slot goes back (not the abuse
   * case, F4) and its reservation is released.
   */
  async abandon(plan: Plan): Promise<void> {
    plan.release();
    if (plan.mode === "retry") await this.endSlot(plan, "return");
  }

  /** The held bytes leave the isolate's count (released or dropped). */
  drop(body: Uint8Array): void {
    this.held -= body.byteLength;
  }

  /**
   * After the handler of a GET whose check() said `serve` (F1 "After the
   * handler", F3, F4). Gives back the reservation on every definite end.
   */
  async finish(
    plan: Plan,
    res: HeldResponse,
    ctx: FinishContext,
    phase: { v: Phase },
  ): Promise<Finish> {
    const refuse = (reason: string): Finish => ({ kind: "refuse", reason });
    const retry = plan.mode === "retry";
    // A run that ends without the abuse case gives its slot back (F4 P-L2).
    const end = async (f: Finish): Promise<Finish> => {
      if (retry) await this.endSlot(plan, "return");
      plan.release();
      return f;
    };
    const is2xx = res.status >= 200 && res.status <= 299;
    // F1(c): a handler throw is the origin's error. A 2xx answered while
    // c.error is set is withheld (Rule A): handler-error, uncharged.
    if (res.error) {
      if (is2xx) {
        await res.body?.cancel().catch(() => {});
        return end(refuse("handler-error"));
      }
      return end({ kind: "pass" });
    }
    if (res.status < 200) {
      await res.body?.cancel().catch(() => {});
      return end(refuse("handler-error")); // 1xx and 101 are never released
    }
    if (!is2xx) {
      // 3xx, 304, 4xx: counted uncharged passes on the fresh path. 5xx is
      // not counted (F4 promises a retry after a site error). A retry's
      // non-2xx leaves the row unserved and retryable.
      if (!retry && res.status < 500) {
        remember(
          this.unchargedByPayment,
          plan.key,
          (this.unchargedByPayment.get(plan.key) ?? 0) + 1,
        );
        const t = Date.now();
        const cur = this.unchargedByPayer.get(plan.payer);
        if (cur && t - cur.startMs < UNCHARGED_WINDOW_MS) cur.n += 1;
        else remember(this.unchargedByPayer, plan.payer, { n: 1, startMs: t });
      }
      return end({ kind: "pass" });
    }
    const body = await this.hold(res, ctx.deadlineMs);
    if (body === null) return end(refuse("response-too-large"));
    try {
      let transaction: string;
      if (!retry) {
        const s = await this.settle(plan, phase, ctx.waitUntil, ctx.onSettled);
        if (s.kind === "refuse") {
          // A definite answer gives the reservation back; settle-unconfirmed
          // keeps it until its TTL, as today's row 3a.
          if (s.reason !== "settle-unconfirmed") plan.release();
          return refuse(s.reason);
        }
        transaction = s.transaction;
        if (s.kind === "settled") {
          // F1: this request's own settle answered settled: from here a
          // throw in Fareseal's code releases the body (Rule B exception).
          phase.v = "released";
          plan.releasable = { body, transaction };
        } else phase.v = "retry-settled"; // already-settled: the retry branch
      } else {
        transaction = plan.transaction ?? "";
        phase.v = "retry-settled";
        // M1 on #26: a row this isolate's verify or lookup moved to settled
        // owes its receipt; the first held 2xx of a retry here writes it,
        // whether or not this run is then released (the money moved).
        const owed = this.receiptOwed.get(plan.key);
        if (owed !== undefined && TX.test(transaction)) {
          this.receiptOwed.delete(plan.key);
          this.counters.receiptsOwedWritten += 1;
          try {
            ctx.onSettled?.({
              own: false,
              transaction: transaction.toLowerCase(),
              receiptLogged: owed,
            });
          } catch {
            this.counters.afterSettleFaults += 1;
          }
        }
      }
      if (!ctx.connected()) {
        // F4: the client left. Nothing is released, so `served` stays unset
        // and the agent's retry is served once. On the retry path this run
        // is the abuse case: the slot is kept.
        if (retry) await this.endSlot(plan, "keep");
        plan.release();
        return refuse("retry-error");
      }
      // This request's own settle answered `settled`: the point of no return
      // (F1, Fable H2). The served mark is still asked for (so a retry of
      // this payment is answered already-served, F1(m)), but whatever it
      // answers, or if it throws, the body is released.
      if (!retry && plan.releasable !== undefined) {
        try {
          const cas = await this.client("served", this.body(plan));
          const a = answerOf(cas);
          // Coordinator's L1 decision on #25 (7.3 table, E3): a definite
          // loss withholds; only a throw or an unreadable answer releases.
          if (a === "already-served") {
            plan.releasable = undefined;
            phase.v = "retry-settled";
            plan.release();
            return refuse("already-served");
          }
          if (a !== "served") this.counters.afterSettleFaults += 1;
        } catch {
          this.counters.afterSettleFaults += 1;
        }
        plan.release();
        return { kind: "release", body, transaction, payer: plan.payer };
      }
      // already-settled (fresh path) or the retry path: release only on a
      // won compare-and-set (7.3 table, F4).
      const cas = await this.client("served", this.body(plan));
      const a = answerOf(cas);
      if (a === "served") {
        phase.v = "released"; // the point of no return
        plan.releasable = { body, transaction };
        // Opus M2 on #25: the release never waits on the slot's return; it
        // runs under waitUntil (its lease covers a runtime that drops it).
        if (retry) {
          const back = this.endSlot(plan, "return").catch(() => {});
          try {
            ctx.waitUntil?.(back);
          } catch {
            // the return still runs; only its keep-alive is lost
          }
        }
        plan.release();
        return { kind: "release", body, transaction, payer: plan.payer };
      }
      if (cas.status === "conflict") {
        this.noteMismatch(plan.clients);
        return end(refuse("settle-unconfirmed"));
      }
      if (a === "already-served") return end(refuse("already-served"));
      if (cas.status === "error") return end(refuse("retry-error"));
      return end(refuse("settle-unconfirmed")); // not-settled, other values
    } finally {
      this.drop(body);
    }
  }
}
