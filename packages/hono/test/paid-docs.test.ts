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
    "A request refused before its handler runs (a payment already served, a\n  nonce already used, a retry over its limit, or a settle in doubt that the\n  verifier answers) is counted as the unpaid request it is, whatever payment\n  it carries: not counting it would let a key hide its requests behind a\n  payment that is already spent. A verifier that throws instead is answered\n  by Rule B before anything is counted, so that request is not counted.",
  ])
    expect(doc).toContain(point);
});
