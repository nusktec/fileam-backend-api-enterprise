import {
  ASSET_PAYMENT_ACCOUNT_HINT,
  assetTypeMismatch,
  expenditureTypeMismatch,
  normalizeAssetPaymentAccount,
} from "../constants/assetClassification";
import { LEDGER_REFERENCE_TYPES } from "../constants/ledger";
import { resolveUserBankLedgerAccount } from "../utils/bankLedgerAccount";
import { HttpReplyError } from "../utils/httpReplyError";
import { ledgerService } from "./ledgerService";

export function assertAssetTypeFits(
  name: string,
  type: string,
  status = 400,
  expenditureType?: string | null,
) {
  const problem =
    assetTypeMismatch(name, type) ?? expenditureTypeMismatch(expenditureType, type);
  if (problem) throw new HttpReplyError(status, problem);
}

/** The paid-from account an approval posts against. */
export async function requireAssetPaymentAccount(
  userId: string,
  raw: unknown,
  stored: string | null,
  status = 400,
): Promise<string> {
  const account = (await resolveAssetPaymentAccount(userId, raw, status)) ?? stored;
  if (!account) {
    throw new HttpReplyError(
      status,
      `paymentAccount is required on approval (${ASSET_PAYMENT_ACCOUNT_HINT})`,
    );
  }
  return account;
}

/** Validates a paid-from value; undefined input stays undefined. */
export async function resolveAssetPaymentAccount(
  userId: string,
  raw: unknown,
  status = 400,
): Promise<string | undefined> {
  if (raw == null || String(raw).trim() === "") return undefined;
  const code = normalizeAssetPaymentAccount(raw);
  if (!code) {
    throw new HttpReplyError(
      status,
      `Invalid paymentAccount "${String(raw)}". Use ${ASSET_PAYMENT_ACCOUNT_HINT}`,
    );
  }
  if (code.startsWith("BANK:")) await resolveUserBankLedgerAccount(userId, code.slice(5));
  return code;
}

export async function removeAssetPurchasePosting(userId: string, assetId: string) {
  await ledgerService.deletePostedByReference(
    userId,
    LEDGER_REFERENCE_TYPES.ASSET_PURCHASE,
    assetId,
  );
  await ledgerService.deletePostedByReferencePrefix(
    userId,
    LEDGER_REFERENCE_TYPES.DEPRECIATION,
    `${assetId}:dep:`,
  );
}
