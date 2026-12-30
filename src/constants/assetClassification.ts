import { ASSET_TYPES, type AssetType } from "./assets";
import {
  ASSET_TYPE_TO_EXPENDITURE_TYPE,
  CAPITAL_ALLOWANCE_TABLE_I,
  EXPENDITURE_TYPES,
  expenditureTypeForAsset,
  isExpenditureType,
  type ExpenditureType,
} from "./capitalAllowance";
import { LEDGER_ACCOUNTS } from "./ledger";

const ASSET_TYPE_ALIASES: Record<string, AssetType> = {
  VEHICLES: "VEHICLE",
  MOTOR_VEHICLE: "VEHICLE",
  MOTOR_VEHICLES: "VEHICLE",
  COMPUTER: "COMPUTER_IT",
  COMPUTERS: "COMPUTER_IT",
  COMPUTER_EQUIPMENT: "COMPUTER_IT",
  COMPUTERS_IT: "COMPUTER_IT",
  COMPUTER_AND_IT: "COMPUTER_IT",
  IT: "COMPUTER_IT",
  IT_EQUIPMENT: "COMPUTER_IT",
  PLANT_MACHINERY: "MACHINERY",
  PLANT_AND_MACHINERY: "MACHINERY",
  FURNITURE_FITTINGS: "FURNITURE",
  FURNITURE_AND_FITTINGS: "FURNITURE",
  BUILDINGS: "BUILDING",
  SOFTWARE: "SOFTWARE_LICENSES",
  SOFTWARE_LICENSE: "SOFTWARE_LICENSES",
  SOFTWARE_LICENCE: "SOFTWARE_LICENSES",
  SOFTWARE_LICENCES: "SOFTWARE_LICENSES",
  OTHER: "OTHER_ASSET",
  OTHERS: "OTHER_ASSET",
  OTHER_ASSETS: "OTHER_ASSET",
};

/** Accepts enum values and display labels such as "Computer & IT". */
export function normalizeAssetType(value: unknown): AssetType | null {
  if (typeof value !== "string") return null;
  const key = value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  if ((ASSET_TYPES as readonly string[]).includes(key)) return key as AssetType;
  return ASSET_TYPE_ALIASES[key] ?? null;
}

const words = (list: string) => new RegExp(`\\b(?:${list})\\b`, "i");

