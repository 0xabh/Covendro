import { ApiError } from "../errors.js";
import { createNearRpcClient, type NearRpcClient } from "./near-rpc-client.js";

export function treasuryProofBinding(treasuryIdentityId: string, sessionDigest: string) {
  return `TREASURY_VERIFIED:${treasuryIdentityId}:${sessionDigest}:`;
}

export async function hasMainnetFullAccessKey(accountId: string, publicKey: string, rpc: NearRpcClient = createNearRpcClient({ timeoutMs: 5_000, requestId: "covendro-treasury-proof" })) {
  try {
    if (!await rpc.isMainnet()) return false;
    const key = await rpc.request("query", { request_type: "view_access_key", finality: "final", account_id: accountId, public_key: publicKey });
    return Boolean(key && typeof key === "object" && "permission" in key && key.permission === "FullAccess");
  } catch {
    throw new ApiError(503, "NEAR_RPC_UNAVAILABLE", "NEAR mainnet key verification is temporarily unavailable");
  }
}
