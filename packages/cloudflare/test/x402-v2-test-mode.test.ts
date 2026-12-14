// x402 v2 TEST MODE, end to end on the Cloudflare binding: a buyer shaped
// like Cloudflare Monetization Gateway clients (spec x402 v2: PAYMENT-REQUIRED
// in, PAYMENT-SIGNATURE out, PAYMENT-RESPONSE back) replays the whole
// exchange against fareseal. The settle route is a MOCK (a recording service
// binding): no facilitator, no chain, no money. base-sepolia only; config
// refuses test mode anywhere else. See docs/x402-v2-cloudflare-diff.md.
import { describe, expect, it } from "vitest";
import { PAY_TO, PAYER } from "../../adapter-x402/test/fixtures/payment.js";
import {
  buyerPayV2,
  type DecodedPaymentRequired,
  decodeHeader,
} from "../../adapter-x402/test/fixtures/v2-buyer.js";
import { createPagesMiddleware } from "../src/index.js";
import { agent, ctx, toml } from "./helpers.js";

const SETTLE_URL = "https://collector.example/v1/settle";
const TX = `0x${"ab".repeat(32)}`;

const tomlV2 = (on: boolean) =>
  toml().replace(
    `pay_to = "${PAY_TO}"`,
    `pay_to = "${PAY_TO}"\nv2_test_mode = ${on}`,
  );

