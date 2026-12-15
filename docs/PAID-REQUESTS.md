<!-- DRAFT: written by an agent for review. Josh rewrites public prose; this
     file lists the facts and limits spec 187 F9 requires, from the code at
     the commit it lands in. Numbers marked NOT MEASURED are judgments. -->

# DRAFT: Settle after serve and paid receipts (operator and agent notes)

Spec 187 (`fareseal.paid_request/1`, tunnelmind-spec
`specs/187-fareseal-paid-receipt-1`). Everything here is **opt-in by URL**:
with no arbiter configured, a site keeps settle-then-serve exactly as before.

## What changes when an arbiter is configured

- **GET is served first and settled after.** Fareseal checks the payment
  (signature, recipient, the exact price, network, window), asks the F0
  arbiter whether this authorization already has a row, runs the handler,
  holds a 2xx in memory, settles, marks the row `served`, then releases the
  body with `X-PAYMENT-RESPONSE` (`PAYMENT-RESPONSE` for x402 v2). A non-2xx
  answer from the site passes through and is **never charged**.
- **Other methods are settled before the handler**, through the same arbiter
  row, as today. A settled, unserved non-GET payment is never run again.
- **HEAD and `Upgrade`** with a payment header get a 402 and no handler run.
- **`Range` and `If-Range` are stripped** from a paid GET: the full 200 is
  charged once.
- **`Fareseal-Claim` is stripped on every request.** The origin never sees it.

### Wiring

Hono:

```ts
fareseal({
  config,
  x402: { buildOffer, verifyProof, settles: true },
  arbiter: {
    client: makeArbiterClient({ url, token, fetch }),
    verifyLocal: verifyProof,
    // handlerBudgetMs: 10_000,       // 1 000-60 000
    // maxResponseBytes: 8 * 1024 ** 2, // at most 32 MiB
  },
  // paidReceipts: { ... },           // optional, off by default (below)
});
```

Cloudflare Pages: `createPagesMiddleware({ config, arbiter: { url }, binding })`.
The arbiter's bearer is `FARESEAL_SETTLE_TOKEN`.

### Limits and budgets

| Limit | Value | Why |
| --- | --- | --- |
| Handler budget (handler + reading its body) | 10 s default, 1-60 s | NOT MEASURED: a judgment that a micro-priced page is served well inside it |
| Arbiter settle timeout | 25 s | the arbiter awaits the facilitator's verify and settle (10 s each); NOT MEASURED |
| Other arbiter calls | 20 s | NOT MEASURED |
| Reservation TTL | handler budget + 25 s + 20 s | a second copy of one payment in one isolate gets `payment-in-use` |
| Held response | 8 MiB default, at most 32 MiB; 64 MiB per isolate | **GET content over 32 MiB cannot be bought in this build** |
| Uncharged passes (3xx, 304, 4xx) | 3 per payment; 20 per payer per 10 min per isolate | separate from the failure cooldown, so honest 404s never lock a wallet out; 5xx is not counted |
| Request mismatches | 10 per client (IP, verified key) per 10 min per isolate | NOT MEASURED; never per payer, so an observer cannot lock the payer out |
| Retry runs that found the client gone | 3 per settled payment | then `retry-limit` |

There is no after-stream settle: every paid GET is buffered.

## For agents: what each 402 reason means

Every reason below is an error-only 402 (no offer) unless it says "offer".
"Retry" always means **the same payment** (see "Retry the identical request").

| Reason (error text starts) | What to do |
| --- | --- |
| `settle-unconfirmed` ("settlement status unconfirmed; do not sign a new payment") | Retry the same payment later. Never sign a new one: the first may still land. |
| `payment-in-flight` ("being settled by another request") | Retry the same payment later. |
| `payment-in-use` ("in use by another request") | Another copy of this payment is running here. Retry the same payment later. |
| `settle-throttled` ("settlement is busy") | Retry the same payment later; never sign a new one. |
| `payer-cooldown` ("payer cooling down") | Retry the same payment later; never sign a new one. |
| `retry-error` ("may have settled but the response could not be released now") | Retry the same payment. |
| `already-served` | This payment was served once and is never served again. |
| `retry-limit` | Contact the operator with the payment's transaction hash. |
| `retry-not-served` | The payment settled, but a method other than GET is never run again from it. Contact the operator with the transaction hash. |
| `response-too-large` | The response was over the size or time limit and nothing was released; a payment not yet settled was not charged. |
| `handler-error` | The site answered with an error; this request charged nothing; the same payment may be retried. |
| `uncharged-pass-limit` | Too many uncharged answers for this payment; it will not be settled by this request, and a new payment is safe to sign. |
| `valid-before-too-close` (offer) | The authorization expires too soon to serve and settle; it was not charged. Sign a new one with a later `validBefore`. |
| `nonce-used` | The authorization can never be settled (cancelled, or its nonce used for another transfer). A new payment is safe to sign. |
| `expired` (offer) | Only when the arbiter has no row for it. A new payment is safe to sign. |
| `amount-not-price` (offer) | The payment must equal the price exactly. |
| `head-not-paid`, `upgrade-not-paid` | Send the same payment with GET, without `Upgrade`. |
| `operator-fault` | The site's settlement is misconfigured. Not your fault; nothing was charged by this request. |
| `malformed-claim` (400) | `Fareseal-Claim` must be 43 base64url characters (32 random bytes). |

