import 'dotenv/config'

import { createChainContexts, sleep, type ChainContext } from './chain.js'
import { loadConfig, type Config } from './config.js'
import { errorMessage, logger } from './logger.js'
import { publishFundedIntents } from './publisher.js'
import { FileStore } from './store.js'
import { expirePastDeadlineIntents, reconcileVaultBalances, scanChainForFunding } from './watcher.js'

/**
 * Vault-funding watcher.
 *
 * Each cycle, per configured chain:
 *   1. scan incoming ERC-20 `Transfer` logs to watched vaults and mark any
 *      intent whose vault balance has reached `amountToSend`;
 *   2. publish and fund every intent that is waiting on the Portal;
 *   3. stop watching intents whose reward deadline has passed unfunded.
 *
 * Chains are processed sequentially, so a single instance never has two
 * transactions in flight from the same wallet and needs no nonce management of
 * its own. This example is written for one instance; see the README before
 * running several.
 */
async function main(): Promise<void> {
  const config = loadConfig()
  const store = await FileStore.open(config.STATE_FILE, config.INTENTS_FILE)
  const contexts = await createChainContexts(config)

  const abortController = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      logger.info('Shutdown signal received; finishing current cycle', { signal })
      abortController.abort()
    })
  }

  // Cold start: deposits that landed while this process was down sit behind the
  // scan cursor, so reconcile from current balances before the log loop begins.
  for (const context of contexts.values()) {
    await runStep('startup reconcile', context, () => reconcileVaultBalances(context, store, config))
  }

  while (!abortController.signal.aborted) {
    const activeChainIds = store.listActiveChainIds()

    for (const chainId of activeChainIds) {
      const context = contexts.get(chainId)
      if (!context) {
        logger.error('No RPC configured for a chain with watched intents; skipping', { chainId })
        continue
      }

      await runStep('scan', context, () => scanChainForFunding(context, store, config))
      await runStep('publish', context, () => publishFundedIntents(context, store, config))
      await runStep('expire', context, () => expirePastDeadlineIntents(store, chainId))
    }

    if (activeChainIds.length === 0) {
      logger.debug('No intents left to watch')
    }

    await sleep(config.POLL_INTERVAL_MS)
  }

  logger.info('Watcher stopped')
}

/**
 * Runs one pipeline step, keeping a failure on one chain from stopping the loop.
 * The next cycle retries: the scan cursor and intent states are durable, so no
 * work is lost by failing here.
 */
async function runStep(step: string, context: ChainContext, operation: () => Promise<void>): Promise<void> {
  try {
    await operation()
  } catch (error) {
    logger.error('Watcher step failed; continuing to next cycle', {
      step,
      chainId: context.chainId,
      error: errorMessage(error),
    })
  }
}

main().catch((error: unknown) => {
  logger.error('Watcher failed to start', { error: errorMessage(error) })
  process.exitCode = 1
})

export type { Config }