/** The mocked settle route: records each POST, answers settled:true. */
function mockSettle() {
  const b = {
    settles: [] as Record<string, unknown>[],
    fetch: async (req: Request) => {
      if (req.url === SETTLE_URL) {
        b.settles.push((await req.json()) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            ok: true,
            data: { settled: true, payer: PAYER, tx: TX },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    },
  };
  return b;
}

function site(on: boolean) {
  const binding = mockSettle();
  const mw = createPagesMiddleware({
    config: tomlV2(on),
    settle: { url: SETTLE_URL },
    binding: "DATA_API",
  });
  const env = { FARESEAL_SETTLE_TOKEN: "settle-secret", DATA_API: binding };
  return {
    binding,
    get: (path: string, headers: Record<string, string> = {}) =>
      mw(ctx(path, agent(headers), env)),
  };
}

const nonce = () =>
  (crypto.randomUUID() + crypto.randomUUID()).replaceAll("-", "");
const nowS = () => Math.floor(Date.now() / 1000);

describe("x402 v2 test mode - a spec-shaped buyer, mocked settlement", () => {
  it("402 with a well-formed PAYMENT-REQUIRED, then 200 with PAYMENT-RESPONSE", async () => {
    const s = site(true);

    // 1. The unpaid request: a v2 buyer reads the PAYMENT-REQUIRED header.
    const r1 = await s.get("/research?q=1");
    expect(r1.status).toBe(402);
    expect(r1.headers.get("cache-control")).toBe("no-store");
    const pr = decodeHeader<DecodedPaymentRequired>(
      r1.headers.get("payment-required"),
    );
    expect(pr).toEqual({
      x402Version: 2,
      error: "PAYMENT-SIGNATURE header is required",
      resource: {
        url: "https://site.example/research?q=1",
        description: "Paid access to this resource (fareseal toll)",
        mimeType: "application/json",
      },
      accepts: [
        {
          scheme: "exact",
          network: "eip155:84532",
          amount: "1000",
          asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          payTo: PAY_TO,
          maxTimeoutSeconds: 300,
          extra: { name: "USDC", version: "2" },
        },
      ],
    });
    // The v1 body is unchanged: a v1 client still reads its own fields.
    const body = (await r1.json()) as Record<string, unknown>;
    expect(body.x402Version).toBe(1);
    expect(body.error).toBe("X-PAYMENT header is required");
    expect(r1.headers.get("x-payment-required")).not.toBeNull();
    expect(s.binding.settles).toHaveLength(0);

    // 2. The buyer signs from the header alone and retries.
    const ps = buyerPayV2(r1.headers.get("payment-required"), {
      nowS: nowS(),
      nonceHex: nonce(),
    });
    const r2 = await s.get("/research?q=1", { "payment-signature": ps });
    expect(r2.status).toBe(200);
    expect(await r2.text()).toBe("site content");
    expect(decodeHeader(r2.headers.get("payment-response"))).toEqual({
      success: true,
      transaction: TX,
      network: "eip155:84532",
      payer: PAYER,
    });
    // A v2 buyer gets the v2 receipt only.
    expect(r2.headers.get("x-payment-response")).toBeNull();

    // 3. The (mocked) settle route got the unchanged v1 contract: the same
    // signed authorization, as an X-PAYMENT value, once.
    expect(s.binding.settles).toHaveLength(1);
    const sent = JSON.parse(atob(s.binding.settles[0]?.payment as string));
    const signed = JSON.parse(atob(ps));
    expect(sent).toEqual({
      x402Version: 1,
      scheme: "exact",
      network: "base-sepolia",
      payload: signed.payload,
    });
    expect(s.binding.settles[0]?.price_usd).toBe("0.001");

    // 4. The same payment again is refused (single-use nonce), with no
    // second settle call, and the 402 still tells a v2 buyer why.
    const r3 = await s.get("/research?q=1", { "payment-signature": ps });
    expect(r3.status).toBe(402);
    expect(
      decodeHeader<DecodedPaymentRequired>(r3.headers.get("payment-required"))
        .error,
    ).toBe("nonce already used");
    expect(s.binding.settles).toHaveLength(1);
  });

  it("refusals reach the buyer in PAYMENT-REQUIRED.error and never reach settle", async () => {
    const s = site(true);
    const r1 = await s.get("/a");
    const pr = r1.headers.get("payment-required");
    const cases: [Record<string, string>, string][] = [
      [{ "payment-signature": "%%%" }, "malformed PAYMENT-SIGNATURE header"],
      [
        {
          "payment-signature": buyerPayV2(pr, {
            nowS: nowS(),
            nonceHex: nonce(),
            mutate: (p) => {
              (p.accepted as Record<string, unknown>).network = "eip155:8453";
            },
          }),
        },
        "wrong network",
      ],
      [
        {
          "payment-signature": buyerPayV2(pr, {
            nowS: nowS(),
            nonceHex: nonce(),
          }),
          "x-payment": "anything",
        },
        "send one payment header (X-PAYMENT or PAYMENT-SIGNATURE), not both",
      ],
    ];
    for (const [headers, error] of cases) {
      const r = await s.get("/a", headers);
      expect(r.status).toBe(402);
      expect(
        decodeHeader<DecodedPaymentRequired>(r.headers.get("payment-required"))
          .error,
      ).toBe(error);
      expect(((await r.json()) as { error: string }).error).toBe(error);
    }
    expect(s.binding.settles).toHaveLength(0);
  });

  it("test mode OFF: no PAYMENT-REQUIRED, PAYMENT-SIGNATURE is not read, nothing settles", async () => {
    const off = site(false);
    const on = site(true);
    const r1 = await off.get("/research");
    expect(r1.status).toBe(402);
    expect(r1.headers.get("payment-required")).toBeNull();
    const ps = buyerPayV2(
      (await on.get("/research")).headers.get("payment-required"),
      {
        nowS: nowS(),
        nonceHex: nonce(),
      },
    );
    const r2 = await off.get("/research", { "payment-signature": ps });
    expect(r2.status).toBe(402);
    expect(r2.headers.get("payment-response")).toBeNull();
    // Unchanged v1 text: the header was ignored, not refused.
    expect(((await r2.json()) as { error: string }).error).toBe(
      "X-PAYMENT header is required",
    );
    expect(off.binding.settles).toHaveLength(0);
  });

  it("test mode is refused on mainnet: the middleware throws, never serves", async () => {
    const mw = createPagesMiddleware({
      config: tomlV2(true).replace(
        `network = "base-sepolia"`,
        `network = "base"`,
      ),
      settle: { url: SETTLE_URL },
      binding: "DATA_API",
    });
    await expect(
      mw(
        ctx("/research", agent(), {
          FARESEAL_SETTLE_TOKEN: "settle-secret",
          DATA_API: mockSettle(),
        }),
      ),
    ).rejects.toThrowError(/v2_test_mode: test mode runs on base-sepolia only/);
  });
});
