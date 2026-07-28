import {
  BaseError,
  ContractFunctionRevertedError,
  getAddress,
  parseGwei,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'

import { portalAbi, RewardStatus, rewardStatusLabel } from './abi.js'
import { nestedErrorText, type ChainContext } from './chain.js'
import type { Config } from './config.js'
import { errorMessage, logger } from './logger.js'
import type { FileStore } from './store.js'
import type { IntentJson, WatchedIntent } from './types.js'

/**
 * Publish-and-fund step.
 *
 * An under-funded intent cannot be fulfilled, so partial funding is never
 * accepted on the source side.
 */
const ALLOW_PARTIAL_FUNDING = false

/**
 * Portal's custom error for an intent that has already been published. Anyone
 * can publish an intent, so seeing this means someone else got there first: the
 * correct response is to re-read the on-chain status and settle from it, not to
 * retry the same call.
 */
const INTENT_ALREADY_EXISTS_ERROR = 'IntentAlreadyExists'

/** Publishes every intent on this chain whose vault funding has been detected. */
export async function publishFundedIntents(
  context: ChainContext,
  store: FileStore,
  config: Config,
): Promise<void> {
  const now = Date.now()

  for (const intent of store.listIntents(['FUNDED'], context.chainId)) {
    if (intent.nextPublishAttemptAt && Date.parse(intent.nextPublishAttemptAt) > now) {
      continue
    }

    try {
      await publishIntent(context, store, config, intent)
    } catch (error) {
      await handlePublishFailure(context, store, config, intent, error)
    }
  }
}

async function publishIntent(
  context: ChainContext,
  store: FileStore,
  config: Config,
  intent: WatchedIntent,
): Promise<void> {
  // A transaction submitted in a previous run: wait for its receipt rather than
  // sending a second one for the same intent.
  if (intent.publishTxHash) {
    await awaitPublishReceipt(context, store, config, intent, intent.publishTxHash)
    return
  }

  const settled = await settleFromRewardStatus(context, store, intent)
  if (settled) {
    return
  }

  const portalAddress = getAddress(intent.sourcePortal)
  const args = [toContractIntent(intent.intent), ALLOW_PARTIAL_FUNDING] as const
  const value = BigInt(intent.intent.reward.nativeAmount)

  const gas = await estimatePublishGas(context, config, portalAddress, args, value)
  const feeOverrides = await resolveFeeOverrides(context.publicClient, config)

  const txHash = await context.walletClient.writeContract({
    account: context.walletClient.account!,
    chain: context.chain,
    address: portalAddress,
    abi: portalAbi,
    functionName: 'publishAndFund',
    args,
    value,
    gas,
    ...feeOverrides,
  })

  // Persist before waiting: a crash here must resume by awaiting this hash.
  await store.saveIntent(intent.intentHash, { publishTxHash: txHash })

  logger.info('Submitted publishAndFund', {
    chainId: context.chainId,
    intentHash: intent.intentHash,
    portalAddress,
    txHash,
    gas,
  })

  await awaitPublishReceipt(context, store, config, intent, txHash)
}

async function awaitPublishReceipt(
  context: ChainContext,
  store: FileStore,
  config: Config,
  intent: WatchedIntent,
  txHash: Hex,
): Promise<void> {
  const receipt = await context.publicClient.waitForTransactionReceipt({
    hash: txHash,
    timeout: config.RECEIPT_TIMEOUT_MS,
  })

  if (receipt.status === 'reverted') {
    // Clear the hash so the next attempt re-runs the preflight and resubmits.
    await store.saveIntent(intent.intentHash, { publishTxHash: undefined })
    throw new Error(`publishAndFund reverted on-chain: ${txHash}`)
  }

  await store.saveIntent(intent.intentHash, {
    state: 'PUBLISHED',
    publishedAt: new Date().toISOString(),
    publishTxHash: txHash,
    nextPublishAttemptAt: undefined,
  })

  logger.info('Intent published and funded', {
    chainId: context.chainId,
    intentHash: intent.intentHash,
    txHash,
    blockNumber: receipt.blockNumber,
  })
}

/**
 * On-chain preflight.
 *
 * Returns `true` when the intent reached a settled state without needing a
 * transaction, `false` when `publishAndFund` should be submitted.
 */
async function settleFromRewardStatus(
  context: ChainContext,
  store: FileStore,
  intent: WatchedIntent,
): Promise<boolean> {
  const status = await context.publicClient.readContract({
    address: getAddress(intent.sourcePortal),
    abi: portalAbi,
    functionName: 'getRewardStatus',
    args: [intent.intentHash],
  })

  switch (Number(status)) {
    case RewardStatus.Initial:
      return false

    case RewardStatus.Funded:
      // The reward is already funded, so the intent is published and funding it
      // again would revert. Settle without submitting.
      await store.saveIntent(intent.intentHash, {
        state: 'PUBLISHED',
        publishedAt: new Date().toISOString(),
        nextPublishAttemptAt: undefined,
      })
      logger.info('Intent already funded on-chain; settled without submitting', {
        chainId: context.chainId,
        intentHash: intent.intentHash,
      })
      return true

    case RewardStatus.Withdrawn:
      await store.saveIntent(intent.intentHash, {
        state: 'PUBLISHED',
        publishedAt: new Date().toISOString(),
        nextPublishAttemptAt: undefined,
      })
      logger.info('Reward already withdrawn on-chain; nothing left to publish', {
        chainId: context.chainId,
        intentHash: intent.intentHash,
      })
      return true

    case RewardStatus.Refunded:
      await store.saveIntent(intent.intentHash, {
        state: 'REFUNDED',
        nextPublishAttemptAt: undefined,
      })
      logger.warn('Reward already refunded on-chain; stopping', {
        chainId: context.chainId,
        intentHash: intent.intentHash,
      })
      return true

    default:
      throw new Error(`Unknown reward status ${rewardStatusLabel(Number(status))} for ${intent.intentHash}`)
  }
}

async function handlePublishFailure(
  context: ChainContext,
  store: FileStore,
  config: Config,
  intent: WatchedIntent,
  error: unknown,
): Promise<void> {
  const reason = revertErrorName(error) ?? errorMessage(error)

  // Someone else published first. Re-read the status and settle from it;
  // retrying the same call would only revert again.
  if (reason === INTENT_ALREADY_EXISTS_ERROR) {
    logger.warn('Intent already published by another party; reading on-chain status', {
      chainId: context.chainId,
      intentHash: intent.intentHash,
    })
    await store.saveIntent(intent.intentHash, { publishTxHash: undefined })
    await settleFromRewardStatus(context, store, { ...intent, publishTxHash: undefined })
    return
  }

  const attempts = intent.publishAttempts + 1

  if (attempts >= config.PUBLISH_MAX_ATTEMPTS) {
    await store.saveIntent(intent.intentHash, {
      state: 'FAILED',
      publishAttempts: attempts,
      failureReason: reason,
      nextPublishAttemptAt: undefined,
    })
    logger.error('Publish retries exhausted', {
      chainId: context.chainId,
      intentHash: intent.intentHash,
      vaultAddress: intent.vaultAddress,
      attempts,
      failureReason: reason,
      detail: nestedErrorText(error),
    })
    return
  }

  const delayMs = config.PUBLISH_RETRY_DELAYS_MS[attempts - 1] ?? config.PUBLISH_RETRY_DELAYS_MS.at(-1) ?? 15_000
  await store.saveIntent(intent.intentHash, {
    publishAttempts: attempts,
    failureReason: reason,
    nextPublishAttemptAt: new Date(Date.now() + delayMs).toISOString(),
  })

  logger.warn('Publish attempt failed; scheduling retry', {
    chainId: context.chainId,
    intentHash: intent.intentHash,
    attempts,
    delayMs,
    failureReason: reason,
  })
}

async function estimatePublishGas(
  context: ChainContext,
  config: Config,
  portalAddress: Address,
  args: readonly [ReturnType<typeof toContractIntent>, boolean],
  value: bigint,
): Promise<bigint> {
  const estimatedGas = await context.publicClient.estimateContractGas({
    address: portalAddress,
    abi: portalAbi,
    functionName: 'publishAndFund',
    args,
    account: context.senderAddress,
    value,
  })

  if (estimatedGas <= 0n) {
    throw new Error(`Invalid gas estimate for publishAndFund: ${estimatedGas}`)
  }

  const gasWithBuffer = multiplyByDecimalCeil(estimatedGas, config.GAS_LIMIT_MULTIPLIER)
  const maxGasLimit = BigInt(config.MAX_GAS_LIMIT)

  if (gasWithBuffer > maxGasLimit) {
    throw new Error(
      `Gas limit ${gasWithBuffer} exceeds MAX_GAS_LIMIT ${maxGasLimit} ` +
        `(estimate ${estimatedGas}, multiplier ${config.GAS_LIMIT_MULTIPLIER})`,
    )
  }

  return gasWithBuffer
}

type FeeOverrides =
  | { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
  | { gasPrice: bigint }

/**
 * Resolves fees and refuses to submit above the configured caps. Aborting is the
 * safe outcome: the vault stays funded and the next cycle retries at a calmer
 * gas price, whereas an uncapped submission can drain the sending wallet.
 */
async function resolveFeeOverrides(publicClient: PublicClient, config: Config): Promise<FeeOverrides> {
  const maxFeeCap = parseGwei(config.MAX_FEE_PER_GAS_GWEI.toString())
  const maxPriorityFeeCap = parseGwei(config.MAX_PRIORITY_FEE_PER_GAS_GWEI.toString())

  try {
    const { maxFeePerGas, maxPriorityFeePerGas } = await publicClient.estimateFeesPerGas()
    assertWithinCap('maxPriorityFeePerGas', maxPriorityFeePerGas, maxPriorityFeeCap)
    assertWithinCap('maxFeePerGas', maxFeePerGas, maxFeeCap)
    return { maxFeePerGas, maxPriorityFeePerGas }
  } catch (error) {
    if (error instanceof FeeCapExceededError) {
      throw error
    }
    // Pre-EIP-1559 chains do not serve a base fee; fall back to legacy pricing.
    const gasPrice = await publicClient.getGasPrice()
    assertWithinCap('gasPrice', gasPrice, maxFeeCap)
    return { gasPrice }
  }
}

class FeeCapExceededError extends Error {}

function assertWithinCap(label: string, value: bigint | undefined, cap: bigint): void {
  if (value !== undefined && value > cap) {
    throw new FeeCapExceededError(`${label} ${value} exceeds configured cap ${cap}`)
  }
}

/** Extracts the Solidity custom-error name from a reverted contract call, if any. */
function revertErrorName(error: unknown): string | undefined {
  if (!(error instanceof BaseError)) {
    return undefined
  }

  const revert = error.walk((inner) => inner instanceof ContractFunctionRevertedError)
  return revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined
}

function multiplyByDecimalCeil(value: bigint, multiplier: number): bigint {
  const scale = 1_000_000n
  const scaledMultiplier = BigInt(Math.ceil(multiplier * Number(scale)))
  return (value * scaledMultiplier + scale - 1n) / scale
}

/**
 * Converts the stored intent snapshot into the exact tuple `publishAndFund`
 * expects. The snapshot is used verbatim — re-deriving any field here would
 * change the intent hash and fund a different intent than the one the vault
 * address was derived from.
 */
function toContractIntent(intent: IntentJson) {
  return {
    destination: BigInt(intent.destination),
    route: {
      salt: intent.route.salt,
      deadline: BigInt(intent.route.deadline),
      portal: intent.route.portal,
      nativeAmount: BigInt(intent.route.nativeAmount),
      tokens: intent.route.tokens.map((token) => ({
        token: token.token,
        amount: BigInt(token.amount),
      })),
      calls: intent.route.calls.map((call) => ({
        target: call.target,
        data: call.data,
        value: BigInt(call.value),
      })),
    },
    reward: {
      deadline: BigInt(intent.reward.deadline),
      creator: intent.reward.creator,
      prover: intent.reward.prover,
      nativeAmount: BigInt(intent.reward.nativeAmount),
      tokens: intent.reward.tokens.map((token) => ({
        token: token.token,
        amount: BigInt(token.amount),
      })),
    },
  } as const
}