Only `nonce-used`, `expired` (no row), `valid-before-too-close` and
`uncharged-pass-limit` say a new payment is safe to sign.

### Retry the identical request

A retry sends:

- the identical `X-PAYMENT` header, to the same authority, method and path;
- the same `Fareseal-Claim` token, if one was sent;
- a **fresh** Web Bot Auth signature from the same key (new `created`,
  `expires`, nonce). The old `Signature` header reads as stale, so as
  anonymous, and the arbiter answers it as a different request.

A different request gets `settle-unconfirmed` and is never served from that
payment. Query order, a trailing slash, percent-encoding case, a host alias
and the method each make a different request.

**Use a fresh claim token per payment**, and keep the Web Bot Auth key that
paid until the payment is served: a row bound to a key needs that key, and a
row bound to a key and a claim token needs both.

### An anonymous payment can be claimed

An agent that paid with neither a verified Web Bot Auth identity nor a
`Fareseal-Claim` token, and that aborted, can lose its payment to anyone who
rebuilds its header from the settle transaction's calldata and requests the
same resource: they win the `served` mark and the agent gets
`already-served`. The path and query are the only secret, and a site with
few paid URLs at one price protects almost nothing. **Use a verified Web Bot
Auth identity or a `Fareseal-Claim` token for paid requests.**

## For operators: the residuals, stated plainly

- **Abort after settle.** A client that disconnects after its settle started
  is charged and the response is not delivered. Nothing was released, so
  `served` stays unset, and the agent's retry of the same payment is served
  once. Once a response was released, a retry gets `already-served`.
- **Connected at the `served` mark, gone before the bytes arrive.** The
  payment is paid and `served` is set, so a retry gets `already-served`. This
  is the price of marking `served` before release; the agent's recourse is
  you.
- **Settle answers.** `already-settled` is served once, never refused with an
  offer. `unknown` is `settle-unconfirmed` and `in_flight` is
  `payment-in-flight`: the agent retries the same payment.
- **Pre-broadcast failures** are the closed list of spec 187 7.3. Every other
  facilitator failure stays in doubt.
- **Expiry** is decided only at a `safe` block past `validBefore` plus three
  block times, so a payment in doubt stays `settle-unconfirmed` after its
  window ends for as long as `safe` trails the head (an `insufficient_funds`
  answer included). On Base that lag is expected to be minutes (and
  `finalized` roughly a further quarter hour): **expected orders of
  magnitude, NOT MEASURED**; the F0 measurement replaces them. A reorg past
  `safe` before L1 finality is the residual.
- **Past `validBefore`**, a retry of a settled or in-doubt payment is answered
  from the arbiter row, never with `expired`.
- **Unknown rows.** A row left `unknown` after a facilitator timeout is not
  served until its on-chain event resolves it (our transfer: `settled`; a
  cancel or another use, or expiry unused: released). The next settle or
  lookup re-checks it. Watch the in-doubt count at
  `fareseal:arbiter:in_doubt` before the 90-day prune, and read a count that
  keeps rising after a USDC contract upgrade as the adjacency check (spec 187
  E1) no longer matching, not as payers in doubt.
- **`receipt_logged: false`** from the arbiter means data-api's own payment
  record is behind. The payment is served as settled and Fareseal writes its
  own receipt; you get one warning (counts only, no payer).
- **Retry limit.** A settled payment's retry path counts only runs whose 2xx
  found the client already gone; after 3, `retry-limit`. Recourse: the agent
  sends you the transaction hash; you check the row, then either reset
  `retry_runs` or refund off-path. Both are manual, never automatic.
- **Methods other than GET.** A settled, unserved non-GET payment gets
  `retry-not-served`; the recourse is the transaction hash, as above.
- **Broken state.** While Fareseal's state cannot be built (a bad config, a
  missing binding), a request with a payment header gets 503, except
  `/robots.txt`, which always passes.
- **Pages over-quota.** When a Pages project runs over its Functions quota,
  Cloudflare can serve requests without running Functions; Fareseal then does
  not run and paid content is served unpaid. **Set the over-quota behaviour
  to fail closed for a site with paid routes.**

## Paid receipts (optional, off by default)

`paidReceipts` turns on three hooks; tolling, settling and serving work with
all three off, and Fareseal holds no datastore of its own.

- **Writer.** One `fareseal.paid_request/1` Signed Statement per settled
  payment (COSE_Sign1, content type `application/vnd.tunnelmind.fareseal+json`),
  signed in `waitUntil` after the response with **the receipt key, never the
  site key** (constitution III.10). On Cloudflare the key is
  `FARESEAL_RECEIPT_KEY`; equal to `FARESEAL_SITE_KEY`, nothing is written. A
  receipt is written when this request's settle answered `settled`, also when
  the client left first; never for a non-2xx or a failed settle.
- **Store.** `store(receipt_id, {statement, salts, payer, transaction,
  request, digest})`. **With the store off and the writer on, the commitments
  can never be opened: the salts are gone.**
- **Log.** One POST of the statement to your log door: 201/202 is logged; an
  identical-duplicate answer (`isDuplicate`, default a 409 mentioning
  "duplicate") counts as logged; anything else is retried 3 times with
  backoff and then counted unsealed.

The body digest comes only from the origin's `Content-Digest` (`sha-256`
member); Fareseal never reads the body. A missing or malformed header gives a
receipt with `response: {status}` only. The receipt names the payer, the
transaction, the request and the digest only as salted commitments.
