import { Prisma, TaxPayable } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../config/database";
import {
  FILING_STEP,
  allFilingSteps,
  consultantFilingPath,
  effectiveCompletedSteps,
  enterpriseFilingCompletion,
  filingProgressPatch,
  filingStepKey,
  filingStepTitle,
  parseFilingStep,
} from "../../constants/filingReadiness";
import { isFilingCompliant } from "../../constants/filingStatusRules";
import { WORKSPACE_TIMELINE_EVENTS } from "../../constants/filingWorkspace";
import { PAYMENT_METHODS } from "../../constants/taxPayable";
import {
  RECORDED_STEP_STATUS,
  syncLegacyFilingSteps,
} from "../../services/filingProgressService";
import { HttpReplyError } from "../../utils/httpReplyError";
import {
  assertFilingReady,
  assertFilingStepsAllowed,
  completedPaymentsInclude as paymentsInclude,
  compliantFilingPatch,
  filingPaymentSummary,
  hasClientPaymentEvidence,
  paymentProgressPatch,
  paymentReceiptOf,
  recordClientFilingPayment,
  submissionProofOf,
  withLockedFiling,
  type FilingWithPayments as Filing,
} from "../../services/filingCompliance";

type Body = Record<string, unknown>;

export type FilingActor = {
  /** Client user that owns the filing. */
  clientUserId: string;
  /** :clientId used in the consultant app URL. */
  clientId: string;
  actorId: string;
  actorName: string;
};

export const FILING_AUDIT_TYPES = {
  STEP_COMPLETED: "filing_step_completed",
  STEP_UPDATED: "filing_step_updated",
  PROOF_UPLOADED: "filing_proof_uploaded",
  PAYMENT_RECORDED: "filing_payment_recorded",
  COMPLIANT: "filing_marked_compliant",
} as const;

const CONSULTANT_PAYMENT_SOURCE = "consultant_filing_workflow";
const MAX_AMOUNT = 999_999_999_999;

const COMPLETE_STATUSES = ["complete", "completed", "done", "met", "true"];
const OPEN_STATUSES = ["in_progress", "inprogress", "pending", "incomplete", "todo", "not_started", "false"];

function badRequest(message: string): HttpReplyError {
  return new HttpReplyError(400, message, null, "VALIDATION_ERROR");
}

function asObject(v: unknown): Body {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Body) : {};
}

function text(v: unknown): string | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return undefined;
  return v.trim() || undefined;
}

function pick(body: Body, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = text(body[k]);
    if (v) return v;
  }
  return undefined;
}

/** A file reference given as a URL string or as an object such as { url, name }. */
function fileRef(v: unknown): { url?: string; name?: string } {
  const direct = typeof v === "string" ? text(v) : undefined;
  if (direct) return { url: direct };
  const o = asObject(v);
  return {
    url: pick(o, "url", "fileUrl", "href", "key", "fileKey"),
    name: pick(o, "name", "fileName", "filename", "originalName"),
  };
}

function pickFile(body: Body, ...keys: string[]): { url?: string; name?: string } {
  for (const k of keys) {
    const ref = fileRef(body[k]);
    if (ref.url) return ref;
  }
  return {};
}

