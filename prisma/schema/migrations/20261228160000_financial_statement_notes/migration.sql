CREATE TABLE IF NOT EXISTS "financial_statement_notes" (
    "id" TEXT NOT NULL,
    "client_user_id" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "line_item" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "date_from" DATE NOT NULL,
    "date_to" DATE NOT NULL,
    "text" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "financial_statement_notes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "financial_statement_notes_client_user_id_date_from_date_to_idx"
  ON "financial_statement_notes"("client_user_id", "date_from", "date_to");
