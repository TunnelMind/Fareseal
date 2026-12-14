<!-- DRAFT: written by an agent for review. Josh rewrites public prose;
     nothing here is published or served from any path yet (see
     docs/x402-v2-cloudflare-diff.md, Q1). Facts below are from the code at
     the commit this file lands in. -->

# DRAFT: How an agent pays a Fareseal site

A `402 Payment Required` from a Fareseal site is an offer, not a block.
People in browsers are never charged. Paths the operator marks free stay
free.

## 1. Read the offer

Every 402 that offers a payment carries:

- `cache-control: no-store`
- a JSON body with two dialects side by side:
  - Fareseal's own: `v`, `price_usd`, `options[]`
  - x402 v1: `x402Version: 1`, `error`, `accepts[]`

If the site turned on x402 v2 test mode (testnet only), the 402 also has a
`PAYMENT-REQUIRED` header: base64 JSON with `x402Version: 2`, `resource`,
and `accepts[]`, where `network` is CAIP-2 (`eip155:84532`) and the price is
in `amount`.

## 2. Pay

Pick one rail.

- **x402 v1.** Sign an EIP-3009 `TransferWithAuthorization` for
  `accepts[0]`:
  - `to` = `payTo`
  - `value` ≥ `maxAmountRequired`
  - a validity window of at most `maxTimeoutSeconds`
  - the EIP-712 domain from `extra.name` and `extra.version`, the chain, and
    `asset`

  Send it as base64 JSON in `X-PAYMENT`. See `examples/agent-client.ts`.
- **x402 v2 (test mode sites only).** Build the same authorization from the
  `PAYMENT-REQUIRED` header. Send
  `{x402Version: 2, resource, accepted, payload}` as base64 JSON in
  `PAYMENT-SIGNATURE`. Send one payment header, never both.
- **Stripe voucher** (if offered). Buy through `payment_link`, collect the
  voucher from the success page, and send it in `Fareseal-Voucher`. Every
  answer carries the next voucher.

## 3. Read the answer

- `200`: the content. An x402 payment also gets a receipt, base64 JSON
  `{success, transaction, network, payer}`:
  - in `X-PAYMENT-RESPONSE` for a v1 payment
  - in `PAYMENT-RESPONSE` for a v2 one
- `402` with `error`: the reason, from a fixed list (for example `wrong
  payTo`, `authorization expired`, `nonce already used`).
  - With `retry-after`, send the **same** payment again after that many
    seconds.
- `402` whose error says **settlement status unconfirmed**: **do not sign a
  new payment.** Your money may already have moved. Send the same payment
  again, or contact the operator.

## 4. Identity (optional)

Signing requests with Web Bot Auth (`Signature`, `Signature-Input`,
`Signature-Agent`; tag `web-bot-auth`; key directory at
`/.well-known/http-message-signatures-directory`) lets the site recognise
your key across requests. It does not replace payment, and the signature does
not cover the payment header. A request may carry both.

## 5. See what the site saw

`GET /_fareseal/arrival` is free. It shows how the site read your request.