function fileNameFromUrl(url: string): string | undefined {
  const last = url.split("?")[0]!.split("/").pop();
  if (!last) return undefined;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

type Evidence = {
  proofUrl?: string;
  proofName?: string;
  receiptUrl?: string;
  receiptName?: string;
};

function readEvidence(body: Body, genericTarget?: "proof" | "receipt"): Evidence {
  const proof = pickFile(
    body,
    "submissionProofUrl",
    "proofUrl",
    "proofOfSubmissionUrl",
    "proofOfSubmission",
    "submissionProof",
    "proof",
  );
  const receipt = pickFile(
    body,
    "paymentReceiptUrl",
    "receiptUrl",
    "paymentReceipt",
    "receipt",
    "proofOfPaymentUrl",
    "proofOfPayment",
  );
  const out: Evidence = {
    proofUrl: proof.url,
    proofName: pick(body, "submissionProofName", "proofName") ?? proof.name,
    receiptUrl: receipt.url,
    receiptName: pick(body, "paymentReceiptName", "receiptName") ?? receipt.name,
  };
  if (genericTarget) {
    const generic = pickFile(body, "fileUrl", "url", "documentUrl", "file", "attachmentUrl", "attachment", "fileKey");
    const genericName = pick(body, "fileName", "filename", "name") ?? generic.name;
    const kind = (pick(body, "type", "kind", "proofType", "documentType") ?? "").toLowerCase();
    const step = parseFilingStep(body.step ?? body.stepId ?? body.stepKey ?? body.key);
    const toReceipt =
      /receipt|payment/.test(kind) ||
      step === FILING_STEP.RECEIPT ||
      (!kind && step == null && genericTarget === "receipt");
    if (toReceipt) {
      out.receiptUrl = out.receiptUrl ?? generic.url;
      if (out.receiptUrl) out.receiptName = out.receiptName ?? genericName;
    } else {
      out.proofUrl = out.proofUrl ?? generic.url;
      if (out.proofUrl) out.proofName = out.proofName ?? genericName;
    }
  }
  return out;
}

function evidencePatch(e: Evidence): Prisma.TaxPayableUpdateInput {
  return {
    ...(e.proofUrl
      ? {
          submissionProofUrl: e.proofUrl,
          submissionProofName: e.proofName ?? fileNameFromUrl(e.proofUrl) ?? null,
        }
      : {}),
    ...(e.receiptUrl
      ? {
          paymentReceiptUrl: e.receiptUrl,
          paymentReceiptName: e.receiptName ?? fileNameFromUrl(e.receiptUrl) ?? null,
        }
      : {}),
  };
}

function evidenceSteps(e: Evidence): number[] {
  return [
    ...(e.proofUrl ? [FILING_STEP.PROOF] : []),
    ...(e.receiptUrl ? [FILING_STEP.RECEIPT] : []),
  ];
}

function withEvidence(f: Filing, e: Evidence, rrr?: string): Filing {
  return {
    ...f,
    rrr: rrr ?? f.rrr,
    submissionProofUrl: e.proofUrl ?? f.submissionProofUrl,
    paymentReceiptUrl: e.receiptUrl ?? f.paymentReceiptUrl,
  };
}

function filingLabel(f: TaxPayable): string {
  const t = f.taxType.trim().toUpperCase();
  const period =
    t === "CIT" || t === "PIT"
      ? String(f.periodYear)
      : `${f.periodYear}-${String(f.periodMonth).padStart(2, "0")}`;
  return `${t} return ${period}`;
}

function parseAmount(body: Body): number | undefined {
  for (const k of ["amount", "amountPaid", "paidAmount", "paymentAmount", "totalPaid"]) {
    const raw = body[k];
    if (raw == null || raw === "") continue;
    const n =
      typeof raw === "number"
        ? raw
        : typeof raw === "string"
          ? Number(raw.replace(/^(NGN|₦)/i, "").replace(/[,\s]/g, ""))
          : NaN;
    if (!Number.isFinite(n) || n < 0 || n > MAX_AMOUNT) {
      throw badRequest("amount must be a valid non-negative number");
    }
    return Math.round(n * 100) / 100;
  }
  return undefined;
}

function parsePaidAt(body: Body): Date {
  const raw = pick(body, "date", "paidAt", "paymentDate", "datePaid", "paidOn");
  if (!raw) return new Date();
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw badRequest("date must be a valid date");
  return d;
}

async function findFiling(clientUserId: string, filingId: string): Promise<Filing> {
  await syncLegacyFilingSteps(clientUserId, filingId);
  const filing = await prisma.taxPayable.findFirst({
    where: { id: filingId, userId: clientUserId },
    include: paymentsInclude,
  });
  if (!filing) throw new HttpReplyError(404, "Filing not found", null, "NOT_FOUND");
  return filing;
}

function assertEditable(f: TaxPayable): void {
  if (isFilingCompliant(f)) {
    throw badRequest("Compliant filings cannot be edited.");
  }
}

async function recordStepMeta(
  tx: Prisma.TransactionClient,
  actor: FilingActor,
  filingId: string,
  stepId: number,
  meta: {
    status: "complete" | "in_progress" | "pending";
    note?: string | null;
    fileUrl?: string | null;
  },
) {
  const done = meta.status === "complete";
  const data = {
    status: done ? RECORDED_STEP_STATUS : meta.status,
    completedAt: done ? new Date() : null,
    completedBy: done ? actor.actorName : null,
    ...(meta.note !== undefined ? { note: meta.note } : {}),
    ...(meta.fileUrl !== undefined ? { fileUrl: meta.fileUrl } : {}),
  };
  return tx.enterpriseFilingPreparationStep.upsert({
    where: { filingId_stepId: { filingId, stepId } },
    create: { filingId, clientUserId: actor.clientUserId, stepId, ...data },
    update: data,
  });
}

async function recordEvidenceMeta(
  tx: Prisma.TransactionClient,
  actor: FilingActor,
  filingId: string,
  e: Evidence,
) {
  if (e.proofUrl) {
    await recordStepMeta(tx, actor, filingId, FILING_STEP.PROOF, { status: "complete", fileUrl: e.proofUrl });
    await timeline(tx, filingId, WORKSPACE_TIMELINE_EVENTS.PROOF_UPLOADED, "Proof of submission uploaded.");
  }
  if (e.receiptUrl) {
    await recordStepMeta(tx, actor, filingId, FILING_STEP.RECEIPT, { status: "complete", fileUrl: e.receiptUrl });
    await timeline(tx, filingId, WORKSPACE_TIMELINE_EVENTS.RECEIPT_UPLOADED, "Payment receipt uploaded.");
  }
}

async function timeline(
  tx: Prisma.TransactionClient,
  taxPayableId: string,
  event: string,
  description: string,
) {
  await tx.filingTimelineEvent.create({
    data: { taxPayableId, event, description, eventDate: new Date() },
  });
}

async function audit(
  actor: FilingActor,
  f: TaxPayable,
  type: string,
  reason: string,
  opts: { amount?: number; highRisk?: boolean; date?: Date } = {},
) {
  try {
    const { featuresAuditTrailService } = await import(
      "../features/services/auditTrailService"
    );
    const { clientDisplayName } = await import(
      "../features/services/notificationService"
    );
    await featuresAuditTrailService.recordEvent({
      txId: f.id,
      clientUserId: actor.clientUserId,
      clientName: await clientDisplayName(actor.clientUserId),
      amount: opts.amount ?? 0,
      actor: actor.actorId,
      actorType: "consultant",
      type,
      reason: `${filingLabel(f)}: ${reason}`,
      category: "Expense",
      transactionDate: opts.date ?? new Date(),
      highRisk: opts.highRisk,
    });
  } catch (error) {
    console.error("Failed to record filing audit event:", error);
  }
}

async function clearAlerts(filingId: string) {
  try {
    const { clearFilingAlerts } = await import(
      "../features/services/notificationService"
    );
    await clearFilingAlerts(filingId);
  } catch (error) {
    console.error("Failed to clear filing alerts:", error);
  }
}

async function buildSteps(f: Filing, clientId: string) {
  const stored = await prisma.enterpriseFilingPreparationStep.findMany({
    where: { filingId: f.id, clientUserId: f.userId },
  });
  const byId = new Map(stored.map((row) => [row.stepId, row]));
  const done = new Set(effectiveCompletedSteps(f));
  const fixPath = consultantFilingPath(clientId, f.id);
  const partlyPaid = filingPaymentSummary(f).paymentState === "partially_paid";
  return allFilingSteps().map((id) => {
    const row = byId.get(id);
    const complete = done.has(id);
    const fallbackFile =
      id === FILING_STEP.PROOF
        ? submissionProofOf(f)
        : id === FILING_STEP.RECEIPT
          ? paymentReceiptOf(f)
          : undefined;
    return {
      id,
      step: id,
      stepKey: filingStepKey(id),
      name: filingStepTitle(id),
      status: complete
        ? "complete"
        : row?.status === "in_progress" || (id === FILING_STEP.PAYMENT && partlyPaid)
          ? "in_progress"
          : "pending",
      completedAt: complete ? row?.completedAt?.toISOString() ?? null : null,
      completedBy: complete ? row?.completedBy ?? null : null,
      note: row?.note ?? null,
      fileUrl: row?.fileUrl ?? fallbackFile ?? null,
      fixPath,
    };
  });
}

/** Workspace shape these endpoints have always returned, plus shared progress. */
async function workflowResponse(actor: FilingActor, filingId: string) {
  const { filingWorkspaceService } = await import(
    "../../mobile/services/filingWorkspaceService"
  );
  const f = await findFiling(actor.clientUserId, filingId);
  const workspace = await filingWorkspaceService.getById(actor.clientUserId, filingId);
  const { totalPaid, balanceDue, paymentState } = filingPaymentSummary(f);
  return {
    ...workspace,
    ...enterpriseFilingCompletion(f, actor.clientId),
    totalPaid,
    balanceDue,
    paymentState,
    currency: f.currency,
    steps: await buildSteps(f, actor.clientId),
  };
}

function requireStep(value: unknown): number {
  const step = parseFilingStep(value);
  if (step == null) throw badRequest("step must be a number from 1 to 12 or a valid step key");
  return step;
}

function readSteps(body: Body): number[] {
  const single = body.step ?? body.stepId ?? body.stepNumber ?? body.stepKey ?? body.key ?? body.currentStep;
  const list = Array.isArray(body.completedSteps)
    ? body.completedSteps
    : Array.isArray(body.steps)
      ? body.steps
      : null;
  const steps = new Set<number>();
  if (single != null && single !== "") steps.add(requireStep(single));
  if (list) for (const v of list) steps.add(requireStep(v));
  if (steps.size === 0) throw badRequest("step is required (1-12)");
  return [...steps].sort((a, b) => a - b);
}

function readStatus(body: Body): "complete" | "in_progress" | "pending" | undefined {
  const raw = body.status ?? body.completed ?? body.complete ?? body.met;
  if (raw == null || raw === "") return undefined;
  const s = String(raw).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (COMPLETE_STATUSES.includes(s)) return "complete";
  if (OPEN_STATUSES.includes(s)) return s.startsWith("in_") || s === "inprogress" ? "in_progress" : "pending";
  throw badRequest("status must be complete, in_progress or pending");
}

function stepEvidence(step: number, body: Body): Evidence {
  if (step === FILING_STEP.PROOF) return readEvidence({ ...body, step: undefined, stepId: undefined, stepKey: undefined, key: undefined }, "proof");
  if (step === FILING_STEP.RECEIPT) return readEvidence({ ...body, step: undefined, stepId: undefined, stepKey: undefined, key: undefined }, "receipt");
  return {};
}

async function markCompliant(actor: FilingActor, filingId: string, body: Body, note?: string) {
  const evidence = readEvidence(body);
  const rrr = pick(body, "rrr");
  const result = await withLockedFiling(actor.clientUserId, filingId, async (tx, f) => {
    if (isFilingCompliant(f)) return { filing: f, changed: false };

    const recorded = effectiveCompletedSteps(f);
    const steps = [...recorded, ...evidenceSteps(evidence)];
    const next = withEvidence(f, evidence, rrr);
    // The client already declared payment in the mobile wizard.
    if (
      recorded.includes(FILING_STEP.PAYMENT) &&
      Number(f.totalPayable) > 0 &&
      hasClientPaymentEvidence(next)
    ) {
      next.payments = [
        await recordClientFilingPayment(tx, f, Number(f.totalPayable), text(next.rrr)!),
      ];
    }
    const { totalPaid } = assertFilingReady(steps, next);
    await tx.taxPayable.update({
      where: { id: f.id },
      data: {
        ...evidencePatch(evidence),
        ...(rrr ? { rrr } : {}),
        ...compliantFilingPatch(f, totalPaid),
      },
    });
    await recordEvidenceMeta(tx, actor, f.id, evidence);
    await recordStepMeta(tx, actor, f.id, FILING_STEP.COMPLIANT, { status: "complete", note });
    await timeline(
      tx,
      f.id,
      WORKSPACE_TIMELINE_EVENTS.COMPLIANT,
      `Marked compliant by ${actor.actorName}. Total paid: ${totalPaid}.`,
    );
    return { filing: f, changed: true };
  });

  if (result.changed) {
    await audit(actor, result.filing, FILING_AUDIT_TYPES.COMPLIANT, "marked compliant", {
      amount: Number(result.filing.totalPayable),
      highRisk: true,
    });
    await clearAlerts(filingId);
  }
}

async function completeSteps(actor: FilingActor, filingId: string, steps: number[], body: Body) {
  const note = pick(body, "note");
  const work = steps.filter((s) => s !== FILING_STEP.COMPLIANT);
  const evidence: Evidence = {};
  for (const s of work) {
    const e = stepEvidence(s, work.length === 1 ? body : { ...body, fileUrl: undefined, url: undefined, documentUrl: undefined, file: undefined, attachmentUrl: undefined, attachment: undefined, fileKey: undefined });
    if (e.proofUrl) Object.assign(evidence, { proofUrl: e.proofUrl, proofName: e.proofName });
    if (e.receiptUrl) Object.assign(evidence, { receiptUrl: e.receiptUrl, receiptName: e.receiptName });
  }

  // Completing the payment step with an amount records that payment.
  if (
    steps.length === 1 &&
    steps[0] === FILING_STEP.PAYMENT &&
    parseAmount(body) !== undefined
  ) {
    await filingWorkflowService.recordPayment(actor, filingId, body);
    return;
  }

  if (work.length > 0) {
    const filing = await withLockedFiling(actor.clientUserId, filingId, async (tx, f) => {
      assertEditable(f);
      const reference = pick(body, "submissionReference");
      const rrr = work.includes(FILING_STEP.PAYMENT) ? pick(body, "rrr") : undefined;
      assertFilingStepsAllowed(work, withEvidence(f, evidence, rrr), {
        inProgress: effectiveCompletedSteps(f).includes(FILING_STEP.PAYMENT),
      });
      await tx.taxPayable.update({
        where: { id: f.id },
        data: {
          ...evidencePatch(evidence),
          ...(reference ? { submissionReference: reference } : {}),
          ...(rrr ? { rrr } : {}),
          ...filingProgressPatch([...effectiveCompletedSteps(f), ...work, ...evidenceSteps(evidence)]),
        },
      });
      await recordEvidenceMeta(tx, actor, f.id, evidence);
      const fileUrl = work.length === 1 ? fileRef(body.fileUrl).url : undefined;
      for (const s of work) {
        await recordStepMeta(tx, actor, f.id, s, { status: "complete", note, fileUrl });
      }
      if (work.includes(FILING_STEP.SUBMIT) && !effectiveCompletedSteps(f).includes(FILING_STEP.SUBMIT)) {
        await timeline(tx, f.id, WORKSPACE_TIMELINE_EVENTS.SUBMITTED, `Submission recorded by ${actor.actorName}.`);
      }
      return f;
    });
    for (const s of work) {
      await audit(actor, filing, FILING_AUDIT_TYPES.STEP_COMPLETED, `step ${s} (${filingStepTitle(s)}) completed`);
    }
    if (work.some((s) => s >= FILING_STEP.SUBMIT && s <= FILING_STEP.PAYMENT)) await clearAlerts(filingId);
  }

  if (steps.includes(FILING_STEP.COMPLIANT)) {
    await markCompliant(actor, filingId, body, note);
  }
}

export const filingWorkflowService = {
  async getSteps(clientUserId: string, filingId: string, clientId = clientUserId) {
    await syncLegacyFilingSteps(clientUserId, filingId);
    const f = await prisma.taxPayable.findFirst({
      where: { id: filingId, userId: clientUserId },
      include: paymentsInclude,
    });
    if (!f) return null;
    const { completionPercent, completion } = enterpriseFilingCompletion(f, clientId);
    return {
      steps: await buildSteps(f, clientId),
      overallProgress: completionPercent,
      completionPercent,
      completion,
    };
  },

  async completeStep(actor: FilingActor, filingId: string, rawBody: unknown) {
    const body = asObject(rawBody);
    await findFiling(actor.clientUserId, filingId);
    const steps = readSteps(body);
    await completeSteps(actor, filingId, steps, body);
    return workflowResponse(actor, filingId);
  },

  async updateStep(actor: FilingActor, filingId: string, rawStep: unknown, rawBody: unknown) {
    const body = asObject(rawBody);
    const existing = await findFiling(actor.clientUserId, filingId);
    const step = requireStep(rawStep);
    const wasDone = effectiveCompletedSteps(existing).includes(step);
    const note = body.note === null ? null : pick(body, "note");
    const fileUrl = body.fileUrl === null ? null : fileRef(body.fileUrl).url;
    const status =
      readStatus(body) ??
      (wasDone ? "complete" : note !== undefined || fileUrl !== undefined ? "in_progress" : "complete");

    if (status === "complete" && !(wasDone && readStatus(body) === undefined)) {
      await completeSteps(actor, filingId, [step], body);
    } else {
      const filing = await withLockedFiling(actor.clientUserId, filingId, async (tx, f) => {
        assertEditable(f);
        const current = effectiveCompletedSteps(f);
        if (status === "complete") {
          const evidence = stepEvidence(step, body);
          await tx.taxPayable.update({ where: { id: f.id }, data: evidencePatch(evidence) });
          await tx.enterpriseFilingPreparationStep.upsert({
            where: { filingId_stepId: { filingId: f.id, stepId: step } },
            create: {
              filingId: f.id,
              clientUserId: actor.clientUserId,
              stepId: step,
              status: RECORDED_STEP_STATUS,
              note: note ?? null,
              fileUrl: fileUrl ?? null,
            },
            update: { note, fileUrl },
          });
          return f;
        }
        await tx.taxPayable.update({
          where: { id: f.id },
          data: filingProgressPatch(current.filter((s) => s !== step)),
        });
        await recordStepMeta(tx, actor, f.id, step, { status, note, fileUrl });
        return f;
      });
      await audit(
        actor,
        filing,
        FILING_AUDIT_TYPES.STEP_UPDATED,
        `step ${step} (${filingStepTitle(step)}) set to ${status}`,
      );
    }

    const f = await findFiling(actor.clientUserId, filingId);
    const view = (await buildSteps(f, actor.clientId))[step - 1]!;
    return { ...view, ...enterpriseFilingCompletion(f, actor.clientId) };
  },

  async uploadProof(actor: FilingActor, filingId: string, rawBody: unknown) {
    const body = asObject(rawBody);
    const { filing, evidence } = await withLockedFiling(actor.clientUserId, filingId, async (tx, f) => {
      assertEditable(f);
      const evidence = readEvidence(body, "proof");
      if (!evidence.proofUrl && !evidence.receiptUrl) {
        throw badRequest("submissionProofUrl or paymentReceiptUrl is required");
      }
      const reference = pick(body, "submissionReference");
      await tx.taxPayable.update({
        where: { id: f.id },
        data: {
          ...evidencePatch(evidence),
          ...(reference ? { submissionReference: reference } : {}),
          ...filingProgressPatch([...effectiveCompletedSteps(f), ...evidenceSteps(evidence)]),
        },
      });
      await recordEvidenceMeta(tx, actor, f.id, evidence);
      return { filing: f, evidence };
    });
    const what = [
      evidence.proofUrl ? "proof of submission" : "",
      evidence.receiptUrl ? "payment receipt" : "",
    ].filter(Boolean).join(" and ");
    await audit(actor, filing, FILING_AUDIT_TYPES.PROOF_UPLOADED, `${what} uploaded`);
    if (evidence.proofUrl) await clearAlerts(filingId);
    return workflowResponse(actor, filingId);
  },

  async recordPayment(actor: FilingActor, filingId: string, rawBody: unknown) {
    const body = asObject(rawBody);
    const result = await withLockedFiling(actor.clientUserId, filingId, async (tx, f) => {
      assertEditable(f);
      const due = Number(f.totalPayable);
      const amount = parseAmount(body) ?? (due <= 0 ? 0 : undefined);
      if (amount === undefined) throw badRequest("amount (or amountPaid) is required");
      if (amount <= 0 && due > 0) throw badRequest("amount must be greater than 0");
      const paidAt = parsePaidAt(body);
      const reference = pick(body, "rrr", "reference", "paymentReference", "externalReference", "transactionReference");
      const methodRaw = (pick(body, "method", "paymentMethod") ?? "").toLowerCase();
      const method = (PAYMENT_METHODS as readonly string[]).includes(methodRaw) ? methodRaw : "bank_transfer";
      const receipt = readEvidence({ ...body, step: undefined, stepId: undefined, stepKey: undefined, key: undefined, type: "receipt" }, "receipt");
      const evidence: Evidence = { receiptUrl: receipt.receiptUrl, receiptName: receipt.receiptName };

      // Re-sending the same reference corrects that payment instead of doubling it.
      const prior = f.payments.find((p) =>
        reference
          ? p.externalReference === reference
          : !p.externalReference && asObject(p.metadata).source === CONSULTANT_PAYMENT_SOURCE,
      );
      if (prior && asObject(prior.metadata).source !== CONSULTANT_PAYMENT_SOURCE) {
        throw new HttpReplyError(409, "A payment with this reference is already recorded.", null, "DUPLICATE_PAYMENT");
      }
      const data = {
        amountPaid: new Decimal(amount),
        method,
        status: "completed",
        paidAt,
        externalReference: reference ?? null,
        metadata: { source: CONSULTANT_PAYMENT_SOURCE, recordedBy: actor.actorId },
      };
      const record = prior
        ? await tx.paymentRecord.update({ where: { id: prior.id }, data })
        : await tx.paymentRecord.create({
            data: { ...data, taxPayableId: f.id, userId: f.userId, currency: f.currency },
          });

      const pay = filingPaymentSummary({
        totalPayable: f.totalPayable,
        payments: [...f.payments.filter((p) => p.id !== record.id), record],
      });
      await tx.taxPayable.update({
        where: { id: f.id },
        data: {
          ...evidencePatch(evidence),
          ...(reference ? { rrr: reference } : {}),
          ...paymentProgressPatch(f, evidenceSteps(evidence), pay.fullyPaid),
        },
      });
      await recordStepMeta(tx, actor, f.id, FILING_STEP.PAYMENT, {
        status: pay.fullyPaid ? "complete" : "in_progress",
        note: pick(body, "note"),
      });
      await recordEvidenceMeta(tx, actor, f.id, evidence);
      await timeline(
        tx,
        f.id,
        WORKSPACE_TIMELINE_EVENTS.PAYMENT_RECORDED,
        `Payment of ${f.currency} ${amount} recorded${reference ? ` (${reference})` : ""}.${pay.fullyPaid ? "" : ` Balance due: ${f.currency} ${pay.balanceDue}.`}`,
      );
      return { filing: f, amount, paidAt, reference, paymentId: record.id, fullyPaid: pay.fullyPaid };
    });

    await audit(
      actor,
      result.filing,
      FILING_AUDIT_TYPES.PAYMENT_RECORDED,
      `payment of ${result.filing.currency} ${result.amount} recorded${result.reference ? ` (${result.reference})` : ""}`,
      { amount: result.amount, date: result.paidAt },
    );
    if (result.fullyPaid) await clearAlerts(filingId);
    const response = await workflowResponse(actor, filingId);
    return {
      ...response,
      amount: result.amount,
      amountPaid: result.amount,
      date: pick(body, "date") ?? result.paidAt.toISOString().slice(0, 10),
      paidAt: result.paidAt.toISOString(),
      rrr: result.reference ?? response.rrr,
      paymentId: result.paymentId,
    };
  },

  async markCompliant(actor: FilingActor, filingId: string, rawBody: unknown) {
    const body = asObject(rawBody);
    await markCompliant(actor, filingId, body, pick(body, "note"));
    return workflowResponse(actor, filingId);
  },
};
