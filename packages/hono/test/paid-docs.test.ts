// Spec 187 F9 and F3 acceptance: every agent-facing 402 reason F9 names is
// listed in the operator docs with what to do, each has an agent-facing
// text, and no after-stream settle (or `authorized` writer) exists.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { paymentError } from "../src/index.js";

const root = new URL("../../../", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), "utf8");

const F9_REASONS = [
  "uncharged-pass-limit",
  "valid-before-too-close",
  "response-too-large",
  "already-served",
  "handler-error",
  "payment-in-flight",
  "payment-in-use",
  "nonce-used",
  "retry-error",
  "retry-limit",
  "retry-not-served",
  "settle-unconfirmed",
  "settle-throttled",
  "payer-cooldown",
];

it("F9: every agent-facing reason is in the docs table and has its own text", () => {
  const doc = read("docs/PAID-REQUESTS.md");
  for (const r of F9_REASONS) {
    expect(doc).toContain(`| \`${r}\``);
    expect(paymentError(r, true)).not.toBe(r);
  }
  for (const point of [
    "Abort after settle",
    "Pages over-quota",
    "store off and the writer on",
    "fresh claim token per payment",
    "An anonymous payment can be claimed",
    "Retry the identical request",
    "receipt_logged: false",
    "fareseal:arbiter:in_doubt",
    "GET content over 32 MiB cannot be bought",
    "Broken state",
    "retry_runs",
    // Fix round 1 on #25/#26.
    "Settings > Runtime > Fail open / closed",
    "requestSignal",
    "enable_request_signal",
    "set the `enable_request_signal`",
    "`clientIp` is required",
    "Malformed keys",
    "rememberedRetries",
    "clientIp",
    "name a 2xx that never reached the client",
    "receiptsOwed",
    "are data-api work",
  ])
    expect(doc).toContain(point);
});

it("F3: no after-stream settle exists, and the writer never emits authorized", () => {
  const sources = [
    "packages/hono/src/index.ts",
    "packages/hono/src/paid-flow.ts",
    "packages/hono/src/receipts.ts",
    "packages/cloudflare/src/index.ts",
    "packages/core/src/config.ts",
  ].map(read);
  for (const s of sources) expect(s).not.toMatch(/after-stream|afterStream/);
  expect(read("packages/core/src/paid-receipt.ts")).not.toContain(
    '"authorized"',
  );
});

it("F10: the docs say what a paid pass publishes", () => {
  for (const doc of [read("docs/PAID-REQUESTS.md"), read("README.md")])
    expect(doc).toContain("per-site paid count");
  const doc = read("docs/PAID-REQUESTS.md");
  for (const point of [
    "## What a paid pass publishes (conduct receipts)",
    "`agent_key: null` and `claimed_key: null`",
    '`ua: ""`',
    "`count: 1`",
    "x402-paid pass and a voucher pass alike",
    "Receipts signed before this release stay as signed",
    // H1 and H2 fixed (Josh 2026-12-18); the residuals stay stated (L1,
    // the unpaid request before a payment, L2).
    "Later keyed receipts (fixed)",
    "never at the paid second",
    // Fable r2 N1 and N2: the maze ends one window after the first unpaid
    // request for every key; SPOOF alone is unchanged.
    "the maze now ends one toll window after the first\n  unpaid request for every key",
    "`SPOOF` is unchanged. `TOLL_IGNORED` and `VOUCHER_MISMATCH` change only as\ndescribed below, for a key that has paid.",
    "Signed traffic snapshots (fixed)",
    "A\n  paid or voucher pass is no longer counted there",
    "(the per-key agent\n  record, the raw signed export and per-user-agent stats)",
    "A keyed receipt close in time",
    "The unpaid request just before a payment",
    "for a payer\n  with a verified key and a payer without one alike",
    "`path_class` is the first path segment",
    // Opus delta M1 on #28: only a definite refusal counts as unpaid.
    "settle refused with a definite answer",
    "A pass whose payment settled, now\n  or on an earlier request it retries, or whose settle is in doubt, is never\n  counted, even if its body is withheld.",
    // Opus L1, final pass on #28: a refusal before the handler is counted.
    "A request refused before its handler runs (for example a payment already\n  served, a nonce already used, or a retry over its limit) is counted as an\n  unpaid request, whatever payment it carries: not counting it would let a\n  key hide its requests behind a payment that is already spent. Two\n  refusals are not counted, both where the settle is sent before the handler\n  (settle-then-serve, and every method but GET with an arbiter): this\n  request's own settle answers that it cannot confirm it, so the payment may\n  have gone through; or, with an arbiter, this request's own settle answers\n  `settled` and the served mark is then lost (a definite `already-served`),\n  so the payment did go through. Each is left out, as a settle in doubt\n  after serve is. The shipped Cloudflare verifier and the arbiter mark their\n  own settle's answer; a custom settling verifier must set `settleSent` (see\n  the hono README), or its refusal is counted. The same answer given from\n  memory or a lookup, with no new settle sent, is counted. A verifier that\n  throws instead is answered by Rule B before anything is counted, so that\n  request is not counted either.",
    // Opus L1 on #29: the non-GET that settles and loses the served mark.
    "**Gap:** a non-GET (settle-then-serve) is withheld before its handler runs\n  when its settle answers `settled` and the served mark is then lost, so\n  there is no 2xx to name: **that payment has no paid receipt** (the format\n  requires the origin's 2xx), and, like every withheld request, no\n  `PASS_PAID`. The counter `settledNotServed` (in the object passed as\n  `arbiter.counters`) counts these per isolate. The payer was charged and\n  not served; the recourse is the retry limit's: the agent sends you the\n  transaction hash, you check the row, then refund off-path.",
    // Opus L2 on #30: the Writer bullet names its gaps.
    "payment, except the gaps named below",
    // Fable L1 on #30: the operator's counter for the gap.
    "`settledNotServed` counts\nnon-GET payments that settled and then lost the served mark",
    // Fable L5 on data-api#209: the public per-site count is a lower bound.
    "**The per-site count is a lower bound.**",
    "Two paid passes on one site, for one `path_class`, in the same second\n  produce the same receipt, signature included, so the Conduct Log Commons\n  stores them as one row. The public per-site `PASS_PAID` count is therefore\n  a lower bound. The exact count of x402 payments is on-chain, as transfers\n  to your `pay_to`; that count also includes transfers not made through\n  Fareseal and payments that settled without a pass. Your private paid\n  receipts hold one per settled payment only where you have turned them on\n  (they are off by default), except the gaps named under *Paid receipts*\n  below. A voucher pass is in neither: it makes no transfer and gets no paid\n  receipt.", // Fable M1 on #29: the residual a resend leaves.
    // Fable M1 on #29: the residual a resend leaves.
    "**A resend of a payment.**",
    "A request that carries a payment and is refused before its handler is\n  counted under its key, with its path, in that minute's snapshot. So an\n  agent that sends a payment again (after a lost answer, a settle in doubt,\n  or because the 402 said the same payment may be retried) shows its key\n  active in the minute of that payment, even if it never asked before\n  paying. Only the sender's own key or user agent is counted: someone else\n  resending the payment is counted as themselves.",
  ])
    expect(doc).toContain(point);
});
