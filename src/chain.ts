import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  parseAbiItem,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

import type { Config } from './config.js'
import { errorMessage, logger } from './logger.js'

export const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')

export type TransferLog = {
  tokenAddress: Address
  to: Address
  value: bigint
  blockNumber: bigint
  txHash: Hex
}

export type ChainContext = {
  chainId: number
  chain: Chain
  publicClient: PublicClient
  walletClient: WalletClient
  senderAddress: Address
}

/**
 * Builds one public/wallet client pair per configured chain and verifies that
 * each RPC endpoint actually serves the chain id it is mapped to. A mismatched
 * endpoint would otherwise publish against the wrong network.
 */
export async function createChainContexts(config: Config): Promise<Map<number, ChainContext>> {
  // `privateKeyToAccount` keeps the key in process memory, which is fine for a
  // reference run. Swap in whichever viem-compatible account your own key
  // handling provides; nothing below depends on how the account is created.
  const account = privateKeyToAccount(config.SENDER_PRIVATE_KEY as Hex)
  const contexts = new Map<number, ChainContext>()

  for (const [chainIdKey, rpcUrl] of Object.entries(config.RPC_URLS)) {
    const chainId = Number(chainIdKey)
    const chain = defineChain({
      id: chainId,
      // Metadata only; substitute the canonical chain object from `viem/chains`
      // if you want richer formatting or chain-specific fee behaviour.
      name: `chain-${chainId}`,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    })

    const publicClient = createPublicClient({ chain, transport: http(rpcUrl) })
    const reportedChainId = await publicClient.getChainId()
    if (reportedChainId !== chainId) {
      throw new Error(
        `RPC endpoint for chain ${chainId} reports chain id ${reportedChainId}; refusing to start`,
      )
    }

    contexts.set(chainId, {
      chainId,
      chain,
      publicClient: publicClient as PublicClient,
      walletClient: createWalletClient({ account, chain, transport: http(rpcUrl) }),
      senderAddress: account.address,
    })
  }

  logger.info('Chain clients ready', {
    chainIds: [...contexts.keys()],
    senderAddress: account.address,
  })

  return contexts
}

/**
 * Resolves a reorg-safe head: prefer the provider-native `safe` block tag, and
 * fall back to `latest - confirmations` when the provider does not serve it.
 */
export async function getSafeHeadBlockNumber(
  publicClient: PublicClient,
  fallbackConfirmationBlocks: number,
): Promise<bigint> {
  try {
    const safeBlock = await publicClient.getBlock({ blockTag: 'safe' })
    if (safeBlock.number !== null) {
      return safeBlock.number
    }
    logger.debug('Safe block tag returned no block number; falling back to confirmations')
  } catch (error) {
    logger.debug('Safe block tag unavailable; falling back to confirmations', { error: errorMessage(error) })
  }

  const latestBlock = await publicClient.getBlockNumber()
  const confirmations = BigInt(Math.max(0, fallbackConfirmationBlocks))
  return latestBlock > confirmations ? latestBlock - confirmations : 0n
}

/**
 * Fetches incoming ERC-20 `Transfer` logs for a bounded set of vault addresses.
 *
 * The window is split into fixed sub-ranges first, then an individual sub-range
 * is bisected on demand when the provider rejects the query for range or result
 * size. Non-limit errors propagate unchanged so real failures are not masked.
 */
export async function fetchIncomingTransferLogs(
  publicClient: PublicClient,
  config: Config,
  tokenAddress: Address,
  vaultAddresses: readonly Address[],
  fromBlock: bigint,
  toBlock: bigint,
): Promise<TransferLog[]> {
  if (vaultAddresses.length === 0 || fromBlock > toBlock) {
    return []
  }

  const logs: TransferLog[] = []
  const chunkSize = BigInt(config.GET_LOGS_BLOCK_CHUNK_SIZE)

  for (let cursor = fromBlock; cursor <= toBlock; cursor += chunkSize) {
    const rangeEnd = min(toBlock, cursor + chunkSize - 1n)
    logs.push(
      ...(await fetchRangeWithAdaptiveSplit(publicClient, config, tokenAddress, vaultAddresses, cursor, rangeEnd)),
    )
  }

  return logs
}

