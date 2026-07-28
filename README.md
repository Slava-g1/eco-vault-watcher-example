# Vault funding watcher — reference implementation

A standalone watcher that:

1. watches incoming ERC-20 `Transfer` logs to a set of intent vault addresses on a source chain,
2. confirms the vault has actually reached the required balance,
3. calls `publishAndFund` on the Portal contract for that intent.

It is written to be read, not to be dropped into production unchanged. It shows the ordering, the
idempotency guarantees and the safety rails that matter for this flow; the storage layer, the signing
account and process supervision are all meant to be replaced with your own.

## What this is not

- It does not create intents, derive vault addresses, or fetch quotes. It consumes intents you have
  already created and expects the intent snapshot as input (see [Input](#input)).
- It runs as a single process. See [Running more than one instance](#running-more-than-one-instance).

## Flow

```
                       ┌──────────────────────────────────────────────┐
  vault funded         │ 1. eth_getLogs: ERC-20 Transfer(to = vault)   │
  by the depositor ───▶│    over [cursor+1, safeHead], chunked         │
                       └───────────────────┬──────────────────────────┘
                                           │ vault touched
                                           ▼
                       ┌──────────────────────────────────────────────┐
                       │ 2. balanceOf(vault) at the scan end block     │
                       │    balance >= amountToSend ?                  │
                       └───────────────────┬──────────────────────────┘
                                           │ yes → FUNDED (persisted)
                                           ▼
                       ┌──────────────────────────────────────────────┐
                       │ 3. Portal.getRewardStatus(intentHash)         │
                       │    Initial   → submit                         │
                       │    Funded    → already funded, settle         │
                       │    Withdrawn → already consumed, settle       │
                       │    Refunded  → user refunded, stop            │
                       └───────────────────┬──────────────────────────┘
                                           │ Initial
                                           ▼
                       ┌──────────────────────────────────────────────┐
                       │ 4. Portal.publishAndFund(intent, false)       │
                       │    value = intent.reward.nativeAmount         │
                       └──────────────────────────────────────────────┘
```

The `Transfer` log is a **trigger, not a decision**. A vault can be funded by several transfers, or
topped up outside the scanned window, so the funding decision is always made from `balanceOf(vault)`
read at the scan window's end block — a block at or below the safe head, so the balance read is
reorg-consistent with the logs that produced it.

`allowPartial` is passed as `false`. An under-funded intent cannot be fulfilled, so accepting partial
funding on the source side would strand it.

## Intent lifecycle

| State | Terminal | Meaning |
| --- | --- | --- |
| `WATCHING` | no | Waiting for the vault to reach `amountToSend` |
| `FUNDED` | no | Threshold met; publish pending |
| `PUBLISHED` | yes | `publishAndFund` succeeded, or the preflight showed the reward already funded/withdrawn |
| `REFUNDED` | yes | Preflight showed the reward was refunded; nothing to publish |
| `EXPIRED` | yes | Reward deadline passed while the vault was still unfunded |
| `FAILED` | yes | Publish attempts exhausted; needs a look |

## Input

Copy `data/intents.example.json` to `data/intents.json` and fill it in. Every field is a snapshot
taken when you created the intent:

| Field | Source |
| --- | --- |
| `intentHash` | The hash of the intent you created |
| `sourceChainId` | Chain the vault and Portal live on |
| `sourcePortal` | Portal address the intent was created against |
| `vaultAddress` | Vault address derived for this intent — the deposit destination |
| `sourceToken` | ERC-20 the vault is funded in |
| `amountToSend` | Vault balance, in token base units, that triggers publishing |
| `intent` | The full `Intent` struct passed to `publishAndFund` |

**Use the snapshot verbatim at publish time.** Do not re-derive `sourcePortal` or any part of
`intent` from live config when publishing: the intent hash is a function of those bytes, and any
drift would fund a different intent than the one the vault address was derived from.

The seed file is additive. Intents already known to the watcher keep their runtime state, so
restarts never rewind a record to `WATCHING`. Append new intents to it as you create them.

## Running

```bash
npm install
cp .env.example .env   # then fill it in
cp data/intents.example.json data/intents.json   # then fill it in
npm start
```

Typecheck without running:

```bash
npm run typecheck
```

## Configuration

All configuration is environment-driven and validated at startup, so a misconfigured deployment fails
immediately instead of mid-publish. See `.env.example` for the full list with defaults. Nothing is
hardcoded: no endpoints, no contract addresses, no keys.

## Why it is built this way

**Reorg safety.** Scanning stops at the provider's `safe` block tag, falling back to
`latest - FALLBACK_CONFIRMATION_BLOCKS` when the provider does not serve it.

**Provider limits.** `eth_getLogs` windows are split into fixed sub-ranges, and an individual
sub-range is bisected on demand when the provider rejects it for range or result size. Non-limit
errors propagate unchanged so real failures are not masked. Vault addresses are chunked
(`ADDRESS_CHUNK_SIZE`) because large multi-address OR filters are provider-dependent.

**Cursor discipline.** The scan cursor advances only after every touched vault in the window has been
evaluated, and never moves backwards. A crash mid-window re-scans rather than skips.

**Cold start.** Deposits that landed while the watcher was down sit behind the cursor and would never
appear in a log scan, so the watcher reconciles from live `balanceOf` reads at startup before the log
loop begins. That sweep is also a reasonable safety net to run on a slow timer, since it does not
depend on log queries at all.

**Crash safety around submission.** The transaction hash is persisted *before* the receipt is
awaited. A restart between submit and receipt waits for the existing transaction instead of sending a
second one for the same intent.

**Preflight.** Every publish attempt re-reads `getRewardStatus` first, so a duplicate run, a
concurrent publisher, or a user-initiated refund settles instead of reverting on-chain.

**Losing the race.** Anyone can publish an intent. If the submission reverts with
`IntentAlreadyExists`, the watcher re-reads the on-chain status and settles from it rather than
retrying the same call.

**Retry budget.** Bounded by `PUBLISH_MAX_ATTEMPTS` (default 3) with backoff, after which the intent
is marked `FAILED` for a human to look at. Each attempt already re-runs the on-chain preflight.

**Gas and fee rails.** The gas estimate is buffered by `GAS_LIMIT_MULTIPLIER` and then hard-capped at
`MAX_GAS_LIMIT`. Fees are capped by `MAX_FEE_PER_GAS_GWEI` / `MAX_PRIORITY_FEE_PER_GAS_GWEI`.
Exceeding a cap aborts the submission rather than sending: the vault stays funded and the next cycle
retries at a calmer gas price.

**Failure isolation.** A failure on one chain is logged and the loop continues to the next cycle.
State is durable, so nothing is lost by failing a step.

## Security notes

- The sending wallet pays gas and the intent's native reward amount. It never custodies the deposited
  ERC-20. Fund it accordingly and monitor its balance.
- `SENDER_PRIVATE_KEY` is read from the environment purely so the example runs standalone. If you
  manage keys elsewhere, drop the variable and build the viem account in `src/chain.ts` from your own
  source; nothing else in the code depends on how the account is created.
- Logs are structured JSON containing only explicitly passed fields. Never log whole config or
  environment objects.
- `data/state.json` is written with `0600` permissions via a temp-file rename, so a crash mid-write
  leaves the previous state intact. It holds no secrets, but it is per-deployment data and should not
  be shared between environments.
- The watcher verifies at startup that each RPC endpoint actually serves the chain id it is mapped
  to, so a misrouted endpoint cannot cause a publish on the wrong network.

## Running more than one instance

This example gets its mutual exclusion for free: one process, chains handled one at a time, so the
sending wallet never has two transactions in flight and the file store is never written concurrently.
Both assumptions break with a second instance. The simplest fix is to shard intents across instances
(by chain, or by vault address) so no intent is owned by more than one process. Anything beyond that
needs real concurrency control in whatever store you swap in.

## File map

| File | Role |
| --- | --- |
| `src/index.ts` | Cycle loop and shutdown handling |
| `src/watcher.ts` | Funding detection: log scan, balance confirmation, deadline expiry |
| `src/publisher.ts` | Preflight, `publishAndFund` submission, gas/fee rails, retries |
| `src/chain.ts` | Clients, safe head, adaptive `eth_getLogs`, error classification |
| `src/store.ts` | Durable state; replace with your own database |
| `src/config.ts` | Environment schema and validation |
| `src/types.ts` | Intent snapshot and lifecycle schemas |
| `src/abi.ts` | Minimal Portal ABI subset and reward-status enum |
