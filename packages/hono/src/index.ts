// SPDX-License-Identifier: MIT
// @tunnelmindai/fareseal-hono: thin binding of core's decide() to Hono. One package
// covers Node, Bun and Workers, so nothing here may import node builtins at
// load time (the one node:dns use is a dynamic import behind a Node check).
// Observe mode computes the decision and records it but always passes -
// and gets no spending deps, so it can never mutate voucher state.
import {
  arrivalReading,
  buildOfferBody,
  buildReceipt,
  type Decision,
  decide,
  type FaresealConfig,
  type FetchDirectory,
  type Identity,
  identify,
  isFreePath,
  isOperatorFault,
  JtiCache,
  keptFor,
  LEDGER,
  mazePrefixes,
  NonceCache,
  type OfferBody,
  OfferLedger,
  type PipelineDeps,
  type PipelineRequest,
  parseConfig,
  parseContentDigest,
  type ReceiptFacts,
  ReceiptReporter,
  receiptFactsFor,
  SIGNATURE_UNVERIFIED,
  type SiteKeyPair,
  verifiedPass,
} from "@tunnelmindai/fareseal-core";
import type { Context, MiddlewareHandler } from "hono";
import type { ArbiterClient } from "./arbiter.js";
import {
  type LocalVerify,
  PaidFlow,
  type PaidFlowCounters,
  type Phase,
  type Plan,
} from "./paid-flow.js";
import {
  newPaidReceiptCounters,
  type PaidReceiptCounters,
  type PaidReceiptHooks,
  writePaidReceipt,
} from "./receipts.js";

export type {
  ArbiterClient,
  ArbiterClientOptions,
  ArbiterFetch,
  ArbiterOp,
  ArbiterReply,
} from "./arbiter.js";
export {
  ARBITER_CALL_TIMEOUT_MS,
  ARBITER_SETTLE_TIMEOUT_MS,
  makeArbiterClient,
} from "./arbiter.js";
export type { LocalVerify, PaidFlowCounters } from "./paid-flow.js";
export {
  HANDLER_BUDGET_MS_DEFAULT,
  ISOLATE_HOLD_CAP,
  MISMATCH_LIMIT,
  newPaidFlowCounters,
  RESPONSE_CAP_DEFAULT,
  RESPONSE_CAP_MAX,
  UNCHARGED_PER_PAYER,
  UNCHARGED_PER_PAYMENT,
} from "./paid-flow.js";
export type {
  PaidFacts,
  PaidReceiptCounters,
  PaidReceiptHooks,
  PaidReceiptStoreRecord,
} from "./receipts.js";
export { newPaidReceiptCounters, writePaidReceipt } from "./receipts.js";

/**
 * Spec 187 settle after serve (F1-F5). Present = on (opt-in by URL, 7.3
 * "Other operators"); absent = today's settle-then-serve through
 * `x402.verifyProof`. Used only with `[toll.x402] enabled` in toll mode.
 */
export interface ArbiterOptions {
  /** The F0 arbiter (makeArbiterClient with its URL, token and fetch). */
  client: ArbiterClient;
  /** Local payment check: @tunnelmindai/fareseal-adapter-x402's verifyProof. */
  verifyLocal: LocalVerify;
  /** Handler time cap, ms (default 10 000, 1 000-60 000). */
  handlerBudgetMs?: number;
  /** Per-response hold cap, bytes (default 8 MiB, at most 32 MiB). */
  maxResponseBytes?: number;
  /**
   * The flow's per-isolate counters, filled in place: pass
   * newPaidFlowCounters() and read it (receiptsOwed, receiptsOwedWritten,
   * rememberedRetries, afterSettleFaults, receiptLoggedFalse,
   * settledNotServed).
   */
  counters?: PaidFlowCounters;
  /**
   * The operator states that the runtime aborts the incoming request's
   * `signal` when the client disconnects (spec 187 F4: an abort after the
   * settle leaves `served` unset, so the agent's retry is served). Required:
   * without it the flow refuses to start (fail closed), because a signal that
   * never fires would mark `served` for a client that is gone (paid, never
   * served). It fires on Node (@hono/node-server), Bun and Deno; on
   * Cloudflare Workers and Pages only with the `enable_request_signal`
   * compatibility flag: set it explicitly rather than relying on a
   * compatibility date that turns it on by default.
   */
  requestSignal: "fires-on-disconnect";
}

/**
 * The x402 adapter is injected, never imported: operators who only use
 * Stripe never pull chain libraries (D-7, AC-2.3). @tunnelmindai/fareseal-adapter-x402
 * satisfies this shape structurally.
 */
export interface X402Adapter {
  buildOffer(
    cfg: FaresealConfig,
    resource: string,
  ): { headers: Record<string, string>; requirement?: object };
  verifyProof(
    xPayment: string,
    cfg: FaresealConfig,
    opts?: {
      nowS?: number;
      /**
       * The absolute requested URL, the same string the offer was built
       * with, so a settling verifier can pass it on.
       */
      resource?: string;
    },
  ): X402VerifyResult | Promise<X402VerifyResult>;
  /**
   * True when a pass means the payment settled on-chain, not just that its
   * signature checked out. Required on mainnet (anything but base-sepolia).
   */
  settles?: boolean;
  /**
   * x402 v2 hooks, used only when `[toll.x402] v2_test_mode = true` (which
   * config allows on base-sepolia only). @tunnelmindai/fareseal-adapter-x402
   * exports them as `x402v2`.
   */
  v2?: X402V2Adapter;
}

/**
 * x402 v2 (TEST MODE ONLY): the header spellings Cloudflare Monetization
 * Gateway buyers use. A v2 payment is turned into the v1 X-PAYMENT value
 * carrying the same signed authorization, and that goes through
 * `verifyProof` like any other payment: v2 adds no second verifier.
 */
export interface X402V2Adapter {
  /** The base64 `PAYMENT-REQUIRED` header value for this resource. */
  paymentRequiredHeader(
    cfg: FaresealConfig,
    resource: string,
    error?: string,
  ): string;
  /** A `PAYMENT-SIGNATURE` value as an X-PAYMENT value, or a named refusal. */
  toV1Payment(
    paymentSignature: string,
    cfg: FaresealConfig,
  ): { ok: true; xPayment: string } | { ok: false; reason: string };
  /** The base64 `PAYMENT-RESPONSE` header value for a passed payment. */
  paymentResponseHeader(
    cfg: FaresealConfig,
    result: { transaction: string; payer: string | null },
  ): string;
}

export interface X402VerifyResult {
  ok: boolean;
  payer: string | null;
  reason?: string;
  /** On-chain transaction hash, when a settling verifier has one. */
  transaction?: string;
  /**
   * Whole seconds until a held payment's validAfter. Set only on a held
   * refusal (`ok: false`, the verifier is holding an early payment and
   * answered without a settle call); the 402 then carries it as
   * a `Retry-After` header. Absent on every other result.
   */
  retryAfterS?: number;
  /**
   * Spec 187 F10 (Fable M2 on #29): true when this answer comes from a
   * settle call this request itself sent, so the money may have moved. A
   * settling verifier sets it on a `settle-unconfirmed` or
   * `no-transaction-id` that its own settle call produced; an answer from
   * memory (a resend of a payment) leaves it unset. The middleware then
   * leaves the request out of the per-key stats, as it does a settle in
   * doubt after serve (#28 N3). Unset, such a refusal is counted.
   */
  settleSent?: boolean;
}

/** @tunnelmindai/fareseal-maze's makeMazeHandler satisfies this structurally. */
export type MazeHandler = (
  path: string,
) => Promise<{ status: number; body: string; headers: Record<string, string> }>;

/** @tunnelmindai/fareseal-adapter-stripe's makeStripeAdapter satisfies this structurally. */
export interface StripeRoutes {
  handleWebhook(
    rawBody: string,
    stripeSignature: string | undefined,
  ): Promise<{ status: number; body: string }>;
  redeem(sessionId: string): {
    status: number;
    body: string;
    contentType: "text/html";
  };
}

export interface FaresealOptions {
  /** Parsed config, or TOML source (parsed with the same fail-hard rules). */
  config: FaresealConfig | string;
  /** Site keypair for voucher verify/re-sign (load via @tunnelmindai/fareseal-core/node). */
  siteKeys?: SiteKeyPair;
  /** The x402 payment adapter (pass @tunnelmindai/fareseal-adapter-x402's exports). */
  x402?: X402Adapter;
  /**
   * Spec 187 settle after serve: settle with the F0 arbiter AFTER the
   * handler's 2xx, for GET (other methods settle before the handler, through
   * the same arbiter). Absent: today's settle-then-serve.
   */
  arbiter?: ArbiterOptions;
  /**
   * Spec 187 F6: the optional paid-receipt hooks (writer, store, log),
   * default off. Used only with `arbiter`: one receipt per settled payment.
   */
  paidReceipts?: PaidReceiptHooks;
  /** The maze handler; serves the prefix and receives consequence redirects. */
  maze?: MazeHandler;
  /** The Stripe adapter; mounts the webhook and redemption routes. */
  stripe?: StripeRoutes;
  /** Receipt reporter override (tests); defaults from report/report_url config. */
  reporter?: ReceiptReporter;
  /** Override the built-in fetching (tests; custom caching). */
  fetchDirectory?: FetchDirectory;
  /**
   * Does `path` exist on the origin? Toll mode only, never asked for free
   * paths. False answers a plain 404 with no offer, settle, maze or receipt,
   * so nobody is charged for a page that is not there. A throw or rejection
   * counts as true (today's offer): it never serves content free or 500s.
   */
  exists?: (path: string) => Promise<boolean>;
  /** Injectable clock, epoch seconds. */
  nowS?: () => number;
  /**
   * Trusted client IP for `pass_verified = ["search"]`. No default: without
   * it the search pass fails closed. Supply a source you trust (e.g. the
   * socket address on Node or Bun); @tunnelmindai/fareseal-cloudflare wires
   * cf-connecting-ip itself.
   */
  clientIp?: (c: Context) => string | undefined;
}

