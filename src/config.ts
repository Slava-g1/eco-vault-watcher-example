import { z } from 'zod'

/**
 * Environment-driven configuration.
 *
 * Every value is read from the environment and validated at startup so a
 * misconfigured deployment fails immediately rather than mid-publish. No
 * secrets, endpoints or addresses are baked into this repository.
 */

const numberFromEnv = (fallback: number, min: number, max: number) =>
  z.coerce.number().refine((value) => Number.isFinite(value) && value >= min && value <= max, {
    message: `expected a number between ${min} and ${max}`,
  }).default(fallback)

const intFromEnv = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback)

const rpcUrlsSchema = z
  .string()
  .min(1, 'RPC_URLS is required')
  .transform((raw, ctx): Record<number, string> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      ctx.addIssue({ code: 'custom', message: 'RPC_URLS must be a JSON object of {"<chainId>": "<url>"}' })
      return z.NEVER
    }

    const entries = z
      .record(z.string().regex(/^\d+$/), z.url({ protocol: /^https?$/ }))
      .safeParse(parsed)

    if (!entries.success) {
      ctx.addIssue({ code: 'custom', message: 'RPC_URLS must map numeric chain ids to http(s) URLs' })
      return z.NEVER
    }

    return Object.fromEntries(Object.entries(entries.data).map(([chainId, url]) => [Number(chainId), url]))
  })

const delaysSchema = z
  .string()
  .default('1000,5000,15000')
  .transform((raw, ctx): number[] => {
    const parsed = raw
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((value) => Number.isFinite(value) && value >= 0)

    if (parsed.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'PUBLISH_RETRY_DELAYS_MS must be a comma-separated list of ms values' })
      return z.NEVER
    }

    return parsed
  })

const envSchema = z.object({
  /** JSON map of chain id to RPC URL, e.g. {"8453":"https://<your-provider>"}. */
  RPC_URLS: rpcUrlsSchema,

  /**
   * Key for the wallet that signs `publishAndFund`. Kept out of the codebase and
   * out of logs. If you manage keys elsewhere, drop this and build the account in
   * `src/chain.ts` from your own source instead.
   */
  SENDER_PRIVATE_KEY: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, 'SENDER_PRIVATE_KEY must be a 32-byte hex key'),

  /** Seed file of intents to watch. Read-only; runtime state is written to STATE_FILE. */
  INTENTS_FILE: z.string().default('./data/intents.json'),
  /** Durable watcher state: scan cursors plus per-intent lifecycle. */
  STATE_FILE: z.string().default('./data/state.json'),

  /** Delay between scan cycles. */
  POLL_INTERVAL_MS: intFromEnv(15_000, 1_000, 3_600_000),
  /**
   * Reorg buffer used only when the RPC provider does not serve the `safe`
   * block tag. Size it to the source chain's reorg depth.
   */
  FALLBACK_CONFIRMATION_BLOCKS: intFromEnv(20, 0, 10_000),
  /** Blocks scanned per cycle per (chain, token) pair. Bounds catch-up work after downtime. */
  MAX_BLOCKS_PER_SCAN: intFromEnv(2_000, 1, 100_000),
  /** Sub-window size for a single `eth_getLogs` call; keeps busy tokens under provider result caps. */
  GET_LOGS_BLOCK_CHUNK_SIZE: intFromEnv(500, 1, 100_000),
  /** Vault addresses per `eth_getLogs` filter. Large OR filters are provider-dependent. */
  ADDRESS_CHUNK_SIZE: intFromEnv(200, 1, 1_000),
  /** Cold-start cursor seed: how far back to look the first time a (chain, token) pair is scanned. */
  COLD_START_LOOKBACK_BLOCKS: intFromEnv(5_000, 0, 1_000_000),
  /** Attempts and backoff for a transient `eth_getLogs` failure. */
  GET_LOGS_RETRY_COUNT: intFromEnv(3, 0, 10),
  GET_LOGS_RETRY_BACKOFF_MS: intFromEnv(1_000, 0, 60_000),

  /** Buffer applied on top of `estimateContractGas` to absorb under-estimates. */
  GAS_LIMIT_MULTIPLIER: numberFromEnv(1.5, 1, 5),
  /** Hard ceiling applied after the multiplier. Guards the sending wallet against runaway estimates. */
  MAX_GAS_LIMIT: intFromEnv(500_000, 21_000, 30_000_000),
  /** Fee caps. A submission is aborted rather than sent above these. */
  MAX_FEE_PER_GAS_GWEI: numberFromEnv(100, 0.000_000_001, 100_000),
  MAX_PRIORITY_FEE_PER_GAS_GWEI: numberFromEnv(5, 0, 100_000),
  /** Receipt wait budget for a submitted publish transaction. */
  RECEIPT_TIMEOUT_MS: intFromEnv(120_000, 1_000, 1_800_000),

  /** Publish retry budget. Every attempt re-runs the on-chain preflight first. */
  PUBLISH_MAX_ATTEMPTS: intFromEnv(3, 1, 10),
  PUBLISH_RETRY_DELAYS_MS: delaysSchema,
})

export type Config = z.infer<typeof envSchema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env)

  if (!result.success) {
    // Report field names and messages only. Never echo the values back: the
    // environment holds the signing key.
    const issues = result.error.issues
      .map((issue) => `  ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n')
    throw new Error(`Invalid configuration:\n${issues}`)
  }

  return result.data
}
