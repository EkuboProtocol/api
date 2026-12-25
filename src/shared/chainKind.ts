// Starknet chain IDs are ASCII strings that start with "SN_".
const STARKNET_CHAIN_PREFIX = "534e5f";

export type ChainKind = "evm" | "starknet";

export function getChainKind(chainId: bigint): ChainKind {
  return chainId.toString(16).startsWith(STARKNET_CHAIN_PREFIX)
    ? "starknet"
    : "evm";
}
