// SPDX-License-Identifier: MIT
// Spec 187 F6: the optional paid-receipt hooks. OFF BY DEFAULT: tolling,
// settling and serving work with all three off (constitution I.1, I.2, I.4,
// V.14), and Fareseal holds no datastore of its own.
//   writer  signs `fareseal.paid_request/1` with the RECEIPT key (never the
//           site key, III.10), after the response, inside waitUntil;
//   store   put(receipt_id, {statement, salts, payer, transaction, request,
//           digest}), the operator's own datastore. With the store off and
//           the writer on, the commitments can NEVER be opened (salts gone);
//   log     one POST of the statement to the operator's log door, written on
//           201/202 or an identical-duplicate answer, retried 3 times.
// Nothing here moves the money or the response: every failure is logged and
// counted, never thrown (F1 point of no return).
import {
  buildPaidReceipt,
  CAIP2,
  canonicalize,
  type FaresealConfig,
  type Identity,
  offerRef,
  type PaidReceiptKey,
  type PaidReceiptSalts,
  paidIdentityOf,
  requestBindingInputOf,
  sha256Id,
} from "@tunnelmindai/fareseal-core";

export interface PaidReceiptStoreRecord {
  statement: Uint8Array;
  salts: PaidReceiptSalts;
  payer: string;
  transaction: string;
  request: { authority: string; method: string; path: string };
  digest: string | null;
}

export interface PaidReceiptCounters {
  /** Statements signed. */
  written: number;
  /** Store calls that answered (not false, not a throw). */
  stored: number;
  /** Store calls that threw or answered false (the statement is still submitted). */
  storeFailed: number;
  /** Log answers 201/202. */
  logged: number;
  /** Log answers "identical statement already logged" (counts as logged). */
  duplicate: number;
  /** Log submissions that gave up after the retries (kept in the store, if on). */
  unsealed: number;
  /** Paid requests with no receipt because the format cannot hold them (counted, never guessed). */
  skipped: number;
  /** Build failures (a bug; the response was already released). */
  failed: number;
}

export interface PaidReceiptHooks {
  /** The separate receipt key (ADR-053), never the site key. */
  key: PaidReceiptKey;
  /** The published price policy in force (3.2): its id, version, and the document hashed into config_hash. */
  policy: { id: string; version: number; document?: unknown };
  /** The configured route id for a path; never the raw path. Default "default". */
  routePolicyId?: (path: string) => string;
  store?: (
    receiptId: string,
    record: PaidReceiptStoreRecord,
  ) => unknown | Promise<unknown>;
  log?: {
    url: string;
    fetch: (url: string, init: RequestInit) => Promise<Response>;
    /**
     * Whether a non-201/202 answer says the identical statement is already
     * logged. Default: a 409 whose body mentions "duplicate". The log door's
     * exact duplicate answer is not specified (spec 187 F6): set this to
     * match your door.
     */
    isDuplicate?: (r: Response) => boolean | Promise<boolean>;
    /** Waits before each retry (default 250 ms, 1 s, 4 s). */
    backoffMs?: readonly number[];
  };
  /** Counters the operator reads (a fresh object when omitted). */
  counters?: PaidReceiptCounters;
}

export const newPaidReceiptCounters = (): PaidReceiptCounters => ({
  written: 0,
  stored: 0,
  storeFailed: 0,
  logged: 0,
  duplicate: 0,
  unsealed: 0,
  skipped: 0,
  failed: 0,
});

const ID = /^[a-z][a-z0-9-]{0,63}$/;
const DEFAULT_BACKOFF = [250, 1_000, 4_000] as const;
const enc = new TextEncoder();

