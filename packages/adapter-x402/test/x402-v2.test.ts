// x402 v2 helpers (TEST MODE ONLY, [toll.x402] v2_test_mode). The field sets
// are the x402 Foundation spec's, x402-foundation/x402 @ 7150f11
// (specs/x402-specification-v2.md sec. 5.1.2 and 5.3.2; specs/transports-v2/
// http.md). See docs/x402-v2-cloudflare-diff.md.
import { ConfigError, parseConfig } from "@tunnelmindai/fareseal-core";
import { describe, expect, it } from "vitest";
import {
  buildOffer,
  buildPaymentRequiredV2,
  CAIP2,
  encodeHeaderJson,
  MAX_X_PAYMENT_CHARS,
  NETWORKS,
  PAYMENT_SIGNATURE_REQUIRED,
  paymentResponseV2,
  v2PaymentToV1,
  verifyProof,
  x402v2,
} from "../src/index.js";
import {
  makeAuth,
  NOW,
  PAY_TO,
  payment,
  signAuth,
} from "./fixtures/payment.js";
import {
  b64JsonEscaped,
  buyerPayV2,
  decodeHeader,
} from "./fixtures/v2-buyer.js";

const CFG = parseConfig(`
mode = "toll"
[toll.x402]
pay_to = "${PAY_TO}"
v2_test_mode = true
`);
const URL_ = "https://site.example/article?page=2";

const header = () => x402v2.paymentRequiredHeader(CFG, URL_);
const pay = (mutate?: (p: Record<string, unknown>) => void) =>
  buyerPayV2(header(), { nowS: NOW, ...(mutate ? { mutate } : {}) });

describe("config - v2_test_mode is off by default and testnet-only", () => {
  it("defaults to false", () => {
    expect(
      parseConfig(`[toll.x402]\npay_to = "${PAY_TO}"`).toll.x402.v2_test_mode,
    ).toBe(false);
  });
  it("is refused on mainnet, in any mode, naming the key", () => {
    for (const mode of ["toll", "observe"])
      expect(() =>
        parseConfig(
          `mode = "${mode}"\n[toll.x402]\nnetwork = "base"\npay_to = "${PAY_TO}"\nv2_test_mode = true`,
        ),
      ).toThrowError(ConfigError);
    expect(() =>
      parseConfig(
        `[toll.x402]\nnetwork = "base"\npay_to = "${PAY_TO}"\nv2_test_mode = true`,
      ),
    ).toThrowError(
      /toll\.x402\.v2_test_mode: test mode runs on base-sepolia only/,
    );
  });
});

describe("PAYMENT-REQUIRED (v2 PaymentRequired)", () => {
  it("carries exactly the spec's fields, from the same terms as the v1 offer", () => {
    const pr = decodeHeader<Record<string, unknown>>(header());
    const v1 = buildOffer(CFG, URL_).requirement;
    expect(Object.keys(pr).sort()).toEqual(
      ["accepts", "error", "resource", "x402Version"].sort(),
    );
    expect(pr).toEqual({
      x402Version: 2,
      error: PAYMENT_SIGNATURE_REQUIRED,
      resource: {
        url: URL_,
        description: v1.description,
        mimeType: "application/json",
      },
      accepts: [
        {
          scheme: "exact",
          network: "eip155:84532",
          amount: v1.maxAmountRequired,
          asset: NETWORKS["base-sepolia"].asset,
          payTo: PAY_TO,
          maxTimeoutSeconds: v1.maxTimeoutSeconds,
          extra: { name: "USDC", version: "2" },
        },
      ],
    });
    expect(buildPaymentRequiredV2(CFG, URL_, "wrong payTo").error).toBe(
      "wrong payTo",
    );
  });

  it("maps both networks to their CAIP-2 ids (spec 11.1)", () => {
    expect(CAIP2).toEqual({
      "base-sepolia": "eip155:84532",
      base: "eip155:8453",
    });
  });

  it("encodeHeaderJson is base64 of UTF-8 JSON (non-ASCII survives)", () => {
    expect(decodeHeader(encodeHeaderJson({ a: "é" }))).toEqual({ a: "é" });
  });
});

