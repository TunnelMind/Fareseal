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
  makeAuth,
  NOW,
  PAY_TO,
  payment,
  signAuth,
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
  // publishes a per-site paid count with no agent key and no user agent.
  // Its window never comes from the ledger (Fable M1 on #28): count 1 over
  // the one second the receipt is built in, never counted with the offers
  // before it.
  it("F10: x402-paid and voucher PASS_PAID name no agent; count 1 after offers", async () => {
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
      // The two offers before it are not counted, and do not date it.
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

  // L3 (Fable on #28): an unkeyed payer's PASS_PAID, on the hono path.
  it("F10: an unkeyed payer's PASS_PAID names no agent and is count 1 at the pass", async () => {
    const { app, site, reporter, batches } = await setup();
    const r = await app.request("http://example.com/article/9", {
      headers: {
        "user-agent": "AnonPayer/1.0",
        accept: "*/*",
        "x-payment": validPayment(),
      },
    });
    expect(r.status).toBe(200);
    await vi.waitFor(() => expect(reporter.queued).toBe(1));
    await reporter.flush();
    const receipt = batches[0]?.[0];
    if (!receipt) throw new Error("no receipt");
    const nowIso = new Date(NOW * 1000).toISOString();
    expect(receipt).toMatchObject({
      type: "PASS_PAID",
      agent_key: null,
      claimed_key: null,
      ua: "",
      path_class: "/article",
      count: 1,
      window_start: nowIso,
      window_end: nowIso,
    });
    expect(await verifyReceipt(receipt, site.pub)).toEqual({ ok: true });
  });

  // M1 and L3 (Fable on #28): with the real clock (no injected nowS) and a
  // verifier that takes over a second, a keyed and an unkeyed payer get the
  // same window shape: one second, when the receipt is built, after the
  // verify. Before M1 a keyed payer's window opened at the request's arrival,
  // which told a reader that payer had signed with a key.
  it("F10 M1: real clock, slow verifier: keyed and unkeyed payers get the same one-second window", async () => {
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
    const app = new Hono();
    app.use(
      fareseal({
        config: CFG,
        siteKeys: site,
        reporter,
        x402: {
          buildOffer,
          verifyProof: async (...args: Parameters<typeof verifyProof>) => {
            await new Promise((r) => setTimeout(r, 1100));
            return verifyProof(...args);
          },
        },
        fetchDirectory: dirWith(agent.jwk),
        // no nowS: the real clock
      }),
    );
    app.get("*", (c) => c.text("content"));
    let nonce = 0;
    // validBefore from the real clock: the adapter refuses one too far ahead.
    const freshPayment = (realNow: number) => {
      nonce += 1;
      const auth = makeAuth({
        nonce: `0x${(0xf10 + nonce).toString(16).padStart(64, "0")}`,
        validBefore: String(realNow + 120),
      });
      return payment(auth, signAuth(auth));
    };

    const paidOnce = async (keyed: boolean) => {
      const realNow = Math.floor(Date.now() / 1000);
      const wba = keyed
        ? await signedRequest(agent, {
            created: realNow,
            expires: realNow + 60,
          })
        : undefined;
      const r = await app.request("http://example.com/article", {
        headers: {
          "user-agent": "PayingBot/2.0",
          accept: "*/*",
          "x-payment": freshPayment(realNow),
          ...(wba
            ? {
                signature: wba.signature,
                "signature-input": wba.signatureInput,
                "signature-agent": wba.signatureAgent,
              }
            : {}),
        },
      });
      expect(r.status).toBe(200);
      await vi.waitFor(() => expect(reporter.queued).toBe(1));
      await reporter.flush();
      const receipt = batches.at(-1)?.[0];
      if (!receipt) throw new Error("no receipt");
      return { receipt, arrivedS: realNow };
    };

    for (const keyed of [true, false]) {
      const { receipt, arrivedS } = await paidOnce(keyed);
      expect(receipt).toMatchObject({
        type: "PASS_PAID",
        agent_key: null,
        claimed_key: null,
        ua: "",
        count: 1,
      });
      expect(receipt.window_start).toBe(receipt.window_end);
      // Built after the 1.1 s verify: never the arrival second.
      expect(Date.parse(receipt.window_start) / 1000).toBeGreaterThan(arrivedS);
      expect(await verifyReceipt(receipt, site.pub)).toEqual({ ok: true });
    }
  }, 15_000);

  // Spec 187 F10 H1 (Fable on #28; Josh 2026-12-18, "Approve all three"):
  // after a paid pass, the key's next keyed receipt opens its window at the
  // key's first unpaid request, never at the paid second, so it cannot be
  // lined up with the PASS_PAID of that second.
  describe("F10 H1: a later keyed receipt never carries the paid second", () => {
    const keyedHeaders = async (
      agent: Awaited<ReturnType<typeof makeAgent>>,
      createdS: number,
      extra: Record<string, string> = {},
    ) => {
      const wba = await signedRequest(agent, {
        created: createdS,
        expires: createdS + 60,
      });
      return {
        "user-agent": "PayingBot/2.0",
        accept: "*/*",
        signature: wba.signature,
        "signature-input": wba.signatureInput,
        "signature-agent": wba.signatureAgent,
        ...extra,
      };
    };
    const iso = (s: number) => new Date(s * 1000).toISOString();

    it("TOLL_IGNORED after a payment opens at the first unpaid offer (frozen clock)", async () => {
      const { app, agent, reporter, batches, clock } = await setup();
      const get = async (extra: Record<string, string> = {}) =>
        app.request("http://example.com/article", {
          headers: await keyedHeaders(agent, clock.now, extra),
        });
      clock.now = NOW + 30;
      expect((await get({ "x-payment": validPayment() })).status).toBe(200);
      // Unpaid requests 70 s on, inside toll.window (10 m), until the grace
      // runs out and the key's TOLL_IGNORED is emitted.
      for (let i = 0; i < 5; i++) {
        clock.now = NOW + 100 + 10 * i;
        await get();
      }
      await vi.waitFor(() => expect(reporter.queued).toBeGreaterThanOrEqual(2));
      await reporter.flush();
      const all = batches.flat();
      const paid = all.find((r) => r.type === "PASS_PAID");
      const ignored = all.find((r) => r.type === "TOLL_IGNORED");
      if (!paid || !ignored) throw new Error("missing receipt");
      expect(paid.window_start).toBe(iso(NOW + 30));
      expect(ignored.agent_key).toBe(agent.jwk.x);
      // The first unpaid offer after the payment, not the paid second.
      expect(ignored.window_start).toBe(iso(NOW + 100));
      for (const t of [ignored.window_start, ignored.window_end])
        expect([paid.window_start, paid.window_end]).not.toContain(t);
    });

    it("VOUCHER_MISMATCH right after a payment is dated from its own request", async () => {
      const { app, site, agent, reporter, batches, clock } = await setup();
      const other = await makeAgent();
      clock.now = NOW + 30;
      const r1 = await app.request("http://example.com/article", {
        headers: await keyedHeaders(agent, clock.now, {
          "x-payment": validPayment(),
        }),
      });
      expect(r1.status).toBe(200);
      clock.now = NOW + 45;
      const stolen = await mintVoucher(
        {
          agentKey: other.jwk.x,
          credits: 1,
          expiresS: clock.now + 3600,
          nowS: clock.now,
        },
        site.secret,
      );
      const r2 = await app.request("http://example.com/article", {
        headers: await keyedHeaders(agent, clock.now, {
          "fareseal-voucher": stolen,
        }),
      });
      expect(r2.status).toBe(403);
      await vi.waitFor(() => expect(reporter.queued).toBe(2));
      await reporter.flush();
      const mismatch = batches
        .flat()
        .find((r) => r.type === "VOUCHER_MISMATCH");
      if (!mismatch) throw new Error("no VOUCHER_MISMATCH");
      expect(mismatch).toMatchObject({
        agent_key: agent.jwk.x,
        count: 1,
        window_start: iso(NOW + 45),
        window_end: iso(NOW + 45),
      });
    });

    it("real clock: the TOLL_IGNORED after a payment does not start at the paid second", async () => {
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
      const app = new Hono();
      app.use(
        fareseal({
          config: CFG,
          siteKeys: site,
          reporter,
          x402: { buildOffer, verifyProof },
          fetchDirectory: dirWith(agent.jwk),
          // no nowS: the real clock
        }),
      );
      app.get("*", (c) => c.text("content"));
      const realNow = () => Math.floor(Date.now() / 1000);
      const get = async (extra: Record<string, string> = {}) =>
        app.request("http://example.com/article", {
          headers: await keyedHeaders(agent, realNow(), extra),
        });
      const auth = makeAuth({
        nonce: `0x${"f1".repeat(32)}`,
        validBefore: String(realNow() + 120),
      });
      expect(
        (await get({ "x-payment": payment(auth, signAuth(auth)) })).status,
      ).toBe(200);
      // Into the next second, then unpaid until the grace runs out.
      await new Promise((r) => setTimeout(r, 1100));
      for (let i = 0; i < 5; i++) await get();
      await vi.waitFor(() => expect(reporter.queued).toBeGreaterThanOrEqual(2));
      await reporter.flush();
      const all = batches.flat();
      const paid = all.find((r) => r.type === "PASS_PAID");
      const ignored = all.find((r) => r.type === "TOLL_IGNORED");
      if (!paid || !ignored) throw new Error("missing receipt");
      expect(ignored.agent_key).toBe(agent.jwk.x);
      expect(ignored.window_start).not.toBe(paid.window_start);
      expect(Date.parse(ignored.window_start)).toBeGreaterThan(
        Date.parse(paid.window_end),
      );
    }, 15_000);

    // Fable N1 (r2 on #28), option A: a key that paid is treated exactly as
    // a key that never paid once it sends unpaid requests. Its maze ends one
    // toll window after its first unpaid request, not after the payment, so
    // the end of a TOLL_IGNORED run cannot give the paid second.
    it("N1: a paid key and a never-paid key publish the same keyed receipts", async () => {
      const { app, agent, reporter, batches, clock } = await setup();
      const never = await makeAgent();
      // setup() trusts only `agent`; a second app shares nothing with the
      // first, so give the never-paid key its own identical one.
      const two = await setup();
      const neverApp = new Hono();
      neverApp.use(
        fareseal({
          config: CFG,
          siteKeys: two.site,
          reporter: two.reporter,
          x402: { buildOffer, verifyProof },
          fetchDirectory: dirWith(never.jwk),
          nowS: () => clock.now,
        }),
      );
      neverApp.get("*", (c) => c.text("content"));
      const send = async (
        target: Hono,
        who: Awaited<ReturnType<typeof makeAgent>>,
        extra: Record<string, string> = {},
      ) =>
        target.request("http://example.com/article", {
          headers: await keyedHeaders(who, clock.now, extra),
        });

      clock.now = NOW + 30;
      expect(
        (await send(app, agent, { "x-payment": validPayment() })).status,
      ).toBe(200);
      // The same unpaid requests from +100 s, every 20 s, past two windows
      // of 10 m.
      for (let t = NOW + 100; t <= NOW + 1400; t += 20) {
        clock.now = t;
        await send(app, agent);
        await send(neverApp, never);
      }
      // Receipts are signed in the background: let the last ones land.
      await new Promise((r) => setTimeout(r, 50));
      await reporter.flush();
      await two.reporter.flush();
      const shape = (rs: Receipt[]) =>
        rs
          .filter((r) => r.type === "TOLL_IGNORED")
          .map((r) => [r.window_start, r.window_end, r.count]);
      const paidKey = shape(batches.flat());
      const neverKey = shape(two.batches.flat());
      expect(paidKey.length).toBeGreaterThan(10);
      expect(paidKey).toEqual(neverKey);
      // And no keyed receipt carries the paid second.
      const paidIso = iso(NOW + 30);
      for (const [start, end] of paidKey) {
        expect(start).not.toBe(paidIso);
        expect(end).not.toBe(paidIso);
      }
    });

    it("unpaid-only traffic: the window still opens at the first offer", async () => {
      const { app, agent, reporter, batches, clock } = await setup();
      for (let i = 0; i < 5; i++) {
        clock.now = NOW + 10 * i;
        await app.request("http://example.com/article", {
          headers: await keyedHeaders(agent, clock.now),
        });
      }
      await vi.waitFor(() => expect(reporter.queued).toBeGreaterThanOrEqual(1));
      await reporter.flush();
      const ignored = batches.flat().find((r) => r.type === "TOLL_IGNORED");
      if (!ignored) throw new Error("no TOLL_IGNORED");
      expect(ignored.window_start).toBe(iso(NOW));
      expect(ignored.count).toBeGreaterThanOrEqual(3);
    });
  });

  // Spec 187 F10 H2, snapshot option (b): the operator report the snapshots
  // are built from never counts a paid or voucher pass, keyed or not.
  it("F10 H2: paid and voucher passes add nothing to the per-key report", async () => {
    const secret = generateSecretKey();
    const site: SiteKeyPair = { secret, pub: await publicKeyOf(secret) };
    const agent = await makeAgent();
    const payOnly = await makeAgent();
    const app = new Hono();
    app.use(
      fareseal({
        // report_token is top-level: it goes before the [toll.x402] table.
        config: CFG.replace("[toll.x402]", 'report_token = "t"\n[toll.x402]'),
        siteKeys: site,
        x402: { buildOffer, verifyProof },
        fetchDirectory: dirWith(agent.jwk, payOnly.jwk),
        nowS: () => NOW,
      }),
    );
    app.get("*", (c) => c.text("content"));
    const as = async (
      who: Awaited<ReturnType<typeof makeAgent>>,
      path: string,
      extra: Record<string, string> = {},
    ) => {
      const wba = await signedRequest(who, { expires: NOW + 60 });
      return app.request(`http://example.com${path}`, {
        headers: {
          "user-agent": "PayingBot/2.0",
          accept: "*/*",
          signature: wba.signature,
          "signature-input": wba.signatureInput,
          "signature-agent": wba.signatureAgent,
          ...extra,
        },
      });
    };
    const report = async () =>
      (
        (await (
          await app.request("http://example.com/_fareseal/report", {
            headers: { authorization: "Bearer t" },
          })
        ).json()) as {
          agents: { key: string; requests: number; paths: string[] }[];
        }
      ).agents;

    expect((await as(agent, "/article")).status).toBe(402);
    const before = await report();
    expect(before).toEqual([
      expect.objectContaining({
        key: agent.jwk.x,
        requests: 1,
        paths: ["/article"],
      }),
    ]);
    // The same key pays (x402), then spends a voucher: nothing changes.
    expect(
      (await as(agent, "/paid", { "x-payment": validPayment() })).status,
    ).toBe(200);
    const voucher = await mintVoucher(
      { agentKey: agent.jwk.x, credits: 2, expiresS: NOW + 3600, nowS: NOW },
      secret,
    );
    expect(
      (await as(agent, "/voucher", { "fareseal-voucher": voucher })).status,
    ).toBe(200);
    // A key whose only request is a voucher pass has no entry.
    const theirs = await mintVoucher(
      { agentKey: payOnly.jwk.x, credits: 2, expiresS: NOW + 3600, nowS: NOW },
      secret,
    );
    expect(
      (await as(payOnly, "/article", { "fareseal-voucher": theirs })).status,
    ).toBe(200);
    expect(await report()).toEqual(before);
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