/** `also` lists neighbouring types the same kind of item is reasonably filed under. */
const NAME_RULES: Array<{
  pattern: RegExp;
  expected: AssetType;
  label: string;
  also: AssetType[];
}> = [
  {
    pattern: words(
      "software|licen[cs]es?|saas|erp|crm|quickbooks|antivirus|microsoft office|ms office|office 365|microsoft 365|windows server|windows (?:10|11)|autocad|adobe|sage (?:50|100|200|300)|zoho|mobile app|web ?app",
    ),
    expected: "SOFTWARE_LICENSES",
    label: "Software & Licenses",
    also: ["COMPUTER_IT"],
  },
  {
    pattern: words(
      "servers?|laptops?|computers?|desktops?|macbooks?|imacs?|thinkpads?|chromebooks?|pcs?|ipads?|tablets?|iphones?|smartphones?|routers?|modems?|network switch(?:es)?|monitors?|keyboards?|hard (?:disk|drive)s?|ssds?|nas|starlink",
    ),
    expected: "COMPUTER_IT",
    label: "Computer & IT",
    also: [],
  },
  {
    pattern: words("printers?|photocopiers?|scanners?|projectors?|ups|cctv|pos (?:terminal|machine)s?"),
    expected: "COMPUTER_IT",
    label: "Computer & IT",
    also: ["MACHINERY", "FURNITURE"],
  },
  {
    pattern: words("workstations?"),
    expected: "COMPUTER_IT",
    label: "Computer & IT",
    also: ["FURNITURE"],
  },
  {
    pattern: words(
      "cars?|trucks?|lorr(?:y|ies)|bus|buses|minibus(?:es)?|vans?|motorcycles?|motorbikes?|tricycles?|keke|okada|vehicles?|suvs?|pick-?ups?|saloon|sedan|hilux|corolla|camry|prado|land cruiser|lexus|mercedes(?:[- ]benz)?|bmw|innoson|peugeot|hyundai|nissan|ambulance|tanker",
    ),
    expected: "VEHICLE",
    label: "Vehicle",
    also: [],
  },
  {
    pattern: words(
      "toyota|honda|ford|kia|forklifts?|tractors?|excavators?|bulldozers?|tippers?|cranes?|boats?|vessels?|speedboats?|bicycles?",
    ),
    expected: "VEHICLE",
    label: "Vehicle",
    also: ["MACHINERY"],
  },
  {
    pattern: words(
      "generators?|gen ?sets?|inverters?|machinery|machines?|compressors?|lathes?|conveyors?|boilers?|transformers?|solar panels?|pumps?|welders?|mixers?|ovens?|extruders?|cnc|production press|hydraulic press|mikano",
    ),
    expected: "MACHINERY",
    label: "Plant & Machinery",
    also: [],
  },
  {
    pattern: words(
      "air ?condition(?:er|ers|ing)|fridges?|refrigerators?|freezers?|chillers?|televisions?|tvs?|microwaves?|water dispensers?|cameras?",
    ),
    expected: "FURNITURE",
    label: "Furniture & Fittings",
    also: ["MACHINERY", "COMPUTER_IT"],
  },
  {
    pattern: words(
      "furniture|desks?|chairs?|tables?|sofas?|couch(?:es)?|cabinets?|shel(?:f|ves)|shelving|cupboards?|wardrobes?|bookcases?|beds?|mattress(?:es)?|stools?|bench(?:es)?|carpets?|curtains?|blinds|filing cabinets?|cubicles?",
    ),
    expected: "FURNITURE",
    label: "Furniture & Fittings",
    also: [],
  },
  {
    pattern: words(
      "buildings?|warehouses?|duplex(?:es)?|bungalows?|storey|storied|premises|office complex|shopping complex|block of flats|factory|showroom|renovations?|leasehold improvements?",
    ),
    expected: "BUILDING",
    label: "Building",
    also: [],
  },
  {
    pattern: words(
      "land|plots? of land|acres?|hectares?|farmland|real estate",
    ),
    expected: "LAND",
    label: "Land",
    also: ["BUILDING"],
  },
];

/** Items named after what they serve ("car park", "server room") are left to the reviewer. */
const AMBIGUOUS_NAME = words(
  "park|parking|garage|carport|room|house|housing|shed|rack|racks|stand|stands|bag|bags|case|cover|covers|tracker|trackers|tracking|tyres?|tires?|batter(?:y|ies)|spare|spares|parts?|accessor(?:y|ies)|installation|fit-?out|partition(?:s|ing)?|cabl(?:e|es|ing)|wiring",
);

/**
 * Returns an error message when the asset name contradicts its type.
 * OTHER_ASSET accepts anything, and a name matching several kinds is accepted
 * when the type suits any of them.
 */
export function assetTypeMismatch(
  assetName: string | null | undefined,
  assetType: string,
): string | null {
  const name = assetName ?? "";
  if (assetType === "OTHER_ASSET") return null;
  // Judge the item itself: "Generator for the warehouse" is a generator.
  const subject = name.split(/\s(?:for|in|at|inside|near|behind|opposite|with)\s/i)[0] ?? name;
  const hits = NAME_RULES.filter((r) => r.pattern.test(subject));
  if (hits.length === 0) return null;
  const software = hits[0]!.expected === "SOFTWARE_LICENSES";
  if (!software && AMBIGUOUS_NAME.test(subject)) return null;
  // "Vehicle management software" is software whatever it manages.
  const candidates = software ? [hits[0]!] : hits;
  const fits = candidates.some(
    (r) => r.expected === assetType || (r.also as string[]).includes(assetType),
  );
  if (fits) return null;
  const rule = candidates[0]!;
  return `"${name}" looks like ${rule.label} (${rule.expected}) and cannot be classified as ${assetType}`;
}

/**
 * Statutory expenditure types that suit each asset type; the first is the
 * default. OTHER_CAPITAL stays open to all, and land earns no allowance.
 */
