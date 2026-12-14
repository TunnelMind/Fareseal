# x402 v2 and Cloudflare Monetization Gateway buyers: what Fareseal says, and the diff

Status: test mode only (`[toll.x402] v2_test_mode`, base-sepolia only).
Nothing here enables or settles a real payment, and no price changes. The
decisions on real-money x402 and on x402 v2 for the settle service are still
pending. This doc and its PR cover only the Fareseal slice: header and field
names. They do not cover Bazaar, the settle service's v2 support, or mainnet.

Code read: `TunnelMind/Fareseal` `main` at `761ac7b` (2026-11-17), the
repo CI runs from. All line numbers below refer to `761ac7b`, before this
change.

Sources (fetched 2026-12-14):

- x402 spec: `x402-foundation/x402` at `7150f11`. `coinbase/x402` now
  says "We've moved the x402 repo under the x402 Foundation repo" and calls
  itself a development fork.
  - `specs/x402-specification-v2.md` ("v2 spec")
  - `specs/transports-v2/http.md` ("http.md")
  - `specs/schemes/exact/scheme_exact_evm.md` ("exact-evm")
  - `specs/extensions/http-message-signatures.md` ("hms extension")
  - reference client `typescript/packages/core/src/http/x402HTTPClient.ts`
- Cloudflare docs:
  - https://developers.cloudflare.com/monetization-gateway/x402/ ("CF MG")
  - https://developers.cloudflare.com/monetization-gateway/llms-full.txt
  - https://developers.cloudflare.com/agents/tools/payments/x402/ ("CF agents")
- Cloudflare blog:
  - https://blog.cloudflare.com/monetization-gateway/ (2026-07-01)
  - https://blog.cloudflare.com/monetization-gateway-beta/ (2026-09-30)
- Linux Foundation:
  - https://www.linuxfoundation.org/press/linux-foundation-is-launching-the-x402-foundation-and-welcoming-the-contribution-of-the-x402-protocol
  - https://www.linuxfoundation.org/press/linux-foundation-announces-operational-launch-of-x402-foundation-to-standardize-internet-native-payments-for-ai-agents-and-applications

## The talk's claims, checked

| Claim (Connect 2026 talk) | What the sources say |
|---|---|
| The server returns 402 Payment Required. | Yes: http.md "Payment Required Signaling"; CF MG. |
| The buyer signs a payload and retries it in a payment signature header. | Yes: the header is `PAYMENT-SIGNATURE`, base64 `PaymentPayload` (http.md; CF MG; CF agents). |
| The gateway checks the payment and confirms settlement before returning the response. | Yes. CF MG: verify, then origin, then settle through "the Coinbase x402 Facilitator", then the buyer gets the resource. The beta blog: buyers "receive the resource after the payment has been settled". This is the v2 spec's default `authorization` flow (sec. 6.1: verify → resource → settle → respond). |
| They publish an agent.md telling agents how to pay. | **Not found.** Neither CF MG, CF agents nor either blog post describes a payment-instruction file. The only agent-facing front matter on those pages points to a site *search* endpoint. Unverified. |
| x402 is now backed by a Linux Foundation body. | Yes: the x402 Foundation (LF press releases: announced 2026-04-02, operational 2026-07-14). |

## Discovery

### 1. Which x402 version and header names Fareseal emits and accepts today

Fareseal speaks x402 **v1** only.

- It accepts only `X-PAYMENT`, in `packages/hono/src/index.ts:470-471`:
  `...(header("x-payment") !== undefined ? { payment: header("x-payment") as string } : {})`.
- Its verifier wants v1, in `packages/adapter-x402/src/index.ts:238`:
  `payload?.x402Version !== 1 ||`. The payload type pins `x402Version: 1;`
  (`:64`), the scheme is a top-level `"exact"`, and `network` is a v1 short
  name compared at `:247`.
- On a 402 it emits `x-payment-required` (JSON, not base64; deprecated) at
  `adapter-x402/src/index.ts:207`, `link` (`rel="payment"`, Stripe) at
  `hono/src/index.ts:742`, `retry-after` (held early payment) at `:752`, and
  `cache-control: no-store` at `:754`.
- On a paid pass it emits `x-payment-response`, base64 JSON
  `{success, transaction, network, payer}`, at `hono/src/index.ts:1008`.

### 2. The 402 body, field by field

`hono/src/index.ts:755` returns `{ ...body, ...x402Body }`, which has two
dialects side by side.

- **Fareseal offer** (`core/src/pipeline.ts:205`, `buildOfferBody`):
  - `v: 1`
  - `price_usd` (decimal string)
  - `options[]`, one per enabled rail:
    `{method: "x402", network, pay_to, price_usd}` and/or
    `{method: "stripe-voucher", payment_link, credits, voucher_header}`
