import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalize } from "../src/canonicalize.js";
import {
  fromBase64Url,
  generateSecretKey,
  publicKeyOf,
  sign,
  toBase64Url,
} from "../src/keys.js";
import type { Decision } from "../src/pipeline.js";
import {
  buildReceipt,
  type Receipt,
  receiptFactsFor,
  verifyReceipt,
  verifySnapshot,
} from "../src/receipt.js";
import type { SiteKeyPair } from "../src/voucher.js";

const NOW = 1_800_000_000;

async function makeSite(): Promise<SiteKeyPair> {
  const secret = generateSecretKey();
  return { secret, pub: await publicKeyOf(secret) };
}

const WINDOW = { count: 17, windowStartS: NOW - 600, windowEndS: NOW };

describe("US-6 AC-6.2 - receipt schema and signature", () => {
  it("builds a TOLL_IGNORED receipt with exactly the schema fields", async () => {
    const site = await makeSite();
    const receipt = await buildReceipt(
      {
        type: "TOLL_IGNORED",
        agentKey: "agent-pub",
        ua: "TestBot/1.0",
        path: "/articles/how-to/42",
        ...WINDOW,
      },
      site,
    );
    expect(Object.keys(receipt).sort()).toEqual([
      "agent_key",
      "claimed_key",
      "count",
      "path_class",
      "sig",
      "site",
      "type",
      "ua",
      "v",
      "window_end",
      "window_start",
    ]);
    expect(receipt).toMatchObject({
      v: 1,
      type: "TOLL_IGNORED",
      site: toBase64Url(site.pub),
      agent_key: "agent-pub",
      claimed_key: null,
      path_class: "/articles", // first segment ONLY (III.9)
      count: 17,
    });
    expect(receipt.window_start).toBe(
      new Date((NOW - 600) * 1000).toISOString(),
    );
    expect(receipt.sig).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("path_class keeps only the first segment", async () => {
    const site = await makeSite();
    const at = async (path: string) =>
      (
        await buildReceipt(
          { type: "PASS_PAID", agentKey: "k", ua: "u", path, ...WINDOW },
          site,
        )
      ).path_class;
    expect(await at("/")).toBe("/");
    expect(await at("/pricing")).toBe("/pricing");
    expect(await at("/a/b/c?q=1")).toBe("/a");
  });

  it("verifies offline against the site public key; tampering fails", async () => {
    const site = await makeSite();
    const other = await makeSite();
    const receipt = await buildReceipt(
      { type: "PASS_PAID", agentKey: "k", ua: "u", path: "/a", ...WINDOW },
      site,
    );
    expect(await verifyReceipt(receipt, site.pub)).toEqual({ ok: true });
    expect(
      (await verifyReceipt({ ...receipt, count: 999 }, site.pub)).reason,
    ).toBe("signature");
    expect((await verifyReceipt(receipt, other.pub)).reason).toBe(
      "site-mismatch",
    );
    expect((await verifyReceipt({ nope: true }, site.pub)).ok).toBe(false);
  });
});

describe("Constitution III.9 - SPOOF key semantics", () => {
  it("SPOOF receipts carry claimed_key, never agent_key", async () => {
    const site = await makeSite();
    const receipt = await buildReceipt(
      {
        type: "SPOOF",
        claimedKey: "claimed-pub",
        ua: "u",
        path: "/a",
        ...WINDOW,
      },
      site,
    );
    expect(receipt.agent_key).toBeNull();
    expect(receipt.claimed_key).toBe("claimed-pub");
  });

  it("the builder refuses a SPOOF with agent_key, and claimed_key outside SPOOF", async () => {
    const site = await makeSite();
    await expect(
      buildReceipt(
        { type: "SPOOF", agentKey: "x", ua: "u", path: "/a", ...WINDOW },
        site,
      ),
    ).rejects.toThrow(/III\.9/);
    await expect(
      buildReceipt(
        { type: "PASS_PAID", claimedKey: "x", ua: "u", path: "/a", ...WINDOW },
        site,
      ),
    ).rejects.toThrow(/SPOOF/);
  });

  it("the verifier rejects a signed-but-unconstitutional SPOOF receipt", async () => {
    const site = await makeSite();
    const good = await buildReceipt(
      { type: "SPOOF", claimedKey: "c", ua: "u", path: "/a", ...WINDOW },
      site,
    );
    // forge a constitution-violating variant and re-sign it correctly
    const { sig: _drop, ...unsigned } = { ...good, agent_key: "smuggled" };
    const forged: Receipt = {
      ...unsigned,
      sig: toBase64Url(await sign(canonicalize(unsigned), site.secret)),
    } as Receipt;
    const result = await verifyReceipt(forged, site.pub);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("SPOOF");
  });
});

describe("sentinel - nothing beyond metadata ever enters a receipt", () => {
  it("a marker in the body, deep path, or query appears in NO receipt type", async () => {
    const site = await makeSite();
    const SENTINEL = "SENTINEL_bf1e2d3c4a5b";
    // A request whose every non-metadata surface carries the marker. The
    // pipeline request type has no body field at all - this simulates one
    // arriving anyway.
    const req = {
      userAgent: "TestBot/1.0",
      path: `/articles/${SENTINEL}?q=${SENTINEL}`,
      body: SENTINEL,
    } as { userAgent: string; path: string };

    const factsList = [
      { type: "TOLL_IGNORED" as const, agentKey: "k" },
      { type: "SPOOF" as const, claimedKey: "c" },
      { type: "PASS_PAID" as const, agentKey: "k" },
      { type: "VOUCHER_MISMATCH" as const, agentKey: "k" },
    ];
    for (const base of factsList) {
      const receipt = await buildReceipt(
        { ...base, ua: req.userAgent, path: req.path, ...WINDOW },
        site,
      );
      expect(JSON.stringify(receipt)).not.toContain(SENTINEL);
    }
  });
});

describe("receiptFactsFor - decisions map to receipt facts", () => {
  const agentIdentity = { kind: "agent" as const, agentKey: "k" };
  const req = { userAgent: "u", path: "/a/b" };
  const window = { count: 3, windowStartS: NOW - 60, windowEndS: NOW };

  it("maps consequence, reject and paid passes; everything else is null", () => {
    const cases: Array<[Decision, string | null]> = [
      [
        {
          action: "consequence",
          reason: "toll-ignored",
          identity: agentIdentity,
        },
        "TOLL_IGNORED",
      ],
      [
        {
          action: "consequence",
          reason: "spoof",
          identity: { kind: "spoofer", claimedKey: "c", claimedKeyId: "id" },
        },
        "SPOOF",
      ],
      [
        {
          action: "reject",
          status: 403,
          reason: "mismatch",
          identity: agentIdentity,
        },
        "VOUCHER_MISMATCH",
      ],
      [
        { action: "pass", reason: "paid", identity: agentIdentity },
        "PASS_PAID",
      ],
      [
        { action: "pass", reason: "voucher", identity: agentIdentity },
        "PASS_PAID",
      ],
      [{ action: "pass", reason: "human", identity: { kind: "human" } }, null],
      [{ action: "pass", reason: "free-path", identity: null }, null],
      [
        {
          action: "offer",
          identity: agentIdentity,
          body: { v: 1, price_usd: "0.001", options: [] },
        },
        null,
      ],
    ];
    for (const [decision, expected] of cases) {
      const facts = receiptFactsFor(decision, req, window);
      expect(facts?.type ?? null).toBe(expected);
    }
  });

  it("SPOOF facts carry the claimed key from the identity", () => {
    const facts = receiptFactsFor(
      {
        action: "consequence",
        reason: "spoof",
        identity: { kind: "spoofer", claimedKey: "c", claimedKeyId: "id" },
      },
      req,
      window,
    );
    expect(facts).toMatchObject({ type: "SPOOF", claimedKey: "c" });
    expect(facts?.agentKey ?? null).toBeNull();
  });

  it("strips control characters from the UA on every receipt type", () => {
    const dirty = { userAgent: "Bo\u0000t\r\n/1.0\u0007", path: "/a/b" };
    // PASS_PAID publishes no UA at all (F10, below), so the three
    // UA-bearing types are checked here and PASS_PAID must stay empty.
    const decisions: Decision[] = [
      {
        action: "reject",
        status: 403,
        reason: "mismatch",
        identity: agentIdentity,
      },
      {
        action: "consequence",
        reason: "toll-ignored",
        identity: agentIdentity,
      },
      {
        action: "consequence",
        reason: "spoof",
        identity: { kind: "spoofer", claimedKey: "c", claimedKeyId: "id" },
      },
    ];
    for (const decision of decisions) {
      expect(receiptFactsFor(decision, dirty, window)?.ua).toBe("Bot/1.0");
    }
    for (const reason of ["paid", "voucher"] as const) {
      const facts = receiptFactsFor(
        { action: "pass", reason, identity: agentIdentity },
        dirty,
        window,
      );
      expect(facts?.ua).toBe("");
    }
  });
});

// Spec 187 F10 (Q12 = (b), Josh 2026-12-17): a paid pass's PASS_PAID is a
// per-site paid count. It names no agent (agent_key and claimed_key null) and
// carries no user agent (ua ""), for an x402-paid and a voucher pass alike.
describe("spec 187 F10 - PASS_PAID names no agent", () => {
  const agentIdentity = { kind: "agent" as const, agentKey: "k" };
  const req = { userAgent: "PayingBot/2.0", path: "/articles/42" };
  // What hono hands over after recordPaid: one request, a one-second window.
  const window = { count: 1, windowStartS: NOW, windowEndS: NOW };
  const paidPasses: Array<[string, Decision]> = [
    ["x402-paid", { action: "pass", reason: "paid", identity: agentIdentity }],
    ["voucher", { action: "pass", reason: "voucher", identity: agentIdentity }],
  ];

  for (const [name, decision] of paidPasses) {
    it(`${name} pass: facts carry no agent key and an empty ua`, () => {
      const facts = receiptFactsFor(decision, req, window);
      expect(facts).toEqual({
        type: "PASS_PAID",
        agentKey: null,
        ua: "",
        path: "/articles/42",
        ...window,
      });
    });

    it(`${name} pass: the signed receipt is a per-site count that verifies`, async () => {
      const site = await makeSite();
      const facts = receiptFactsFor(decision, req, window);
      if (!facts) throw new Error("no facts");
      const receipt = await buildReceipt(facts, site);
      expect(receipt).toMatchObject({
        type: "PASS_PAID",
        site: toBase64Url(site.pub),
        agent_key: null,
        claimed_key: null,
        ua: "",
        path_class: "/articles",
        count: 1,
        window_start: new Date(NOW * 1000).toISOString(),
        window_end: new Date(NOW * 1000).toISOString(),
      });
      // The format is unchanged: the unchanged verifier accepts it.
      expect(await verifyReceipt(receipt, site.pub)).toEqual({ ok: true });
    });
  }

  it("non-paid types keep their key and ua", () => {
    const tollIgnored = receiptFactsFor(
      {
        action: "consequence",
        reason: "toll-ignored",
        identity: agentIdentity,
      },
      req,
      window,
    );
    expect(tollIgnored).toMatchObject({ agentKey: "k", ua: "PayingBot/2.0" });
    const mismatch = receiptFactsFor(
      {
        action: "reject",
        status: 403,
        reason: "mismatch",
        identity: agentIdentity,
      },
      req,
      window,
    );
    expect(mismatch).toMatchObject({ agentKey: "k", ua: "PayingBot/2.0" });
    const spoof = receiptFactsFor(
      {
        action: "consequence",
        reason: "spoof",
        identity: { kind: "spoofer", claimedKey: "c", claimedKeyId: "id" },
      },
      req,
      window,
    );
    expect(spoof).toMatchObject({ claimedKey: "c", ua: "PayingBot/2.0" });
  });
});

// verifyReceipt is the offline check anyone runs on a published receipt, so
// every hostile field must come back as {ok:false}, never as a rejection.
describe("verifyReceipt fails closed on hostile input, never throws", () => {
  async function signedReceipt() {
    const site = await makeSite();
    const receipt = await buildReceipt(
      { type: "PASS_PAID", agentKey: "k", ua: "u", path: "/a", ...WINDOW },
      site,
    );
    return { site, receipt };
  }

  it("a sig that is not base64url is a failed signature", async () => {
    const { site, receipt } = await signedReceipt();
    for (const sig of ["!!!", "a", "", "ÿ"]) {
      expect(await verifyReceipt({ ...receipt, sig }, site.pub)).toEqual({
        ok: false,
        reason: "signature",
      });
    }
  });

  // atob skips ASCII whitespace and accepts padding, so these decoded to the
  // signed bytes: one signature, many published spellings.
  it("a re-spelled sig (whitespace, padding) does not verify", async () => {
    const { site, receipt } = await signedReceipt();
    const s = receipt.sig;
    for (const sig of [
      ` ${s}`,
      `${s.slice(0, 10)}\n${s.slice(10)}`,
      `${s}==`,
    ]) {
      expect((await verifyReceipt({ ...receipt, sig }, site.pub)).ok).toBe(
        false,
      );
    }
  });

  // canonicalize refuses a lone surrogate (the shared JCS vectors), and an
  // attacker-supplied receipt can carry one in any string field.
  it("a lone surrogate in a field is a failed check", async () => {
    const { site, receipt } = await signedReceipt();
    const r = await verifyReceipt({ ...receipt, ua: "a\udc00" }, site.pub);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/canonical/);
  });
});

describe("verifySnapshot - the observe-snapshot dialect", () => {
  // Signed the way flushSnapshot in packages/cloudflare/src/index.ts does.
  async function signedSnapshot() {
    const site = await makeSite();
    const unsigned = {
      v: 1,
      kind: "tollbooth-observe-snapshot",
      site: toBase64Url(site.pub),
      isolate_id: "3f2b6c1e-0000-4000-8000-000000000001",
      seq: 3,
      taken_at: new Date(NOW * 1000).toISOString(),
      humans_passed: 12,
      free_path_hits: 4,
      agents: [{ agent_key: "k", count: 2 }],
    };
    const sig = toBase64Url(await sign(canonicalize(unsigned), site.secret));
    return { site, snapshot: { ...unsigned, sig } };
  }

  it("a snapshot signed like flushSnapshot verifies", async () => {
    const { site, snapshot } = await signedSnapshot();
    expect(await verifySnapshot(snapshot, site.pub)).toEqual({ ok: true });
  });

  it("checks schema first: v, kind, sig", async () => {
    const { site, snapshot } = await signedSnapshot();
    const { sig: _sig, ...noSig } = snapshot;
    for (const [doc, reason] of [
      [null, "schema: not an object"],
      [{ ...snapshot, v: 2 }, "schema: v must be 1"],
      [
        { ...snapshot, kind: "tollbooth-receipt" },
        "schema: kind must be tollbooth-observe-snapshot",
      ],
      [noSig, "schema: sig must be a string"],
    ] as const) {
      expect(await verifySnapshot(doc, site.pub)).toEqual({
        ok: false,
        reason,
      });
    }
  });

  it("the wrong site key is a site-mismatch", async () => {
    const { snapshot } = await signedSnapshot();
    const other = await makeSite();
    expect(await verifySnapshot(snapshot, other.pub)).toEqual({
      ok: false,
      reason: "site-mismatch",
    });
  });

  it("a tampered field or a padded sig is a failed signature", async () => {
    const { site, snapshot } = await signedSnapshot();
    for (const doc of [
      { ...snapshot, seq: snapshot.seq + 1 },
      { ...snapshot, sig: `${snapshot.sig}=` },
    ]) {
      expect(await verifySnapshot(doc, site.pub)).toEqual({
        ok: false,
        reason: "signature",
      });
    }
  });

  it("a lone surrogate fails the canonical form, never throws", async () => {
    const { site, snapshot } = await signedSnapshot();
    const r = await verifySnapshot(
      { ...snapshot, isolate_id: "\ud800" },
      site.pub,
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/^canonical form: /);
  });
});

describe("real Commons export fixtures verify with core's verifiers", () => {
  // Verbatim lines from the live Commons export (see SOURCE.md there). Each
  // inner doc is checked under its own `site` key; the dispatch is on the doc
  // key, not the file name, so a misfiled line still gets the right verifier.
  const dir = new URL("../../cli/test/fixtures/commons/", import.meta.url);
  const lines = ["receipts.ndjson", "reports.ndjson"].flatMap((name) =>
    readFileSync(fileURLToPath(new URL(name, dir)), "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l)),
  );

  it("every receipt and snapshot line verifies ok", async () => {
    let receipts = 0;
    let snapshots = 0;
    for (const line of lines) {
      if (line.snapshot) {
        snapshots++;
        expect(
          await verifySnapshot(
            line.snapshot,
            fromBase64Url(line.snapshot.site),
          ),
        ).toEqual({ ok: true });
      }
      if (line.receipt) {
        receipts++;
        expect(
          await verifyReceipt(line.receipt, fromBase64Url(line.receipt.site)),
        ).toEqual({ ok: true });
      }
    }
    // Not vacuous: both dialects must actually be exercised.
    expect(receipts).toBeGreaterThanOrEqual(1);
    expect(snapshots).toBeGreaterThanOrEqual(1);
    expect(receipts + snapshots).toBe(lines.length);
  });
});
