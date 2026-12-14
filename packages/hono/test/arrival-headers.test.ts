// A001 drift guard: the header names requestFromContext reads must be exactly
// core's REQUEST_HEADERS_READ (which the arrival reading has one row for). A
// header added to the parser without a row in the reading fails here.
import { readFileSync } from "node:fs";
import { REQUEST_HEADERS_READ } from "@tunnelmindai/fareseal-core";
import { expect, it } from "vitest";

it("requestFromContext reads exactly REQUEST_HEADERS_READ", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const start = src.indexOf("function requestFromContext(");
  const end = src.indexOf("\nfunction ", start + 1);
  expect(start).toBeGreaterThan(-1);
  const body = src.slice(start, end);
  const read = new Set(
    [...body.matchAll(/header\("([a-z-]+)"\)/g)].map((m) => m[1]),
  );
  expect([...read].sort()).toEqual([...REQUEST_HEADERS_READ].sort());
});

// O2: headers read outside the parser (paymentVia reads x-payment and
// payment-signature with c.req.header) must be in the reading too. Only the
// two route-specific credentials below are exempt: they belong to the report
// and Stripe webhook routes, never to a tolled request.
it("every c.req.header read is in REQUEST_HEADERS_READ or a named route credential", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const read = new Set(
    [...src.matchAll(/req\.header\("([a-z-]+)"\)/g)].map((m) => m[1]),
  );
  expect(read.has("payment-signature")).toBe(true);
  const allowed = new Set<string>([
    ...REQUEST_HEADERS_READ,
    "authorization", // GET /_fareseal/report bearer
    "stripe-signature", // Stripe webhook route
  ]);
  expect([...read].filter((h) => !allowed.has(h as string))).toEqual([]);
});
