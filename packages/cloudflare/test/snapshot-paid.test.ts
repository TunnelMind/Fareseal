// Spec 187 F10 H2, snapshot option (b) (Josh 2026-12-18): a paid pass adds
// nothing to the signed traffic snapshot. The Conduct Log Commons serves the
// snapshots three ways (the per-key agent record, the raw signed export and
// per-user-agent stats); all three read the snapshot's `agents`, so a paid
// pass that never reaches `agents` is counted by none of them.
import {
  canonicalize,
  fromBase64Url,
  generateSecretKey,
  publicKeyOf,
  toBase64Url,
  verify,
} from "@tunnelmindai/fareseal-core";
import { describe, expect, it } from "vitest";
import {
  makeAuth,
  payment,
  signAuth,
} from "../../adapter-x402/test/fixtures/payment.js";
import { createPagesMiddleware } from "../src/index.js";
import { agent, ctx, toml } from "./helpers.js";

const SNAP_URL = "https://collector.example/v1/report";
const SETTLE_URL = "https://collector.example/v1/settle";

interface Snapshot {
  kind: string;
  sig: string;
  agents: { key: string; requests: number; paths: string[] }[];
  [k: string]: unknown;
}

function freshPayment(): string {
  const nowS = Math.floor(Date.now() / 1000);
  const auth = makeAuth({
    value: "1000", // toml()'s default price, 0.001 USD
    validAfter: "0",
    validBefore: String(nowS + 300),
    nonce: `0x${(crypto.randomUUID() + crypto.randomUUID()).replaceAll("-", "")}`,
  });
  return payment(auth, signAuth(auth));
}

describe("F10 H2: a paid pass adds nothing to any snapshot", () => {
  it("an unpaid request is counted; paid passes add no request, path or entry", async () => {
    const seed = generateSecretKey();
    const sitePub = await publicKeyOf(seed);
    const snapshots: Snapshot[] = [];
    const binding = {
      async fetch(req: Request): Promise<Response> {
        if (req.url === SETTLE_URL)
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                settled: true,
                payer: "0xabc",
                tx: `0x${"ab".repeat(32)}`,
              },
            }),
            { status: 200 },
          );
        if (req.url === SNAP_URL)
          snapshots.push((await req.json()) as Snapshot);
        return new Response("{}", { status: 200 });
      },
    };
    const mw = createPagesMiddleware({
      config: toml("report-token-f10"),
      snapshots: { url: SNAP_URL, intervalMs: 0 },
      settle: { url: SETTLE_URL },
      binding: "DATA_API",
    });
    const env = {
      FARESEAL_SITE_KEY: toBase64Url(seed),
      FARESEAL_SETTLE_TOKEN: "settle-secret",
      DATA_API: binding,
    };
    const send = async (path: string, headers: Record<string, string>) => {
      const pending: Promise<unknown>[] = [];
      const r = await mw(ctx(path, headers, env, (p) => pending.push(p)));
      await Promise.all(pending);
      return { status: r.status, snap: snapshots.at(-1) };
    };

    // One unpaid request from curl: counted under its anon key.
    const unpaid = await send("/research", agent());
    expect(unpaid.status).toBe(402);
    const before = unpaid.snap?.agents.find((a) => a.key === "anon:curl/8.7.1");
    expect(before).toMatchObject({ requests: 1, paths: ["/research"] });

    // The same agent pays, on another path: nothing changes.
    const paid = await send(
      "/paid-only",
      agent({ "x-payment": freshPayment() }),
    );
    expect(paid.status).toBe(200);
    expect(paid.snap?.agents).toEqual(unpaid.snap?.agents);

    // An agent whose only request is paid has no entry at all.
    const payOnly = await send(
      "/research",
      agent({ "user-agent": "PayOnly/1.0", "x-payment": freshPayment() }),
    );
    expect(payOnly.status).toBe(200);
    const last = payOnly.snap;
    if (!last) throw new Error("no snapshot");
    expect(last.agents.map((a) => a.key)).toEqual(["anon:curl/8.7.1"]);
    expect(JSON.stringify(last)).not.toContain("PayOnly");
    expect(JSON.stringify(last)).not.toContain("/paid-only");
    // No paid figure in the signed body (the agents' own
    // would_have_paid_usd is an estimate from unpaid requests), and it still
    // verifies.
    const { sig, ...unsigned } = last;
    expect(Object.keys(unsigned).sort()).toEqual([
      "agents",
      "free_path_hits",
      "humans_passed",
      "isolate_id",
      "kind",
      "seq",
      "site",
      "taken_at",
      "v",
    ]);
    expect(
      await verify(fromBase64Url(sig), canonicalize(unsigned), sitePub),
    ).toBe(true);
  });
});
