import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { getAddress, type Address } from 'viem'

import { logger } from './logger.js'
import {
  isTerminalState,
  stateFileSchema,
  watchedIntentsFileSchema,
  type StateFile,
  type WatchedIntent,
  type WatchedIntentState,
} from './types.js'

/**
 * File-backed store for watcher state.
 *
 * Deliberately simple so the example runs with no infrastructure. Swap this
 * class for your own database and the rest of the watcher is unchanged; the
 * only requirements are:
 *
 *  - `saveIntent` must be durable before the corresponding transaction is sent,
 *    so a crash between submit and receipt does not resubmit.
 *  - `setCursor` must only advance after every log in the scanned window has
 *    been handled, so a crash mid-window re-scans rather than skips.
 */
export class FileStore {
  private state: StateFile = { version: 1, cursors: [], intents: [] }

  private constructor(private readonly stateFilePath: string) {}

  static async open(stateFilePath: string, intentsFilePath: string): Promise<FileStore> {
    const store = new FileStore(stateFilePath)
    await store.load(intentsFilePath)
    return store
  }

  private async load(intentsFilePath: string): Promise<void> {
    const persisted = await readJsonIfExists(this.stateFilePath)
    if (persisted !== undefined) {
      this.state = stateFileSchema.parse(persisted)
    }

    const seeds = await readJsonIfExists(intentsFilePath)
    if (seeds === undefined) {
      logger.warn('No intents seed file found; watching only previously persisted intents', {
        intentsFilePath,
        watchedIntents: this.state.intents.length,
      })
      return
    }

    // Seeds are additive: an intent already under watch keeps its runtime state
    // so restarts never rewind a record to PENDING.
    let added = 0
    for (const seed of watchedIntentsFileSchema.parse(seeds)) {
      if (this.findIntent(seed.intentHash)) {
        continue
      }
      this.state.intents.push(seed)
      added += 1
    }

    if (added > 0) {
      await this.flush()
    }

    logger.info('Loaded watcher state', {
      watchedIntents: this.state.intents.length,
      newFromSeedFile: added,
      cursors: this.state.cursors.length,
    })
  }

  findIntent(intentHash: string): WatchedIntent | undefined {
    return this.state.intents.find((intent) => intent.intentHash === intentHash)
  }

  /** Intents in any of the given states, optionally narrowed to one chain. */
  listIntents(states: readonly WatchedIntentState[], sourceChainId?: number): WatchedIntent[] {
    const wanted = new Set<WatchedIntentState>(states)
    return this.state.intents.filter(
      (intent) =>
        wanted.has(intent.state) && (sourceChainId === undefined || intent.sourceChainId === sourceChainId),
    )
  }

  /** Distinct chain ids that still have something to watch or publish. */
  listActiveChainIds(): number[] {
    const chainIds = new Set<number>()
    for (const intent of this.state.intents) {
      if (!isTerminalState(intent.state)) {
        chainIds.add(intent.sourceChainId)
      }
    }
    return [...chainIds].sort((a, b) => a - b)
  }

  /** Applies a patch to one intent and persists before returning. */
  async saveIntent(intentHash: string, patch: Partial<WatchedIntent>): Promise<WatchedIntent> {
    const index = this.state.intents.findIndex((intent) => intent.intentHash === intentHash)
    const existing = index >= 0 ? this.state.intents[index] : undefined
    if (index < 0 || !existing) {
      throw new Error(`Cannot update unknown intent ${intentHash}`)
    }

    const updated: WatchedIntent = { ...existing, ...patch }
    this.state.intents[index] = updated
    await this.flush()
    return updated
  }

  getCursor(chainId: number, tokenAddress: Address): bigint | undefined {
    const normalized = getAddress(tokenAddress)
    const cursor = this.state.cursors.find(
      (entry) => entry.chainId === chainId && getAddress(entry.tokenAddress) === normalized,
    )
    return cursor ? BigInt(cursor.lastScannedBlock) : undefined
  }

  async setCursor(chainId: number, tokenAddress: Address, lastScannedBlock: bigint): Promise<void> {
    const normalized = getAddress(tokenAddress)
    const existing = this.state.cursors.find(
      (entry) => entry.chainId === chainId && getAddress(entry.tokenAddress) === normalized,
    )

    if (existing) {
      // Never move a cursor backwards: that would replay already-handled logs.
      if (BigInt(existing.lastScannedBlock) >= lastScannedBlock) {
        return
      }
      existing.lastScannedBlock = lastScannedBlock.toString()
    } else {
      this.state.cursors.push({
        chainId,
        tokenAddress: normalized,
        lastScannedBlock: lastScannedBlock.toString(),
      })
    }

    await this.flush()
  }

  /** Atomic write: a crash mid-write leaves the previous state file intact. */
  private async flush(): Promise<void> {
    const directory = dirname(this.stateFilePath)
    await mkdir(directory, { recursive: true })

    const temporaryPath = `${this.stateFilePath}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(temporaryPath, `${JSON.stringify(this.state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, this.stateFilePath)
  }
}

async function readJsonIfExists(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}
