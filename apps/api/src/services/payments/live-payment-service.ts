import type { LivePaymentAttempt, Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma.js";
import { ApiError } from "../../errors.js";
import { hasMainnetFullAccessKey, treasuryProofBinding } from "../treasury-proof.js";
import { createNearRpcClient } from "../near-rpc-client.js";
import { readPayableTerms } from "../payable-terms.js";
import { authorizeLivePayable } from "../payable-authorization.js";
import { persistConfirmedFunding, reserveLiveHandoff } from "../payment-outcome-service.js";
import { lockTreasuryWorkspace } from "../treasury-lock.js";
import { verifyNearFunding } from "./near-funding-evidence.js";
import { pilotRoute, requestLiveQuote, usdcAtomicPerCent } from "./one-click-live.js";

type Signer = { id: string; role: string; organizationId: string; organization: { slug: string } };
const nearGas = "30000000000000";
const oneYoctoNear = "1";

export function requireLiveSigner(actor: Signer) {
  if (process.env.DEMO_MODE !== "false" || !process.env.PILOT_LIVE_WORKSPACE_SLUG ||
      actor.organization.slug !== process.env.PILOT_LIVE_WORKSPACE_SLUG) {
    throw new ApiError(404, "LIVE_PAYMENT_UNAVAILABLE", "Live quote preparation is unavailable for this workspace");
  }
  if (actor.role !== "TREASURY_SIGNER") throw new ApiError(403, "TREASURY_SIGNER_REQUIRED", "Treasury signer access is required");
}

export function summarizeAttempt(attempt: LivePaymentAttempt) {
  const terms = JSON.parse(attempt.payableTermsJson) as Awaited<ReturnType<typeof readPayableTerms>>;
  return {
    sourceAccountId: terms.sourceAccountId, refundAccountId: terms.refundAccountId,
    destinationAddress: terms.destinationAddress, maxAuthorizedDebitMinor: terms.maxAuthorizedDebitMinor,
    id: attempt.id, status: attempt.status, invoiceId: attempt.invoiceId,
    sourceAsset: attempt.sourceAsset, sourceContract: attempt.sourceContract,
    destinationAsset: attempt.destinationAsset, destinationContract: attempt.destinationContract,
    originDebitAtomic: attempt.originDebitAtomic, destinationAmountAtomic: attempt.destinationAmountAtomic,
    refundFeeAtomic: attempt.refundFeeAtomic, withdrawFeeAtomic: attempt.withdrawFeeAtomic,
    slippageBps: attempt.slippageBps, quoteExpiresAt: attempt.quoteExpiresAt, handedOffAt: attempt.handedOffAt,
    fundingTxHash: attempt.fundingTxHash, destinationTxHash: attempt.destinationTxHash,
    reconcileIssue: attempt.reconcileIssue, settledAt: attempt.settledAt, fundedAt: attempt.fundedAt,
    refundTxHash: attempt.refundTxHash, refundedAtomic: attempt.refundedAtomic,
  };
}

function verifyDebitCap(originDebitAtomic: string, capMinor: number | undefined) {
  if (!capMinor || BigInt(originDebitAtomic) > BigInt(capMinor) * usdcAtomicPerCent) {
    throw new ApiError(409, "LIVE_DEBIT_CAP_EXCEEDED", "The quote exceeds the approved treasury debit");
  }
}

export async function prepareLiveAttempt(invoiceId: string, actor: Signer, requestId: string) {
  requireLiveSigner(actor);
  const active = await prisma.livePaymentAttempt.findFirst({ where: { activeInvoiceId: invoiceId, organizationId: actor.organizationId } });
  if (active && (active.handedOffAt || active.quoteExpiresAt > new Date())) return summarizeAttempt(active);

  const route = pilotRoute();
  const initial = await authorizeLivePayable(prisma, invoiceId, actor);
  const quote = await requestLiveQuote(route, initial.terms);
  verifyDebitCap(quote.originDebitAtomic, initial.terms.maxAuthorizedDebitMinor);
  const result = await prisma.$transaction(async (tx) => {
    await lockTreasuryWorkspace(tx, actor.organizationId);
    const existing = await tx.livePaymentAttempt.findUnique({ where: { activeInvoiceId: invoiceId } });
    const now = new Date();
    if (existing && (existing.handedOffAt || existing.quoteExpiresAt > now)) return existing;
    const current = await authorizeLivePayable(tx, invoiceId, actor);
    if (current.termsJson !== initial.termsJson || quote.quoteExpiresAt.getTime() <= now.getTime() + 30_000) {
      throw new ApiError(409, "LIVE_QUOTE_STALE", "The payable or quote changed; prepare a fresh quote");
    }
    if (existing) {
      await tx.livePaymentAttempt.update({ where: { id: existing.id }, data: { status: "EXPIRED_UNEXPOSED", activeInvoiceId: null } });
    }
    const attempt = await tx.livePaymentAttempt.create({ data: {
      organizationId: actor.organizationId, invoiceId, activeInvoiceId: invoiceId, preparedById: actor.id,
      payableTermsJson: current.termsJson,
      sourceAsset: route.sourceAsset, sourceContract: route.sourceContract,
      destinationAsset: route.destinationAsset, destinationContract: route.destinationContract, ...quote,
    } });
    await tx.auditEvent.create({ data: {
      organizationId: actor.organizationId, invoiceId, actorId: actor.id, requestId,
      eventType: "LIVE_QUOTE_PREPARED", description: "Verified and persisted an exact-output quote",
      metadataJson: JSON.stringify({ attemptId: attempt.id, quoteHash: attempt.quoteHash }),
    } });
    return attempt;
  });
  return summarizeAttempt(result);
}

async function activeProof(db: Prisma.TransactionClient, treasuryId: string, actor: Signer, sessionDigest: string) {
  const now = new Date();
  const binding = treasuryProofBinding(treasuryId, sessionDigest);
  const [session, proof] = await Promise.all([
    db.workspaceCredential.findFirst({ where: { digest: sessionDigest, userId: actor.id, purpose: "SESSION", expiresAt: { gt: now }, user: { role: "TREASURY_SIGNER", organizationId: actor.organizationId } } }),
    db.workspaceCredential.findFirst({ where: { userId: actor.id, purpose: { startsWith: binding }, expiresAt: { gt: now } } }),
  ]);
  if (!session || !proof) throw new ApiError(403, "TREASURY_PROOF_REQUIRED", "Verify the treasury wallet in this session before funding");
  return proof.purpose.slice(binding.length);
}

async function verifyFundingPreflight(attempt: LivePaymentAttempt, sourceAccountId: string, publicKey: string) {
  if (!await hasMainnetFullAccessKey(sourceAccountId, publicKey)) {
    throw new ApiError(403, "TREASURY_PROOF_REJECTED", "The verified treasury key is no longer active on NEAR mainnet");
  }
  const rpc = createNearRpcClient({ timeoutMs: 5_000, requestId: "covendro-funding-preflight" });
  async function query(params: object) {
    try {
      const result = await rpc.request("query", { finality: "final", ...params });
      if (!result || typeof result !== "object") throw new Error("Invalid NEAR RPC result");
      return result as { result?: number[]; amount?: string };
    } catch {
      throw new ApiError(503, "NEAR_RPC_UNAVAILABLE", "The NEAR funding preflight is temporarily unavailable");
    }
  }
  async function view(method: string, account: string): Promise<unknown> {
    const response = await query({
      request_type: "call_function", account_id: attempt.sourceContract, method_name: method,
      args_base64: Buffer.from(JSON.stringify({ account_id: account })).toString("base64"),
    });
    try {
      return JSON.parse(Buffer.from(response.result ?? []).toString());
    } catch {
      throw new ApiError(503, "TOKEN_VIEW_UNAVAILABLE", "The approved token contract returned invalid funding data");
    }
  }
  const [balance, storage, treasury] = await Promise.all([
    view("ft_balance_of", sourceAccountId),
    view("storage_balance_of", attempt.depositAccountId),
    query({ request_type: "view_account", account_id: sourceAccountId }),
  ]);
  const storageTotal = storage && typeof storage === "object" && "total" in storage ? storage.total : null;
  if (typeof storageTotal !== "string" || !/^\d+$/.test(storageTotal) || BigInt(storageTotal) <= 0n) throw new ApiError(409, "DEPOSIT_STORAGE_REQUIRED", "The quote deposit account is not registered for the origin token");
  if (typeof balance !== "string" || !/^\d+$/.test(balance) || BigInt(balance) < BigInt(attempt.originDebitAtomic)) {
    throw new ApiError(409, "INSUFFICIENT_TOKEN_BALANCE", "The treasury wallet balance cannot fund the quote");
  }
  // Maintain a small pilot gas buffer instead of adding a storage or NEAR transfer.
  if (!treasury.amount || !/^\d+$/.test(treasury.amount) || BigInt(treasury.amount) < 10n ** 22n) {
    throw new ApiError(409, "INSUFFICIENT_GAS_BALANCE", "The treasury wallet must have at least 0.01 NEAR for gas");
  }
}

export async function handoffLiveAttempt(attemptId: string, actor: Signer, sessionDigest: string, requestId: string) {
  requireLiveSigner(actor);
  if (process.env.PILOT_ENABLE_WALLET_HANDOFF !== "true") {
    throw new ApiError(503, "WALLET_HANDOFF_DISABLED", "Wallet handoff has not been enabled for this pilot");
  }
  const candidate = await prisma.livePaymentAttempt.findFirst({ where: { id: attemptId, organizationId: actor.organizationId } });
  if (!candidate) throw new ApiError(404, "LIVE_ATTEMPT_NOT_FOUND", "Payment attempt was not found");
  if (candidate.handedOffAt) throw new ApiError(409, "WALLET_HANDOFF_ALREADY_ISSUED", "This attempt is already awaiting funding evidence");
  const initial = await authorizeLivePayable(prisma, candidate.invoiceId, actor);
  const key = await activeProof(prisma, initial.terms.treasuryIdentityId, actor, sessionDigest);
  if (candidate.status !== "PREPARED" || candidate.payableTermsJson !== initial.termsJson || candidate.quoteExpiresAt.getTime() <= Date.now() + 30_000) {
    throw new ApiError(409, "LIVE_QUOTE_STALE", "The payable or quote changed; prepare a fresh quote");
  }
  await verifyFundingPreflight(candidate, initial.terms.sourceAccountId, key);

  return prisma.$transaction(async (tx) => {
    await lockTreasuryWorkspace(tx, actor.organizationId);
    const current = await tx.livePaymentAttempt.findFirst({ where: { id: attemptId, organizationId: actor.organizationId } });
    const payable = await authorizeLivePayable(tx, candidate.invoiceId, actor);
    const proofKey = await activeProof(tx, payable.terms.treasuryIdentityId, actor, sessionDigest);
    const route = pilotRoute();
    const now = new Date();
    if (!current || current.status !== "PREPARED" || current.activeInvoiceId !== current.invoiceId ||
        current.quoteExpiresAt.getTime() <= now.getTime() + 30_000 || current.payableTermsJson !== payable.termsJson ||
        proofKey !== key || current.sourceAsset !== route.sourceAsset || current.sourceContract !== route.sourceContract ||
        current.destinationAsset !== route.destinationAsset || current.destinationContract !== route.destinationContract) {
      throw new ApiError(409, "LIVE_QUOTE_STALE", "The quote or wallet authorization is no longer current");
    }
    verifyDebitCap(current.originDebitAtomic, payable.terms.maxAuthorizedDebitMinor);
    const reserved = await reserveLiveHandoff(tx, current, payable, actor, requestId, now);
    return {
      attempt: summarizeAttempt(reserved),
      walletRequest: {
        network: "mainnet",
        signerId: payable.terms.sourceAccountId,
        receiverId: current.sourceContract,
        actions: [{ type: "FunctionCall", params: { methodName: "ft_transfer",
          args: { receiver_id: current.depositAccountId, amount: current.originDebitAtomic, ...(current.depositMemo ? { memo: current.depositMemo } : {}) },
          gas: nearGas, deposit: oneYoctoNear } }],
      },
    };
  });
}

export async function confirmLiveFunding(attemptId: string, txHash: string, actor: Signer, requestId: string) {
  requireLiveSigner(actor);
  const attempt = await prisma.livePaymentAttempt.findFirst({ where: { id: attemptId, organizationId: actor.organizationId } });
  if (!attempt) throw new ApiError(404, "LIVE_ATTEMPT_NOT_FOUND", "Payment attempt was not found");
  if (attempt.fundingTxHash === txHash) return summarizeAttempt(attempt);
  if (attempt.status !== "AWAITING_FUNDING" || !attempt.handedOffAt || attempt.fundingTxHash) {
    throw new ApiError(409, "FUNDING_EVIDENCE_NOT_EXPECTED", "This attempt is not awaiting a funding transaction");
  }
  const terms = JSON.parse(attempt.payableTermsJson) as Awaited<ReturnType<typeof readPayableTerms>>;
  const evidence = await verifyNearFunding({
    txHash, signerId: terms.sourceAccountId, tokenContract: attempt.sourceContract,
    recipient: attempt.depositAccountId, amountAtomic: attempt.originDebitAtomic, memo: attempt.depositMemo,
  });

  const result = await persistConfirmedFunding(attempt.id, evidence, actor, requestId);
  return summarizeAttempt(result);
}