describe("PAYMENT-SIGNATURE -> the same authorization as X-PAYMENT", () => {
  it("a spec-shaped v2 payment converts and verifies; signed bytes are untouched", () => {
    const ps = pay();
    const r = v2PaymentToV1(ps, CFG);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v2 = JSON.parse(atob(ps));
    const v1 = JSON.parse(atob(r.xPayment));
    expect(v1).toEqual({
      x402Version: 1,
      scheme: "exact",
      network: "base-sepolia",
      payload: v2.payload,
    });
    expect(verifyProof(r.xPayment, CFG, { nowS: NOW })).toEqual({
      ok: true,
      payer: v2.payload.authorization.from.toLowerCase(),
    });
  });

  it("refusals are named, and none of them reaches verifyProof", () => {
    const cases: [string, string][] = [
      ["not base64 json", "malformed-payment-signature"],
      [btoa("[]"), "malformed-payment-signature"],
      [btoa(JSON.stringify({ x402Version: 3 })), "malformed-payment-signature"],
      ["A".repeat(MAX_X_PAYMENT_CHARS + 1), "malformed-payment-signature"],
      // The header names the version: a v1 payload here is refused.
      [validV1(), "x402-version-mismatch"],
      [
        pay((p) => setAccepted(p, "network", "eip155:8453")),
        "network-mismatch",
      ],
      [
        pay((p) => setAccepted(p, "network", "base-sepolia")),
        "network-mismatch",
      ],
      [
        pay((p) => setAccepted(p, "payTo", `0x${"22".repeat(20)}`)),
        "wrong-recipient",
      ],
      [
        pay((p) => setAccepted(p, "asset", `0x${"33".repeat(20)}`)),
        "wrong-asset",
      ],
      [
        pay((p) => setAccepted(p, "scheme", "upto")),
        "malformed-payment-signature",
      ],
      [
        pay((p) =>
          setAccepted(p, "extra", {
            name: "USDC",
            version: "2",
            assetTransferMethod: "permit2",
          }),
        ),
        "unsupported-transfer-method",
      ],
      [
        pay((p) => delete (p.payload as Record<string, unknown>).signature),
        "malformed-payment-signature",
      ],
    ];
    for (const [value, reason] of cases)
      expect(v2PaymentToV1(value, CFG), reason).toEqual({ ok: false, reason });
  });

  it("F1: characters above U+00FF anywhere refuse, never throw", () => {
    const accepted = {
      scheme: "exact",
      network: "eip155:84532",
      payTo: PAY_TO,
      asset: NETWORKS["base-sepolia"].asset,
    };
    // The reviewer's repro: "\u0100" as the signature, an empty authorization.
    const repro = b64JsonEscaped({
      x402Version: 2,
      accepted,
      payload: { signature: "\u0100", authorization: {} },
    });
    expect(() => v2PaymentToV1(repro, CFG)).not.toThrow();
    expect(v2PaymentToV1(repro, CFG)).toEqual({
      ok: false,
      reason: "malformed-payment-signature",
    });
    // Every field present, each a string, one of them above U+00FF.
    const auth = makeAuth();
    for (const key of [
      "signature",
      "from",
      "to",
      "value",
      "validAfter",
      "validBefore",
      "nonce",
    ]) {
      const payload: Record<string, unknown> = {
        signature: signAuth(auth),
        authorization: { ...auth },
      };
      if (key === "signature") payload.signature = "0x\u0100";
      else (payload.authorization as Record<string, string>)[key] = "\u0100";
      const v = b64JsonEscaped({ x402Version: 2, accepted, payload });
      expect(v2PaymentToV1(v, CFG), key).toEqual({
        ok: false,
        reason: "malformed-payment-signature",
      });
    }
    // A non-string authorization field is refused too.
    const numeric = b64JsonEscaped({
      x402Version: 2,
      accepted,
      payload: { signature: "0x00", authorization: { ...auth, value: 1000 } },
    });
    expect(v2PaymentToV1(numeric, CFG).ok).toBe(false);
  });

  it("F3: only the six EIP-3009 fields reach the X-PAYMENT value", () => {
    const r = v2PaymentToV1(
      pay((p) => {
        const a = (p.payload as { authorization: Record<string, string> })
          .authorization;
        a["\u0100extra"] = "x";
        a.injected = "y";
      }),
      CFG,
    );
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(
        Object.keys(JSON.parse(atob(r.xPayment)).payload.authorization).sort(),
      ).toEqual(
        ["from", "nonce", "to", "validAfter", "validBefore", "value"].sort(),
      );
  });

  it("F5: an `extra` that is not a plain object is refused", () => {
    for (const extra of [
      [{ assetTransferMethod: "permit2" }],
      "permit2",
      null,
      7,
    ])
      expect(
        v2PaymentToV1(
          pay((p) => setAccepted(p, "extra", extra)),
          CFG,
        ),
        JSON.stringify(extra),
      ).toEqual({ ok: false, reason: "malformed-payment-signature" });
  });

  it("an explicit eip3009 transfer method is the default and accepted", () => {
    const r = v2PaymentToV1(
      pay((p) =>
        setAccepted(p, "extra", {
          name: "USDC",
          version: "2",
          assetTransferMethod: "eip3009",
        }),
      ),
      CFG,
    );
    expect(r.ok).toBe(true);
  });

  it("a v2 payment whose signed value is below the price fails as in v1", () => {
    const cheap = pay((p) => {
      const pl = p.payload as { authorization: { value: string } };
      pl.authorization.value = "1";
    });
    const r = v2PaymentToV1(cheap, CFG);
    expect(r.ok).toBe(true);
    if (r.ok)
      // Signature was made over value 1000, so the edited value fails first
      // on the amount, before the (now wrong) signature is even recovered.
      expect(verifyProof(r.xPayment, CFG, { nowS: NOW }).reason).toBe(
        "insufficient-value",
      );
  });
});

