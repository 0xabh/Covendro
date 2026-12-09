import type { LivePaymentAttempt, Prisma } from "@prisma/client";
import { prisma } from "../db/prisma.js";
import {
  canTransitionInvoice,
  type PaymentOutcome,
  type PaymentStatusResult,
} from "@covendro/shared";
import { usdcAtomicPerCent } from "./payments/one-click-live.js";
import { syncLedgerEntry } from "./ledger-service.js";
import { ApiError } from "../errors.js";
import { lockTreasuryWorkspace } from "./treasury-lock.js";
import type { verifyNearFunding } from "./payments/near-funding-evidence.js";
import type { verifyBasePayout } from "./payments/reconciliation-evidence.js";

type Funding = Awaited<ReturnType<typeof verifyNearFunding>>;
type Payout = Awaited<ReturnType<typeof verifyBasePayout>>;
type MockPayment = {
  id: string;
  invoiceId: string;
  invoice: {
    status: string;
    amountMinor: number;
    currency: string;
    approvals: Array<{ decision: string; createdAt: Date }>;
  };
};
type AuthorizedPayable = {
  invoice: {
    status: string;
    approvalRound: number;
    amountMinor: number;
    currency: string;
  };
  policy: { maxDailyPaymentTotalMinor: number };
  approvedAt: Date;
};
type ReconciliationResult = {
  providerStatus: string;
  issue: string | null;
  funding?: Funding;
  payout?: Payout;
  refund?: Funding;
};
const retryMs = 30_000;

export async function persistReconciliationOutcome(
  attempt: LivePaymentAttempt,
  result: ReconciliationResult,
) {
  return prisma.$transaction(async (tx) => {
    await lockTreasuryWorkspace(tx, attempt.organizationId);
    const current = await tx.livePaymentAttempt.findUniqueOrThrow({
      where: { id: attempt.id },
    });
    if (!current.activeInvoiceId || current.leaseToken !== attempt.leaseToken)
      return;
    if (
      current.destinationTxHash &&
      result.payout &&
      current.destinationTxHash !== result.payout.hash
    ) {
      result = {
        providerStatus: result.providerStatus,
        issue: "BASE_PAYOUT_HASH_CONFLICT",
      };
    }
    if (
      result.funding &&
      current.fundingTxHash &&
      current.fundingTxHash !== result.funding.txHash
    ) {
      result = {
        providerStatus: result.providerStatus,
        issue: "ORIGIN_HASH_CONFLICT",
      };
    }
    const now = new Date();
    const payment = await tx.payment.findUniqueOrThrow({
      where: { invoiceId: current.invoiceId },
    });
    const events: Prisma.AuditEventCreateManyInput[] = [];
    const audit = (eventType: string, description: string, evidence: object) =>
      events.push({
        organizationId: current.organizationId,
        invoiceId: current.invoiceId,
        paymentId: payment.id,
        eventType,
        description,
        metadataJson: JSON.stringify({ attemptId: current.id, ...evidence }),
      });
    const data: Prisma.LivePaymentAttemptUpdateInput = {
      nextCheckAt: new Date(now.getTime() + retryMs),
      leaseUntil: null,
      leaseToken: null,
      checkFailures: 0,
      providerStatus: result.providerStatus,
      reconcileIssue: result.issue,
    };
    const paymentData: Prisma.PaymentUpdateInput = {
      providerStatus: result.providerStatus,
    };
    const ledgerData: Prisma.LedgerEntryUpdateInput = {};
    if (result.funding && !current.fundingTxHash) {
      data.fundingTxHash = result.funding.txHash;
      data.fundedAt = now;
      data.status = "FUNDING_CONFIRMED";
      paymentData.transactionHash = result.funding.txHash;
      ledgerData.transactionHash = result.funding.txHash;
      audit(
        "LIVE_ORIGIN_FUNDING_CONFIRMED",
        "Verified the finalized NEAR funding transfer",
        result.funding,
      );
    }
    if (result.payout && !current.destinationTxHash) {
      data.destinationTxHash = result.payout.hash;
      audit(
        "LIVE_BASE_DELIVERY_VERIFIED",
        "Verified finalized Base USDC delivery against the approved payable",
        result.payout,
      );
    }
    if (result.refund && !current.refundTxHash) {
      data.refundTxHash = result.refund.txHash;
      data.refundedAtomic = result.refund.amountAtomic;
      paymentData.refundStatus = "REFUNDED";
      ledgerData.refundStatus = "REFUNDED";
      audit(
        "LIVE_NEAR_REFUND_VERIFIED",
        "Verified a finalized NEAR refund against the approved treasury account",
        result.refund,
      );
    }
    const outcome =
      result.payout && !result.issue
        ? "PAID"
        : result.refund && result.providerStatus === "REFUNDED"
          ? "REFUNDED"
          : null;
    if (outcome) {
      data.status = outcome === "PAID" ? "SETTLED" : "REFUNDED";
      data.settledAt = now;
      data.activeInvoiceId = null;
      data.nextCheckAt = null;
      paymentData.status = outcome;
      paymentData.paidAt = outcome === "PAID" ? now : null;
      ledgerData.paymentStatus = outcome;
      ledgerData.paidAt = outcome === "PAID" ? now : null;
      await tx.invoice.update({
        where: { id: current.invoiceId },
        data: { status: outcome },
      });
    }
    if (result.issue && current.reconcileIssue !== result.issue) {
      audit(
        "LIVE_RECONCILIATION_REQUIRED",
        "A payment attempt needs reconciliation",
        { issue: result.issue },
      );
    }
    await tx.livePaymentAttempt.update({ where: { id: current.id }, data });
    await tx.payment.update({ where: { id: payment.id }, data: paymentData });
    if (Object.keys(ledgerData).length)
      await tx.ledgerEntry.update({
        where: { invoiceId: current.invoiceId },
        data: ledgerData,
      });
    if (events.length) await tx.auditEvent.createMany({ data: events });
  });
}