async function fetchRangeWithAdaptiveSplit(
  publicClient: PublicClient,
  config: Config,
  tokenAddress: Address,
  vaultAddresses: readonly Address[],
  fromBlock: bigint,
  toBlock: bigint,
): Promise<TransferLog[]> {
  try {
    return await withRetry(config, async () => {
      const logs = await publicClient.getLogs({
        address: tokenAddress,
        event: transferEvent,
        args: { to: [...vaultAddresses] },
        fromBlock,
        toBlock,
      })

      const normalized: TransferLog[] = []
      let dropped = 0

      for (const log of logs) {
        if (
          log.args.to === undefined ||
          log.args.value === undefined ||
          log.blockNumber === null ||
          log.transactionHash === null
        ) {
          dropped += 1
          continue
        }

        normalized.push({
          tokenAddress,
          to: log.args.to,
          value: log.args.value,
          blockNumber: log.blockNumber,
          txHash: log.transactionHash,
        })
      }

      if (dropped > 0) {
        logger.warn('Dropped malformed transfer logs', { tokenAddress, fromBlock, toBlock, dropped })
      }

      return normalized
    })
  } catch (error) {
    if (!isGetLogsRangeLimitError(error) || fromBlock === toBlock) {
      throw error
    }

    const midpoint = fromBlock + (toBlock - fromBlock) / 2n
    logger.warn('Splitting eth_getLogs range after provider limit error', {
      tokenAddress,
      fromBlock,
      toBlock,
      error: errorMessage(error),
    })

    const left = await fetchRangeWithAdaptiveSplit(
      publicClient,
      config,
      tokenAddress,
      vaultAddresses,
      fromBlock,
      midpoint,
    )
    const right = await fetchRangeWithAdaptiveSplit(
      publicClient,
      config,
      tokenAddress,
      vaultAddresses,
      midpoint + 1n,
      toBlock,
    )
    return [...left, ...right]
  }
}

/** Detects provider `eth_getLogs` limit errors (result-size or range-size constraints). */
function isGetLogsRangeLimitError(error: unknown): boolean {
  const text = nestedErrorText(error).toLowerCase()
  if (!text) {
    return false
  }

  return (
    text.includes('-32005') ||
    text.includes('-32020') ||
    text.includes('response too large') ||
    text.includes('log response size exceeded') ||
    text.includes('query returned more than') ||
    text.includes('too many logs') ||
    text.includes('result set too large') ||
    (text.includes('block range') &&
      (text.includes('too large') || text.includes('too wide') || text.includes('exceeds')))
  )
}

/** Flattens an error and its `cause` chain into searchable text. */
export function nestedErrorText(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  let depth = 0

  while (current !== undefined && current !== null && depth < 10) {
    if (current instanceof Error) {
      parts.push(current.name, current.message)
      current = (current as { cause?: unknown }).cause
    } else if (typeof current === 'string') {
      parts.push(current)
      current = undefined
    } else if (typeof current === 'object') {
      const record = current as Record<string, unknown>
      if (typeof record.shortMessage === 'string') {
        parts.push(record.shortMessage)
      }
      if (typeof record.details === 'string') {
        parts.push(record.details)
      }
      current = record.cause
    } else {
      current = undefined
    }
    depth += 1
  }

  return parts.filter(Boolean).join(' ')
}

async function withRetry<T>(config: Config, operation: () => Promise<T>): Promise<T> {
  const maxAttempts = config.GET_LOGS_RETRY_COUNT + 1
  let lastError: unknown

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      // Range/result-size errors are handled by bisection, not by retrying the
      // same oversized query.
      if (attempt === maxAttempts || isGetLogsRangeLimitError(error)) {
        break
      }
      await sleep(config.GET_LOGS_RETRY_BACKOFF_MS * attempt)
    }
  }

  throw lastError instanceof Error ? lastError : new Error('eth_getLogs retries exhausted')
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

export function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}
