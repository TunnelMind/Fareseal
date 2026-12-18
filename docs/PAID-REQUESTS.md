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
  clientIp: (c) => /* your edge's client IP header */,
  x402: { buildOffer, verifyProof, settles: true },
  arbiter: {
    client: makeArbiterClient({ url, token, fetch }),
    verifyLocal: verifyProof,
    requestSignal: "fires-on-disconnect", // required: see below
    // handlerBudgetMs: 10_000,       // 1 000-60 000
    // counters: newPaidFlowCounters(), // filled in place; read it
    // maxResponseBytes: 8 * 1024 ** 2, // at most 32 MiB
  },
  // paidReceipts: { ... },           // optional, off by default (below)
});
```

Cloudflare Pages: `createPagesMiddleware({ config, arbiter: { url,
requestSignal: "fires-on-disconnect" }, binding })`. The arbiter's bearer is
`FARESEAL_SETTLE_TOKEN`.

**`requestSignal` is required.** Fareseal leaves `served` unset when the
client is gone after the settle, so the agent's retry is served; it learns the
client is gone from the incoming request's `signal`. A runtime whose signal
never fires would mark `served` for a client that has left: paid, never
served. So arbiter mode refuses to start without `requestSignal:
"fires-on-disconnect"` (Hono throws at construction; Pages is in its broken
state: a payment header gets 503, `/robots.txt` passes). Set it only when it
is true:

- **Cloudflare Workers and Pages:** **set the `enable_request_signal`
  compatibility flag explicitly**, and not `disable_request_signal`.
  Cloudflare's docs say the flag is on by default from compatibility date
  2026-11-17; Fareseal has not verified that, so do not rely on the date
  alone.
- **Node (`@hono/node-server`), Bun, Deno:** the request signal aborts on a
  client disconnect.

**`clientIp` is required (Hono).** The request-mismatch throttle keys on the
client: a verified Web Bot Auth key when there is one, else the IP from
`clientIp`. Without a client IP every anonymous client of the isolate would
share one key, so one client's mismatches would throttle every anonymous
payer; arbiter mode therefore refuses to start without `options.clientIp`.
If your `clientIp` returns nothing for a request, that request falls back to
the shared anonymous key. The Pages binding reads `cf-connecting-ip`.

**Malformed keys.** A `FARESEAL_SITE_KEY` that is not a base64url 32-byte
seed is Pages' broken state (a payment header gets 503, `/robots.txt`
passes, other requests surface the `ConfigError`), never fail-open. An
unusable `FARESEAL_RECEIPT_KEY` (or a Hono `paidReceipts.key.secret` that is
not 32 bytes) only turns receipts off, logged once; serving is unchanged.

**Flow counters.** Pass `arbiter.counters: newPaidFlowCounters()` (Hono and
Pages) and read the object: per isolate, counts only. `rememberedRetries`
counts retries this isolate entered from its own memory of a payment
(already-settled or settle-unconfirmed). By design they make no settle call,
so neither the settle bucket nor the payer cooldown applies; only the
arbiter's retry slot and the request-mismatch throttle bound them. A rate
that keeps climbing is one client hammering lookup and the slot with one
payment: no money is at risk, but it is load. `settledNotServed` counts
non-GET payments that settled and then lost the served mark: charged, not
served, and with no paid receipt (see the gaps under *Paid receipts*).

### Limits and budgets

| Limit | Value | Why |
| --- | --- | --- |
| Handler budget (handler + reading its body) | 10 s default, 1-60 s | NOT MEASURED: a judgment that a micro-priced page is served well inside it |
| Arbiter settle timeout | 25 s | the arbiter awaits the facilitator's verify and settle (10 s each); NOT MEASURED |
| Other arbiter calls | 20 s | NOT MEASURED |
| Reservation TTL | handler budget + 25 s + 20 s | a second copy of one payment in one isolate gets `payment-in-use` |
| Held response | 8 MiB default, at most 32 MiB; 64 MiB per isolate | **GET content over 32 MiB cannot be bought in this build** |
| Uncharged passes (3xx, 304, 4xx) | 3 per payment; 20 per payer per 10 min per isolate | separate from the failure cooldown, so honest 404s never lock a wallet out; 5xx is not counted |
| Request mismatches | 10 per client per 10 min per isolate (the verified key; else the IP; else one shared anonymous key) | NOT MEASURED; never per payer, so an observer cannot lock the payer out, and a shared IP never throttles a verified key |
| Retry slot lease | handler budget + 50 s (two arbiter calls of 20 s, plus 10 s) | covers the `served` and slot `return` calls after the handler |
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
- **Pages over-quota.** On the Workers Free plan, once a Pages project's
  daily Functions requests are used up, Cloudflare applies the project's
  **Settings > Runtime > Fail open / closed** setting (dashboard: Workers &
  Pages > your project). *Fail open* serves static assets without running
  Functions: Fareseal does not run, so paid content is served unpaid (no
  payment moves). *Fail closed* returns an error page instead. **Set it to
  Fail closed for a site with paid routes**, or move to Workers Paid, which
  has no daily request limit.
- **Request signal.** See *`requestSignal` is required* above: on a runtime
  whose signal never fires, an abort after the settle would be marked
  `served`, which is why arbiter mode will not start without it.
- **A definite `already-served` after this request's own settle** withholds
  the response (`already-served`); only a throw or an unreadable `served`
  answer still releases it (the point of no return). Another request with the
  same binding was served.

## What a paid pass publishes (conduct receipts)

With `report = true`, every paid pass emits one `PASS_PAID` conduct receipt,
an x402-paid pass and a voucher pass alike, with or without an arbiter. Since
spec 187 F10 (Q12 = (b), 2026-12-17) it is **a per-site paid count and names
no agent**:

- `agent_key: null` and `claimed_key: null`, even when the payer signed with
  a verified Web Bot Auth key.
- `ua: ""`, the empty string (never null: the receipt format requires a
  string, and the unchanged `fareseal verify` and the Conduct Log Commons
  ingest accept it). A bot's user agent would name the agent just as well.
- `site`, `path_class`, `count` and the window stay. Each `PASS_PAID` is
  `count: 1` over one second: the second its receipt is built, for a payer
  with a verified key and a payer without one alike. With settle-after-serve
  (an arbiter, GET) that is the second the settle answered; with
  settle-then-serve it is the second after the payment was verified (and
  settled, where the verifier settles); for a voucher pass it is the pass
  itself. The window never comes from the agent's offer history, so its
  shape does not say whether the payer signed with a key.
- **The per-site count is a lower bound.** <!-- DRAFT for Josh (Fable L5 on data-api#209). -->
  Two paid passes on one site, for one `path_class`, in the same second
  produce the same receipt, signature included, so the Conduct Log Commons
  stores them as one row. The public per-site `PASS_PAID` count is therefore
  a lower bound. The count of x402 payments is on-chain, as transfers to
  your `pay_to`, and that count is an upper bound: it also includes
  transfers not made through Fareseal and payments that settled without a
  pass. Your private paid receipts hold one per settled payment only where
  you have turned them on (they are off by default), except the gaps named
  under *Paid receipts* below. A voucher pass is in neither: it makes no
  transfer and gets no paid receipt.

Receipts signed before this release stay as signed and still name the key.
`SPOOF` is unchanged. `TOLL_IGNORED` and `VOUCHER_MISMATCH` change only as
described below, for a key that has paid.

### What a reader can still draw

The window lines up with the on-chain transfer to your `pay_to`, so the chain
still shows which wallet paid your site, as it does with no Fareseal at all.
Two channels that used to join an agent key to that payment are closed in
this release (Josh, 2026-12-18):

- **Later keyed receipts (fixed).** After a paid or voucher pass, a key's
  toll window opens again at its first unpaid request, for the published
  receipt and for the toll alike. Its next `TOLL_IGNORED` or
  `VOUCHER_MISMATCH` starts its window there, never at the paid second; a
  `VOUCHER_MISMATCH` with no unpaid request since the payment is dated from
  its own request. And the maze now ends one toll window after the first
  unpaid request for every key, so the end of a mazed run cannot give the
  paid second either: a key that paid publishes exactly the keyed receipts
  a key that never paid would publish for the same unpaid requests (a test
  pins this). Before this release a key that paid was mazed until one
  window after its payment. Windows for keys that never paid are unchanged.
- **Signed traffic snapshots (fixed).** With the Cloudflare middleware's
  `snapshots` option on, each signed snapshot (every 60 s by default) lists
  each agent it saw, by verified key (or by user agent for an unsigned one),
  with its running request count and up to 20 sample paths per isolate. A
  paid or voucher pass is no longer counted there: it adds no request and no
  path, and a key whose only requests were paid has no entry at all. A paid
  request that ends unpaid (settle-after-serve with a non-2xx answer, a
  settle refused with a definite answer, or a handler past its budget) is
  counted as the unpaid request it was. A pass whose payment settled, now
  or on an earlier request it retries, or whose settle is in doubt, is never
  counted, even if its body is withheld.
  <!-- DRAFT for Josh (Opus L1 on #28, Fable M2 on #29, Fable L1-L2 and Opus L1, L3 on #29): the sentences below. -->
  A request refused before its handler runs (for example a payment already
  served, a nonce already used, or a retry over its limit) is counted as an
  unpaid request, whatever payment it carries: not counting it would let a
  key hide its requests behind a payment that is already spent. Two
  refusals are not counted, both where the settle is sent before the handler
  (settle-then-serve, and every method but GET with an arbiter): this
  request's own settle answers that it cannot confirm it, so the payment may
  have gone through; or, with an arbiter, this request's own settle answers
  `settled` and the served mark is then lost (a definite `already-served`),
  so the payment did go through. Each is left out, as a settle in doubt
  after serve is. The shipped Cloudflare verifier and the arbiter mark their
  own settle's answer; a custom settling verifier must set `settleSent` (see
  the hono README), or its refusal is counted. The same answer given from
  memory or a lookup, with no new settle sent, is counted. A verifier that
  throws instead is answered by Rule B before anything is counted, so that
  request is not counted either.
  The Conduct Log Commons serves the snapshots three ways (the per-key agent
  record, the raw signed export and per-user-agent stats), and all three read
  the same `agents`, so none of them counts a paid pass. The report's
  `would_have_paid_usd` estimate now counts unpaid requests only. With
  `snapshots` off, this channel is closed anyway.

What remains, stated plainly:

- **A keyed receipt close in time.** A key that is mazed and then pays to get
  out leaves a `TOLL_IGNORED` naming it a few seconds before the
  `PASS_PAID`; a key that pays and then lets the toll lapse at once leaves
  one a few seconds after. On a site with few payers that is a strong hint.
  It follows from publishing per-key unpaid conduct at all, and nothing here
  ends it.
- **The unpaid request just before a payment.** The usual x402 exchange is an
  unpaid request (the 402 offer), then the paid one. The unpaid request is
  still counted under the key, with its path, in that minute's snapshot. So
  for an agent that asks before it pays, the snapshot still shows the key
  active in the minute of the payment; a wallet that pays more than once
  gives one such minute per payment. Only a coarser per-key snapshot would
  end this, and that was not picked.
- **A resend of a payment.** <!-- DRAFT for Josh (Fable M1 on #29). -->
  A request that carries a payment and is refused before its handler is
  counted under its key, with its path, in that minute's snapshot. So an
  agent that sends a payment again (after a lost answer, a settle in doubt,
  or because the 402 said the same payment may be retried) shows its key
  active in the minute of that payment, even if it never asked before
  paying. Only the sender's own key or user agent is counted: someone else
  resending the payment is counted as themselves.

One more operator note: `path_class` is the first path segment, chosen by
the requester, up to 256 characters. After F10 it is the one free-text field
left on a paid pass. On a site whose first segment is a tenant, user or token
(`/alice/feed`), it can name the payer.

## Paid receipts (optional, off by default)

`paidReceipts` turns on three hooks; tolling, settling and serving work with
all three off, and Fareseal holds no datastore of its own.

- **Writer.** One `fareseal.paid_request/1` Signed Statement per settled
  payment, except the gaps named below <!-- DRAFT for Josh (Opus L2 on #30) --> (COSE_Sign1, content type `application/vnd.tunnelmind.fareseal+json`),
  signed with **the receipt key, never the site key** (constitution III.10).
  On Cloudflare the key is `FARESEAL_RECEIPT_KEY`; on Hono,
  `paidReceipts.key`. Either one equal to the site key, compared as decoded
  key bytes, writes nothing (serving is unchanged).
- **When the writer starts.** At the settle answer, inside the promise the
  runtime keeps alive (`waitUntil`), **before** `served` and the release: the
  money moved, so the receipt is written even when the client left first, or
  when the response is then withheld (a definite `already-served`). **A
  receipt can therefore name a 2xx that never reached the client.** It names
  the status the origin answered, which is the status the agent receives when
  the response is released (204 and 205 included). Never for a non-2xx or a
  failed settle.
  <!-- DRAFT for Josh (Opus L1 on #29; Fable L1-L3 and Opus L1 on #30). -->
  **Gap:** a non-GET (settle-then-serve) is withheld before its handler runs
  when its settle answers `settled` and the served mark is then lost, so
  there is no 2xx to name: **that payment has no paid receipt** (the format
  requires the origin's 2xx), and, like every withheld request, no
  `PASS_PAID`. The counter `settledNotServed` (in the object passed as
  `arbiter.counters`) counts these per isolate. The payer was charged and
  not served; the recourse is the retry limit's: the agent sends you the
  transaction hash, you check the row, then refund off-path.
- **A settle in doubt that lands later.** After a settle timeout the row is
  resolved by a later verify or lookup, and only that call carries
  `receipt_logged`. The isolate that made it owes the receipt and writes it
  at the first 2xx a retry run there holds (counters `receiptsOwed` and
  `receiptsOwedWritten` in the object passed as `arbiter.counters`). **Gap:** if no retry in that isolate
  ever holds a 2xx (the isolate is recycled, or the agent never retries
  there), that payment has no paid receipt; `receiptsOwed -
  receiptsOwedWritten` counts the ones still owed per isolate.
- **Store.** `store(receipt_id, {statement, salts, payer, transaction,
  request, digest})`. **With the store off and the writer on, the commitments
  can never be opened: the salts are gone.**
- **Log.** One POST of the statement to your log door: 201/202 is logged; an
  identical-duplicate answer (`isDuplicate`, default a 409 mentioning
  "duplicate") counts as logged; anything else is retried 3 times with
  backoff and then counted unsealed. **Not yet checked against a real log
  door:** the door's dispatch on `v` and its refusal of an unknown `v` (spec
  187 F8), and the default `isDuplicate`, are data-api work; switch receipts
  on only after that lands.

The body digest comes only from the origin's `Content-Digest` (`sha-256`
member); Fareseal never reads the body. A missing or malformed header gives a
receipt with `response: {status}` only. The receipt names the payer, the
transaction, the request and the digest only as salted commitments.
