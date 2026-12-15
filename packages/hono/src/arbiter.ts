// SPDX-License-Identifier: MIT
// The F0 settle arbiter's client (spec 187 sections 7.3 and 8 F0; built in
// tunnelmind-data-api as POST /v1/fareseal/arbiter/{verify,settle,lookup,
// served,retry-slot}). OPT-IN BY URL (7.3 "Other operators"): an operator
// with no arbiter keeps today's settle-then-serve, and nothing here runs.
//
// The client never throws. Every reply is one of three kinds, and the flow
// decides on them alone (Fable round 1 L7: decide on `answer`, nothing else):
//   ok        HTTP 200 with the data-api envelope { ok: true, data: {...} }
//   conflict  HTTP 409: authorization-mismatch or request-mismatch (E3, E4).
//             Fareseal answers every 409 settle-unconfirmed (E5).
//   error     anything else: a transport failure, a timeout, a 503 (the
//             arbiter is off, or D1/the chain threw), another status, a body
//             that is not the envelope. In doubt, never unpaid (7.3 table,
//             last row).

export type ArbiterOp =
  | "verify"
  | "settle"
  | "lookup"
  | "served"
  | "retry-slot";

export type ArbiterReply =
  | { status: "ok"; data: Record<string, unknown> }
  | { status: "conflict" }
  | { status: "error" };

export type ArbiterClient = (
  op: ArbiterOp,
  body: Record<string, unknown>,
) => Promise<ArbiterReply>;

export type ArbiterFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

/**
 * Settle budget. The arbiter awaits the facilitator's /verify, then /settle
 * (10 s each in data-api), then writes its receipt, so a settle that succeeds
 * can take about 20 s plus the write. Same reasoning and value as the
 * Cloudflare binding's SETTLE_TIMEOUT_MS (owner-approved 2026-11-14); NOT
 * MEASURED.
 */
export const ARBITER_SETTLE_TIMEOUT_MS = 25_000;
/**
 * Every other call. verify and lookup can read the chain and call the
 * facilitator's /verify (10 s); served and the slot are one D1 statement.
 * 20 s is a judgment, NOT MEASURED. A timeout is `error`: in doubt.
 */
export const ARBITER_CALL_TIMEOUT_MS = 20_000;

export interface ArbiterClientOptions {
  /** Base URL, e.g. https://data.example/v1/fareseal/arbiter (no trailing op). */
  url: string;
  /** The settle route's bearer token. */
  token: string;
  fetch: ArbiterFetch;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function makeArbiterClient(opts: ArbiterClientOptions): ArbiterClient {
  const base = opts.url.replace(/\/+$/, "");
  return async (op, body) => {
    try {
      const resp = await opts.fetch(`${base}/${op}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opts.token}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(
          op === "settle" ? ARBITER_SETTLE_TIMEOUT_MS : ARBITER_CALL_TIMEOUT_MS,
        ),
      });
      if (resp.status === 409) {
        await resp.body?.cancel().catch(() => {});
        return { status: "conflict" };
      }
      if (resp.status !== 200) {
        await resp.body?.cancel().catch(() => {});
        return { status: "error" };
      }
      const json: unknown = await resp.json();
      if (!isRecord(json) || json.ok !== true || !isRecord(json.data))
        return { status: "error" };
      return { status: "ok", data: json.data };
    } catch {
      return { status: "error" };
    }
  };
}
