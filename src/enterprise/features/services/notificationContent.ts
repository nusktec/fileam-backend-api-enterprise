import { EnterpriseNotification, Prisma } from "@prisma/client";
import { prisma } from "../../../config/database";
import {
  FILING_STEP,
  consultantFilingPath,
  effectiveCompletedSteps,
} from "../../../constants/filingReadiness";
import {
  PHOTO_ONLY_PREVIEW,
  TRANSACTION_COMMENT_SENDER,
} from "../../../constants/transactionComments";
import { MONTH_NAMES } from "../constants";

const DAY_MS = 86_400_000;
/** Alerts for deadlines missed by more than this many days are grouped per client. */
export const OLDER_ALERT_DAYS = 30;
export const DEADLINE_ALERT_TYPES = ["filing_due", "filing_overdue", "compliance_alert"];
const FILING_ALERT_PREFIX = "filing_alert";
const OBLIGATION_ALERT_PREFIX = "obligation_alert";

export type NotificationRow = EnterpriseNotification;

export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function daysBetween(from: Date, to: Date): number {
  return Math.round((startOfUtcDay(to).getTime() - startOfUtcDay(from).getTime()) / DAY_MS);
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function formatDate(d: Date): string {
  return `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]!.slice(0, 3)} ${d.getUTCFullYear()}`;
}

export function formatMoney(amount: number, currency = "NGN"): string {
  const value = amount.toLocaleString("en-NG", { maximumFractionDigits: 2 });
  return !currency || currency === "NGN" ? `₦${value}` : `${currency} ${value}`;
}

export function periodLabel(taxType: string, year: number, month: number): string {
  const t = taxType.trim().toUpperCase();
  if (t === "CIT" || t === "PIT" || month < 1 || month > 12) return String(year);
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

function parseMonthKey(key: string): { year: number; month: number } | null {
  const m = /^(\d{4})-(\d{1,2})$/.exec(key.trim());
  return m ? { year: Number(m[1]), month: Number(m[2]) } : null;
}

function monthKeyLabel(key: string): string {
  const p = parseMonthKey(key);
  return p ? periodLabel("", p.year, p.month) : key;
}

function sentence(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return /[.!?…]["')\]]?$/.test(t) ? t : `${t}.`;
}

export function transactionsPath(clientId: string): string {
  return `/clients/${clientId}/financials/transactions`;
}

export function clientPath(clientId: string): string {
  return `/clients/${clientId}`;
}

/* ---------- Deadline alerts (filings and payroll obligations) ---------- */

export const filingAlertSelect = {
  id: true,
  userId: true,
  taxType: true,
  periodYear: true,
  periodMonth: true,
  totalPayable: true,
  currency: true,
  filingDueDate: true,
  status: true,
  submittedAt: true,
  currentStep: true,
  completedSteps: true,
  submissionProofUrl: true,
  payments: { where: { status: "completed" }, select: { amountPaid: true } },
} satisfies Prisma.TaxPayableSelect;

export type AlertFiling = Prisma.TaxPayableGetPayload<{ select: typeof filingAlertSelect }>;

export const obligationAlertSelect = {
  id: true,
  userId: true,
  type: true,
  period: true,
  amount: true,
  status: true,
  dueDate: true,
  assignedConsultantId: true,
} satisfies Prisma.PayrollObligationSelect;

export type AlertObligation = Prisma.PayrollObligationGetPayload<{
  select: typeof obligationAlertSelect;
}>;

function paidOn(f: AlertFiling): number {
  return f.payments.reduce((s, p) => s + Number(p.amountPaid), 0);
}

/**
 * submittedAt is reset on list loads until all 12 steps are done, so the
 * recorded submit, proof and payment steps also count as filed or paid.
 */
export function isFilingSettled(f: AlertFiling): boolean {
  if (f.submittedAt) return true;
  if (["submitted", "filed", "paid", "overpaid", "compliant"].includes(f.status)) return true;
  if (f.submissionProofUrl?.trim()) return true;
  const steps = effectiveCompletedSteps(f);
  if ([FILING_STEP.SUBMIT, FILING_STEP.PROOF, FILING_STEP.PAYMENT].some((s) => steps.includes(s))) {
    return true;
  }
  const due = Number(f.totalPayable);
  const paid = paidOn(f);
  return paid > 0 && paid >= due;
}

export type DeadlineSubject = {
  key: string;
  kind: "return" | "remittance";
  clientId: string;
  label: string;
  period: string;
  amount: number;
  currency: string;
  dueDate: Date;
  actionUrl: string;
  settled: boolean;
};

export function filingSubject(f: AlertFiling): DeadlineSubject {
  return {
    key: `${FILING_ALERT_PREFIX}:${f.id}`,
    kind: "return",
    clientId: f.userId,
    label: f.taxType,
    period: periodLabel(f.taxType, f.periodYear, f.periodMonth),
    amount: Math.max(0, Number(f.totalPayable) - paidOn(f)),
    currency: f.currency,
    dueDate: f.filingDueDate,
    actionUrl: consultantFilingPath(f.userId, f.id),
    settled: isFilingSettled(f),
  };
}

function relatedKey(userId: string, type: string, year: number, month: number): string {
  return `${userId}|${type.trim().toUpperCase()}|${year}|${month}`;
}

/** Finds the filing that covers each payroll obligation (same type and month). */
export async function relatedFilings(
  obligations: AlertObligation[],
): Promise<Map<string, AlertFiling>> {
  const out = new Map<string, AlertFiling>();
  const wanted = obligations.filter((o) => parseMonthKey(o.period));
  if (wanted.length === 0) return out;
  const filings = await prisma.taxPayable.findMany({
    where: {
      userId: { in: [...new Set(wanted.map((o) => o.userId))] },
      taxType: { in: [...new Set(wanted.map((o) => o.type.trim().toUpperCase()))] },
      periodYear: { in: [...new Set(wanted.map((o) => parseMonthKey(o.period)!.year))] },
    },
    select: filingAlertSelect,
  });
  const index = new Map(
    filings.map((f) => [relatedKey(f.userId, f.taxType, f.periodYear, f.periodMonth), f]),
  );
  for (const o of wanted) {
    const p = parseMonthKey(o.period)!;
    const f = index.get(relatedKey(o.userId, o.type, p.year, p.month));
    if (f) out.set(o.id, f);
  }
  return out;
}

/** An obligation covered by a filing shares that filing's single alert. */
export function obligationSubject(o: AlertObligation, related?: AlertFiling): DeadlineSubject {
  const paid = o.status.toUpperCase() !== "PENDING";
  if (related) {
    const s = filingSubject(related);
    return { ...s, settled: s.settled || paid };
  }
  return {
    key: `${OBLIGATION_ALERT_PREFIX}:${o.id}`,
    kind: "remittance",
    clientId: o.userId,
    label: o.type,
    period: monthKeyLabel(o.period),
    amount: Number(o.amount),
    currency: "NGN",
    dueDate: o.dueDate,
    actionUrl: clientPath(o.userId),
    settled: paid,
  };
}

export function deadlineAlertContent(s: DeadlineSubject, clientName: string | null, now: Date) {
  const days = daysBetween(now, s.dueDate);
  const overdue = days < 0;
  const who = clientName?.trim() ? `${clientName.trim()}'s` : "The";
  const what = `${who} ${s.label} ${s.kind} for ${s.period} (${formatMoney(s.amount, s.currency)})`;
  const when = days === 0 ? "today" : `in ${plural(days, "day")}`;
  return {
    type: s.kind === "remittance" ? "compliance_alert" : overdue ? "filing_overdue" : "filing_due",
    title: overdue ? `${s.label} ${s.kind} overdue` : `${s.label} ${s.kind} due ${when}`,
    body: overdue
      ? `${what} was due on ${formatDate(s.dueDate)} and is ${plural(-days, "day")} overdue.`
      : `${what} is due on ${formatDate(s.dueDate)}.`,
    actionUrl: s.actionUrl,
    overdue,
  };
}

type SubjectRef = { kind: "filing" | "obligation"; id: string };

function subjectRef(row: { type: string; dedupeKey: string | null; actionUrl?: string | null }): SubjectRef | null {
  const [prefix, id] = (row.dedupeKey ?? "").split(":");
  if (id) {
    if (prefix === FILING_ALERT_PREFIX || prefix === "filing_due" || prefix === "filing_overdue") {
      return { kind: "filing", id };
    }
    if (prefix === OBLIGATION_ALERT_PREFIX || prefix === "compliance_alert") {
      return { kind: "obligation", id };
    }
    if (prefix === "obligation_assigned" && id !== "prepayment") return { kind: "obligation", id };
  }
  const m = /\/filings\/([0-9a-f-]{36})/i.exec(row.actionUrl ?? "");
  return m && DEADLINE_ALERT_TYPES.includes(row.type) ? { kind: "filing", id: m[1]! } : null;
}

async function loadSubjects(refs: SubjectRef[]) {
  const filingIds = [...new Set(refs.filter((r) => r.kind === "filing").map((r) => r.id))];
  const obligationIds = [...new Set(refs.filter((r) => r.kind === "obligation").map((r) => r.id))];
  const [filings, obligations] = await Promise.all([
    filingIds.length
      ? prisma.taxPayable.findMany({ where: { id: { in: filingIds } }, select: filingAlertSelect })
      : Promise.resolve([] as AlertFiling[]),
    obligationIds.length
      ? prisma.payrollObligation.findMany({ where: { id: { in: obligationIds } }, select: obligationAlertSelect })
      : Promise.resolve([] as AlertObligation[]),
  ]);
  const related = await relatedFilings(obligations);

  // A PAYE obligation paid in payroll also settles the matching filing alert.
  const paidObligations = filings.length
    ? await prisma.payrollObligation.findMany({
        where: {
          userId: { in: [...new Set(filings.map((f) => f.userId))] },
          type: { in: [...new Set(filings.map((f) => f.taxType.toUpperCase()))] },
          status: "PAID",
        },
        select: obligationAlertSelect,
      })
    : [];
  const paidKeys = new Set<string>();
  for (const o of paidObligations) {
    const p = parseMonthKey(o.period);
    if (p) paidKeys.add(relatedKey(o.userId, o.type, p.year, p.month));
  }

  const map = new Map<string, DeadlineSubject>();
  for (const f of filings) {
    const s = filingSubject(f);
    if (paidKeys.has(relatedKey(f.userId, f.taxType, f.periodYear, f.periodMonth))) s.settled = true;
    map.set(`filing:${f.id}`, s);
  }
  for (const o of obligations) map.set(`obligation:${o.id}`, obligationSubject(o, related.get(o.id)));
  return { map, obligations: new Map(obligations.map((o) => [o.id, o])), related };
}

export function alertDedupeKey(s: DeadlineSubject, consultantUserId: string): string {
  return `${s.key}:${consultantUserId}`;
}

/** Creates the single alert for a return, or refreshes the existing one. */
export async function upsertDeadlineAlert(
  consultantUserId: string,
  s: DeadlineSubject,
  clientName: string,
  now: Date,
): Promise<void> {
  if (s.settled) return;
  const dedupeKey = alertDedupeKey(s, consultantUserId);
  const { type, title, body, actionUrl, overdue } = deadlineAlertContent(s, clientName, now);
  const existing = await prisma.enterpriseNotification.findUnique({ where: { dedupeKey } });
  if (existing) {
    await refreshAlert(existing, { type, title, body, actionUrl, dedupeKey }, overdue, now);
    return;
  }
  await prisma.enterpriseNotification.createMany({
    data: [{ consultantUserId, type, title, body, actionUrl, dedupeKey, clientId: s.clientId, clientName }],
    skipDuplicates: true,
  });
}

async function refreshAlert(
  row: NotificationRow,
  next: { type: string; title: string; body: string; actionUrl: string; dedupeKey: string },
  overdue: boolean,
  now: Date,
): Promise<NotificationRow> {
  const becameOverdue = overdue && !/overdue/i.test(row.title);
  if (
    row.type === next.type &&
    row.title === next.title &&
    row.body === next.body &&
    row.actionUrl === next.actionUrl &&
    row.dedupeKey === next.dedupeKey
  ) {
    return row;
  }
  const data = {
    ...next,
    ...(becameOverdue ? { read: false, readAt: null, createdAt: now } : {}),
  };
  try {
    return await prisma.enterpriseNotification.update({ where: { id: row.id }, data });
  } catch {
    return { ...row, ...data };
  }
}

export type LiveAlert = { row: NotificationRow; subject: DeadlineSubject | null };

/**
 * Keeps one alert per return, deletes duplicates and alerts for returns that
 * are filed, paid or gone, and refreshes the wording and link of the rest.
 */
export async function reconcileDeadlineAlerts(
  scope: { consultantUserId?: string; clientId?: string },
  now: Date = new Date(),
): Promise<LiveAlert[]> {
  const rows = await prisma.enterpriseNotification.findMany({
    where: { ...scope, type: { in: DEADLINE_ALERT_TYPES } },
    orderBy: { createdAt: "desc" },
  });
  if (rows.length === 0) return [];
  const refs = rows.map((r) => subjectRef(r));
  const { map } = await loadSubjects(refs.filter((r): r is SubjectRef => r != null));

  const remove: string[] = [];
  const groups = new Map<string, { subject: DeadlineSubject; rows: NotificationRow[] }>();
  const live: LiveAlert[] = [];
  rows.forEach((row, i) => {
    const ref = refs[i];
    if (!ref) {
      live.push({ row, subject: null });
      return;
    }
    const subject = map.get(`${ref.kind}:${ref.id}`);
    if (!subject || subject.settled) {
      remove.push(row.id);
      return;
    }
    const key = alertDedupeKey(subject, row.consultantUserId);
    const g = groups.get(key) ?? { subject, rows: [] };
    g.rows.push(row);
    groups.set(key, g);
  });

  const keepers: Array<{ key: string; subject: DeadlineSubject; row: NotificationRow }> = [];
  for (const [key, g] of groups) {
    const keeper =
      g.rows.find((r) => r.dedupeKey === key) ??
      g.rows.find((r) => /overdue/i.test(r.title)) ??
      g.rows[0]!;
    for (const r of g.rows) if (r.id !== keeper.id) remove.push(r.id);
    keepers.push({ key, subject: g.subject, row: keeper });
  }
  if (remove.length > 0) {
    await prisma.enterpriseNotification.deleteMany({ where: { id: { in: remove } } });
  }

  for (const { key, subject, row } of keepers) {
    const { overdue, ...content } = deadlineAlertContent(subject, row.clientName, now);
    live.push({ row: await refreshAlert(row, { ...content, dedupeKey: key }, overdue, now), subject });
  }
  return live;
}

export async function clearAlertsForFiling(filingId: string): Promise<void> {
  const f = await prisma.taxPayable.findUnique({ where: { id: filingId }, select: { userId: true } });
  if (f) await reconcileDeadlineAlerts({ clientId: f.userId });
}

/* ---------- Other notification types ---------- */

function txRef(row: { dedupeKey?: string | null; actionUrl?: string | null }): string | null {
  const fromKey = /^(?:transaction_flagged|transaction_comment_reply):((?:sale|expense)-[^:]+)/.exec(row.dedupeKey ?? "");
  if (fromKey) return fromKey[1]!;
  const fromUrl = /\/transactions\/((?:sale|expense)-[^/?#]+)/.exec(row.actionUrl ?? "");
  return fromUrl ? fromUrl[1]! : null;
}

function splitTx(ref: string): { kind: "sale" | "expense"; id: string } {
  const i = ref.indexOf("-");
  return { kind: ref.slice(0, i) as "sale" | "expense", id: ref.slice(i + 1) };
}

/** Keeps the transaction id in the dedupe key, since the link no longer carries it. */
export function transactionDedupeKey(
  type: string,
  actionUrl: string | null | undefined,
  consultantUserId: string,
): string | null {
  if (type !== "transaction_flagged" && type !== "transaction_comment_reply") return null;
  const ref = txRef({ actionUrl });
  if (!ref) return null;
  return `${type}:${ref}:${Date.now()}${Math.random().toString(36).slice(2, 8)}:${consultantUserId}`;
}

export function normalizeActionUrl(row: {
  type: string;
  actionUrl?: string | null;
  clientId?: string | null;
  dedupeKey?: string | null;
}): string | null {
  const url = row.actionUrl?.trim() || null;
  const m = url ? /^\/clients\/([^/?#]+)(\/[^?#]*)?/.exec(url) : null;
  const clientId = m?.[1] ?? row.clientId ?? null;
  if (!clientId) return url;
  const rest = (m?.[2] ?? "").replace(/\/$/, "");

  if (row.type === "transaction_flagged" || row.type === "transaction_comment_reply") {
    return transactionsPath(clientId);
  }
  const ref = subjectRef({ type: row.type, dedupeKey: row.dedupeKey ?? null, actionUrl: url });
  if (ref?.kind === "filing") return consultantFilingPath(clientId, ref.id);
  if (/^\/transactions(\/|$)/.test(rest)) return transactionsPath(clientId);
  if (/^\/payroll(\/|$)/.test(rest)) return clientPath(clientId);
  if (rest === "/tax-adjustments") return clientPath(clientId);
  if (rest === "/filings") return clientPath(clientId);
  return url;
}

function flagNoteFromBody(body: string): string | null {
  const m = /for review(?:\s*:\s*([\s\S]*))?\.?$/.exec(body.trim());
  if (!m) return body.trim() || null;
  const note = (m[1] ?? "").trim();
  return note || null;
}

function replyFromBody(body: string, clientName: string | null): string | null {
  const t = body.trim();
  if (!t) return null;
  const marker = "replied on a transaction";
  const idx = t.indexOf(marker);
  if (idx >= 0) return t.slice(idx + marker.length).replace(/^[:\s]+/, "").replace(/^\.$/, "") || null;
  if (clientName && t.startsWith(`${clientName}:`)) return t.slice(clientName.length + 1).trim() || null;
  const sep = t.indexOf(": ");
  return (sep >= 0 ? t.slice(sep + 2) : t).trim() || null;
}

async function lookupFlagNotes(refs: string[]): Promise<Map<string, string>> {
  const parsed = refs.map(splitTx);
  const ids = (k: string) => parsed.filter((p) => p.kind === k).map((p) => p.id);
  const select = { id: true, reviewNote: true };
  const saleIds = ids("sale");
  const expenseIds = ids("expense");
  const [sales, expenses] = await Promise.all([
    saleIds.length ? prisma.sale.findMany({ where: { id: { in: saleIds } }, select }) : [],
    expenseIds.length ? prisma.expense.findMany({ where: { id: { in: expenseIds } }, select }) : [],
  ]);
  const out = new Map<string, string>();
  for (const s of sales) if (s.reviewNote?.trim()) out.set(`sale-${s.id}`, s.reviewNote.trim());
  for (const e of expenses) if (e.reviewNote?.trim()) out.set(`expense-${e.id}`, e.reviewNote.trim());
  return out;
}

async function lookupReply(row: NotificationRow, ref: string): Promise<string | null> {
  const { kind, id } = splitTx(ref);
  const msg = await prisma.transactionCommentMessage.findFirst({
    where: {
      sender: TRANSACTION_COMMENT_SENDER.USER,
      thread: { kind, transactionId: id, ...(row.clientId ? { userId: row.clientId } : {}) },
      createdAt: { lte: new Date(row.createdAt.getTime() + 5000) },
    },
    orderBy: { createdAt: "desc" },
    select: { text: true },
  });
  return msg ? msg.text?.trim() || PHOTO_ONLY_PREVIEW : null;
}

function fallbackMessage(row: { title: string; body?: string | null; clientName?: string | null }): string {
  const body = row.body?.trim();
  if (body) return sentence(body);
  const name = row.clientName?.trim();
  return sentence(name && !row.title.includes(name) ? `${row.title} for ${name}` : row.title);
}

export function storedBody(row: { title: string; body?: string | null; clientName?: string | null }): string {
  return fallbackMessage(row);
}

/** Fills in the message and consultant link for any stored notification. */
export async function normalizeNotifications(rows: NotificationRow[]): Promise<NotificationRow[]> {
  if (rows.length === 0) return rows;

  const missingNotes = rows
    .filter((r) => r.type === "transaction_flagged" && !flagNoteFromBody(r.body))
    .map((r) => txRef(r))
    .filter((r): r is string => r != null);
  const assigned = rows
    .filter((r) => r.type === "obligation_assigned")
    .map((r) => subjectRef(r))
    .filter((r): r is SubjectRef => r != null);
  const paymentRef = (r: NotificationRow) => {
    const m = /^payment_confirmed:(.+):[^:]+$/.exec(r.dedupeKey ?? "");
    return r.type === "payment_confirmed" && m ? m[1]! : null;
  };
  const paymentRefs = rows.map(paymentRef).filter((r): r is string => r != null);

  const [notes, subjects, payments] = await Promise.all([
    missingNotes.length ? lookupFlagNotes(missingNotes) : Promise.resolve(new Map<string, string>()),
    loadSubjects(assigned),
    paymentRefs.length
      ? prisma.paymentRecord.findMany({
          where: { OR: [{ externalReference: { in: paymentRefs } }, { id: { in: paymentRefs } }] },
          select: {
            id: true,
            externalReference: true,
            amountPaid: true,
            currency: true,
            userId: true,
            taxPayable: { select: { id: true, taxType: true, periodYear: true, periodMonth: true } },
          },
        })
      : Promise.resolve([]),
  ]);

  return Promise.all(
    rows.map(async (row) => {
      const who = row.clientName?.trim() || "The client";
      let body = fallbackMessage(row);
      let actionUrl = normalizeActionUrl(row);
      const ref = txRef(row);

      if (row.type === "transaction_flagged") {
        const note = flagNoteFromBody(row.body) ?? (ref ? notes.get(ref) : undefined);
        const kind = ref ? splitTx(ref).kind : /flagged an? (sale|expense)/.exec(row.body)?.[1];
        const what = kind === "sale" ? "a sale" : kind === "expense" ? "an expense" : "a transaction";
        body = sentence(`${who} flagged ${what} for review${note ? `: ${note}` : ""}`);
      } else if (row.type === "transaction_comment_reply") {
        const comment = replyFromBody(row.body, row.clientName) ?? (ref ? await lookupReply(row, ref) : null);
        body = sentence(`${who} replied on a transaction${comment ? `: ${comment}` : ""}`);
      } else if (row.type === "obligation_assigned") {
        const sref = subjectRef(row);
        const o = sref ? subjects.obligations.get(sref.id) : undefined;
        if (o) {
          const f = subjects.related.get(o.id);
          body = `${who} assigned you the ${o.type} remittance for ${monthKeyLabel(o.period)} (${formatMoney(Number(o.amount))}), due on ${formatDate(o.dueDate)}.`;
          actionUrl = f ? consultantFilingPath(o.userId, f.id) : clientPath(o.userId);
        }
      } else if (row.type === "payment_confirmed") {
        const pref = paymentRef(row);
        const p = payments.find(
          (x) => (x.externalReference === pref || x.id === pref) && (!row.clientId || x.userId === row.clientId),
        );
        if (p) {
          const t = p.taxPayable;
          body = `${who}'s ${t.taxType} payment of ${formatMoney(Number(p.amountPaid), p.currency)} for ${periodLabel(t.taxType, t.periodYear, t.periodMonth)} was confirmed.`;
          actionUrl = consultantFilingPath(p.userId, t.id);
        }
      }
      return { ...row, body, actionUrl };
    }),
  );
}