export const EXPENDITURE_TYPES_BY_ASSET_TYPE: Record<AssetType, readonly ExpenditureType[]> = {
  VEHICLE: [
    "MOTOR_VEHICLE",
    "HEAVY_TRANSPORTATION",
    "PLANT",
    "AGRICULTURAL_EQUIPMENT",
    "MINING",
    "OTHER_EQUIPMENT",
    "OTHER_CAPITAL",
  ],
  COMPUTER_IT: ["OTHER_EQUIPMENT", "PLANT", "FURNITURE_FITTINGS", "SOFTWARE", "MAST", "OTHER_CAPITAL"],
  MACHINERY: [
    "PLANT",
    "OTHER_EQUIPMENT",
    "AGRICULTURAL_EQUIPMENT",
    "AGRICULTURAL",
    "MINING",
    "HEAVY_TRANSPORTATION",
    "MOTOR_VEHICLE",
    "MAST",
    "FURNITURE_FITTINGS",
    "OTHER_CAPITAL",
  ],
  FURNITURE: ["FURNITURE_FITTINGS", "OTHER_EQUIPMENT", "PLANT", "OTHER_CAPITAL"],
  BUILDING: ["BUILDING", "AGRICULTURAL", "MAST", "MINING", "PLANT", "OTHER_CAPITAL"],
  SOFTWARE_LICENSES: ["SOFTWARE", "INTANGIBLE_ASSETS", "OTHER_EQUIPMENT", "OTHER_CAPITAL"],
  LAND: EXPENDITURE_TYPES,
  OTHER_ASSET: EXPENDITURE_TYPES,
};

export function expenditureTypeMismatch(
  expenditureType: string | null | undefined,
  assetType: string,
): string | null {
  if (!expenditureType) return null;
  if (!isExpenditureType(expenditureType)) {
    return `expenditureType must be one of: ${EXPENDITURE_TYPES.join(", ")}`;
  }
  const allowed = EXPENDITURE_TYPES_BY_ASSET_TYPE[assetType as AssetType];
  if (!allowed || allowed.includes(expenditureType)) return null;
  return `expenditureType ${expenditureType} does not fit asset type ${assetType}. Use one of: ${allowed.join(", ")}`;
}

/**
 * Keep the statutory expenditure type in step when the asset type changes,
 * and replace a stored type that contradicts the asset type.
 */
export function expenditureTypeAfterChange(
  current: string | null | undefined,
  fromType: string,
  toType: string,
): string | null {
  if (!current) return null;
  const next = ASSET_TYPE_TO_EXPENDITURE_TYPE[toType] ?? null;
  if (expenditureTypeMismatch(current, toType)) return next;
  if (fromType === toType) return current;
  const typeBound =
    (Object.values(ASSET_TYPE_TO_EXPENDITURE_TYPE) as string[]).includes(current) ||
    current === "HEAVY_TRANSPORTATION";
  return typeBound ? next : current;
}

/** Statutory annual capital allowance rate (fraction) for an asset. */
export function capitalAllowanceRateFor(
  expenditureType: string | null | undefined,
  assetType: string,
): number {
  const type = expenditureTypeForAsset(expenditureType, assetType);
  return CAPITAL_ALLOWANCE_TABLE_I.find((r) => r.expenditureType === type)?.annualRate ?? 0;
}