- **x402 v1** (`hono/src/index.ts:726-737`):
  - `x402Version: 1`
  - `error`: `"X-PAYMENT header is required"` (`:735`), or the reason text
    from the fixed `PAYMENT_ERRORS` table
  - `accepts: [requirement]` (`:736`). The requirement is built at
    `adapter-x402/src/index.ts:192-205`:
    - `scheme: "exact"`
    - `network` (`base-sepolia` | `base`)
    - `maxAmountRequired`, from `usdToAtomic(cfg.toll.price_usd)`
    - `resource`, the absolute request URL
    - `description`, a fixed text (`:198`)
    - `mimeType: "application/json"`
    - `payTo`
    - `asset`, the USDC contract
    - `maxTimeoutSeconds: 300` (`:179`)
    - `outputSchema: null`
    - `extra: {name, version}`, the EIP-712 domain
- **Payer may already have paid** (`no-transaction-id`, `settle-unconfirmed`):
  the 402 is error-only, `{x402Version: 1, error}`, with no `accepts` and no
  offer (`hono/src/index.ts:708-718`, R012).

**How this relates to the TunnelMind Data API's signed `GET /v1/pricing`:**
it doesn't. That route publishes the Data API's own price schedule, signed.
Fareseal's price is the site operator's `toll.price_usd` (default
`"0.001"`, 1000 USDC atomics). Fareseal's 402 is **unsigned** and never reads
`/v1/pricing`; the settle service it posts to receives the operator's
`price_usd` with each payment. Linking the two would be a pricing change and
is out of scope (open question Q6).

### 3. Differences: Fareseal (today) vs x402 v2 spec vs Cloudflare MG

