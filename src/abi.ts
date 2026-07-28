/**
 * Minimal ABI subset for the two Portal entry points this watcher needs.
 *
 * The deployed Portal exposes several overloads of `publishAndFund` (including
 * one that takes an encoded `bytes route`). Only the `Intent`-tuple overload is
 * declared here so that viem resolves the call unambiguously. If you swap in the
 * full Portal ABI, disambiguate the overload at the call site.
 */
export const portalAbi = [
  {
    type: 'function',
    name: 'publishAndFund',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'intent',
        type: 'tuple',
        components: [
          { name: 'destination', type: 'uint64' },
          {
            name: 'route',
            type: 'tuple',
            components: [
              { name: 'salt', type: 'bytes32' },
              { name: 'deadline', type: 'uint64' },
              { name: 'portal', type: 'address' },
              { name: 'nativeAmount', type: 'uint256' },
              {
                name: 'tokens',
                type: 'tuple[]',
                components: [
                  { name: 'token', type: 'address' },
                  { name: 'amount', type: 'uint256' },
                ],
              },
              {
                name: 'calls',
                type: 'tuple[]',
                components: [
                  { name: 'target', type: 'address' },
                  { name: 'data', type: 'bytes' },
                  { name: 'value', type: 'uint256' },
                ],
              },
            ],
          },
          {
            name: 'reward',
            type: 'tuple',
            components: [
              { name: 'deadline', type: 'uint64' },
              { name: 'creator', type: 'address' },
              { name: 'prover', type: 'address' },
              { name: 'nativeAmount', type: 'uint256' },
              {
                name: 'tokens',
                type: 'tuple[]',
                components: [
                  { name: 'token', type: 'address' },
                  { name: 'amount', type: 'uint256' },
                ],
              },
            ],
          },
        ],
      },
      { name: 'allowPartial', type: 'bool' },
    ],
    outputs: [
      { name: 'intentHash', type: 'bytes32' },
      { name: 'vault', type: 'address' },
    ],
  },
  {
    type: 'function',
    name: 'getRewardStatus',
    stateMutability: 'view',
    inputs: [{ name: 'intentHash', type: 'bytes32' }],
    outputs: [{ name: 'status', type: 'uint8' }],
  },
] as const

/**
 * Mirrors the on-chain status enum returned by `Portal.getRewardStatus(...)`.
 * The ordinals must stay in lockstep with the deployed contract; re-check them
 * against the Portal release you are integrating with before going live.
 */
export const RewardStatus = {
  Initial: 0,
  Funded: 1,
  Withdrawn: 2,
  Refunded: 3,
} as const

export type RewardStatus = (typeof RewardStatus)[keyof typeof RewardStatus]

export function rewardStatusLabel(status: number): string {
  switch (status) {
    case RewardStatus.Initial:
      return 'Initial'
    case RewardStatus.Funded:
      return 'Funded'
    case RewardStatus.Withdrawn:
      return 'Withdrawn'
    case RewardStatus.Refunded:
      return 'Refunded'
    default:
      return `Unknown(${status})`
  }
}