export async function persistConfirmedFunding(
  attemptId: string,
  evidence: Funding,
  actor: { id: string; organizationId: string },
  requestId: string,
) {
  return prisma.$transaction(async (tx) => {
    await lockTreasuryWorkspace(tx, actor.organizationId);
    const current = await tx.livePaymentAttempt.findUniqueOrThrow({
      where: { id: attemptId },
    });
    if (current.fundingTxHash === evidence.txHash) return current;
    if (current.status !== "AWAITING_FUNDING" || current.fundingTxHash) {
      throw new ApiError(
        409,
        "FUNDING_EVIDENCE_NOT_EXPECTED",
        "A different funding outcome is already recorded",
      );
    }
    const existing = await tx.livePaymentAttempt.findUnique({
      where: { fundingTxHash: evidence.txHash },
    });
    if (existing)
      throw new ApiError(
        409,
        "FUNDING_EVIDENCE_REUSED",
        "This origin transaction was already recorded",
      );
    const updated = await tx.livePaymentAttempt.update({
      where: { id: current.id },
      data: {
        fundingTxHash: evidence.txHash,
        status: "FUNDING_CONFIRMED",
        fundedAt: new Date(),
        nextCheckAt: new Date(),
      },
    });
    const payment = await tx.payment.update({
      where: { invoiceId: current.invoiceId },
      data: {
        transactionHash: evidence.txHash,
        providerStatus: "ORIGIN_FUNDING_CONFIRMED",
      },
    });
    await tx.ledgerEntry.update({
      where: { invoiceId: current.invoiceId },
      data: { transactionHash: evidence.txHash },
    });
    await tx.auditEvent.create({
      data: {
        organizationId: actor.organizationId,
        actorId: actor.id,
        invoiceId: current.invoiceId,
        paymentId: payment.id,
        requestId,
        eventType: "LIVE_ORIGIN_FUNDING_CONFIRMED",
        description:
          "Verified a finalized NEAR token transfer against the funding attempt",
        metadataJson: JSON.stringify({ attemptId, ...evidence }),
      },
    });
    return updated;
  });
}

export async function persistMockOutcome(
  payment: MockPayment,
  result: PaymentStatusResult,
  actor: { id: string; organizationId: string },
  requestId: string,
  outcome: PaymentOutcome,
) {
  const finalStatus = result.status;
  const transitionFrom =
    outcome === "EXPIRED"
      ? payment.invoice.status
      : payment.invoice.status === "QUOTE_READY"
        ? "PAYMENT_PENDING"
        : payment.invoice.status;
  if (!canTransitionInvoice(transitionFrom, finalStatus))
    throw new ApiError(
      409,
      "INVALID_PAYMENT_TRANSITION",
      `Invoice cannot move from ${transitionFrom} to ${finalStatus}`,
    );
  const eventType =
    outcome === "SUCCESS"
      ? "PAYMENT_SIMULATED"
      : outcome === "REFUNDED"
        ? "PAYMENT_REFUNDED"
        : outcome === "FAILED"
          ? "PAYMENT_FAILED"
          : "PAYMENT_EXPIRED";
  return prisma.$transaction(async (tx) => {
    const savedPayment = await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: finalStatus,
        providerStatus: result.providerStatus,
        transactionHash: result.transactionHash,
        refundStatus: result.refundStatus,
        paidAt: finalStatus === "PAID" ? new Date() : null,
      },
    });
    await tx.invoice.update({
      where: { id: payment.invoiceId },
      data: {
        status: finalStatus,
        auditEvents: {
          create: {
            organizationId: actor.organizationId,
            actorId: actor.id,
            eventType,
            description: `Mock payment outcome: ${outcome}`,
            metadataJson: JSON.stringify({ outcome, paymentId: payment.id }),
            requestId,
          },
        },
      },
    });
    const approval = payment.invoice.approvals.find(
      (item) => item.decision === "APPROVED",
    );
    await syncLedgerEntry(tx, {
      invoiceId: payment.invoiceId,
      paymentId: savedPayment.id,
      grossAmountMinor: payment.invoice.amountMinor,
      currency: payment.invoice.currency,
      paymentStatus: finalStatus,
      paymentRail: savedPayment.rail,
      quoteId: savedPayment.quoteId,
      transactionHash: savedPayment.transactionHash,
      refundStatus: savedPayment.refundStatus,
      paidAt: savedPayment.paidAt,
      approvedAt: approval?.createdAt,
    });
    return savedPayment;
  });
}