/** Everything a paid receipt names, gathered at the release (F6 "the fields to thread"). */
export interface PaidFacts {
  identity: Identity | null;
  /** The routed request URL and the method that was hashed into the binding. */
  url: string;
  method: string;
  status: number;
  /** The origin's response headers (only Content-Digest is read). */
  headers: Headers;
  payer: string;
  /** The post-handler settle's tx (F6), never decide()'s. */
  transaction: string;
  x402Version: 1 | 2;
  /** The x402 requirement the offer carries (asset, payTo, maxAmountRequired). */
  requirement: Record<string, unknown> | undefined;
  cfg: FaresealConfig;
  /** The origin's Content-Digest, parsed (3.2); null when absent. */
  digest: string | null;
  /** The issuer's clock (the same clock Web Bot Auth was checked with). */
  issuedAtMs: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Write one paid receipt. Never rejects; every outcome is a counter. */
export async function writePaidReceipt(
  hooks: PaidReceiptHooks,
  counters: PaidReceiptCounters,
  f: PaidFacts,
): Promise<void> {
  let built: Awaited<ReturnType<typeof buildPaidReceipt>>;
  let record: PaidReceiptStoreRecord;
  try {
    const identity = paidIdentityOf(f.identity);
    const network = CAIP2[f.cfg.toll.x402.network];
    const req = f.requirement;
    const routeId = hooks.routePolicyId?.(new URL(f.url).pathname) ?? "default";
    if (
      identity === null ||
      network === undefined ||
      !isRecord(req) ||
      typeof req.asset !== "string" ||
      typeof req.payTo !== "string" ||
      typeof req.maxAmountRequired !== "string" ||
      !ID.test(routeId) ||
      !ID.test(hooks.policy.id) ||
      /polymarket/i.test(`${routeId} ${hooks.policy.id}`) ||
      f.status < 200 ||
      f.status > 299
    ) {
      counters.skipped += 1;
      return;
    }
    const amountAtomic = req.maxAmountRequired;
    const request = requestBindingInputOf(f.url, f.method);
    const payer = f.payer.toLowerCase();
    const transaction = f.transaction.toLowerCase();
    built = await buildPaidReceipt(
      {
        issuedAtMs: f.issuedAtMs,
        policyId: hooks.policy.id,
        policyVersion: hooks.policy.version,
        configHash: await sha256Id(
          enc.encode(
            canonicalize(
              hooks.policy.document ?? {
                policy_id: hooks.policy.id,
                version: hooks.policy.version,
                price_usd: f.cfg.toll.price_usd,
                network,
              },
            ),
          ),
        ),
        routePolicyId: routeId,
        identity,
        amountAtomic,
        network,
        offerRef: await offerRef({
          amountAtomic,
          asset: req.asset,
          network,
          payTo: req.payTo,
        }),
        x402Version: f.x402Version,
        payer,
        transaction,
        request,
        status: f.status,
        digest: f.digest,
      },
      hooks.key,
    );
    counters.written += 1;
    record = {
      statement: built.statement,
      salts: built.salts,
      payer,
      transaction,
      request,
      digest: f.digest,
    };
  } catch (err) {
    counters.failed += 1;
    console.error("fareseal: paid receipt could not be built:", err);
    return;
  }
  if (hooks.store) {
    try {
      const ok = await hooks.store(built.receiptId, record);
      if (ok === false) counters.storeFailed += 1;
      else counters.stored += 1;
    } catch (err) {
      counters.storeFailed += 1;
      console.error("fareseal: paid receipt store failed:", err);
    }
  }
  if (hooks.log) await submit(hooks.log, counters, built.statement);
}

async function submit(
  log: NonNullable<PaidReceiptHooks["log"]>,
  counters: PaidReceiptCounters,
  statement: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const backoff = log.backoffMs ?? DEFAULT_BACKOFF;
  const isDuplicate =
    log.isDuplicate ??
    (async (r: Response) =>
      r.status === 409 && /duplicate/i.test(await r.text().catch(() => "")));
  for (let attempt = 0; attempt <= 3; attempt++) {
    if (attempt > 0)
      await new Promise((r) =>
        setTimeout(r, backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0),
      );
    try {
      const r = await log.fetch(log.url, {
        method: "POST",
        headers: { "content-type": 'application/cose; cose-type="cose-sign1"' },
        body: statement,
      });
      if (r.status === 201 || r.status === 202) {
        counters.logged += 1;
        await r.body?.cancel().catch(() => {});
        return;
      }
      if (await isDuplicate(r)) {
        counters.duplicate += 1;
        return;
      }
      await r.body?.cancel().catch(() => {});
      // A refusal (4xx) will not change on a retry.
      if (r.status >= 400 && r.status < 500 && r.status !== 429) break;
    } catch {
      // network error: retried
    }
  }
  counters.unsealed += 1;
  console.warn(
    "fareseal: paid receipt not logged (unsealed); kept in the store if one is set",
  );
}
