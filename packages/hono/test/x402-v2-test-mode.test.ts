// x402 v2 TEST MODE on the hono binding (verify-only adapter, base-sepolia):
// wiring, the startup guard, and Web Bot Auth identity beside a
// PAYMENT-SIGNATURE on one request. No settle here; see the cloudflare
// suite for settle-then-serve with a mocked settle route.
import {
  buildOffer,
  verifyProof,
  x402v2,
} from "@tunnelmindai/fareseal-adapter-x402";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  NOW,
  PAY_TO,
  validPayment,
} from "../../adapter-x402/test/fixtures/payment.js";
import {
  buyerPayV2,
  type DecodedPaymentRequired,
  decodeHeader,
} from "../../adapter-x402/test/fixtures/v2-buyer.js";
import {
  dirWith,
  makeAgent,
  signedRequest,
  type TestAgent,
} from "../../core/test/fixtures/wba.js";
import { fareseal } from "../src/index.js";

const TOLL = (on: boolean) => `
mode = "toll"
[toll.x402]
pay_to = "${PAY_TO}"
v2_test_mode = ${on}
[maze]
enabled = false
`;
const curl = { "user-agent": "curl/8.7.1", accept: "*/*" };

function app(on: boolean, agent?: TestAgent) {
  const a = new Hono();
  a.use(
    fareseal({
      config: TOLL(on),
      x402: { buildOffer, verifyProof, v2: x402v2 },
      fetchDirectory: dirWith(...(agent ? [agent.jwk] : [])),
      nowS: () => NOW,
    }),
  );
  a.get("*", (c) => c.text("content"));
  return a;
}

describe("x402 v2 test mode - hono", () => {
  it("asked for without the adapter's v2 hooks: refused at startup", () => {
    expect(() =>
      fareseal({ config: TOLL(true), x402: { buildOffer, verifyProof } }),
    ).toThrowError(/v2_test_mode needs the adapter's v2 hooks/);
    // Off, the same adapter is fine (today's wiring, unchanged).
    expect(() =>
      fareseal({ config: TOLL(false), x402: { buildOffer, verifyProof } }),
    ).not.toThrow();
  });

  it("verify-only: a v2 payment passes with an empty-transaction PAYMENT-RESPONSE", async () => {
    const a = app(true);
    const r1 = await a.request("http://example.com/article", { headers: curl });
    expect(r1.status).toBe(402);
    const ps = buyerPayV2(r1.headers.get("payment-required"), { nowS: NOW });
    const r2 = await a.request("http://example.com/article", {
      headers: { ...curl, "payment-signature": ps },
    });
    expect(r2.status).toBe(200);
    expect(decodeHeader(r2.headers.get("payment-response"))).toMatchObject({
      success: true,
      transaction: "",
      network: "eip155:84532",
    });
  });

  it("a v1 X-PAYMENT in test mode still gets the v1 receipt, not the v2 one", async () => {
    const a = app(true);
    const r1 = await a.request("http://example.com/article", { headers: curl });
    // A v1 client reads accepts[0] from the body, as today.
    const body = (await r1.json()) as { accepts: { network: string }[] };
    expect(body.accepts[0]?.network).toBe("base-sepolia");
    const r2 = await a.request("http://example.com/article", {
      headers: { ...curl, "x-payment": validPayment() },
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-payment-response")).not.toBeNull();
    expect(r2.headers.get("payment-response")).toBeNull();
  });

  it("Web Bot Auth and PAYMENT-SIGNATURE on one request: identity verified, payment passes", async () => {
    const agent = await makeAgent();
    const a = app(true, agent);
    const wba = await signedRequest(agent, { expires: NOW + 300 });
    const id = {
      ...curl,
      host: "example.com",
      signature: wba.signature,
      "signature-input": wba.signatureInput,
      "signature-agent": wba.signatureAgent,
    };
    const r1 = await a.request("http://example.com/article", { headers: id });
    expect(r1.status).toBe(402);
    const pr = decodeHeader<DecodedPaymentRequired>(
      r1.headers.get("payment-required"),
    );
    // Identity does not change the offer (no WBA extension is advertised).
    expect(pr.extensions).toBeUndefined();
    const r2 = await a.request("http://example.com/article", {
      headers: {
        ...id,
        "payment-signature": buyerPayV2(r1.headers.get("payment-required"), {
          nowS: NOW,
        }),
      },
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("payment-response")).not.toBeNull();
  });
});