export async function reserveLiveHandoff(
  tx: Prisma.TransactionClient,
  current: LivePaymentAttempt,
  payable: AuthorizedPayable,
  actor: { id: string; organizationId: string },
  requestId: string,
  now: Date,
) {
  const reservationDay = now.toISOString().slice(0, 10);
  const exposure = await tx.livePaymentAttempt.findMany({
    where: {
      organizationId: actor.organizationId,
      sourceAsset: current.sourceAsset,
      reservedDebitAtomic: { not: null },
      OR: [
        { reservationDay },
        { activeInvoiceId: { not: null }, fundingTxHash: null },
        { fundedAt: { gte: new Date(reservationDay + "T00:00:00Z") } },
      ],
    },
    select: { reservedDebitAtomic: true },
  });
  const reserved = exposure.reduce(
    (sum, item) => sum + BigInt(item.reservedDebitAtomic!),
    0n,
  );
  if (
    reserved + BigInt(current.originDebitAtomic) >
    BigInt(payable.policy.maxDailyPaymentTotalMinor) * usdcAtomicPerCent
  ) {
    throw new ApiError(
      409,
      "DAILY_SPEND_LIMIT_EXCEEDED",
      "The debit would exceed the workspace daily limit including outstanding reservations",
    );
  }
  const claimed = await tx.invoice.updateMany({
    where: {
      id: current.invoiceId,
      status: payable.invoice.status,
      approvalRound: payable.invoice.approvalRound,
    },
    data: { status: "PAYMENT_PENDING" },
  });
  if (claimed.count !== 1)
    throw new ApiError(
      409,
      "APPROVAL_TERMS_CHANGED",
      "The invoice changed while reserving the debit",
    );
  const attempt = await tx.livePaymentAttempt.update({
    where: { id: current.id },
    data: {
      status: "AWAITING_FUNDING",
      handedOffAt: now,
      nextCheckAt: now,
      reservationDay,
      reservedDebitAtomic: current.originDebitAtomic,
    },
  });
  const payment = await tx.payment.upsert({
    where: { invoiceId: current.invoiceId },
    create: {
      invoiceId: current.invoiceId,
      organizationId: actor.organizationId,
      amountMinor: payable.invoice.amountMinor,
      status: "PAYMENT_PENDING",
      rail: "NEAR_INTENTS",
      quoteMode: "LIVE_HANDOFF",
      quoteId: current.quoteHash,
    },
    update: {
      status: "PAYMENT_PENDING",
      rail: "NEAR_INTENTS",
      quoteMode: "LIVE_HANDOFF",
      quoteId: current.quoteHash,
    },
  });
  await syncLedgerEntry(tx, {
    invoiceId: current.invoiceId,
    paymentId: payment.id,
    grossAmountMinor: payable.invoice.amountMinor,
    currency: payable.invoice.currency,
    paymentStatus: "PAYMENT_PENDING",
    paymentRail: payment.rail,
    quoteId: current.quoteHash,
    approvedAt: payable.approvedAt,
  });
  await tx.auditEvent.create({
    data: {
      organizationId: actor.organizationId,
      actorId: actor.id,
      invoiceId: current.invoiceId,
      paymentId: payment.id,
      requestId,
      eventType: "LIVE_WALLET_HANDOFF_ISSUED",
      description:
        "Reserved the quoted debit before issuing wallet instructions",
      metadataJson: JSON.stringify({
        attemptId: current.id,
        reservationDay,
        reservedDebitAtomic: current.originDebitAtomic,
      }),
    },
  });
  return attempt;
}
