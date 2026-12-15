// A fake F0 settle arbiter (spec 187 7.3, Erratum 1 E3-E5): the data-api
// routes' answers, in memory, with no chain and no facilitator. TEST ONLY.
// One row per EIP-3009 authorization (payer + nonce), bound to the request
// that first settled it; the binding check is E3's (a row with a thumbprint
// or a claim hash needs the same on every later call). `script` answers
// before the model, so a test can force any reply.
import type {
  ArbiterClient,
  ArbiterOp,
  ArbiterReply,
} from "../../src/arbiter.js";

export type RowState =
  | "settled"
  | "unknown"
  | "in_flight"
  | "burned"
  | "expired";

export interface Row {
  state: RowState;
  binding: string;
  thumb: string | null;
  claim: string | null;
  tx: string;
  served: boolean;
  /** A pending tx that lands on the next settle or lookup (F1(k)). */
  lands?: boolean;
  slots: Set<string>;
  kept: number;
}

export interface Call {
  op: ArbiterOp;
  body: Record<string, unknown>;
}

type Scripted =
  | ArbiterReply
  | "throw"
  | (() => ArbiterReply | Promise<ArbiterReply>);

export const TX_A = `0x${"ab".repeat(32)}`;

export function keyOfPayment(payment: string): string {
  const a = (
    JSON.parse(atob(payment)) as {
      payload: { authorization: { from: string; nonce: string } };
    }
  ).payload.authorization;
  return `${a.from.toLowerCase()}:${BigInt(a.nonce).toString(16)}`;
}

export class FakeArbiter {
  readonly rows = new Map<string, Row>();
  readonly calls: Call[] = [];
  readonly script: Partial<Record<ArbiterOp, Scripted[]>> = {};
  /** Every settle answers receipt_logged with this when it moves a row. */
  receiptLogged = true;
  /** The bearer the fetch route expects. */
  token = "test-settle-token";
  private seq = 0;

  ops(op?: ArbiterOp): Call[] {
    return op ? this.calls.filter((c) => c.op === op) : this.calls;
  }

  row(payment: string): Row | undefined {
    return this.rows.get(keyOfPayment(payment));
  }

  /** Put a row in place, as another isolate's settle would have. */
  seed(payment: string, row: Partial<Row> & { binding: string }): Row {
    const full: Row = {
      state: "settled",
      thumb: null,
      claim: null,
      tx: TX_A,
      served: false,
      slots: new Set(),
      kept: 0,
      ...row,
    };
    this.rows.set(keyOfPayment(payment), full);
    return full;
  }

  queue(op: ArbiterOp, ...replies: Scripted[]): this {
    this.script[op] = [...(this.script[op] ?? []), ...replies];
    return this;
  }

  private matches(row: Row, b: Record<string, unknown>): boolean {
    if (row.binding !== b.request_binding) return false;
    if (row.thumb !== null && row.thumb !== b.agent_thumbprint) return false;
    if (row.claim !== null && row.claim !== b.claim_hash) return false;
    return true;
  }

  client: ArbiterClient = async (op, body) => {
    this.calls.push({ op, body });
    const next = this.script[op]?.shift();
    if (next !== undefined) {
      if (next === "throw") throw new Error(`scripted ${op} throw`);
      return typeof next === "function" ? next() : next;
    }
    return this.model(op, body);
  };

  private ok(data: Record<string, unknown>): ArbiterReply {
    return { status: "ok", data };
  }

