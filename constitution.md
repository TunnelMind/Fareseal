# CONSTITUTION — Fareseal
*(working name — rename freely; nothing below depends on it)*

Non-negotiable principles. Every task, every generated file, every PR is checked against these.
Enforcement levels: **MUST** (violation = reject the code), **SHOULD** (deviation requires a written note in the PR).

## Article I — Zero Infrastructure
1. The package MUST run entirely on the operator's own infrastructure. No component may require a hosted TunnelMind service, a package-author-controlled service, a database server, or a message queue to perform its core function (detect → offer → verify → pass/consequence). Operator-configured third-party payment rails — the operator's own Stripe account, the operator's chosen chain RPC endpoint or x402 facilitator — are permitted for the payment options that require them; every such rail MUST be operator-keyed, adapter-isolated, and off the hot path for non-paying traffic.
2. All state MUST live in signed tokens (vouchers) or in-process memory. A persistent datastore MUST NOT be a requirement. In-memory LRU caches are permitted.
3. The Stripe webhook handler MUST ship *inside* the package, mounted on the operator's own app, using the operator's own Stripe keys. We host nothing.
4. Optional network calls (conduct-receipt reporting to a transparency log) MUST default to **off** and the package MUST be fully functional with them off, forever.

## Article II — Offer Before Consequence
5. The pipeline order is MANDATORY: identify → offer payment (402) → only then consequence (maze). An agent MUST NOT be sent to the maze unless it was first given a machine-readable offer and declined/ignored it, OR it presented forged/spoofed identity.
6. Humans MUST never be tolled or mazed. Ambiguous traffic MUST fail open (pass). False-positive on a human is the worst failure class in this system. A request carrying an x402 payment header (`X-PAYMENT` or `PAYMENT-SIGNATURE`) that Fareseal has not passed before its payment step is not ambiguous traffic. A fault in Fareseal's own code on such a request MUST fail closed and MUST NOT return origin bytes: with the normal 402 offer while the payment is neither known nor possibly settled, and with an error-only 402 once it is known or possibly settled (from the settle request until its answer is parsed, and on a retry of a payment already settled or in doubt). After a settled answer, the response MUST be released. If Fareseal's state cannot be built, any request carrying a payment header gets 503, never the origin, except `/robots.txt`, which always passes (II.7). When such a request reaches the payment step in toll mode with x402 enabled, it MUST NOT receive the origin's 2xx response unless its settle answered settled; the origin's non-2xx answers MAY pass to it uncharged. Free paths, observe mode, voucher passes, verified search and preview passes, humans, and sites without x402 pass as before, even when a payment header is present (except while the state cannot be built, above).
7. `free_paths` (at minimum `/robots.txt`, and anything the operator lists) MUST always pass for everyone, unconditionally, with one exception: when Fareseal's state cannot be built, free paths other than `/robots.txt` cannot be recognised, and a request to one of them carrying an x402 payment header then gets 503 (II.6). `/robots.txt` needs no state to recognise and always passes.

## Article III — Facts, Not Verdicts
8. Receipts record **observations** ("key X ignored a 402 at time T on N paths"), never judgments ("key X is malicious"). The package MUST NOT ship, fetch, or consume a blocklist.
9. Conduct receipts MUST contain request metadata only (key, path, timestamp, response class, user-agent string). Request/response **bodies MUST never be captured, logged, or transmitted**. A `SPOOF` receipt MUST NOT populate `agent_key` — an unverified claim proves nothing about the key's real holder, and anyone can send garbage signatures naming any key. The claimed key goes in `claimed_key`, explicitly labeled unverified.
10. All receipts MUST be RFC 8785 (JCS) canonicalized and Ed25519-signed, and MUST be verifiable offline by anyone holding the signer's public key. Conduct receipts and observe snapshots are signed by the site key. Paid-request receipts (`fareseal.paid_request/1`) and every other receipt Fareseal writes as an ADR-052 Signed Statement (a JCS payload in a COSE_Sign1 envelope) are signed by Fareseal's separate receipt key (ADR-053), never by the site key, and verify against that key's published entry.

## Article IV — Cryptography
11. Ed25519 only, via `@noble/ed25519`. No homemade crypto, no algorithm agility in v1.
12. Vouchers are **key-bound by default** (voucher names the agent's Web Bot Auth key; only proof-of-possession of that key spends it). Bearer vouchers are permitted only behind an explicit `bearer: true` config flag.
13. Agent identification uses **Web Bot Auth** (HTTP Message Signatures / RFC 9421 profile). A signature that is *cryptographically wrong* for the claimed key is treated as spoofing (consequence-eligible). A signature that is well-formed and cryptographically valid but *temporally stale* (expired, or `created` outside the clock-skew tolerance) MUST be treated as anonymous, not spoofing — clock skew is a fault, not a forgery, and mazing an honest agent over drift violates Article II. Absence of any signature is treated as anonymous (offer-eligible, never consequence-eligible on first contact).

## Article V — Honest Enforcement Claims
14. The stateless credit model is **soft enforcement**: parallel replay of a voucher can over-spend within its short lifetime. The README and code comments MUST state this plainly. It is economically sufficient at micro-prices; it is not a hard ledger. No task may add a database to "fix" this (see Article I).
15. x402 settlement configuration belongs to the operator. Documentation MUST NOT claim mainnet settlement status on behalf of anyone; example configs use testnet values.
16. Advertised numbers in docs (throughput, latency) MUST come from a committed benchmark script, or not appear.

## Article VI — Maze Hygiene
17. Maze content MUST be pre-generated static corpus (build-time), never inference at request time.
18. Every maze response MUST carry `X-Robots-Tag: noindex, nofollow`, maze paths MUST be under one configurable prefix, and the package MUST offer a robots.txt fragment disallowing that prefix. Poisoning the operator's SEO is a release-blocking bug.
19. Maze pages MUST be plausible but valueless, MUST NOT contain real site content, and MUST NOT impersonate real brands or people.

## Article VII — Code & Project Discipline
20. TypeScript strict mode; zero `any` in exported surfaces. Config validated with zod; invalid config MUST fail at startup with a message naming the bad key.
21. Every functional requirement in `spec.md` maps to at least one automated test. Acceptance scenarios are implemented as integration tests verbatim.
22. MIT license. No telemetry, no phone-home, no update checks.
23. Dependency budget: core package ≤ 5 runtime dependencies. Each new dependency requires a one-line justification in the PR.
24. ADR-before-implementation for any decision that contradicts `plan.md`; ADRs live in `docs/adr/`.

## What the door reads
`GET /_fareseal/arrival` (free, never tolled; `/_tollbooth/arrival` stays as an alias) returns to the requester what Fareseal read from their own request: one row per field with `name`, `value`, `read` (`value` / `presence only` / `not read`), `used_for`, `kept` and `present` (whether the field was sent). The reading is returned only to the requester and never stored (Article I). Secret headers are read for presence only, reporting `present` with value `null`, and the body reads `not read` (Article III). `kept` describes an ordinary request like this one; this arrival request itself is never recorded (the reading's `kept_scope` says so). `kept` is `no` for humans and free paths, `counter only` for verified search and preview passes (a counter, nothing of the request), and `agent ledger (ua, count, paths)` only for agent traffic recorded to the in-memory agent ledger; it comes from the same rule the ledger uses.

## Amendment
Changes to this constitution are a PR against this file, merged by the maintainer (Josh), before any code that depends on the change.
