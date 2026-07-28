import { z } from 'zod'
import type { Address, Hex } from 'viem'

const evmAddress = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'expected a 20-byte hex address')
  .transform((value) => value as Address)

const bytes32 = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, 'expected a 32-byte hex value')
  .transform((value) => value as Hex)

const hexData = z
  .string()
  .regex(/^0x([0-9a-fA-F]{2})*$/, 'expected hex-encoded calldata')
  .transform((value) => value as Hex)

/** uint256 / uint64 values are carried as decimal strings so nothing is lost to JS number precision. */
const uintString = z.string().regex(/^\d+$/, 'expected a base-10 unsigned integer string')

const tokenAmountSchema = z.object({
  token: evmAddress,
  amount: uintString,
})

const callSchema = z.object({
  target: evmAddress,
  data: hexData,
  value: uintString,
})

/** Mirrors the on-chain `Intent` struct accepted by `Portal.publishAndFund`. */
export const intentSchema = z.object({
  destination: uintString,
  route: z.object({
    salt: bytes32,
    deadline: uintString,
    portal: evmAddress,
    nativeAmount: uintString,
    tokens: z.array(tokenAmountSchema),
    calls: z.array(callSchema),
  }),
  reward: z.object({
    deadline: uintString,
    creator: evmAddress,
    prover: evmAddress,
    nativeAmount: uintString,
    tokens: z.array(tokenAmountSchema),
  }),
})

export type IntentJson = z.infer<typeof intentSchema>

/** Lifecycle of a single watched intent. */
export const WATCHED_INTENT_STATES = [
  /** Waiting for the vault to reach the required balance. */
  'WATCHING',
  /** Vault balance met the threshold; publish pending. */
  'FUNDED',
  /** Published and funded on-chain. */
  'PUBLISHED',
  /** The reward was refunded on-chain; there is nothing left to publish. */
  'REFUNDED',
  /** The reward deadline passed while the vault was still unfunded. */
  'EXPIRED',
  /** Publish attempts were exhausted. Needs a look. */
  'FAILED',
] as const

export type WatchedIntentState = (typeof WATCHED_INTENT_STATES)[number]

const TERMINAL_STATES = new Set<WatchedIntentState>(['PUBLISHED', 'REFUNDED', 'EXPIRED', 'FAILED'])

export function isTerminalState(state: WatchedIntentState): boolean {
  return TERMINAL_STATES.has(state)
}

/**
 * One intent under watch.
 *
 * `intent`, `intentHash`, `vaultAddress` and `sourcePortal` are a snapshot taken
 * when the intent was created. Publish must use this snapshot verbatim: it is
 * what makes the on-chain call target the same intent the vault address was
 * derived from. Never re-derive these from live config at publish time.
 */
export const watchedIntentSchema = z.object({
  /** Intent hash, as returned/derived when the intent was created. */
  intentHash: bytes32,
  /** Chain the vault and the Portal live on. */
  sourceChainId: z.number().int().positive(),
  /** Portal address the intent was created against. */
  sourcePortal: evmAddress,
  /** Vault address derived for this intent; the deposit destination being watched. */
  vaultAddress: evmAddress,
  /** ERC-20 the vault is funded in. Transfers of any other token are ignored. */
  sourceToken: evmAddress,
  /** Vault balance, in `sourceToken` base units, at or above which publishing is triggered. */
  amountToSend: uintString,
  /** Full intent struct passed to `publishAndFund`. */
  intent: intentSchema,

  // --- Mutable runtime fields, owned by the watcher ---
  state: z.enum(WATCHED_INTENT_STATES).default('WATCHING'),
  fundingDetectedAt: z.string().datetime().optional(),
  publishedAt: z.string().datetime().optional(),
  /** Persisted before the receipt is awaited so a restart resumes instead of resubmitting. */
  publishTxHash: bytes32.optional(),
  publishAttempts: z.number().int().nonnegative().default(0),
  /** Backoff gate; the publisher skips the record until this instant has passed. */
  nextPublishAttemptAt: z.string().datetime().optional(),
  failureReason: z.string().optional(),
})

export type WatchedIntent = z.infer<typeof watchedIntentSchema>

export const watchedIntentsFileSchema = z.array(watchedIntentSchema)

/** Persisted scan cursor: the last block fully scanned for a (chain, token) pair. */
export const scanCursorSchema = z.object({
  chainId: z.number().int().positive(),
  tokenAddress: evmAddress,
  lastScannedBlock: uintString,
})

export type ScanCursor = z.infer<typeof scanCursorSchema>

export const stateFileSchema = z.object({
  version: z.literal(1),
  cursors: z.array(scanCursorSchema).default([]),
  intents: z.array(watchedIntentSchema).default([]),
})

export type StateFile = z.infer<typeof stateFileSchema>
