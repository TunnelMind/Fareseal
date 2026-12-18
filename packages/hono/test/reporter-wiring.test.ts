// AC-6.3 wired: decisions become signed receipts, batched to the configured
// log endpoint, verifiable offline - and the request never waits for any of
// it. Reporting is off by default; this test turns it on explicitly.
import { buildOffer, verifyProof } from "@tunnelmindai/fareseal-adapter-x402";
import {
  generateSecretKey,
  mintVoucher,
  publicKeyOf,
  type Receipt,
  ReceiptReporter,
  type SiteKeyPair,
  verifyReceipt,
} from "@tunnelmindai/fareseal-core";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  NOW,
  PAY_TO,
  validPayment,
} from "../../adapter-x402/test/fixtures/payment.js";
import {
  dirWith,
  makeAgent,
  signedRequest,
} from "../../core/test/fixtures/wba.js";
import { fareseal } from "../src/index.js";

const CFG = `
mode = "toll"
report = true
report_url = "https://log.test/ingest"
[toll.x402]
pay_to = "${PAY_TO}"
`;

async function setup() {
  const secret = generateSecretKey();
  const site: SiteKeyPair = { secret, pub: await publicKeyOf(secret) };
  const batches: Receipt[][] = [];
  const reporter = new ReceiptReporter({
    url: "https://log.test/ingest",
    autoFlush: false,
    fetchFn: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      batches.push(
        (JSON.parse(init?.body as string) as { receipts: Receipt[] }).receipts,
      );
      return new Response("", { status: 200 });
    }) as typeof fetch,
  });
  const agent = await makeAgent();
  const clock = { now: NOW };
  const app = new Hono();
  app.use(
    fareseal({
      config: CFG,
      siteKeys: site,
      reporter,
      x402: { buildOffer, verifyProof },
      fetchDirectory: dirWith(agent.jwk),
      nowS: () => clock.now,
    }),
  );
  app.get("*", (c) => c.text("content"));
  return { app, site, agent, reporter, batches, clock };
}