  /**
   * The answers of data-api's routes (api/lib/fareseal/arbiter.js at
   * 904422f), in the same order (Opus L1 / Fable L4 on #25): verify, settle
   * and lookup never check the binding; `served` tries its compare-and-set
   * (which carries the match) first, then answers a mismatch before any
   * state; the take answers a mismatch first, then a non-GET, then the slot.
   * The call that moves a row into `settled` carries receipt_logged.
   */
  private model(op: ArbiterOp, b: Record<string, unknown>): ArbiterReply {
    const key = keyOfPayment(String(b.payment));
    const row = this.rows.get(key);
    let moved = false;
    if (
      row?.lands &&
      row.state === "unknown" &&
      (op === "settle" || op === "lookup")
    ) {
      row.state = "settled";
      row.lands = false;
      moved = true;
    }
    const logged = moved ? { receipt_logged: this.receiptLogged } : {};
    switch (op) {
      case "verify":
        if (!row) return this.ok({ answer: "valid" });
        if (row.state === "settled")
          return this.ok({ answer: "settled", tx: row.tx, served: row.served });
        return this.ok({ answer: row.state });
      case "settle": {
        if (!row) {
          this.rows.set(key, {
            state: "settled",
            binding: String(b.request_binding),
            thumb: (b.agent_thumbprint as string | null) ?? null,
            claim: (b.claim_hash as string | null) ?? null,
            tx: TX_A,
            served: false,
            slots: new Set(),
            kept: 0,
          });
          return this.ok({
            answer: "settled",
            tx: TX_A,
            served: false,
            receipt_logged: this.receiptLogged,
          });
        }
        if (row.state === "settled")
          return this.ok({
            answer: "already-settled",
            tx: row.tx,
            served: row.served,
            ...logged,
          });
        return this.ok({ answer: row.state });
      }
      case "lookup":
        if (!row) return this.ok({ answer: "unused" });
        if (row.state === "settled")
          return this.ok({
            answer: "settled",
            tx: row.tx,
            served: row.served,
            ...logged,
          });
        if (row.state === "in_flight")
          return this.ok({ answer: "unknown", state: "in_flight" });
        return this.ok({ answer: row.state });
      case "served":
        if (row?.state === "settled" && this.matches(row, b) && !row.served) {
          row.served = true;
          return this.ok({ answer: "served", tx: row.tx });
        }
        if (row && !this.matches(row, b)) return { status: "conflict" };
        if (row?.state === "settled")
          return this.ok({ answer: "already-served" });
        return this.ok({ answer: "not-settled" });
      case "retry-slot": {
        if (b.action === "take") {
          if (row && !this.matches(row, b)) return { status: "conflict" };
          if (b.method !== "GET")
            return this.ok({
              answer:
                row?.state === "settled" ? "retry-not-served" : "not-settled",
            });
          if (
            row?.state === "settled" &&
            !row.served &&
            row.kept < 3 &&
            row.slots.size === 0
          ) {
            this.seq += 1;
            const slot = this.seq.toString(16).padStart(32, "0");
            row.slots.add(slot);
            return this.ok({ answer: "taken", slot });
          }
          if (row?.state !== "settled")
            return this.ok({ answer: "not-settled" });
          if (row.served) return this.ok({ answer: "already-served" });
          if (row.kept >= 3) return this.ok({ answer: "retry-limit" });
          return this.ok({ answer: "busy" });
        }
        if (!row?.slots.has(String(b.slot)))
          return this.ok({ answer: "no-slot" });
        row.slots.delete(String(b.slot));
        if (b.action === "keep") {
          row.kept += 1;
          return this.ok({ answer: "kept" });
        }
        return this.ok({ answer: "returned" });
      }
    }
  }

  /** The same arbiter behind HTTP, for makeArbiterClient and the Pages binding. */
  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const op = url.slice(url.lastIndexOf("/") + 1) as ArbiterOp;
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${this.token}`)
      return new Response(JSON.stringify({ ok: false }), { status: 401 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const r = await this.client(op, body);
    if (r.status === "conflict")
      return new Response(
        JSON.stringify({ ok: false, error: { code: "request-mismatch" } }),
        {
          status: 409,
        },
      );
    if (r.status === "error")
      return new Response(JSON.stringify({ ok: false }), { status: 503 });
    return new Response(JSON.stringify({ ok: true, data: r.data }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}