describe("the spec's own wire examples (transports-v2/http.md)", () => {
  // Copied verbatim from x402-foundation/x402 @ 7150f11,
  // specs/transports-v2/http.md, "Payment Required Signaling" and "Payment
  // Payload Transmission" (Apache-2.0). Example values, not a real wallet.
  const SPEC_PAYMENT_REQUIRED =
    "eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJQQVlNRU5ULVNJR05BVFVSRSBoZWFkZXIgaXMgcmVxdWlyZWQiLCJyZXNvdXJjZSI6eyJ1cmwiOiJodHRwczovL2FwaS5leGFtcGxlLmNvbS9wcmVtaXVtLWRhdGEiLCJkZXNjcmlwdGlvbiI6IkFjY2VzcyB0byBwcmVtaXVtIG1hcmtldCBkYXRhIiwibWltZVR5cGUiOiJhcHBsaWNhdGlvbi9qc29uIn0sImFjY2VwdHMiOlt7InNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzMiIsImFtb3VudCI6IjEwMDAwIiwiYXNzZXQiOiIweDAzNkNiRDUzODQyYzU0MjY2MzRlNzkyOTU0MWVDMjMxOGYzZENGN2UiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsIm1heFRpbWVvdXRTZWNvbmRzIjo2MCwiZXh0cmEiOnsibmFtZSI6IlVTREMiLCJ2ZXJzaW9uIjoiMiJ9fV19";
  const SPEC_PAYMENT_SIGNATURE =
    "eyJ4NDAyVmVyc2lvbiI6MiwicmVzb3VyY2UiOnsidXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20vcHJlbWl1bS1kYXRhIiwiZGVzY3JpcHRpb24iOiJBY2Nlc3MgdG8gcHJlbWl1bSBtYXJrZXQgZGF0YSIsIm1pbWVUeXBlIjoiYXBwbGljYXRpb24vanNvbiJ9LCJhY2NlcHRlZCI6eyJzY2hlbWUiOiJleGFjdCIsIm5ldHdvcmsiOiJlaXAxNTU6ODQ1MzIiLCJhbW91bnQiOiIxMDAwMCIsImFzc2V0IjoiMHgwMzZDYkQ1Mzg0MmM1NDI2NjM0ZTc5Mjk1NDFlQzIzMThmM2RDRjdlIiwicGF5VG8iOiIweDIwOTY5M0JjNmFmYzBDNTMyOGJBMzZGYUYwM0M1MTRFRjMxMjI4N0MiLCJtYXhUaW1lb3V0U2Vjb25kcyI6NjAsImV4dHJhIjp7Im5hbWUiOiJVU0RDIiwidmVyc2lvbiI6IjIifX0sInBheWxvYWQiOnsic2lnbmF0dXJlIjoiMHgyZDZhNzU4OGQ2YWNjYTUwNWNiZjBkOWE0YTIyN2UwYzUyYzZjMzQwMDhjOGU4OTg2YTEyODMyNTk3NjQxNzM2MDhhMmNlNjQ5NjY0MmUzNzdkNmRhOGRiYmY1ODM2ZTliZDE1MDkyZjllY2FiMDVkZWQzZDYyOTNhZjE0OGI1NzFjIiwiYXV0aG9yaXphdGlvbiI6eyJmcm9tIjoiMHg4NTdiMDY1MTlFOTFlM0E1NDUzODc5MWJEYmIwRTIyMzczZTM2YjY2IiwidG8iOiIweDIwOTY5M0JjNmFmYzBDNTMyOGJBMzZGYUYwM0M1MTRFRjMxMjI4N0MiLCJ2YWx1ZSI6IjEwMDAwIiwidmFsaWRBZnRlciI6IjE3NDA2NzIwODkiLCJ2YWxpZEJlZm9yZSI6IjE3NDA2NzIxNTQiLCJub25jZSI6IjB4ZjM3NDY2MTNjMmQ5MjBiNWZkYWJjMDg1NmYyYWViMmQ0Zjg4ZWU2MDM3YjhjYzVkMDRhNzFhNDQ2MmYxMzQ4MCJ9fX0=";
  const specCfg = parseConfig(`
mode = "toll"
[toll]
price_usd = "0.01"
[toll.x402]
pay_to = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C"
v2_test_mode = true
`);

  it("our PAYMENT-REQUIRED has the same shape as the spec's example", () => {
    const spec = decodeHeader<Record<string, unknown>>(SPEC_PAYMENT_REQUIRED);
    const ours = decodeHeader<Record<string, unknown>>(
      x402v2.paymentRequiredHeader(
        specCfg,
        "https://api.example.com/premium-data",
      ),
    );
    const shape = (o: Record<string, unknown>) => ({
      top: Object.keys(o).sort(),
      resource: Object.keys(o.resource as object).sort(),
      accepts: Object.keys((o.accepts as object[])[0] as object).sort(),
    });
    expect(shape(ours)).toEqual(shape(spec));
    // Same terms where the spec example and this config agree.
    const specEntry = (spec.accepts as Record<string, unknown>[])[0];
    expect((ours.accepts as Record<string, unknown>[])[0]).toEqual({
      ...specEntry,
      maxTimeoutSeconds: 300, // ours (MAX_TIMEOUT_SECONDS); the example says 60
    });
  });

  it("the spec's example PAYMENT-SIGNATURE parses and converts", () => {
    const r = v2PaymentToV1(SPEC_PAYMENT_SIGNATURE, specCfg);
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(JSON.parse(atob(r.xPayment)).payload).toEqual(
        JSON.parse(atob(SPEC_PAYMENT_SIGNATURE)).payload,
      );
  });
});

describe("PAYMENT-RESPONSE (v2 SettlementResponse)", () => {
  it("names the CAIP-2 network and the settle's transaction", () => {
    const tx = `0x${"ab".repeat(32)}`;
    expect(paymentResponseV2(CFG, { transaction: tx, payer: "0xabc" })).toEqual(
      {
        success: true,
        transaction: tx,
        network: "eip155:84532",
        payer: "0xabc",
      },
    );
    expect(
      decodeHeader(
        x402v2.paymentResponseHeader(CFG, { transaction: "", payer: null }),
      ),
    ).toEqual({ success: true, transaction: "", network: "eip155:84532" });
    // O4: omitted, not null (spec 5.3.2: optional string).
    expect(
      Object.hasOwn(
        decodeHeader<object>(
          x402v2.paymentResponseHeader(CFG, { transaction: "", payer: null }),
        ),
        "payer",
      ),
    ).toBe(false);
  });
});

function setAccepted(p: Record<string, unknown>, key: string, value: unknown) {
  (p.accepted as Record<string, unknown>)[key] = value;
}

function validV1(): string {
  const auth = makeAuth();
  return payment(auth, signAuth(auth));
}