describe("receipt emission wiring", () => {
  it("a spoofed request emits a SPOOF receipt that verifies offline", async () => {
    const { app, site, agent, reporter, batches, clock } = await setup();
    const spoof = async (created: number) => {
      const wba = await signedRequest(agent, {
        created,
        expires: created + 60,
      });
      await app.request("http://evil.example/article", {
        headers: {
          "user-agent": "curl/8.7.1",
          accept: "*/*",
          signature: wba.signature,
          "signature-input": wba.signatureInput,
          "signature-agent": wba.signatureAgent,
          host: "evil.example",
        },
      });
    };
    await spoof(NOW);
    // SPOOF receipts are aggregated per claimed key per 60 s window (B007):
    // the next spoof after the window emits the pending one.
    clock.now = NOW + 61;
    await spoof(NOW + 61);
    await vi.waitFor(() => expect(reporter.queued).toBe(1));
    await reporter.flush();

    const receipt = batches[0]?.[0];
    if (!receipt) throw new Error("no receipt");
    expect(receipt.type).toBe("SPOOF");
    expect(receipt.agent_key).toBeNull();
    expect(receipt.claimed_key).toBe(agent.jwk.x);
    expect(receipt.path_class).toBe("/article");
    expect(await verifyReceipt(receipt, site.pub)).toEqual({ ok: true });
  });

  it("a paid request emits PASS_PAID; offers and humans emit nothing", async () => {
    const { app, reporter, batches } = await setup();
    await app.request("http://example.com/article", {
      headers: { "user-agent": "curl/8.7.1", accept: "*/*" },
    }); // 402 offer: no receipt
    await app.request("http://example.com/article", {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        accept: "text/html,*/*;q=0.8",
      },
    }); // human: no receipt
    await app.request("http://example.com/article", {
      headers: {
        "user-agent": "curl/8.7.1",
        accept: "*/*",
        "x-payment": validPayment(),
      },
    }); // paid

    await vi.waitFor(() => expect(reporter.queued).toBe(1));
    await reporter.flush();
    expect(batches[0]?.map((r) => r.type)).toEqual(["PASS_PAID"]);
  });

  // Spec 187 F10 (Q12 = (b), Josh 2026-12-17): a paid pass, x402 or voucher,
  // publishes a per-site paid count with no agent key and no user agent. The
  // window stays as it was: recordPaid resets the agent's offer window before
  // the receipt is built, so each PASS_PAID is count 1 over a one-second
  // window at the pass, and never shares a window with the offers before it.
  it("F10: x402-paid and voucher PASS_PAID name no agent; recordPaid resets the window", async () => {
    const { app, site, agent, reporter, batches, clock } = await setup();
    const asAgent = async (extra: Record<string, string> = {}) => {
      const wba = await signedRequest(agent, {
        created: clock.now,
        expires: clock.now + 60,
      });
      return app.request("http://example.com/article/7", {
        headers: {
          "user-agent": "PayingBot/2.0 (+https://bot.example)",
          accept: "*/*",
          signature: wba.signature,
          "signature-input": wba.signatureInput,
          "signature-agent": wba.signatureAgent,
          ...extra,
        },
      });
    };
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const lastPaid = async () => {
      await vi.waitFor(() => expect(reporter.queued).toBe(1));
      await reporter.flush();
      const receipt = batches.at(-1)?.[0];
      if (!receipt) throw new Error("no receipt");
      return receipt;
    };

    // Two unpaid offers open the agent's window at NOW with count 2 (under
    // the default grace of 3, so no receipt of their own).
    for (let i = 0; i < 2; i++) expect((await asAgent()).status).toBe(402);
    expect(reporter.queued).toBe(0);

    // x402-paid pass, 30 s later.
    clock.now = NOW + 30;
    expect((await asAgent({ "x-payment": validPayment() })).status).toBe(200);
    const paid = await lastPaid();
    expect(paid).toMatchObject({
      type: "PASS_PAID",
      agent_key: null,
      claimed_key: null,
      ua: "",
      path_class: "/article",
      // Without the reset this would be count 2 from NOW.
      count: 1,
      window_start: iso(NOW + 30),
      window_end: iso(NOW + 30),
    });
    expect(await verifyReceipt(paid, site.pub)).toEqual({ ok: true });

    // Two more offers, then a voucher pass bound to the agent's own key.
    clock.now = NOW + 40;
    for (let i = 0; i < 2; i++) expect((await asAgent()).status).toBe(402);
    clock.now = NOW + 50;
    const voucher = await mintVoucher(
      {
        agentKey: agent.jwk.x,
        credits: 3,
        expiresS: clock.now + 3600,
        nowS: clock.now,
      },
      site.secret,
    );
    expect((await asAgent({ "fareseal-voucher": voucher })).status).toBe(200);
    const spent = await lastPaid();
    expect(spent).toMatchObject({
      type: "PASS_PAID",
      agent_key: null,
      claimed_key: null,
      ua: "",
      path_class: "/article",
      count: 1,
      window_start: iso(NOW + 50),
      window_end: iso(NOW + 50),
    });
    expect(await verifyReceipt(spent, site.pub)).toEqual({ ok: true });
    // Nothing in either receipt names the agent.
    for (const r of [paid, spent])
      expect(JSON.stringify(r)).not.toContain(agent.jwk.x);
  });

  // R005: a held early-payment repeat writes a ledger entry with no offer
  // window. It must not date a later receipt. A held repeat is an offer and
  // emits no receipt itself, so the receipt read here is the key's next
  // one: a voucher bound to another key, rejected (VOUCHER_MISMATCH).
  it("R005: a held-only ledger entry does not set the receipt window", async () => {
    const secret = generateSecretKey();
    const site: SiteKeyPair = { secret, pub: await publicKeyOf(secret) };
    const batches: Receipt[][] = [];
    const reporter = new ReceiptReporter({
      url: "https://log.test/ingest",
      autoFlush: false,
      fetchFn: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        batches.push(
          (JSON.parse(init?.body as string) as { receipts: Receipt[] })
            .receipts,
        );
        return new Response("", { status: 200 });
      }) as typeof fetch,
    });
    const agent = await makeAgent();
    const other = await makeAgent();
    const clock = { now: NOW };
    const app = new Hono();
    app.use(
      fareseal({
        config: CFG,
        siteKeys: site,
        reporter,
        x402: {
          buildOffer,
          // Every payment is the local repeat of one held early payment.
          verifyProof: async () => ({
            ok: false,
            payer: null,
            reason: "not-yet-valid-held",
          }),
        },
        fetchDirectory: dirWith(agent.jwk),
        nowS: () => clock.now,
      }),
    );
    app.get("*", (c) => c.text("content"));
    const asAgent = async () => {
      const wba = await signedRequest(agent, {
        created: clock.now,
        expires: clock.now + 60,
      });
      return {
        "user-agent": "curl/8.7.1",
        accept: "*/*",
        signature: wba.signature,
        "signature-input": wba.signatureInput,
        "signature-agent": wba.signatureAgent,
      };
    };
    const get = (headers: Record<string, string>) =>
      app.request("http://example.com/article", { headers });

    // P is first held under another identity (anonymous: never ledgered)...
    expect(
      (
        await get({
          "user-agent": "curl/8.7.1",
          accept: "*/*",
          "x-payment": "P",
        })
      ).status,
    ).toBe(402);
    // ...then repeated twice under agent key A: A's entry is held-only.
    for (let i = 0; i < 2; i++)
      expect(
        (await get({ ...(await asAgent()), "x-payment": "P" })).status,
      ).toBe(402);
    expect(reporter.queued).toBe(0);

    // Later, A's first receipt-bearing request.
    clock.now = NOW + 30;
    const stolen = await mintVoucher(
      {
        agentKey: other.jwk.x,
        credits: 5,
        expiresS: clock.now + 3600,
        nowS: clock.now,
      },
      secret,
    );
    expect(
      (await get({ ...(await asAgent()), "fareseal-voucher": stolen })).status,
    ).toBe(403);
    await vi.waitFor(() => expect(reporter.queued).toBe(1));
    await reporter.flush();

    const receipt = batches[0]?.[0];
    if (!receipt) throw new Error("no receipt");
    expect(receipt.type).toBe("VOUCHER_MISMATCH");
    expect(receipt.agent_key).toBe(agent.jwk.x);
    // What main signs for this request: no usable entry, so the window is
    // the request's own second (nowSec), not the first held repeat's.
    const nowIso = new Date(clock.now * 1000).toISOString();
    expect(receipt.window_start).toBe(nowIso);
    expect(receipt.window_end).toBe(nowIso);
    expect(receipt.count).toBe(1);
    expect(await verifyReceipt(receipt, site.pub)).toEqual({ ok: true });
  });

  it("the report endpoint exposes queue depth and drops", async () => {
    const secret = generateSecretKey();
    const site: SiteKeyPair = { secret, pub: await publicKeyOf(secret) };
    const app = new Hono();
    app.use(
      fareseal({
        config: `report_token = "t"`,
        siteKeys: site,
        fetchDirectory: dirWith(),
        nowS: () => NOW,
      }),
    );
    const report = (await (
      await app.request("http://example.com/_tollbooth/report", {
        headers: { authorization: "Bearer t" },
      })
    ).json()) as { receipts_queued: number; receipts_dropped: number };
    expect(report.receipts_queued).toBe(0);
    expect(report.receipts_dropped).toBe(0);
  });

  it("/_fareseal/report returns what /_tollbooth/report returns", async () => {
    const secret = generateSecretKey();
    const app = new Hono();
    app.use(
      fareseal({
        config: `report_token = "t"`,
        siteKeys: { secret, pub: await publicKeyOf(secret) },
        fetchDirectory: dirWith(),
        nowS: () => NOW,
      }),
    );
    const get = async (p: string) => {
      const r = await app.request(`http://example.com${p}`, {
        headers: { authorization: "Bearer t" },
      });
      return [r.status, await r.json()];
    };
    const fresh = await get("/_fareseal/report");
    expect(fresh[0]).toBe(200);
    expect(await get("/_tollbooth/report")).toEqual(fresh);
  });
});
