import { erc20Abi, getAddress, type Address } from 'viem'

import { chunk, fetchIncomingTransferLogs, getSafeHeadBlockNumber, min, type ChainContext } from './chain.js'
import type { Config } from './config.js'
import { logger } from './logger.js'
import type { FileStore } from './store.js'
import type { WatchedIntent } from './types.js'

/**
 * Funding detection.
 *
 * Incoming ERC-20 `Transfer` logs to a watched vault are the trigger, not the
 * decision: a vault can be funded by several transfers, or topped up outside the
 * scanned window. Once a transfer touches a vault, the funding decision is made
 * from `balanceOf(vault)` read at the end block of the scanned window — a block
 * at or below the safe head, so the read is reorg-consistent with the logs that
 * produced it.
 */

/** Scans one chain for vault funding and transitions any newly funded intents. */
export async function scanChainForFunding(
  context: ChainContext,
  store: FileStore,
  config: Config,
): Promise<void> {
  const watching = store.listIntents(['WATCHING'], context.chainId)
  if (watching.length === 0) {
    return
  }

  const safeHead = await getSafeHeadBlockNumber(context.publicClient, config.FALLBACK_CONFIRMATION_BLOCKS)

  for (const [tokenAddress, intents] of groupBySourceToken(watching)) {
    const persistedCursor = store.getCursor(context.chainId, tokenAddress)
    const coldStart = safeHead - BigInt(config.COLD_START_LOOKBACK_BLOCKS)
    const cursor = persistedCursor ?? (coldStart > 0n ? coldStart : 0n)

    const fromBlock = cursor + 1n
    if (fromBlock > safeHead) {
      continue
    }
    const toBlock = min(safeHead, fromBlock + BigInt(config.MAX_BLOCKS_PER_SCAN) - 1n)

    const vaultAddresses = [...new Set(intents.map((intent) => getAddress(intent.vaultAddress)))]
    const touchedVaults = new Set<Address>()

    for (const addressChunk of chunk(vaultAddresses, config.ADDRESS_CHUNK_SIZE)) {
      const logs = await fetchIncomingTransferLogs(
        context.publicClient,
        config,
        tokenAddress,
        addressChunk,
        fromBlock,
        toBlock,
      )
      for (const log of logs) {
        touchedVaults.add(getAddress(log.to))
      }
    }

    logger.debug('Scanned transfer logs', {
      chainId: context.chainId,
      tokenAddress,
      fromBlock,
      toBlock,
      watchedVaults: vaultAddresses.length,
      touchedVaults: touchedVaults.size,
    })

    for (const intent of intents) {
      if (!touchedVaults.has(getAddress(intent.vaultAddress))) {
        continue
      }
      await evaluateVaultFunding(context, store, intent, toBlock)
    }

    // Advance only after every touched vault in this window has been evaluated,
    // so a crash mid-window re-scans instead of skipping deposits.
    await store.setCursor(context.chainId, tokenAddress, toBlock)
  }
}

/**
 * Reads current vault balances directly and transitions anything already funded.
 *
 * Run this at startup: transfers that landed while the watcher was down, or
 * before an intent was added to the seed file, are behind the scan cursor and
 * would otherwise never be seen. It is also a reasonable safety net to run on a
 * slow timer, since it does not depend on log queries at all.
 */
export async function reconcileVaultBalances(
  context: ChainContext,
  store: FileStore,
  config: Config,
): Promise<void> {
  const watching = store.listIntents(['WATCHING'], context.chainId)
  if (watching.length === 0) {
    return
  }

  const blockNumber = await getSafeHeadBlockNumber(context.publicClient, config.FALLBACK_CONFIRMATION_BLOCKS)

  for (const intent of watching) {
    await evaluateVaultFunding(context, store, intent, blockNumber)
  }
}

/**
 * Stops watching intents whose reward deadline has passed without the vault
 * reaching the required balance. After the deadline the depositor can reclaim
 * the funds, so there is nothing left for this watcher to publish.
 */
export async function expirePastDeadlineIntents(store: FileStore, chainId: number): Promise<void> {
  const nowSeconds = BigInt(Math.floor(Date.now() / 1000))

  for (const intent of store.listIntents(['WATCHING'], chainId)) {
    if (BigInt(intent.intent.reward.deadline) >= nowSeconds) {
      continue
    }

    await store.saveIntent(intent.intentHash, { state: 'EXPIRED' })
    logger.warn('Reward deadline passed with vault unfunded; no longer watching', {
      chainId,
      intentHash: intent.intentHash,
      vaultAddress: intent.vaultAddress,
      rewardDeadline: intent.intent.reward.deadline,
    })
  }
}

/**
 * Compares the vault balance against `amountToSend` and transitions to `FUNDED`
 * once the threshold is met. A partially funded vault is left in place to be
 * topped up: an under-funded intent is not publishable.
 */
async function evaluateVaultFunding(
  context: ChainContext,
  store: FileStore,
  intent: WatchedIntent,
  blockNumber: bigint,
): Promise<void> {
  const vaultAddress = getAddress(intent.vaultAddress)
  const balance = await context.publicClient.readContract({
    address: getAddress(intent.sourceToken),
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [vaultAddress],
    blockNumber,
  })

  const requiredAmount = BigInt(intent.amountToSend)
  if (balance < requiredAmount) {
    logger.debug('Vault below required funding threshold', {
      chainId: context.chainId,
      intentHash: intent.intentHash,
      vaultAddress,
      balance,
      requiredAmount,
    })
    return
  }

  await store.saveIntent(intent.intentHash, {
    state: 'FUNDED',
    fundingDetectedAt: new Date().toISOString(),
  })

  logger.info('Vault funding detected', {
    chainId: context.chainId,
    intentHash: intent.intentHash,
    vaultAddress,
    balance,
    requiredAmount,
    blockNumber,
  })
}

function groupBySourceToken(intents: readonly WatchedIntent[]): Map<Address, WatchedIntent[]> {
  const groups = new Map<Address, WatchedIntent[]>()

  for (const intent of intents) {
    const tokenAddress = getAddress(intent.sourceToken)
    const existing = groups.get(tokenAddress)
    if (existing) {
      existing.push(intent)
    } else {
      groups.set(tokenAddress, [intent])
    }
  }

  return groups
}
