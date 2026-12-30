-- Direct acquisition costs stored on the inventory item.
ALTER TABLE "inventory_items" ADD COLUMN "direct_acquisition_cost" DECIMAL(14,2) NOT NULL DEFAULT 0;

UPDATE "inventory_items" i
SET "direct_acquisition_cost" = m.total
FROM (
  SELECT "inventory_item_id", SUM("acquisition_cost") AS total
  FROM "inventory_movements"
  WHERE "acquisition_cost" > 0
  GROUP BY "inventory_item_id"
) m
WHERE m."inventory_item_id" = i."id";

-- Account an asset was paid from.
ALTER TABLE "assets" ADD COLUMN "payment_account" TEXT;

-- Servers and computers stored as vehicles.
CREATE TEMP TABLE "_misfiled_it_assets" AS
SELECT "id", "user_id" FROM "assets"
WHERE UPPER("asset_type") IN ('VEHICLE', 'VEHICLES')
  AND "asset_name" ~* '\m(servers?|laptops?|computers?|desktops?|macbooks?|workstations?)\M';

UPDATE "assets" a
SET "asset_type" = 'COMPUTER_IT',
    "expenditure_type" = CASE
      WHEN a."expenditure_type" IN ('MOTOR_VEHICLE', 'HEAVY_TRANSPORTATION') THEN 'OTHER_EQUIPMENT'
      ELSE a."expenditure_type" END,
    "depreciation_rate" = CASE
      WHEN a."depreciation_rate" = 25 AND COALESCE(a."depreciation_method", '') <> 'REDUCING_BALANCE' THEN 20
      ELSE a."depreciation_rate" END
FROM "_misfiled_it_assets" f
WHERE a."id" = f."id";

UPDATE "ledger_entries" e
SET "account_code" = '1520', "account_name" = 'Computer & IT'
FROM "ledger_transactions" t, "_misfiled_it_assets" f
WHERE e."transaction_id" = t."id"
  AND t."reference_id" = f."id"
  AND t."reference_type" IN ('ASSET_PURCHASE', 'REVERSAL')
  AND e."account_code" = '1510';

-- Stored schedules are regenerated on the next read.
DELETE FROM "capital_allowance_schedules"
WHERE "client_user_id" IN (SELECT "user_id" FROM "_misfiled_it_assets");

DROP TABLE "_misfiled_it_assets";

-- Nothing is posted before the consultant approves.
DELETE FROM "ledger_transactions" t
USING "assets" a
WHERE t."reference_type" = 'ASSET_PURCHASE'
  AND t."status" = 'POSTED'
  AND t."reference_id" = a."id"
  AND t."user_id" = a."user_id"
  AND (
    (a."assign_to_consultant" = true AND COALESCE(a."consultant_review_status", '') <> 'APPROVED')
    OR a."status" IN ('AWAITING', 'PENDING_REVIEW', 'PENDING')
    OR EXISTS (
      SELECT 1 FROM "asset_histories" h
      WHERE h."asset_id" = a."id" AND h."type" = 'EXPENSE_CLASSIFIED'
    )
  );

-- Legacy postings credited Bank by default; the funding source was never recorded.
UPDATE "ledger_entries" e
SET "account_code" = 'ASSET_OPENING_EQUITY',
    "account_name" = 'Opening Equity - Existing Assets'
FROM "ledger_transactions" t
LEFT JOIN "ledger_transactions" o ON o."id" = t."reversal_of_id"
WHERE e."transaction_id" = t."id"
  AND e."account_code" = 'BANK'
  AND (
    (t."reference_type" = 'ASSET_PURCHASE' AND e."credit" > 0)
    OR (t."reference_type" = 'REVERSAL' AND o."reference_type" = 'ASSET_PURCHASE' AND e."debit" > 0)
  );
