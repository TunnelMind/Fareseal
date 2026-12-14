// SPDX-License-Identifier: MIT
// fareseal.toml -> FaresealConfig, the one config every binding reads.
// The operator writes the file, so it is trusted for intent but not for
// shape: every table is a zod strictObject (an unknown or misspelled key is
// an error, never ignored), durations and paths are validated, and
// tollModeProblems checks the cross-field rules a schema cannot express.
// Fails closed: parseConfig returns a complete config (absent optional keys
// take the schema's defaults) or throws ConfigError naming every problem by
// path, so a half-valid file can never start a binding.
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

/**
 * Invalid configuration. Startup must not proceed past this — parseConfig
 * either returns a complete validated config or throws, so a partial start
 * is impossible by construction (AC-1.3).
 */
export class ConfigError extends Error {
  override name = "ConfigError";
}

const DURATION_RE = /^([0-9]+)(ms|s|m|h|d)$/;
const UNIT_MS = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
} as const;

/** Duration strings ("300s", "10m", "30d") validate as such and parse to milliseconds. */
function duration(defaultValue: string) {
  return z
    .string()
    .regex(DURATION_RE, `expected a duration like "300s", "10m" or "30d"`)
    .transform((s) => {
      const match = DURATION_RE.exec(s);
      if (!match) throw new Error("unreachable: regex-validated");
      const unit = (match[2] ?? "ms") as keyof typeof UNIT_MS;
      return Number(match[1] ?? "0") * UNIT_MS[unit];
    })
    .prefault(defaultValue);
}

const absolutePath = z.string().startsWith("/");

/**
 * The x402 networks the adapter has an EIP-712 domain for. A name outside
 * this list fails config validation, so a typo stops the site at startup
 * instead of at the first offer. adapter-x402's NETWORKS is typed against it.
 */
export const X402_NETWORKS = ["base-sepolia", "base"] as const;

const x402Schema = z
  .strictObject({
    enabled: z.boolean().prefault(true),
    network: z.enum(X402_NETWORKS).prefault("base-sepolia"),
    pay_to: z.string().prefault(""),
    /**
     * Clock drift tolerated by the local check on validAfter/validBefore; the
     * facilitator applies its own clock. Offers still advertise 300 s.
     */
    skew_tolerance: duration("60s"),
    /**
     * TEST MODE ONLY (base-sepolia, refused on any other network): also speak
     * x402 v2 as Cloudflare's Monetization Gateway buyers do - a
     * PAYMENT-REQUIRED header on every 402, PAYMENT-SIGNATURE accepted as the
     * payment, PAYMENT-RESPONSE on the paid answer. Off by default; with it
     * off nothing on the payment path changes (PAYMENT-SIGNATURE is not
     * read, no new header is sent); the /_fareseal/arrival reading lists
     * payment-signature as "not read". See docs/x402-v2-cloudflare-diff.md.
     */
    v2_test_mode: z.boolean().prefault(false),
  })
  .prefault({});

const stripeSchema = z
  .strictObject({
    enabled: z.boolean().prefault(false),
    payment_link: z.string().prefault(""),
    webhook_secret: z.string().prefault(""),
    bearer: z.boolean().prefault(false),
    credits_per_purchase: z.number().int().positive().prefault(5000),
    voucher_ttl: duration("30d"),
    redeem_ttl: duration("15m"),
  })
  .prefault({});

const tollSchema = z
  .strictObject({
    price_usd: z
      .string()
      .regex(/^[0-9]+(\.[0-9]+)?$/, `expected a decimal string like "0.001"`)
      .prefault("0.001"),
    offer_grace: z.number().int().nonnegative().prefault(3),
    window: duration("10m"),
    x402: x402Schema,
    stripe: stripeSchema,
  })
  .prefault({});

/** Pre-rename maze prefix: still served, noindex, and Disallowed (GATE 0 Q2). Removed in 3.0.0. */
export const LEGACY_MAZE_PREFIX = "/.well-known/tollbooth-maze";

/** Every prefix the maze answers on: the configured one plus the legacy alias. */
export function mazePrefixes(prefix: string): string[] {
  return prefix === LEGACY_MAZE_PREFIX
    ? [prefix]
    : [prefix, LEGACY_MAZE_PREFIX];
}

