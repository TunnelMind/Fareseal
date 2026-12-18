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
    // The residual channels (Opus and Fable on #28): keyed receipts that
    // carry the paid second (H1), keyed receipts close in time (L1), and
    // the snapshots as the Commons serves them (H2), plus path_class (L2).
    "F10 changes only `PASS_PAID`. Other public channels still name the key",
    "Later keyed receipts (open; Josh is deciding)",
    "carries that same second as its `window_start`",
    "A keyed receipt close in time",
    "Signed traffic snapshots (open; Josh is deciding)",
    "the per-key agent record, the\n  raw signed export",
    "on a busy site too",
    "for a payer\n  with a verified key and a payer without one alike",
    "`path_class` is the first path segment",
  ])
    expect(doc).toContain(point);
});
