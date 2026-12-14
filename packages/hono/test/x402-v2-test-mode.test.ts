// x402 v2 TEST MODE on the hono binding (verify-only adapter, base-sepolia):
// wiring, the startup guard, and Web Bot Auth identity beside a
// PAYMENT-SIGNATURE on one request. No settle here; see the cloudflare
// suite for settle-then-serve with a mocked settle route.
import {
  buildOffer,
  verifyProof,
  x402v2,
} from "@tunnelmindai/fareseal-adapter-x402";
import { parseConfig } from "@tunnelmindai/fareseal-core";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  NOW,
  PAY_TO,
  validPayment,
} from "../../adapter-x402/test/fixtures/payment.js";
import {
  b64JsonEscaped,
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

  it("F2: a config OBJECT with test mode on mainnet is refused at startup", () => {
    const parsed = parseConfig(TOLL(false));
    const cfg = {
      ...parsed,
      toll: {
        ...parsed.toll,
        x402: {
          ...parsed.toll.x402,
          network: "base" as const,
          v2_test_mode: true,
        },
      },
    };
    const settling = { buildOffer, verifyProof, v2: x402v2, settles: true };
    expect(() => fareseal({ config: cfg, x402: settling })).toThrowError(
      /v2_test_mode: test mode runs on base-sepolia only/,
    );
    // Without an adapter too: the config itself is wrong.
    expect(() => fareseal({ config: cfg })).toThrowError(/base-sepolia only/);
  });

  it("F1: a throwing or non-Latin-1 v2 payment is a 402, never the page", async () => {
    const accepted = {
      scheme: "exact",
      network: "eip155:84532",
      payTo: PAY_TO,
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    };
    const repro = b64JsonEscaped({
      x402Version: 2,
      accepted,
      payload: { signature: "\u0100", authorization: {} },
    });
    const r = await app(true).request("http://example.com/article", {
      headers: { ...curl, "payment-signature": repro },
    });
    expect(r.status).toBe(402);
    // A hook that throws fails closed, not open.
    const a = new Hono();
    a.use(
      fareseal({
        config: TOLL(true),
        x402: {
          buildOffer,
          verifyProof,
          v2: {
            ...x402v2,
            toV1Payment: () => {
              throw new Error("boom");
            },
          },
        },
        nowS: () => NOW,
      }),
    );
    a.get("*", (c) => c.text("content"));
    const r2 = await a.request("http://example.com/article", {
      headers: { ...curl, "payment-signature": repro },
    });
    expect(r2.status).toBe(402);
    expect(await r2.text()).not.toBe("content");
  });

  it("O5: test mode with x402 disabled warns at startup", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      fareseal({
        config: `${TOLL(true).replace(`pay_to = "${PAY_TO}"`, `pay_to = "${PAY_TO}"\nenabled = false`)}\n[toll.stripe]\nenabled = true\npayment_link = "https://pay.example/x"\nwebhook_secret = "whsec_test"`,
        x402: { buildOffer, verifyProof, v2: x402v2 },
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /v2_test_mode is set but toll\.x402\.enabled is false/,
        ),
      );
      warn.mockClear();
      fareseal({
        config: TOLL(true),
        x402: { buildOffer, verifyProof, v2: x402v2 },
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("O3: refusal texts name the header the payer actually sent", async () => {
    const a = app(true);
    const r1 = await a.request("http://example.com/article", { headers: curl });
    const pr = r1.headers.get("payment-required");
    // A v2 payment whose authorization verifyProof calls malformed.
    const badValue = buyerPayV2(pr, {
      nowS: NOW,
      mutate: (p) => {
        (
          p.payload as { authorization: { value: string } }
        ).authorization.value = "not-a-number";
      },
    });
    const r2 = await a.request("http://example.com/article", {
      headers: { ...curl, "payment-signature": badValue },
    });
    expect(((await r2.json()) as { error: string }).error).toBe(
      "malformed PAYMENT-SIGNATURE header",
    );
    // A v2 payload sent in X-PAYMENT: a version mismatch, in test mode.
    const r3 = await a.request("http://example.com/article", {
      headers: { ...curl, "x-payment": buyerPayV2(pr, { nowS: NOW }) },
    });
    expect(((await r3.json()) as { error: string }).error).toBe(
      "x402Version does not match the header (X-PAYMENT carries v1, PAYMENT-SIGNATURE v2)",
    );
    // Test mode off: the v1 text, unchanged.
    const r4 = await app(false).request("http://example.com/article", {
      headers: { ...curl, "x-payment": buyerPayV2(pr, { nowS: NOW }) },
    });
    expect(((await r4.json()) as { error: string }).error).toBe(
      "malformed X-PAYMENT header",
    );
  });

  it("N1: a paymentRequiredHeader hook that throws leaves the header out; still the v1 402, never the page", async () => {
    const a = new Hono();
    a.use(
      fareseal({
        config: TOLL(true),
        x402: {
          buildOffer,
          verifyProof,
          v2: {
            ...x402v2,
            paymentRequiredHeader: () => {
              throw new Error("boom");
            },
          },
        },
        nowS: () => NOW,
      }),
    );
    a.get("*", (c) => c.text("content"));
    // Unpaid, and with a refused v1 payment (the hook is called with an error).
    const cases: Record<string, string>[] = [
      {},
      { "x-payment": "bm90LWpzb24=" },
    ];
    for (const extra of cases) {
      const r = await a.request("http://example.com/article", {
        headers: { ...curl, ...extra },
      });
      expect(r.status).toBe(402);
      expect(r.headers.get("payment-required")).toBeNull();
      const body = (await r.json()) as {
        x402Version: number;
        accepts: unknown[];
      };
      expect(body.x402Version).toBe(1);
      expect(body.accepts).toHaveLength(1);
    }
  });

  it("N2: an X-PAYMENT over the 8192-char cap is not decoded for the version remap", async () => {
    // base64 of {"x402Version":2,"pad":"aaa..."}: 6144 JSON bytes encode to
    // exactly 8192 chars; 6147 to 8196.
    const head = '{"x402Version":2,"pad":"';
    const sized = (jsonLen: number) =>
      btoa(`${head}${"a".repeat(jsonLen - head.length - 2)}"}`);
    const atCap = sized(6144);
    const overCap = sized(6147);
    expect(atCap.length).toBe(8192);
    expect(overCap.length).toBe(8196);
    const errorFor = async (xPayment: string) => {
      const r = await app(true).request("http://example.com/article", {
        headers: { ...curl, "x-payment": xPayment },
      });
      expect(r.status).toBe(402);
      return ((await r.json()) as { error: string }).error;
    };
    // At the cap the adapter decoded it, so the remap may too.
    expect(await errorFor(atCap)).toMatch(/^x402Version does not match/);
    // Over the cap (and at 27 KB) the adapter refused it unread; so does the remap.
    expect(await errorFor(overCap)).toBe("malformed X-PAYMENT header");
    expect(await errorFor(sized(20736))).toBe("malformed X-PAYMENT header");
  });

  it("O2: the arrival route shows PAYMENT-SIGNATURE presence in test mode, never its value", async () => {
    const r = await app(true).request("http://example.com/_fareseal/arrival", {
      headers: { ...curl, "payment-signature": "c2VjcmV0LXYy" },
    });
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain("c2VjcmV0LXYy");
    const rowOf = (t: string) =>
      (JSON.parse(t) as { rows: { name: string }[] }).rows.find(
        (x) => x.name === "payment-signature",
      );
    expect(rowOf(text)).toMatchObject({
      read: "presence only",
      present: true,
      value: null,
    });
    const off = await app(false).request(
      "http://example.com/_fareseal/arrival",
      { headers: { ...curl, "payment-signature": "c2VjcmV0LXYy" } },
    );
    expect(rowOf(await off.text())).toMatchObject({
      read: "not read",
      present: false,
    });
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