const mazeSchema = z
  .strictObject({
    enabled: z.boolean().prefault(true),
    prefix: absolutePath.prefault("/.well-known/fareseal-maze"),
    corpus_path: z.string().min(1).prefault("./maze-corpus"),
    maze_delay_ms: z.number().int().nonnegative().prefault(800),
    page_bytes_max: z.number().int().positive().prefault(4096),
  })
  .prefault({});

const limitsSchema = z
  .strictObject({
    agent_ledger_max: z.number().int().positive().prefault(50_000),
    jti_lru_max: z.number().int().positive().prefault(100_000),
    replay_window: z.number().int().positive().prefault(2),
  })
  .prefault({});

const configSchema = z.strictObject({
  mode: z.enum(["observe", "toll"]).prefault("observe"),
  site_key_path: z.string().min(1).prefault("./fareseal.key"),
  free_paths: z.array(absolutePath).prefault(["/robots.txt", "/favicon.ico"]),
  /** B009 opt-in pass for verified crawlers; empty (the default) is OFF.
   *  "search": Googlebot/bingbot from the vendored operator IP ranges.
   *  "preview": link-preview bots, by UA, on HTML page requests only. */
  pass_verified: z.array(z.enum(["search", "preview"])).prefault([]),
  report: z.boolean().prefault(false),
  report_url: z
    .string()
    .regex(/^https?:\/\//, "must be an http(s) URL")
    .optional(),
  report_token: z.string().prefault(""),
  /** The domain that vouches for this site key via /.well-known/fareseal-site.json.
   *  The old /.well-known/tollbooth-site.json is tried only when fareseal-site.json returns 404, until 3.0.0;
   *  any other failure of the fareseal file throws.
   *  Sent as a CLAIM with every report; a commons only believes it after fetching the file. */
  report_domain: z.string().prefault(""),
  wba_skew_tolerance: duration("60s"),
  toll: tollSchema,
  maze: mazeSchema,
  limits: limitsSchema,
});

/** Validated config. All duration keys hold milliseconds after parsing. */
export type FaresealConfig = z.output<typeof configSchema>;
/** @deprecated Renamed FaresealConfig on 2026-11-10; removed in 3.0.0. */
export type TollboothConfig = FaresealConfig;

/** Cross-field rules zod's per-key schema cannot express; same key-naming contract. */
function tollModeProblems(cfg: FaresealConfig): string[] {
  if (cfg.mode !== "toll") return [];
  const problems: string[] = [];
  if (!cfg.toll.x402.enabled && !cfg.toll.stripe.enabled)
    problems.push(
      "toll: toll mode requires at least one enabled payment option (x402 or stripe)",
    );
  if (cfg.toll.x402.enabled && cfg.toll.x402.pay_to === "")
    problems.push(
      "toll.x402.pay_to: required when x402 is enabled in toll mode",
    );
  if (cfg.toll.stripe.enabled && cfg.toll.stripe.payment_link === "")
    problems.push("toll.stripe.payment_link: required when stripe is enabled");
  if (cfg.toll.stripe.enabled && cfg.toll.stripe.webhook_secret === "")
    problems.push(
      "toll.stripe.webhook_secret: required when stripe is enabled",
    );
  return problems;
}

/**
 * x402 v2 is test mode only until the money ADR is accepted: it may run on
 * the testnet, never where a payment moves real money. Checked in every
 * mode, so an observe-mode file cannot carry a mainnet test flag into toll.
 */
function x402TestModeProblems(cfg: FaresealConfig): string[] {
  if (cfg.toll.x402.v2_test_mode && cfg.toll.x402.network !== "base-sepolia")
    return [
      `toll.x402.v2_test_mode: test mode runs on base-sepolia only (network is "${cfg.toll.x402.network}")`,
    ];
  return [];
}

/**
 * Parse and validate TOML config source. Throws ConfigError naming every
 * offending key (AC-1.3); returns the complete config with plan §5 defaults
 * applied for every omitted key (FR-10).
 */
export function parseConfig(source: string): FaresealConfig {
  let raw: unknown;
  try {
    raw = parseToml(source);
  } catch (error) {
    throw new ConfigError(
      `invalid config: TOML parse error: ${(error as Error).message}`,
    );
  }
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    });
    throw new ConfigError(`invalid config: ${issues.join("; ")}`);
  }
  const problems = [
    ...x402TestModeProblems(result.data),
    ...tollModeProblems(result.data),
  ];
  if (problems.length > 0)
    throw new ConfigError(`invalid config: ${problems.join("; ")}`);
  return result.data;
}