// Legacy /_tollbooth/* is an alias (removed in 3.0.0): the handler rewrites it
// to /_fareseal/* once, so every route below sees one spelling.
const LEGACY_PREFIX = "/_tollbooth/";
const REPORT_PATH = "/_fareseal/report";
const WEBHOOK_PATH = "/_fareseal/stripe-webhook";
const VOUCHER_PATH_PREFIX = "/_fareseal/voucher/";
const ARRIVAL_PATH = "/_fareseal/arrival";

interface AgentStat {
  kind: "agent" | "anonymous-agent" | "spoofer";
  ua: string;
  requests: number;
  paths: string[];
}

interface Stats {
  agents: Map<string, AgentStat>;
  humansPassed: number;
  /** B009 opt-in passes: their own class, neither human nor agent. */
  verifiedSearchPassed: number;
  verifiedPreviewPassed: number;
  freePathHits: number;
  /** Toll-mode requests answered 404 because `exists` said no. */
  notFound: number;
  robotsUAs: Set<string>;
  /** Approximate retained size of `agents` (key + ua + paths, in chars). */
  bytes: number;
}

const PATH_SAMPLE_MAX = 20;
const ROBOTS_UA_MAX = 1000;
// Bounded memory: headers and paths are attacker-sized, so every recorded
// copy is capped. The UA is cut at intake (no rule matches past 512 chars of
// a real UA); the path is cut only where it is recorded, because decide()
// needs the full raw path for free-path matching and the WBA "@path" check.
const UA_MAX = 512;
const PATH_MAX = 256;
// SPOOF aggregation (B007): one receipt per claimed key per window, a
// bounded number of pending buckets, and the attacker-chosen strings in a
// SPOOF receipt cut tighter than the intake cap.
const SPOOF_WINDOW_S = 60;
const SPOOF_BUCKETS_MAX = 1000;
const SPOOF_FIELD_MAX = 128;
// The entry cap alone would still let 50k entries of max-size UA + paths
// pin ~300 MB; this budget evicts oldest-first long before that.
const AGENT_STATS_MAX_BYTES = 1_000_000;

const DIRECTORY_MAX_BYTES = 65536;

export interface DirectoryFetcherOptions {
  /** Positive cache lifetime (default 1h). */
  ttlMs?: number;
  /** LRU cap for each of the positive and negative caches (default 256). */
  maxEntries?: number;
  /** How long a failed fetch is remembered per URL (default 5 min). */
  negativeTtlMs?: number;
  /** New origins this isolate may fetch from per minute (default 20). */
  originsPerMin?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /**
   * Resolve-then-connect: when supplied, the directory host is resolved
   * first and refused if ANY address is private, loopback, link-local,
   * CGNAT, ULA or unspecified. Defaults on Node to
   * `dns.promises.lookup(h, { all: true })` via a lazy `import("node:dns")`,
   * so nothing is imported at load and Workers (whose egress already cannot
   * reach private ranges) keep no resolver. Pass your own to override.
   * fetch resolves again on its own, so this narrows but does not close a
   * DNS-rebinding window.
   */
  resolveHost?: (host: string) => Promise<string[]>;
}

/**
 * In-memory, LRU-capped cache over the WBA key-directory fetch. The URL comes
 * from the attacker-controlled Signature-Agent header, so every request could
 * otherwise make us fetch anywhere: https only, no redirects (a redirect
 * could land on http or an internal host), a byte cap enforced while
 * streaming, failures remembered for negativeTtlMs, and a per-minute budget
 * of origins we have never fetched from. Cache hits cost nothing.
 * Before any budget is spent the host itself is vetted: port 443 only, no
 * IP literals, no localhost / .localhost / .local / .internal names; with
 * opts.resolveHost (default on Node), any private resolved address refuses
 * the fetch too.
 * redirect is "manual", not "error": workerd throws on "error", and the !ok
 * check refuses the 3xx (or status-0 opaqueredirect) without following it.
 */
export function makeDirectoryFetcher(
  opts: DirectoryFetcherOptions = {},
): FetchDirectory {
  const {
    ttlMs = 3_600_000,
    maxEntries = 256,
    negativeTtlMs = 300_000,
    originsPerMin = 20,
    fetchImpl = fetch,
    now = Date.now,
    resolveHost = defaultResolveHost(),
  } = opts;
  const cache = new Map<string, { at: number; jwks: unknown }>();
  const failures = new Map<string, { at: number; err: unknown }>();
  let windowStart = now();
  const windowOrigins = new Set<string>();
  const put = <V>(m: Map<string, V>, k: string, v: V) => {
    m.delete(k);
    if (m.size >= maxEntries) {
      const oldest = m.keys().next().value;
      if (oldest !== undefined) m.delete(oldest);
    }
    m.set(k, v);
  };
  // ponytail: linear scan of both caches (<= 2 x maxEntries keys); keep an
  // origin index if maxEntries ever grows large.
  const knownOrigin = (origin: string) => {
    for (const k of cache.keys()) if (new URL(k).origin === origin) return true;
    for (const k of failures.keys())
      if (new URL(k).origin === origin) return true;
    return false;
  };

  return async (url) => {
    const t = now();
    const hit = cache.get(url);
    if (hit && t - hit.at < ttlMs) return hit.jwks;
    const failed = failures.get(url);
    if (failed && t - failed.at < negativeTtlMs) throw failed.err;

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("directory URL invalid");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("directory URL must be https");
    }
    // Static refusals sit before the budget so they cost it nothing. WHATWG
    // URL already canonicalises 0x7f.1 / 2130706433 to dotted IPv4, and
    // keeps IPv6 literals bracketed.
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (
      (parsed.port !== "" && parsed.port !== "443") ||
      host.startsWith("[") ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
      host === "localhost" ||
      /\.(localhost|local|internal)$/.test(host)
    ) {
      throw new Error("directory host not allowed");
    }
    if (t - windowStart >= 60_000) {
      windowStart = t;
      windowOrigins.clear();
    }
    const origin = parsed.origin;
    if (!windowOrigins.has(origin) && !knownOrigin(origin)) {
      // Not negative-cached: a spent budget says nothing about this URL.
      if (windowOrigins.size >= originsPerMin) {
        throw new Error("directory new-origin budget exhausted");
      }
      windowOrigins.add(origin);
    }

    try {
      // Inside the try (after the budget) so a slow or private-resolving
      // name is negative-cached and cannot buy unlimited lookups.
      if (resolveHost) {
        const addrs = await resolveHost(host);
        if (addrs.length === 0 || addrs.some(isPrivateAddress)) {
          throw new Error("directory host not allowed");
        }
      }
      const resp = await fetchImpl(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
        headers: { "user-agent": "fareseal-wba-verifier/0.0" },
      });
      if (!resp.ok) {
        await resp.body?.cancel();
        throw new Error(`directory fetch ${resp.status}`);
      }
      if (Number(resp.headers.get("content-length")) > DIRECTORY_MAX_BYTES) {
        await resp.body?.cancel();
        throw new Error("directory exceeds 64KB cap");
      }
      const jwks: unknown = JSON.parse(await readCapped(resp));
      put(cache, url, { at: now(), jwks });
      failures.delete(url);
      return jwks;
    } catch (err) {
      put(failures, url, { at: now(), err });
      throw err;
    }
  };
}

/**
 * Node's resolver for resolve-then-connect, or undefined elsewhere. Workers
 * with nodejs_compat expose process.versions.node too, hence the UA check.
 * The specifier sits in a variable so bundlers targeting Workers do not try
 * to resolve node:dns.
 */
function defaultResolveHost():
  | ((host: string) => Promise<string[]>)
  | undefined {
  const g = globalThis as {
    process?: { versions?: { node?: string } };
    navigator?: { userAgent?: string };
  };
  if (!g.process?.versions?.node) return undefined;
  if (g.navigator?.userAgent === "Cloudflare-Workers") return undefined;
  const mod = "node:dns";
  return async (host) => {
    // Typed by hand: this package builds without @types/node.
    const dns: {
      promises: {
        lookup(h: string, o: { all: true }): Promise<{ address: string }[]>;
      };
    } = await import(mod);
    return (await dns.promises.lookup(host, { all: true })).map(
      (a) => a.address,
    );
  };
}

/**
 * True for addresses a directory fetch must never reach: 0/8, 10/8,
 * 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, ::, ::1, fc00::/7,
 * fe80::/10, and IPv4-mapped/compatible forms of those. Anything it cannot
 * parse counts as private (fail closed).
 */
