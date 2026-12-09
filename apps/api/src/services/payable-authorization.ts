import type { Prisma } from "@prisma/client";
import { ApiError } from "../errors.js";
import { readPayableTerms } from "./payable-terms.js";
import { assessInvoiceControls } from "./risk-assessment-service.js";

type Actor = { id: string; organizationId: string };

function matchingApprovalFilter(
  invoiceId: string,
  approvalRound: number,
  termsJson: string,
): Prisma.ApprovalWhereInput {
  return {
    invoiceId,
    approvalRound,
    decision: "APPROVED",
    payableTermsJson: termsJson,
  };
}

// Preview quotes and funded handoffs have distinct eligibility rules. Keep both
// decisions here so changes to payable terms or approval policy stay local.
export async function assessQuoteAuthorization(
  invoiceId: string,
  organizationId: string,
) {
  const controls = await assessInvoiceControls(invoiceId, organizationId);
  if (
    controls.policy.decision === "BLOCK" ||
    controls.vendorRisk.decision === "BLOCK"
  ) {
    throw new ApiError(
      409,
      "PAYMENT_BLOCKED",
      "The current treasury policy or vendor risk blocks this payment",
    );
  }
  return controls;
}

export async function requirePreviewApprovals(
  db: Prisma.TransactionClient,
  invoiceId: string,
  organizationId: string,
) {
  const invoice = await db.invoice.findFirst({
    where: { id: invoiceId, organizationId },
  });
  if (!invoice)
    throw new ApiError(404, "INVOICE_NOT_FOUND", "Invoice was not found");
  const termsJson = JSON.stringify(await readPayableTerms(db, invoice));
  const matching = await db.approval.count({
    where: matchingApprovalFilter(invoiceId, invoice.approvalRound, termsJson),
  });
  if (matching < Math.max(1, invoice.requiredApprovals ?? 1)) {
    throw new ApiError(
      409,
      "APPROVAL_TERMS_CHANGED",
      "The current payable needs fresh reviewer approval",
    );
  }
}

export async function authorizeLivePayable(
  db: Prisma.TransactionClient,
  invoiceId: string,
  actor: Actor,
) {
  const invoice = await db.invoice.findFirst({
    where: { id: invoiceId, organizationId: actor.organizationId },
    include: { payment: true },
  });
  if (!invoice)
    throw new ApiError(404, "INVOICE_NOT_FOUND", "Invoice was not found");
  if (
    invoice.createdById === actor.id ||
    !["APPROVED", "QUOTE_READY"].includes(invoice.status) ||
    (invoice.status === "QUOTE_READY" &&
      invoice.payment?.quoteMode !== "REAL_DRY") ||
    invoice.verificationState !== "HUMAN_VERIFIED"
  ) {
    throw new ApiError(
      409,
      "LIVE_PAYABLE_NOT_AUTHORIZED",
      "A confirmed and independently approved invoice is required",
    );
  }
  const terms = await readPayableTerms(db, invoice);
  if (
    terms.destinationChain !== "base" ||
    terms.invoiceCurrency !== "USDC" ||
    terms.destinationAddress === "0x0000000000000000000000000000000000000000" ||
    !terms.maxAuthorizedDebitMinor ||
    terms.payableAmountMinor <= 0
  ) {
    throw new ApiError(
      409,
      "LIVE_TERMS_UNSUPPORTED",
      "A Base USDC payable and an approved maximum debit are required",
    );
  }
  const termsJson = JSON.stringify(terms);
  const approvals = await db.approval.findMany({
    where: {
      ...matchingApprovalFilter(invoiceId, invoice.approvalRound, termsJson),
      reviewerId: { notIn: [actor.id, invoice.createdById] },
      reviewer: {
        organizationId: actor.organizationId,
        role: { in: ["REVIEWER", "TREASURY_ADMINISTRATOR"] },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  const controls = await assessInvoiceControls(
    invoiceId,
    actor.organizationId,
    db,
  );
  if (
    controls.policySnapshot.demoMode ||
    controls.policy.decision === "BLOCK" ||
    controls.vendorRisk.decision === "BLOCK"
  ) {
    throw new ApiError(
      409,
      "PAYMENT_BLOCKED",
      "The current policy or vendor risk blocks this payable",
    );
  }
  if (
    approvals.length <
    Math.max(
      controls.policySnapshot.reviewerQuorum ?? 1,
      invoice.requiredApprovals ?? 1,
      controls.policy.requiredApprovals,
      controls.vendorRisk.requiredApprovals,
    )
  ) {
    throw new ApiError(
      409,
      "APPROVAL_TERMS_CHANGED",
      "The current payable needs fresh reviewer approval",
    );
  }
  return {
    invoice,
    terms,
    termsJson,
    policy: controls.policySnapshot,
    approvedAt: approvals[0].createdAt,
  };
}