| Item | Fareseal today (v1) | x402 v2 spec | Cloudflare MG | This PR, test mode on |
|---|---|---|---|---|
| Challenge header | `x-payment-required`, JSON requirement, deprecated (`adapter-x402:207`) | `PAYMENT-REQUIRED`, base64 `PaymentRequired`, "the canonical HTTP transport location" (http.md) | `PAYMENT-REQUIRED`, base64 JSON | **adds** `payment-required` on every offer 402, each rejection included; `x-payment-required` kept |
| Where the terms live | the JSON body (`accepts[]`) | headers only; "Response bodies are a server implementation concern" (http.md) | header; the example has no body | v1 body unchanged, byte for byte |
| `x402Version` | `1` | `2` | `2` | `2` in the header, `1` in the body |
| Top-level fields | `x402Version`, `error`, `accepts` | `x402Version`, `error?`, `resource` (ResourceInfo), `accepts`, `extensions?` (v2 spec 5.1.2) | `x402Version`, `resource{url,description,mimeType}`, `accepts` | `x402Version`, `error`, `resource{url,description,mimeType}`, `accepts`; no `extensions` |
| Requirement amount | `maxAmountRequired` | `amount` | `amount` (atomic; min 1000, max 100000000) | `amount` = the same atomics |
| Resource / description / mimeType | inside each requirement | moved to `resource` (ResourceInfo) | in `resource` | in `resource` |
| `outputSchema` | `null` (v1 requires the key) | gone | not listed | not sent in v2 |
| Network id | `base-sepolia` / `base` | CAIP-2: `eip155:84532` / `eip155:8453` (v2 spec 11.1) | CAIP-2 (docs show a placeholder). The CF agents page still says "`base-sepolia`" for testing | `eip155:84532` (test mode is base-sepolia only) |
| Asset | USDC address, `extra:{name,version}` | same, plus the reserved keys `extra.assetTransferMethod` and `extra.paymentFlow` (sec. 6.1); `eip3009` is the default for exact-evm | asset id (placeholder); USDC on Base per the beta blog | same address and `extra`; a buyer's `assetTransferMethod` other than `eip3009` is refused |
| `maxTimeoutSeconds` | 300 | required (example: 60) | required | 300 (unchanged) |
| Payment header | `X-PAYMENT` | `PAYMENT-SIGNATURE` | `PAYMENT-SIGNATURE` | **accepts** `PAYMENT-SIGNATURE` (v2 only); `X-PAYMENT` stays v1 only; both at once is refused |
| Payment payload | `{x402Version:1, scheme, network, payload}` | `{x402Version:2, resource?, accepted, payload, extensions?}`; `payload` is the same EIP-3009 `{signature, authorization}` (5.2.2) | same as the spec | `accepted` is checked against our offer (scheme, CAIP-2 network, payTo, asset), then the same authorization goes through the existing v1 `verifyProof` and settle path |
| Receipt header | `x-payment-response`, base64 `{success, transaction, network, payer}` | `PAYMENT-RESPONSE`, base64 `SettlementResponse` (`network` is CAIP-2; optional `errorReason`, `amount`, `extensions`) | `PAYMENT-RESPONSE`, made by the gateway after settle | `payment-response` with CAIP-2 `network` for a v2 payer; a v1 payer still gets `x-payment-response` |
| Failed settlement | 402 with the offer and `error` text; error-only for "maybe paid" | 402 + `PAYMENT-RESPONSE` `{success:false, errorReason, ...}` (http.md failure example); `settlement_pending` must carry the tx hash | not described for buyers | unchanged: a v2 payer gets `PAYMENT-REQUIRED` with `error`. "Maybe paid" stays error-only, with **no** `PAYMENT-REQUIRED` (Q3) |
| Malformed payment status | 402 | 400 "Invalid Payment" (http.md error table) | not described | unchanged, 402 (Q4) |
| When settle runs | Cloudflare binding: local verify → settle (the settle service runs the facilitator's verify + settle) → origin → respond. Verify-only bindings never settle. | `authorization` flow (default): verify → resource → settle → respond; at least one check before the resource (paraphrase of sec. 6.1) | verify → origin → settle → respond; not served if settle fails | unchanged (Q2) |
| Origin-side headers | n/a | n/a | `PAYMENT-CONTEXT` (signed JWT, gateway to origin), `PAYMENT-SETTLEMENT` (`upto` only) | n/a: buyers never see these; Fareseal is the origin and the gateway at once |
| Schemes | `exact` | `exact`, `upto`, ... | `exact`, `upto` | `exact` only |
| CORS | none set | SHOULD expose `PAYMENT-REQUIRED`/`PAYMENT-RESPONSE` and allow `PAYMENT-SIGNATURE` for browser clients (http.md "Browser clients") | not described | unchanged; Fareseal's buyers are crawlers, not pages (Q5) |
| Identity beside payment | Web Bot Auth, checked independently (see 5) | optional `http-message-signatures` extension: `registrationUrl`, `signatureSchemes`, `tags`; lists Cloudflare (`cloudflare:402`) with `ed25519` + `web-bot-auth` | MG docs: not mentioned; blog: sellers can "require agents to authenticate with Web Bot Auth" | unchanged; the extension is not advertised (Q7) |
| Pay instructions for agents | README "For agent developers", `examples/agent-client.ts` | none defined; discovery is facilitator-side (sec. 8, Bazaar) | none found (see the claims table) | `docs/AGENT-PAY.md`, a **DRAFT** (see 4) |

The reference client (`x402HTTPClient.ts`, `getPaymentRequiredResponse`)
reads the `PAYMENT-REQUIRED` header first. It falls back to the body only
when the body says `x402Version: 1`. So a v2-only buyer, which is what
Cloudflare's docs describe, finds nothing to pay on today's Fareseal 402
unless it also carries v1 support. That gap is the one this PR closes, in
test mode.

### 4. Agent-readable pay instructions

Fareseal publishes no `agent.md`, `llms.txt` or payment well-known path. Its
well-known paths are:

- `/.well-known/fareseal-site.json`, the site key vouching (`cli/src/cli.ts:79-93`)
- the maze prefix
- the free `/_fareseal/arrival` route, which shows a requester its own
  identity reading

Neither the x402 spec nor Cloudflare's docs name a file an agent should read
to learn how to pay. The spec's own answer is the 402 itself, plus
facilitator-side discovery (v2 spec sec. 8, `GET /discovery/resources`, the
Bazaar). Cloudflare's `llms.txt` is a docs index. This PR therefore adds a
repo doc, `docs/AGENT-PAY.md`, marked DRAFT, and does not serve it from any
path. Which path, if any, should serve it is Q1.

### 5. Web Bot Auth beside the payment header

Yes, one request can carry both, and they do not interact cryptographically.

- `identify()` runs first (`core/src/pipeline.ts:321`). It reads only
  `Signature`, `Signature-Input` and `Signature-Agent`
  (`hono/src/index.ts:461-469`).
- The payment step comes later (`pipeline.ts:383`).
- WBA's supported covered components are `@authority`, `@method`, `@path`,
  `@scheme` and `signature-agent` (`core/src/wba.ts:24-30`), so a WBA
  signature **cannot** cover `X-PAYMENT` or `PAYMENT-SIGNATURE`. Identity
  does not bind the payment, and the payment does not prove identity.
- A verified key that pays gets `recordPaid` (`pipeline.ts:385-387`), which
  clears its maze window. An anonymous payer passes the same way.
- `hono/test/x402-v2-test-mode.test.ts` shows a WBA-signed request carrying
  `PAYMENT-SIGNATURE` getting a 402 and then a 200.
- The spec's `http-message-signatures` extension, the mechanism for a server
  to tell a payer "sign with Web Bot Auth", is not advertised (Q7).

## What the PR changes (all behind `v2_test_mode`)

- `core/src/config.ts`: adds the `[toll.x402] v2_test_mode` boolean, default
  `false`. A ConfigError if it is set on any network but `base-sepolia`, in
  any mode.
- `adapter-x402`:
  - `CAIP2`
  - `buildPaymentRequiredV2`
  - `v2PaymentToV1`, which checks `accepted` against our offer, then returns
    the v1 `X-PAYMENT` value with the **same** signed authorization
  - `paymentResponseV2`
  - `encodeHeaderJson`
  - the `x402v2` hook bundle
- `hono`:
  - The optional `X402Adapter.v2`. With test mode on and no hooks,
    construction throws.
  - With test mode on: `PAYMENT-SIGNATURE` is read, `payment-required` is
    added to every offer 402, `payment-response` goes to a v2 payer, and
    five new refusal texts exist (`malformed-payment-signature`,
    `x402-version-mismatch`, `two-payment-headers`, `wrong-asset`,
    `unsupported-transfer-method`).
  - Both payment headers on one request get an error-only 402 (no
    `accepts`, no `payment-required`), like the "maybe paid" answers.
  - Any failure turning a v2 payment into the v1 value, a throwing hook
    included, is a refusal (402), never a pass.
  - `/_fareseal/arrival` shows `payment-signature` presence (never its
    value) in test mode.
  - With test mode off, `PAYMENT-SIGNATURE` is never read and no new header
    is sent.
- `cloudflare`: passes `v2: x402v2`. A v2 payment reaches the settle route
  in the v1 body it already accepts (`{payment, price_usd, resource}`, where
  `payment` is the v1 `X-PAYMENT` value), so the settle contract is
  unchanged.

## Open questions (nothing below is built on)

- **Q1. Where pay instructions live.** No spec or Cloudflare file exists. The
  agent.md claim is unverified. Options: serve the DRAFT at a free path, link
  it from the 402 (a `link` rel), or rely on the 402 alone. Josh decides the
  path and rewrites the prose.
- **Q2. Settle before serving.** Fareseal's Cloudflare binding settles
  *before* the origin runs. The spec's default flow and Cloudflare MG settle
  *after*. Settling first is stricter (the resource never runs unpaid). It
  is unclear whether a v2 buyer that expects `authorization` semantics needs
  `extra.paymentFlow` declared, since sec. 6.1 requires it only when "the
  resolved payment flow is not `authorization`". This is money semantics, so
  it is for the money ADR.
- **Q3. "Maybe paid" for a v2 payer.** Today this is an error-only 402 with
  no `PAYMENT-REQUIRED` and a v1 body `{x402Version: 1, error}` with no
  `accepts`. The reference client falls back to that body (it says
  `x402Version: 1`), parses it, and then finds no option to select, so it
  stops without signing again, which is the safe outcome. The spec's
  alternative is `PAYMENT-RESPONSE` `{success:false,
  errorReason:"settlement_pending", transaction}`, which needs the
  broadcast hash that the settle service does not return on a timeout.
- **Q4. 400 vs 402 for a malformed payment.** The http.md table says 400.
  Fareseal answers 402 with the offer. Changing it changes v1 behaviour and
  the maze ledger, so it is not done.
- **Q5. CORS.** It is only needed if browser pages are to pay a Fareseal
  site.
- **Q6. `/v1/pricing`.** Should a Fareseal 402 cite or be bound to a signed
  price schedule? That is a pricing change, held.
- **Q7. Identity extension.** Should Fareseal advertise
  `extensions["http-message-signatures"]` (`registrationUrl`, `ed25519`,
  `web-bot-auth`)? Which `registrationUrl` would it name?
- **Q8. A real Cloudflare buyer.** The test buyer is written from the spec
  and the reference client's header logic. It is not Cloudflare's client.
  Cloudflare MG is a US closed beta, and its docs do not mention testnets.
  Whether `@x402/fetch` as configured in Cloudflare's examples pays a
  base-sepolia 402 is unverified.
- **Q9. Mainnet and the settle service.** The settle service accepts v1
  payloads only. Turning v2 on for real money needs the pending decisions
  on x402 v2 and real-money payments, and the owner's word.