const PAYMENT_ACCOUNT_ALIASES: Record<string, string> = {
  CASH: LEDGER_ACCOUNTS.CASH_ON_HAND,
  CASH_ON_HAND: LEDGER_ACCOUNTS.CASH_ON_HAND,
  PETTY_CASH: LEDGER_ACCOUNTS.PETTY_CASH,
  "1110": LEDGER_ACCOUNTS.CASH_ON_HAND,
  BANK: LEDGER_ACCOUNTS.BANK,
  BANK_TRANSFER: LEDGER_ACCOUNTS.BANK,
  BANK_BALANCES: LEDGER_ACCOUNTS.BANK,
  TRANSFER: LEDGER_ACCOUNTS.BANK,
  "1120": LEDGER_ACCOUNTS.BANK,
  CREDIT: LEDGER_ACCOUNTS.ACCOUNTS_PAYABLE,
  ON_CREDIT: LEDGER_ACCOUNTS.ACCOUNTS_PAYABLE,
  PAYABLE: LEDGER_ACCOUNTS.ACCOUNTS_PAYABLE,
  ACCOUNTS_PAYABLE: LEDGER_ACCOUNTS.ACCOUNTS_PAYABLE,
  SUPPLIER_CREDIT: LEDGER_ACCOUNTS.ACCOUNTS_PAYABLE,
  "2110": LEDGER_ACCOUNTS.ACCOUNTS_PAYABLE,
  LOAN: LEDGER_ACCOUNTS.LOAN_LIABILITY,
  LOAN_LIABILITY: LEDGER_ACCOUNTS.LOAN_LIABILITY,
  "2180": LEDGER_ACCOUNTS.LOAN_LIABILITY,
  INVOICE: LEDGER_ACCOUNTS.ACCOUNTS_PAYABLE,
  CARD: LEDGER_ACCOUNTS.CARD_SETTLEMENT,
  CARD_SETTLEMENT: LEDGER_ACCOUNTS.CARD_SETTLEMENT,
  POS: LEDGER_ACCOUNTS.CARD_SETTLEMENT,
  LONG_TERM_LOAN: "2210",
  "2210": "2210",
  OWNER: LEDGER_ACCOUNTS.OWNER_CAPITAL,
  OWNER_CAPITAL: LEDGER_ACCOUNTS.OWNER_CAPITAL,
  OWNER_FUNDS: LEDGER_ACCOUNTS.OWNER_CAPITAL,
  PERSONAL_FUNDS: LEDGER_ACCOUNTS.OWNER_CAPITAL,
  EQUITY: LEDGER_ACCOUNTS.OWNER_CAPITAL,
  EXISTING: LEDGER_ACCOUNTS.ASSET_OPENING_EQUITY,
  EXISTING_ASSET: LEDGER_ACCOUNTS.ASSET_OPENING_EQUITY,
  OPENING_BALANCE: LEDGER_ACCOUNTS.ASSET_OPENING_EQUITY,
  ASSET_OPENING_EQUITY: LEDGER_ACCOUNTS.ASSET_OPENING_EQUITY,
};

export const ASSET_PAYMENT_ACCOUNT_HINT =
  "CASH, BANK, BANK:bankCode, CARD, ACCOUNTS_PAYABLE, LOAN, OWNER_CAPITAL or EXISTING_ASSET (or paymentType Cash, Transfer, Card or Invoice, with an optional bankCode)";

/** Maps a paid-from value to a ledger account. Null when unsupported. */
export function normalizeAssetPaymentAccount(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = String(value).trim();
  if (/^bank:/i.test(raw)) {
    const code = raw.slice(5).trim();
    return code ? `BANK:${code}` : null;
  }
  const key = raw.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return PAYMENT_ACCOUNT_ALIASES[key] ?? null;
}

export const ASSET_PAYMENT_FIELDS = [
    "paymentAccount",
    "payment_account",
    "paidFrom",
    "paid_from",
    "paidFromAccount",
    "paid_from_account",
    "fundingSource",
    "funding_source",
    "paymentMethod",
    "payment_method",
    "paymentSource",
    "payment_source",
    "paymentType",
    "payment_type",
] as const;

export const ASSET_BANK_CODE_FIELDS = ["bankCode", "bank_code", "settlementBankCode"] as const;

function firstFilled(b: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const k of keys) {
    const v = b[k];
    if (v != null && String(v).trim() !== "") return v;
  }
  return undefined;
}

/**
 * Paid-from value from a request. Accepts the mobile paymentType and bankCode
 * pair used for expenses; bankCode picks the account for bank and card payments.
 */
export function readAssetPaymentAccount(body: unknown): unknown {
  const b = (body ?? {}) as Record<string, unknown>;
  const value = firstFilled(b, ASSET_PAYMENT_FIELDS);
  const bankCode = firstFilled(b, ASSET_BANK_CODE_FIELDS);
  if (bankCode == null) return value;
  const account = value == null ? LEDGER_ACCOUNTS.BANK : normalizeAssetPaymentAccount(value);
  return account === LEDGER_ACCOUNTS.BANK || account === LEDGER_ACCOUNTS.CARD_SETTLEMENT
    ? `BANK:${String(bankCode).trim()}`
    : value;
}
