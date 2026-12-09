import { ApiError } from "../errors.js";

type RpcOptions = { timeoutMs: number; requestId: string };

// Transport only: callers decide what a mainnet key, balance, or finalized
// transfer means and map transport failures to their public error codes.
export function createNearRpcClient(options: RpcOptions) {
  const endpoint = process.env.NEAR_TREASURY_RPC_URL;
  if (!endpoint?.startsWith("https://")) {
    throw new ApiError(
      503,
      "NEAR_RPC_UNAVAILABLE",
      "Configure an HTTPS NEAR mainnet RPC endpoint",
    );
  }

  async function request(method: string, params: object): Promise<unknown> {
    const response = await fetch(endpoint!, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        params,
        id: options.requestId,
      }),
    });
    const payload: unknown = await response.json();
    if (
      !response.ok ||
      !payload ||
      typeof payload !== "object" ||
      !("result" in payload) ||
      payload.result === null ||
      payload.result === undefined ||
      ("error" in payload && payload.error)
    ) {
      throw new Error("NEAR RPC did not return a result");
    }
    return payload.result;
  }

  async function isMainnet() {
    const status = await request("status", {});
    return Boolean(
      status &&
      typeof status === "object" &&
      "chain_id" in status &&
      status.chain_id === "mainnet",
    );
  }

  return { request, isMainnet };
}

export type NearRpcClient = ReturnType<typeof createNearRpcClient>;