function isPrivateAddress(addr: string): boolean {
  type Quad = [number, number, number, number];
  const v4 = (s: string): Quad | null => {
    const p = s.split(".").map(Number);
    return p.length === 4 &&
      p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      ? (p as Quad)
      : null;
  };
  const privV4 = ([a, b]: Quad) =>
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168);
  if (!addr.includes(":")) {
    const p = /^[\d.]+$/.test(addr) ? v4(addr) : null;
    return p ? privV4(p) : true;
  }
  // Expand IPv6 (optional zone and trailing dotted quad) to 8 groups.
  let s = addr.toLowerCase().split("%")[0] ?? "";
  const quad = /:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (quad) {
    const p = v4(quad[1] ?? "");
    if (!p) return true;
    s = `${s.slice(0, quad.index)}:${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return true;
  const part = (h: string | undefined) => (h ? h.split(":") : []);
  const head = part(halves[0]);
  const tail = part(halves[1]);
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return true;
  const g = [...head, ...Array(fill).fill("0"), ...tail].map((x) =>
    /^[0-9a-f]{1,4}$/.test(x) ? Number.parseInt(x, 16) : Number.NaN,
  );
  if (g.length !== 8 || g.some(Number.isNaN)) return true;
  const g0 = g[0] ?? 0;
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80) return true;
  // ::/96 (covers :: and ::1 via 0/8) and ::ffff:0:0/96 embed an IPv4.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0 || g[5] === 0xffff)) {
    const [hi = 0, lo = 0] = g.slice(6);
    return privV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  }
  return false;
}

/** Reads the body as text, cancelling the stream once it passes the cap. */
async function readCapped(resp: Response): Promise<string> {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > DIRECTORY_MAX_BYTES) {
      await reader.cancel();
      throw new Error("directory exceeds 64KB cap");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function requestFromContext(
  c: Context,
  clientIpOf?: (c: Context) => string | undefined,
  /** x402 v2 test mode is wired; otherwise PAYMENT-SIGNATURE is not read. */
  readV2 = false,
): PipelineRequest {
  // No default source: headers like cf-connecting-ip or x-forwarded-for are
  // client-forgeable unless a known edge sets them, so only the caller can
  // say which is trustworthy. Without options.clientIp the search pass fails
  // closed; @tunnelmindai/fareseal-cloudflare passes cf-connecting-ip explicitly.
  const clientIp = clientIpOf?.(c);
  const url = new URL(c.req.url);
  const header = (name: string) => c.req.header(name);
  const voucherHeader =
    header("fareseal-voucher") ?? header("tollbooth-voucher");
  return {
    // Raw (still %-encoded) pathname: c.req.path is decoded, which would break
    // a WBA "@path" signature made over the wire bytes and free-path matching.
    path: url.pathname,
    authority: header("host") ?? url.host,
    method: c.req.method,
    scheme: url.protocol.replace(":", ""),
    userAgent: (header("user-agent") ?? "").slice(0, UA_MAX),
    ...(header("accept") !== undefined
      ? { accept: header("accept") as string }
      : {}),
    hasCookies: header("cookie") !== undefined,
    ...(header("sec-fetch-site") !== undefined
      ? { secFetchSite: header("sec-fetch-site") as string }
      : {}),
    ...(header("signature") !== undefined
      ? { signature: header("signature") as string }
      : {}),
    ...(header("signature-input") !== undefined
      ? { signatureInput: header("signature-input") as string }
      : {}),
    ...(header("signature-agent") !== undefined
      ? { signatureAgent: header("signature-agent") as string }
      : {}),
    ...(header("x-payment") !== undefined
      ? { payment: header("x-payment") as string }
      : {}),
    ...(readV2 && header("payment-signature") !== undefined
      ? { paymentSignature: header("payment-signature") as string }
      : {}),
    // `tollbooth-voucher` is the pre-rename name, read until 3.0.0; the new
    // header wins when both are present.
    ...(voucherHeader !== undefined ? { voucher: voucherHeader } : {}),
    ...(clientIp !== undefined ? { clientIp } : {}),
    // Spec 187 E3: the value is used only on the payment step (Fable N1).
    ...(header("fareseal-claim") !== undefined
      ? { claimToken: header("fareseal-claim") as string }
      : {}),
    ...(header("upgrade") !== undefined ? { upgrade: true } : {}),
  };
}

function record(
  stats: Stats,
  req: PipelineRequest,
  decision: Decision,
  cap: number,
): void {
  // R103: the report echoes the UA back to whoever reads it; strip control
  // characters once here (as the SPOOF line does) so robotsUAs, the anon key,
  // the stored ua, byte accounting and eviction all see the same value.
  const ua = req.userAgent.replace(/\p{Cc}/gu, "");
  if (decision.action === "pass" && decision.reason === "free-path") {
    stats.freePathHits += 1;
    if (req.path === "/robots.txt" && stats.robotsUAs.size < ROBOTS_UA_MAX)
      stats.robotsUAs.add(ua);
    return;
  }
  if (decision.action === "pass" && decision.reason === "verified-search") {
    stats.verifiedSearchPassed += 1;
    return;
  }
  if (decision.action === "pass" && decision.reason === "verified-preview") {
    stats.verifiedPreviewPassed += 1;
    return;
  }
  const identity = decision.identity;
  if (identity === null) return;
  if (identity.kind === "human") {
    stats.humansPassed += 1;
    return;
  }
  // Whether this goes in the agent ledger is core's keptFor, the same rule
  // the arrival reading shows, so the two cannot drift.
  if (keptFor(decision) !== LEDGER) return;
  recordAgentEntry(stats, req, ua, identity, cap);
}

/**
 * Spec 187 F10 N3 (Fable r2 on #28): a deferred paid pass is left out of
 * the per-key stats at decide() (keptFor "no"), before its settle. When it
 * ends unpaid (the handler ran out of budget, the origin answered non-2xx,
 * or the settle was refused), nothing was paid, so it is counted here as
 * the unpaid request it was: the same entry, request count and path an
 * unpaid request from this identity gets.
 */
function recordUnpaid(
  stats: Stats,
  req: PipelineRequest,
  identity: Identity | null,
  cap: number,
): void {
  if (identity === null || identity.kind === "human") return;
  if (keptFor({ identity }) !== LEDGER) return;
  recordAgentEntry(
    stats,
    req,
    req.userAgent.replace(/\p{Cc}/gu, ""),
    identity,
    cap,
  );
}

function recordAgentEntry(
  stats: Stats,
  req: PipelineRequest,
  ua: string,
  identity: Exclude<Identity, { kind: "human" }>,
  cap: number,
): void {
  const key =
    identity.kind === "agent"
      ? identity.agentKey
      : identity.kind === "spoofer"
        ? `spoof:${identity.claimedKeyId ?? "unknown"}`
        : `anon:${ua}`;
  let entry = stats.agents.get(key);
  if (!entry) {
    // Bounded map; eviction is amnesty (D-3 spirit), never an error.
    if (stats.agents.size >= cap) evictOldest(stats);
    entry = { kind: identity.kind, ua, requests: 0, paths: [] };
    stats.agents.set(key, entry);
    stats.bytes += key.length + entry.ua.length;
  }
  entry.requests += 1;
  const path = req.path.slice(0, PATH_MAX);
  if (!entry.paths.includes(path) && entry.paths.length < PATH_SAMPLE_MAX) {
    entry.paths.push(path);
    stats.bytes += path.length;
  }
  // Byte budget, oldest first; the current entry is always kept (it is the
  // newest unless it was an existing one; ua + 20 paths keep it near 6 KB).
  while (stats.bytes > AGENT_STATS_MAX_BYTES && stats.agents.size > 1) {
    if (stats.agents.keys().next().value === key) break;
    evictOldest(stats);
  }
}

function evictOldest(stats: Stats): void {
  const oldest = stats.agents.entries().next().value;
  if (oldest === undefined) return;
  const [key, s] = oldest;
  stats.agents.delete(key);
  stats.bytes -= key.length + s.ua.length;
  for (const p of s.paths) stats.bytes -= p.length;
}

function reportJson(
  stats: Stats,
  cfg: FaresealConfig,
  reporter?: ReceiptReporter,
) {
  const price = Number(cfg.toll.price_usd);
  return {
    mode: cfg.mode,
    humans_passed: stats.humansPassed,
    verified_search_passed: stats.verifiedSearchPassed,
    verified_preview_passed: stats.verifiedPreviewPassed,
    free_path_hits: stats.freePathHits,
    not_found: stats.notFound,
    receipts_queued: reporter?.queued ?? 0,
    receipts_dropped: reporter?.dropped ?? 0,
    agents: [...stats.agents.entries()].map(([key, s]) => ({
      key,
      kind: s.kind,
      ua: s.ua,
      requests: s.requests,
      paths: s.paths,
      robots_txt_fetched: stats.robotsUAs.has(s.ua),
      // an estimate, not a ledger: requests x configured price
      would_have_paid_usd: (s.requests * price).toFixed(4),
    })),
  };
}

/**
 * Constant-time bearer check. Hashing both sides first gives two 32-byte
 * digests, so neither the length nor a matching prefix of the secret leaks
 * through response timing; the XOR loop then never exits early. WebCrypto
 * only, so this stays runtime-neutral (Node, Bun, Workers).
 */
async function bearerMatches(
  got: string | undefined,
  want: string,
): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(got ?? "")),
    crypto.subtle.digest("SHA-256", enc.encode(want)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return got !== undefined && diff === 0;
}

// FR-004: the public text for a rejected X-PAYMENT, a fixed table so no
// internal detail (URLs, transport errors) ever reaches the 402 body.
const OPERATOR_FAULT =
  "settlement unavailable (operator fault); retry the same payment";
const PAYMENT_ERRORS: Record<string, string> = {
  malformed: "malformed X-PAYMENT header",
  "network-mismatch": "wrong network",
  "wrong-recipient": "wrong payTo",
  "insufficient-value": "amount too low",
  expired: "authorization expired",
  "not-yet-valid": "authorization not yet valid",
  // The local repeat while an early payment is held (R004 L-b): same text.
  "not-yet-valid-held": "authorization not yet valid",
  "window-too-long": "authorization validity window too long",
  "bad-signature": "invalid signature (wrong signer or wrong asset)",
  "signer-mismatch": "invalid signature (wrong signer or wrong asset)",
  "already-settled": "nonce already used",
  "payer-cooldown": "payer cooling down after repeated failures; retry later",
  "no-transaction-id": "settle failed: no transaction id",
  "settle-failed": "settle failed",
  // A non-2xx that claimed settled:true, or a settle that timed out: money
  // may have moved. Sending the SAME payment again is safe (one EIP-3009
  // nonce moves money at most once) and is how the payer gets served once
  // settlement answers; signing a new one could pay twice (R012 M2).
  "settle-unconfirmed":
    "settlement status unconfirmed; do not sign a new payment; the same payment may be retried, or contact the operator",
  // x402 v2 test mode only (PAYMENT-SIGNATURE); never produced with it off.
  "malformed-payment-signature": "malformed PAYMENT-SIGNATURE header",
  "x402-version-mismatch":
    "x402Version does not match the header (X-PAYMENT carries v1, PAYMENT-SIGNATURE v2)",
  "two-payment-headers":
    "send one payment header (X-PAYMENT or PAYMENT-SIGNATURE), not both",
  "wrong-asset": "wrong asset",
  "unsupported-transfer-method":
    "unsupported assetTransferMethod (eip3009 only)",
  // Spec 187 settle after serve (arbiter mode). Each says what the agent
  // should do; the operator docs list them (F9).
  "amount-not-price": "the payment's value must equal the price exactly",
  "already-served":
    "this payment was already served once; it is never served again",
  "payment-in-flight":
    "this payment is being settled by another request; retry the same payment later, do not sign a new one",
  "payment-in-use":
    "this payment is in use by another request; retry the same payment later, do not sign a new one",
  "nonce-used":
    "this authorization can never be settled (its nonce was cancelled or used for another transfer); a new payment is safe to sign",
  "retry-error":
    "the payment may have settled but the response could not be released now; retry the same payment, do not sign a new one",
  "retry-limit":
    "this settled payment reached its retry limit; contact the operator with the payment's transaction",
  "retry-not-served":
    "the payment settled, but a request other than GET is not run again from a settled payment; contact the operator with the payment's transaction",
  "response-too-large":
    "the response exceeded the size or time limit for a paid response and was not released; a payment not yet settled was not charged",
  "handler-error":
    "the site answered with an error; the payment was not charged by this request; the same payment may be retried",
  "uncharged-pass-limit":
    "too many uncharged answers for this payment; it was not charged and will never be settled by this request; a new payment is safe to sign",
  "valid-before-too-close":
    "the authorization expires too soon to serve and settle; it was not charged; a new payment is safe to sign",
  "operator-fault": OPERATOR_FAULT,
  "head-not-paid": "HEAD is never paid; send the same payment with GET",
  "upgrade-not-paid":
    "a protocol upgrade cannot be paid for; send the same payment without Upgrade",
  "malformed-claim":
    "malformed Fareseal-Claim header (43 base64url characters)",
};

// Arbiter mode only (spec 187 7.3, round 6): before F0 verify has read the
// row, these must never carry an offer, since a row may hold this payment.
// Today's settle-then-serve keeps them as they were.
const ARBITER_PAYMENT_ERRORS: Record<string, string> = {
  "settle-throttled":
    "settlement is busy; retry the same payment later, do not sign a new one",
  "payer-cooldown":
    "payer cooling down after repeated failures; retry the same payment later, do not sign a new one",
};

// Rejections where the payer may already have paid (README table rows 2 and
// 3a). Their 402 is error-only, see offerResponse.
const MAYBE_PAID = new Set(["no-transaction-id", "settle-unconfirmed"]);
// Refusals answered error-only even though nothing was paid: an offer beside
// them would invite the payer to pick a header and sign again, when the fix
// is to resend one of the payments it already has (Fable F4).
// Spec 187 (arbiter mode): no offer while the payment may have moved money or
// a row may hold it, and no offer for Fareseal's own refusals (round 6 list).
const ERROR_ONLY = new Set([
  ...MAYBE_PAID,
  "two-payment-headers",
  "already-served",
  "payment-in-flight",
  "payment-in-use",
  "nonce-used",
  "retry-error",
  "retry-limit",
  "retry-not-served",
  "response-too-large",
  "handler-error",
  "uncharged-pass-limit",
  "operator-fault",
  "head-not-paid",
  "upgrade-not-paid",
]);
const ARBITER_ERROR_ONLY = new Set(["settle-throttled", "payer-cooldown"]);

/** Rule B (spec 187 section 8): this request carries an x402 payment header, either spelling, whatever paymentVia says. */
const paymentHeaderSent = (c: Context): boolean =>
  c.req.header("x-payment") !== undefined ||
  c.req.header("payment-signature") !== undefined;

const CLAIM_HEADER = "fareseal-claim";

/** A copy of the request without the named headers (the origin never sees them). */
function withoutHeaders(raw: Request, names: string[]): Request {
  if (!names.some((n) => raw.headers.has(n))) return raw;
  const headers = new Headers(raw.headers);
  for (const n of names) headers.delete(n);
  return new Request(raw, { headers });
}

/** Rule B's per-request state, shared by the handler and the fail-closed wrapper. */
interface RuleB {
  phase: { v: Phase };
  /** Passed (or will pass) before step 6, or a site/mode Rule B does not cover. */
  passedEarly: boolean;
  /** The settle-after-serve plan in progress, if any. */
  plan?: Plan;
  /** The origin's status and headers of a held 2xx (to release on a late throw). */
  held?: { status: number; headers: Headers };
  /**
   * Sets the payment-response header on the origin's answer of a request
   * settled before its handler (today's flow, or a non-GET in arbiter mode).
   * Rule B calls it after running the origin itself (H1 on #25).
   */
  stamp?: () => void;
  /**
   * F6: the receipt of a non-GET settled through the arbiter before its
   * handler, written once the origin answered a 2xx (a receipt never names a
   * non-2xx: charged_on_error). Called after the origin ran, on the normal
   * path and on Rule B's H1 path alike.
   */
  afterOrigin?: () => void;
}

/**
 * The longest payment header worth decoding: the adapter's
 * MAX_X_PAYMENT_CHARS (8192), restated because this package never imports
 * the adapter (D-7). A test pins the boundary at exactly 8192 and 8196.
 */
const PAYMENT_HEADER_MAX_CHARS = 8192;

/** The `x402Version` a base64 JSON payment header claims; undefined if
 * unreadable or over the cap (the adapter refused it before decoding, so
 * this does not decode it either: Fable N2). */
function x402VersionOf(header: string): unknown {
  if (header.length > PAYMENT_HEADER_MAX_CHARS) return undefined;
  try {
    return (JSON.parse(atob(header)) as { x402Version?: unknown })?.x402Version;
  } catch {
    return undefined;
  }
}

export function paymentError(reason?: string, arbiterMode = false): string {
  if (reason === undefined) return "payment rejected";
  if (arbiterMode && Object.hasOwn(ARBITER_PAYMENT_ERRORS, reason))
    return ARBITER_PAYMENT_ERRORS[reason] as string;
  // Core's FR-006 predicate: the same set that keeps these out of the maze.
  if (isOperatorFault(reason)) return OPERATOR_FAULT;
  if (Object.hasOwn(PAYMENT_ERRORS, reason))
    return PAYMENT_ERRORS[reason] as string;
  // Any other facilitator status is the payer's (FR-002).
  if (/^(?:verify|settle)-failed\(\d{3}\)$/.test(reason))
    return "settle failed";
  if (/^[a-z0-9_]{1,64}$/.test(reason))
    return `facilitator rejected: ${reason}`;
  return "payment rejected";
}

export function fareseal(options: FaresealOptions): MiddlewareHandler {
  const cfg =
    typeof options.config === "string"
      ? parseConfig(options.config)
      : options.config;
  // A verify-only adapter accepts a signed authorization that may never be
  // collected (replayed, or the payer's balance moved): fine on a testnet,
  // real lost money on mainnet. Refuse at startup, not per request.
  if (
    options.x402 &&
    cfg.toll.x402.enabled &&
    cfg.toll.x402.network !== "base-sepolia" &&
    !options.x402.settles
  )
    throw new Error(
      `verify-only x402 adapter refused on mainnet (network "${cfg.toll.x402.network}"): use a settling verifier or base-sepolia`,
    );
  // Test mode is testnet-only. parseConfig refuses it elsewhere, but a
  // FaresealConfig object is taken as given, so check again (Fable F2).
  if (cfg.toll.x402.v2_test_mode && cfg.toll.x402.network !== "base-sepolia")
    throw new Error(
      `toll.x402.v2_test_mode: test mode runs on base-sepolia only (network is "${cfg.toll.x402.network}")`,
    );
  // x402 v2 test mode (config allows it on base-sepolia only). Asked for but
  // not wired is an operator error at startup, like the mainnet refusal
  // above, rather than a test that silently runs v1.
  const v2Asked = Boolean(
    options.x402 && cfg.toll.x402.enabled && cfg.toll.x402.v2_test_mode,
  );
  const v2 = v2Asked ? options.x402?.v2 : undefined;
  if (v2Asked && v2 === undefined)
    throw new Error(
      "toll.x402.v2_test_mode needs the adapter's v2 hooks: pass x402: { buildOffer, verifyProof, v2: x402v2 }",
    );
  // Asked for, but x402 is off: test mode does nothing. Not an error (the
  // operator may be switching rails), so a warning at startup (Opus O5).
  if (cfg.toll.x402.v2_test_mode && !cfg.toll.x402.enabled)
    console.warn(
      "fareseal: toll.x402.v2_test_mode is set but toll.x402.enabled is false; x402 v2 test mode does nothing",
    );
  // Which payment header this request presented. With test mode off only
  // X-PAYMENT exists, exactly as before; PAYMENT-SIGNATURE is not read.
  const paymentVia = (c: Context): "v1" | "v2" | "both" | undefined => {
    const v1Sent = c.req.header("x-payment") !== undefined;
    const v2Sent =
      v2 !== undefined && c.req.header("payment-signature") !== undefined;
    if (v1Sent && v2Sent) return "both";
    if (v1Sent) return "v1";
    if (v2Sent) return "v2";
    return undefined;
  };
  // Spec 187 settle after serve: on only with an arbiter, toll mode and x402.
  // Fable M3 / Opus L4 on #25: no abort-based `served` decision on a runtime
  // whose request signal may never fire. Refused at startup, not per request.
  if (
    options.arbiter &&
    (options.arbiter as { requestSignal?: unknown }).requestSignal !==
      "fires-on-disconnect"
  )
    throw new Error(
      'arbiter mode needs arbiter.requestSignal: "fires-on-disconnect" (Workers/Pages: set the enable_request_signal compatibility flag)',
    );
  // Fable L5 on #25 / L1 r2 on #25: the mismatch throttle keys on the
  // client; without a client IP every anonymous client shares one
  // isolate-wide key, so one client's mismatches would throttle every
  // anonymous payer. Required in arbiter mode, like requestSignal.
  if (options.arbiter && options.clientIp === undefined)
    throw new Error(
      "arbiter mode needs options.clientIp (a client IP source you trust): the request-mismatch throttle keys on it",
    );
  const flow =
    options.arbiter && options.x402 && cfg.toll.x402.enabled
      ? new PaidFlow({
          client: options.arbiter.client,
          verifyLocal: options.arbiter.verifyLocal,
          ...(options.arbiter.handlerBudgetMs !== undefined
            ? { handlerBudgetMs: options.arbiter.handlerBudgetMs }
            : {}),
          ...(options.arbiter.maxResponseBytes !== undefined
            ? { maxResponseBytes: options.arbiter.maxResponseBytes }
            : {}),
          ...(options.arbiter.counters !== undefined
            ? { counters: options.arbiter.counters }
            : {}),
        })
      : undefined;
  if (options.arbiter && !flow)
    console.warn(
      "fareseal: an arbiter is configured but x402 is not enabled; settle after serve does nothing",
    );
  // III.10 (Opus L1 / Fable L1 on #26): a receipt key is never the site key.
  // Compared as decoded key bytes; equal keys write no paid receipt.
  const sameKey = (a: Uint8Array, b: Uint8Array): boolean =>
    a.length === b.length && a.every((x, i) => x === b[i]);
  // Fable M1 r2 on #26: an unusable receipt key (not 32 bytes) turns the
  // optional hooks off, logged once here; serving is never touched.
  const receiptSecret: unknown = options.paidReceipts?.key?.secret;
  const receiptKeyUsable =
    receiptSecret instanceof Uint8Array && receiptSecret.length === 32;
  if (options.paidReceipts !== undefined && !receiptKeyUsable)
    console.error(
      "fareseal: paidReceipts.key.secret is not a 32-byte Ed25519 seed; no paid receipts",
    );
  const receiptKeyIsSiteKey =
    options.paidReceipts !== undefined &&
    receiptKeyUsable &&
    options.siteKeys !== undefined &&
    options.siteKeys.secret instanceof Uint8Array &&
    sameKey(options.paidReceipts.key.secret, options.siteKeys.secret);
  if (receiptKeyIsSiteKey)
    console.error(
      "fareseal: the paid receipt key equals the site key; paid receipts need a separate key (III.10); none written",
    );
  const receiptHooks =
    flow && receiptKeyUsable && !receiptKeyIsSiteKey
      ? options.paidReceipts
      : undefined;
  const receiptCounters: PaidReceiptCounters | undefined = receiptHooks
    ? (receiptHooks.counters ?? newPaidReceiptCounters())
    : undefined;
  if (options.paidReceipts && !flow)
    console.warn(
      "fareseal: paidReceipts needs an arbiter (settle after serve); no paid receipt is written",
    );
  /**
   * F6: write one paid receipt in waitUntil, after the settle answered.
   * Never throws and never touches the response (point of no return).
   */
  const writeReceipt = (
    c: Context,
    f: {
      identity: Identity | null;
      status: number;
      headers: Headers;
      payer: string;
      transaction: string;
      via: "v1" | "v2" | "both" | undefined;
    },
  ): void => {
    if (!receiptHooks || !receiptCounters || !x402) return;
    try {
      let requirement: Record<string, unknown> | undefined;
      try {
        requirement = x402.buildOffer(cfg, resourceOf(c)).requirement as
          | Record<string, unknown>
          | undefined;
      } catch {
        requirement = undefined;
      }
      const work = writePaidReceipt(receiptHooks, receiptCounters, {
        identity: f.identity,
        url: c.req.url,
        method: c.req.method,
        status: f.status,
        headers: f.headers,
        payer: f.payer,
        transaction: f.transaction,
        x402Version: f.via === "v2" ? 2 : 1,
        requirement,
        cfg,
        digest: parseContentDigest(f.headers.get("content-digest")),
        issuedAtMs:
          options.nowS !== undefined ? options.nowS() * 1000 : Date.now(),
      });
      const w = waitUntilOf(c);
      if (w) w(work);
      else void work;
    } catch (err) {
      receiptCounters.failed += 1;
      console.error("fareseal: paid receipt not started:", err);
    }
  };
  const errorOnly = (reason: string) =>
    ERROR_ONLY.has(reason) ||
    (flow !== undefined && ARBITER_ERROR_ONLY.has(reason));
  /** The error-only 402 as a fresh Response: no header of the origin's, no offer. */
  const errorOnlyResponse = (reason: string): Response =>
    new Response(
      JSON.stringify({
        x402Version: 1,
        error: paymentError(reason, flow !== undefined),
      }),
      {
        status: 402,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      },
    );
  /** Withhold whatever the origin set: c.res is dropped before the 402 (F5). */
  const withhold = (c: Context, reason: string): void => {
    c.res = undefined;
    c.res = errorOnlyResponse(reason);
  };
  const stats: Stats = {
    agents: new Map(),
    humansPassed: 0,
    verifiedSearchPassed: 0,
    verifiedPreviewPassed: 0,
    freePathHits: 0,
    notFound: 0,
    robotsUAs: new Set(),
    bytes: 0,
  };
  const ledger = new OfferLedger(cfg.limits.agent_ledger_max);
  const jtiCache = new JtiCache(cfg.limits.jti_lru_max);
  // WBA nonce replay refusal; shares the jti cap rather than a new knob.
  const nonceCache = new NonceCache(cfg.limits.jti_lru_max);
  const fetchDirectory = options.fetchDirectory ?? makeDirectoryFetcher();
  const { x402, stripe, siteKeys, maze } = options;
  const reporter =
    options.reporter ??
    (cfg.report && cfg.report_url !== undefined
      ? new ReceiptReporter({ url: cfg.report_url, domain: cfg.report_domain })
      : undefined);
  // Pending SPOOF buckets, keyed by the (capped) claimed key; null is the
  // "no key claimed" bucket. Insertion order is window-start order.
  const spoofBuckets = new Map<string | null, ReceiptFacts>();

  // Absolute, without the fragment: x402 v1 clients sign for this URL.
  const resourceOf = (c: Context) => {
    const url = new URL(c.req.url);
    return `${url.origin}${url.pathname}${url.search}`;
  };

  /** Runtime keep-alive from the binding (c.env.WAIT_UNTIL), if any. */
  const waitUntilOf = (
    c: Context,
  ): ((p: Promise<unknown>) => void) | undefined => {
    const w = (
      c.env as
        | { WAIT_UNTIL?: ((p: Promise<unknown>) => void) | null }
        | undefined
    )?.WAIT_UNTIL;
    return typeof w === "function" ? w : undefined;
  };

  /**
   * Release a held, settled 2xx (F1): a fresh Response from the held bytes
   * and the origin's own status and headers, with the payment response in the
   * header the payer's version reads. Never throws past the release.
   */
  const releaseHeld = (
    c: Context,
    held: { status: number; headers: Headers },
    body: Uint8Array<ArrayBuffer>,
    transaction: string,
    payer: string,
    via: "v1" | "v2" | "both" | undefined,
  ): void => {
    const headers = new Headers(held.headers);
    try {
      if (via === "v2" && v2)
        headers.set(
          "payment-response",
          v2.paymentResponseHeader(cfg, { transaction, payer }),
        );
      else
        headers.set(
          "x-payment-response",
          btoa(
            JSON.stringify({
              success: true,
              transaction,
              network: cfg.toll.x402.network,
              payer,
            }),
          ),
        );
    } catch (err) {
      if (flow) flow.counters.afterSettleFaults += 1;
      console.error(
        "fareseal: payment-response header failed after settle:",
        err,
      );
    }
    // Fable M2 on #25: 204, 205 and 304 carry no body; a Response refuses
    // one. The origin's status and headers survive either way.
    const nullBody =
      held.status === 204 || held.status === 205 || held.status === 304;
    let out: Response;
    try {
      out = new Response(nullBody ? null : body, {
        status: held.status,
        headers,
      });
    } catch (err) {
      if (flow) flow.counters.afterSettleFaults += 1;
      console.error("fareseal: rebuilding the released response failed:", err);
      out = new Response(nullBody ? null : body, { status: held.status });
    }
    c.res = undefined;
    c.res = out;
  };

  const offerResponse = (
    c: Context,
    body: OfferBody,
    rejected?: X402VerifyResult,
  ) => {
    // The adapter owns the x402 payment-required headers (D-7); this layer
    // owns the machine-readable body and the Link header to the Stripe
    // option (AC-2.1). The body carries both dialects: x402 v1 clients read
    // x402Version/error/accepts, older pre-rename clients read v/price_usd/
    // options - no key is shared, so each ignores the other's fields.
    // R012 (second review 2, M2): a payment that may already have moved
    // money gets no offer at all: no x-payment-required, no accepts, no
    // options, no Stripe link. A client that acts on `accepts` without
    // reading the error text would sign a NEW payment and could pay twice.
    const presented = paymentVia(c) !== undefined;
    // Why the presented payment failed; undefined when none was presented.
    const rejectedReason =
      presented && rejected?.ok === false ? rejected.reason : undefined;
    // E3: a malformed claim token on a request that reached the payment step.
    if (rejectedReason === "malformed-claim") {
      c.header("cache-control", "no-store");
      return c.json(
        { x402Version: 1, error: paymentError(rejectedReason) },
        400,
      );
    }
    if (rejectedReason !== undefined && errorOnly(rejectedReason)) {
      c.header("cache-control", "no-store");
      return c.json(
        {
          x402Version: 1,
          error: paymentError(rejectedReason, flow !== undefined),
        },
        402,
      );
    }
    let x402Body = {};
    if (x402 && cfg.toll.x402.enabled) {
      const { headers, requirement } = x402.buildOffer(cfg, resourceOf(c));
      for (const [name, value] of Object.entries(headers))
        c.header(name, value);
      if (requirement)
        x402Body = {
          x402Version: 1,
          // FR-003: say why a presented X-PAYMENT failed; with no header
          // the text stays the x402 v1 default.
          error:
            rejectedReason !== undefined
              ? paymentError(rejectedReason, flow !== undefined)
              : "X-PAYMENT header is required",
          accepts: [requirement],
        };
      // x402 v2 test mode: the same offer in the header a v2 buyer reads
      // first. The v1 body above is unchanged (http.md: "Response bodies are
      // a server implementation concern").
      // A pluggable hook: if it throws, the header is left out and the
      // request still gets the v1 402. A throw escaping here would reach the
      // fail-open wrapper and serve the page unpaid (Fable N1).
      if (v2) {
        let header: string | undefined;
        try {
          header = v2.paymentRequiredHeader(
            cfg,
            resourceOf(c),
            rejectedReason !== undefined
              ? paymentError(rejectedReason)
              : undefined,
          );
        } catch {
          header = undefined;
        }
        if (header !== undefined) c.header("payment-required", header);
      }
    }
    if (cfg.toll.stripe.enabled)
      c.header(
        "link",
        `<${cfg.toll.stripe.payment_link}>; rel="payment"; title="stripe-voucher"`,
      );
    // A held early payment: tell the payer when the same payment can be
    // retried. Only here, so a 302 consequence never carries it.
    if (
      presented &&
      rejected?.ok === false &&
      Number.isSafeInteger(rejected.retryAfterS) &&
      (rejected.retryAfterS as number) > 0
    )
      c.header("retry-after", String(rejected.retryAfterS));
    // An offer is per-request (price, payment state): never cache a 402.
    c.header("cache-control", "no-store");
    return c.json({ ...body, ...x402Body }, 402);
  };

  const handler = async (c: Context, next: () => Promise<void>, rb: RuleB) => {
    // Rule B covers only toll mode on a site with x402: observe mode and
    // sites without x402 pass as before, payment header or not (F2).
    if (cfg.mode !== "toll" || !x402 || !cfg.toll.x402.enabled)
      rb.passedEarly = true;
    const originalSignal = c.req.raw.signal;
    const routePath = c.req.path.startsWith(LEGACY_PREFIX)
      ? `/_fareseal/${c.req.path.slice(LEGACY_PREFIX.length)}`
      : c.req.path;
    if (routePath === REPORT_PATH && c.req.method === "GET") {
      if (cfg.report_token === "") return c.text("Not Found", 404);
      if (
        !(await bearerMatches(
          c.req.header("authorization"),
          `Bearer ${cfg.report_token}`,
        ))
      )
        return c.text("Unauthorized", 401);
      return c.json(reportJson(stats, cfg, reporter));
    }
    if (stripe && routePath === WEBHOOK_PATH && c.req.method === "POST") {
      const result = await stripe.handleWebhook(
        await c.req.text(),
        c.req.header("stripe-signature"),
      );
      return new Response(result.body, {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    }
    if (
      stripe &&
      c.req.method === "GET" &&
      routePath.startsWith(VOUCHER_PATH_PREFIX)
    ) {
      const page = stripe.redeem(routePath.slice(VOUCHER_PATH_PREFIX.length));
      return new Response(page.body, {
        status: page.status,
        headers: { "content-type": page.contentType },
      });
    }
    // The requester's own reading: free, never tolled, no bearer. It returns
    // before exists/decide/record and the receipt block, so it moves no
    // counter and emits nothing. decide() skips identify on free paths, so
    // this calls identify() directly, with fetchDirectory only: no ledger,
    // jti or nonce cache, so no voucher is spent and no replay count burns.
    // HEAD too: Hono routes HEAD to GET handlers but c.req.method stays
    // "HEAD", so a GET-only test let HEAD fall through to record() (A008).
    if (
      (c.req.method === "GET" || c.req.method === "HEAD") &&
      routePath === ARRIVAL_PATH
    ) {
      const req = requestFromContext(c, options.clientIp, v2 !== undefined);
      const nowS = options.nowS?.();
      // A signed request is not verified here: verification fetches the
      // signer's key directory, and an unauthenticated, uncounted GET must
      // not be able to make this server do outbound fetches on demand. The
      // signature rows still show (by presence); only identity is withheld.
      const signed =
        req.signature !== undefined ||
        req.signatureInput !== undefined ||
        req.signatureAgent !== undefined;
      const identity: Identity = signed
        ? {
            kind: "anonymous-agent",
            via: [SIGNATURE_UNVERIFIED],
          }
        : await identify(req, cfg, {
            fetchDirectory,
            ...(nowS !== undefined ? { nowS } : {}),
          });
      c.header("cache-control", "no-store");
      c.header("vary", "*");
      // `kept` describes an ordinary request like this one: the verified
      // search/preview pass decide() would give it (pure, no counter), else
      // its identity. The decision row stays this route's own free path.
      return c.json(
        arrivalReading(
          req,
          { action: "pass", reason: "free-path", identity },
          verifiedPass(req, cfg) ?? { identity },
          { x402v2: v2 !== undefined },
        ),
      );
    }

    if (
      maze &&
      mazePrefixes(cfg.maze.prefix).some(
        (p) => c.req.path === p || c.req.path.startsWith(`${p}/`),
      )
    ) {
      const page = await maze(c.req.path);
      return new Response(page.body, {
        status: page.status,
        headers: page.headers,
      });
    }

    const req = requestFromContext(c, options.clientIp, v2 !== undefined);
    // x402 v2 test mode: a lone PAYMENT-SIGNATURE is this request's payment.
    // Both headers stay X-PAYMENT in req.payment and are refused below.
    const via = paymentVia(c);
    if (via === "v2") req.payment = req.paymentSignature;
    // Missing pages are not sold. Observe charges nothing, so it skips this.
    if (
      options.exists &&
      cfg.mode === "toll" &&
      !isFreePath(req.path, cfg.free_paths)
    ) {
      let found = true;
      try {
        found = await options.exists(req.path);
      } catch {
        // A sync throw or a rejection: fall through to today's offer.
      }
      if (found === false) {
        stats.notFound += 1;
        return c.text("Not Found", 404);
      }
    }
    const nowS = options.nowS?.();
    // The verify result for this request, kept for X-PAYMENT-RESPONSE.
    let payment: X402VerifyResult | undefined;
    // Spec 187 F10 (Fable M2 on #29): this request's own settle answered in
    // doubt (settle-then-serve), so its money may have moved; or, with an
    // arbiter, it settled and then lost the served mark (Opus L1 on #29), so
    // its money did move. Such a request is refused and left out of the
    // per-key stats, as a settle in doubt after serve is (#28 N3). An
    // in-doubt answer from memory or a lookup (a resend) is still counted,
    // so no key can hide behind a payment.
    let ownSettleRefused = false;
    rb.stamp = () => {
      try {
        // x402 v1 settlement receipt. A local-only verifier has no on-chain
        // transaction, so `transaction` is "" there.
        if (payment?.ok && via === "v2" && v2)
          // x402 v2 test mode: the receipt where a v2 buyer reads it.
          c.header(
            "payment-response",
            v2.paymentResponseHeader(cfg, {
              transaction: payment.transaction ?? "",
              payer: payment.payer,
            }),
          );
        else if (payment?.ok)
          c.header(
            "x-payment-response",
            btoa(
              JSON.stringify({
                success: true,
                transaction: payment.transaction ?? "",
                network: cfg.toll.x402.network,
                payer: payment.payer,
              }),
            ),
          );
      } catch (err) {
        if (flow) flow.counters.afterSettleFaults += 1;
        console.error(
          "fareseal: payment-response header failed after settle:",
          err,
        );
      }
    };
    // Spending deps only in toll mode: observe must never mutate voucher
    // state or burn replay counts.
    const spendDeps: Partial<PipelineDeps> =
      cfg.mode === "toll"
        ? {
            ledger,
            jtiCache,
            nonceCache,
            ...(siteKeys ? { siteKeys } : {}),
            ...(x402
              ? {
                  verifyPayment: async (
                    p: string,
                    vctx?: { identity: Identity },
                  ) => {
                    let xPayment = p;
                    if (via === "both") {
                      payment = {
                        ok: false,
                        payer: null,
                        reason: "two-payment-headers",
                      };
                      return payment;
                    }
                    if (via === "v2" && v2) {
                      // A pluggable hook: if it throws, fail CLOSED here.
                      // Thrown out of decide(), it would reach the
                      // fail-open wrapper and serve the page unpaid
                      // (Fable F1).
                      let converted: ReturnType<X402V2Adapter["toV1Payment"]>;
                      try {
                        converted = v2.toV1Payment(p, cfg);
                      } catch {
                        converted = {
                          ok: false,
                          reason: "malformed-payment-signature",
                        };
                      }
                      if (!converted.ok) {
                        payment = {
                          ok: false,
                          payer: null,
                          reason: converted.reason,
                        };
                        return payment;
                      }
                      xPayment = converted.xPayment;
                    }
                    if (flow && vctx) {
                      const r = await flow.check(
                        {
                          xPayment,
                          method: c.req.method,
                          url: c.req.url,
                          identity: vctx.identity,
                          claimToken: req.claimToken,
                          clientIp: req.clientIp,
                          upgrade: req.upgrade === true,
                          ...(nowS !== undefined ? { nowS } : {}),
                          waitUntil: waitUntilOf(c),
                        },
                        cfg,
                        rb.phase,
                      );
                      if (r.kind === "refuse") {
                        payment = { ok: false, payer: null, reason: r.reason };
                        if (r.settleSent === true) ownSettleRefused = true;
                        // Opus M1 on #25: answered error-only here, so these
                        // never count as a declined offer (no maze, II.5).
                        if (ARBITER_ERROR_ONLY.has(r.reason))
                          return { ...payment, noOffer: true };
                        return payment;
                      }
                      rb.plan = r.plan;
                      if (r.kind === "serve")
                        return {
                          ok: true,
                          payer: r.plan.payer,
                          deferred: true,
                        };
                      payment = {
                        ok: true,
                        payer: r.plan.payer,
                        transaction: r.transaction,
                      };
                      const settledPlan = r.plan;
                      const settledTx = r.transaction;
                      const who = vctx.identity;
                      rb.afterOrigin = () => {
                        try {
                          const st = c.res.status;
                          if (st >= 200 && st <= 299)
                            writeReceipt(c, {
                              identity: who,
                              status: st,
                              headers: c.res.headers,
                              payer: settledPlan.payer,
                              transaction: settledTx,
                              via,
                            });
                        } catch {
                          // past the point of no return: never withholds
                        }
                      };
                      return payment;
                    }
                    try {
                      payment = await x402.verifyProof(xPayment, cfg, {
                        ...(nowS !== undefined ? { nowS } : {}),
                        resource: resourceOf(c),
                      });
                      if (
                        x402.settles &&
                        !payment.ok &&
                        payment.settleSent === true &&
                        (payment.reason === "settle-unconfirmed" ||
                          payment.reason === "no-transaction-id")
                      )
                        ownSettleRefused = true;
                    } catch (err) {
                      // Rule B: a settling verifier may have sent its settle,
                      // so its throw is in doubt (error-only); a verify-only
                      // one moved nothing, so the throw gets the offer.
                      if (x402.settles) rb.phase.v = "doubt";
                      throw err;
                    }
                    // H1 on #25: a settling verifier's ok is the point of no
                    // return. From here a throw serves the origin (as main
                    // did), never the offer to a payer who has paid.
                    if (x402.settles && payment.ok) rb.phase.v = "released";
                    // Test mode: name the header the payer actually sent
                    // (Opus O3). Off, `malformed` keeps its v1 meaning.
                    if (v2 && payment.reason === "malformed") {
                      if (via === "v2")
                        payment = {
                          ...payment,
                          reason: "malformed-payment-signature",
                        };
                      else if (x402VersionOf(p) === 2)
                        payment = {
                          ...payment,
                          reason: "x402-version-mismatch",
                        };
                    }
                    return payment;
                  },
                }
              : {}),
          }
        : {};
    const decision = await decide(req, cfg, {
      fetchDirectory,
      ...spendDeps,
      ...(nowS !== undefined ? { nowS } : {}),
    });
    if (!ownSettleRefused)
      record(stats, req, decision, cfg.limits.agent_ledger_max);
    if (decision.action === "pass" && decision.reason !== "paid")
      rb.passedEarly = true;

    // Receipt emission (AC-6.3): sign-and-enqueue in the background, gated
    // on report=true - the request never waits and never fails on this.
    // A deferred paid pass emits its PASS_PAID only after a settle (F1).
    const emitConduct = (decision: Decision) => {
      if (reporter && siteKeys && cfg.report) {
        const nowSec = nowS ?? Math.floor(Date.now() / 1000);
        const agentKey =
          decision.identity?.kind === "agent"
            ? decision.identity.agentKey
            : null;
        // Spec 187 F10 (Fable M1 on #28): a paid or voucher pass never reads
        // the ledger. Its window is one second, when the receipt is built,
        // for a keyed and an unkeyed payer alike, so the window's shape
        // cannot say whether the payer signed with a key, and a concurrent
        // offer for the same key cannot lift count above 1.
        const paidPass = decision.action === "pass";
        // usableState, not get: an entry only held repeats have written has
        // no offer window, and must not date the receipt (R005).
        const state =
          agentKey === null || paidPass
            ? undefined
            : ledger.usableState(agentKey);
        // Spec 187 F10 H1 (Josh 2026-12-18): the window opens at the key's
        // first unpaid offer, never at a paid second, so a later keyed
        // receipt cannot be lined up with the PASS_PAID of that second. No
        // offer since a payment: the window is this request's own second.
        const startMs =
          state && agentKey !== null
            ? ledger.receiptWindowStart(agentKey)
            : undefined;
        const window =
          state && startMs !== undefined
            ? {
                count: Math.max(state.offersInWindow, 1),
                windowStartS: Math.floor(startMs / 1000),
                windowEndS: nowSec,
              }
            : { count: 1, windowStartS: nowSec, windowEndS: nowSec };
        const facts = receiptFactsFor(
          decision,
          { userAgent: req.userAgent, path: req.path.slice(0, PATH_MAX) },
          window,
        );
        // A runtime that kills background work after the response (Workers)
        // hands us WAIT_UNTIL on c.env: the chain then flushes inside it. null
        // means "Workers, but no waitUntil" - the receipt cannot survive, so it
        // is counted as dropped. Absent (node/bun) keeps the fire-and-forget
        // path and the reporter's own flush loop.
        const waitUntil = (
          c.env as
            | { WAIT_UNTIL?: ((p: Promise<unknown>) => void) | null }
            | undefined
        )?.WAIT_UNTIL;
        const emit = (f: ReceiptFacts) => {
          if (waitUntil === null) return reporter.noteDropped();
          const work = buildReceipt(f, siteKeys)
            .then((receipt) => reporter.enqueue(receipt))
            .catch(() => reporter.noteDropped());
          if (typeof waitUntil === "function") {
            try {
              waitUntil(work.then(() => reporter.flush()));
            } catch {
              reporter.noteDropped();
            }
          } else void work;
        };
        // SPOOF is unauthenticated: anyone can claim any key. The commons must
        // never attribute a SPOOF receipt to the claimed key; it is evidence of
        // an attack naming that key, not of that key's conduct. So spoofs are
        // aggregated per claimed key per SPOOF_WINDOW_S into ONE receipt with a
        // count - 1,000 junk signatures naming a key are one receipt, not a
        // thousand rows framing it. The bucket keeps the first request's facts.
        // ponytail: buckets emit lazily on the next SPOOF request (any key), so
        // a bucket with no later spoof traffic stays pending until the process
        // restarts; upgrade path = a timer, or a flush at shutdown.
        if (facts?.type === "SPOOF") {
          for (const [k, b] of spoofBuckets) {
            if (nowSec - b.windowStartS < SPOOF_WINDOW_S) break;
            spoofBuckets.delete(k);
            emit(b);
          }
          const claimed =
            typeof facts.claimedKey === "string"
              ? facts.claimedKey.slice(0, SPOOF_FIELD_MAX)
              : null;
          let bucket = spoofBuckets.get(claimed);
          if (bucket && nowSec - bucket.windowStartS >= SPOOF_WINDOW_S) {
            spoofBuckets.delete(claimed);
            emit(bucket);
            bucket = undefined;
          }
          if (bucket) {
            bucket.count += 1;
            bucket.windowEndS = Math.max(bucket.windowEndS, nowSec);
          } else {
            // Full: emit the oldest bucket early rather than lose its count.
            if (spoofBuckets.size >= SPOOF_BUCKETS_MAX) {
              const [k, b] = spoofBuckets.entries().next().value as [
                string | null,
                ReceiptFacts,
              ];
              spoofBuckets.delete(k);
              emit(b);
            }
            spoofBuckets.set(claimed, {
              ...facts,
              claimedKey: claimed,
              ua: facts.ua.replace(/\p{Cc}/gu, "").slice(0, SPOOF_FIELD_MAX),
              count: 1,
              windowStartS: nowSec,
              windowEndS: nowSec,
            });
          }
        } else if (facts) emit(facts);
      }
    };
    if (!(decision.action === "pass" && decision.deferred))
      emitConduct(decision);

    if (cfg.mode === "observe") return next();
    if (decision.action === "pass" && decision.deferred) {
      // A deferred pass exists only with a plan; anything else is Fareseal's
      // own fault, and Rule B answers it (never the origin unpaid).
      if (!flow || !rb.plan) throw new Error("deferred pass without a plan");
      // Spec 187 F1/F3/F4: run the handler, hold its 2xx, settle, mark
      // `served`, and only then release (Rule A).
      const plan = rb.plan;
      // N3 (Opus delta M1 at c36e29c on #28): a retry of a payment that
      // settled on an earlier request. onSettled fires on that path only
      // when a receipt is owed, so this, not settledHere, says money moved.
      const paidBefore = plan.mode === "retry"; // the row settled on an earlier request
      // 7.3 206: Range and If-Range are stripped so the origin answers a full
      // 200, charged once.
      c.req.raw = withoutHeaders(c.req.raw, ["range", "if-range"]);
      const deadlineMs = Date.now() + flow.budgetMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ran = await Promise.race([
        next().then(() => "done" as const),
        new Promise<"late">((r) => {
          timer = setTimeout(() => r("late"), flow.budgetMs);
        }),
      ]).finally(() => clearTimeout(timer));
      if (ran === "late") {
        // F3: a handler slower than its budget gets response-too-large.
        await flow.abandon(plan);
        withhold(c, "response-too-large");
        // N3: it ended unpaid, so it counts as an unpaid request, unless
        // the payment it retries already settled.
        if (!paidBefore)
          recordUnpaid(
            stats,
            req,
            decision.identity,
            cfg.limits.agent_ledger_max,
          );
        return;
      }
      const origin = c.res;
      rb.held = { status: origin.status, headers: new Headers(origin.headers) };
      // N3 (Opus delta M1 on #28): whether this request's settle answered
      // (money moved), so a later refusal is not counted as unpaid.
      let settledHere = false;
      const f = await flow.finish(
        plan,
        {
          status: origin.status,
          error: c.error !== undefined,
          headers: origin.headers,
          body: origin.body,
        },
        {
          connected: () => originalSignal?.aborted !== true,
          waitUntil: waitUntilOf(c),
          deadlineMs,
          // F6 (Q5, one receipt per payment): this request's own `settled`,
          // or an `already-settled` that moved the row (receipt_logged is
          // present only on that call). Written even when the client left.
          onSettled: (s) => {
            settledHere = true;
            const held = rb.held;
            if (!held) return;
            if (s.own || s.receiptLogged !== undefined)
              writeReceipt(c, {
                identity: decision.identity,
                status: held.status,
                headers: held.headers,
                payer: plan.payer,
                transaction: s.transaction,
                via,
              });
          },
        },
        rb.phase,
      );
      // N3: both end unpaid, so each counts as an unpaid request.
      if (f.kind === "pass") {
        // the origin's non-2xx, uncharged (unless a retry of a settled payment)
        if (!paidBefore)
          recordUnpaid(
            stats,
            req,
            decision.identity,
            cfg.limits.agent_ledger_max,
          );
        return;
      }
      if (f.kind === "refuse") {
        withhold(c, f.reason);
        // N3: only a request whose payment did not move counts as unpaid. A
        // settle that answered (onSettled fired) moved money, and one in
        // doubt may have: both stay uncounted, as a paid pass is (H2). So
        // does a retry of a payment that settled on an earlier request.
        if (!paidBefore && !settledHere && f.reason !== "settle-unconfirmed")
          recordUnpaid(
            stats,
            req,
            decision.identity,
            cfg.limits.agent_ledger_max,
          );
        return;
      }
      releaseHeld(c, rb.held, f.body, f.transaction, f.payer, via);
      // The point of no return (F1): nothing below may withhold the body.
      try {
        const identity = decision.identity;
        if (identity?.kind === "agent")
          ledger.recordPaid(
            identity.agentKey,
            (nowS ?? Math.floor(Date.now() / 1000)) * 1000,
          );
        emitConduct(decision);
      } catch (err) {
        flow.counters.afterSettleFaults += 1;
        console.error("fareseal: bookkeeping after settle failed:", err);
      }
      return;
    }
    if (decision.action === "pass") {
      if (decision.voucher !== undefined) {
        c.header("fareseal-voucher", decision.voucher);
        // Old name emitted too until 3.0.0, so un-migrated agents keep the chain.
        c.header("tollbooth-voucher", decision.voucher);
      }
      // A paid pass settled before the handler (today's settle-then-serve,
      // or a non-GET in arbiter mode): the point of no return.
      if (decision.reason === "paid") rb.phase.v = "released";
      await next();
      // From here nothing Fareseal does may withhold the response.
      if (decision.reason === "paid") {
        rb.stamp?.();
        rb.afterOrigin?.();
      }
      return;
    }
    if (decision.action === "offer")
      return offerResponse(c, decision.body, payment);
    if (decision.action === "reject")
      return c.json(
        { v: 1 as const, error: `voucher ${decision.reason}` },
        decision.status,
      );
    // decision.action === "consequence" (spoof or toll-ignored): redirect
    // into the maze - decoys are never served at real content URLs (VI.18).
    // Without a maze the safe fallback stays the 402 offer - never a block,
    // never a challenge (Constitution II).
    if (maze && cfg.maze.enabled) {
      c.header("cache-control", "no-store");
      return c.redirect(`${cfg.maze.prefix}/`, 302);
    }
    return offerResponse(c, buildOfferBody(cfg), payment);
  };

  /** /robots.txt or a configured free path, from the URL and config only. */
  const freePathOf = (c: Context): boolean => {
    try {
      const path = new URL(c.req.url).pathname;
      return path === "/robots.txt" || isFreePath(path, cfg.free_paths);
    } catch {
      return false;
    }
  };

  /**
   * Rule B (spec 187 section 8, F2; constitution II.6): what a throw in
   * Fareseal's own code answers on a request carrying a payment header that
   * was not passed before step 6. Never origin bytes, except after the point
   * of no return.
   */
  const ruleB = (c: Context, rb: RuleB): Response => {
    const plan = rb.plan;
    if (rb.phase.v === "released") {
      // After a settled answer (or a won served CAS) the body is released.
      if (plan?.releasable && rb.held) {
        try {
          releaseHeld(
            c,
            rb.held,
            plan.releasable.body,
            plan.releasable.transaction,
            plan.payer,
            paymentVia(c),
          );
          return c.res;
        } catch {
          // fall through: the response already set stays
        }
      }
      return c.res;
    }
    if (rb.phase.v === "doubt") return errorOnlyResponse("settle-unconfirmed");
    if (rb.phase.v === "retry-settled") return errorOnlyResponse("retry-error");
    // Neither known nor possibly settled: the normal offer; the reservation
    // goes back (F2). If the offer itself cannot be built, a static bare 402;
    // if even that fails, a static 503.
    plan?.release();
    try {
      // Drop whatever response the context holds (hono merges an old
      // response's headers into a new one), then let the offer be built on a
      // clean context: c.res = undefined marks it finalized with no response.
      c.res = undefined;
      c.finalized = false;
      return offerResponse(c, buildOfferBody(cfg));
    } catch {
      try {
        return new Response(
          JSON.stringify({ x402Version: 1, error: "payment required" }),
          {
            status: 402,
            headers: {
              "content-type": "application/json",
              "cache-control": "no-store",
            },
          },
        );
      } catch {
        return new Response(null, { status: 503 });
      }
    }
  };

  // Fail open (Constitution II: never block on our own fault). A throw from
  // fareseal's own logic (decide, verify, record, receipts, offers) hands
  // the request to the origin instead of a 500. Errors from the origin, i.e.
  // after next() was called, propagate as before - and next() runs once.
  // Spec 187 Rule B narrows it (II.6 as amended): a request carrying a
  // payment header that Fareseal has not passed before step 6 never gets
  // origin bytes from a Fareseal throw (ruleB above).
  return async (c, next) => {
    let passed = false;
    // Fable L2 on #25: a throw out of the origin itself (Hono hands Error
    // throws to onError; anything else propagates) stays the origin's, as on
    // main, paid request or not.
    let originThrew = false;
    const rb: RuleB = { phase: { v: "fresh" }, passedEarly: false };
    const once = () => {
      passed = true;
      // E3 / Fable N1: Fareseal-Claim never reaches the origin, on any
      // request. Every origin call goes through here.
      c.req.raw = withoutHeaders(c.req.raw, [CLAIM_HEADER]);
      return next().catch((err: unknown) => {
        originThrew = true;
        throw err;
      });
    };
    try {
      return await handler(c, once, rb);
    } catch (err) {
      if (originThrew) {
        // F1(c): nothing settled on a deferred plan; its slot and
        // reservation go back.
        if (flow && rb.plan && rb.phase.v !== "released") {
          const work = flow.abandon(rb.plan).catch(() => {});
          try {
            waitUntilOf(c)?.(work);
          } catch {
            // the abandon still runs; only its keep-alive is lost
          }
        }
        throw err;
      }
      // Fable M1 on #25 (II.7): /robots.txt and the configured free paths
      // need no state to recognise, so a throw there serves the site as
      // today, payment header or not.
      if (!paymentHeaderSent(c) || rb.passedEarly || freePathOf(c)) {
        if (passed) throw err;
        return once();
      }
      console.error("fareseal: fail closed on a paid request (Rule B):", err);
      if (rb.phase.v === "released" && !passed && rb.held === undefined) {
        // H1 on #25: settled before the handler, and the origin has not run:
        // run it now (once), as main did. Never the offer, never an empty 200.
        await once();
        rb.stamp?.();
        rb.afterOrigin?.();
        return;
      }
      const out = ruleB(c, rb);
      c.res = undefined;
      c.res = out;
      return out;
    }
  };
}

/** @deprecated renamed fareseal on 2026-11-10; removed in 3.0.0 */
export const tollbooth = fareseal;

/** @deprecated renamed FaresealOptions on 2026-11-10; removed in 3.0.0 */
export type TollboothOptions = FaresealOptions;
