-- Comment thread read receipts and message attachments.
ALTER TABLE "transaction_comment_threads" ADD COLUMN IF NOT EXISTS "consultant_read_at" TIMESTAMP(3);
ALTER TABLE "transaction_comment_threads" ADD COLUMN IF NOT EXISTS "client_read_at" TIMESTAMP(3);
ALTER TABLE "transaction_comment_messages" ADD COLUMN IF NOT EXISTS "attachment_url" TEXT;
ALTER TABLE "transaction_comment_messages" ADD COLUMN IF NOT EXISTS "attachment_name" TEXT;
ALTER TABLE "transaction_comment_messages" ADD COLUMN IF NOT EXISTS "attachment_type" TEXT;

-- Review flag details on sales and expenses.
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "review_note" TEXT;
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "review_flagged_at" TIMESTAMP(3);
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "review_resolution_note" TEXT;
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "review_resolved_at" TIMESTAMP(3);
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "review_resolved_by" TEXT;
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "review_note" TEXT;
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "review_flagged_at" TIMESTAMP(3);
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "review_resolution_note" TEXT;
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "review_resolved_at" TIMESTAMP(3);
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "review_resolved_by" TEXT;

-- Consultant flagged-transactions inbox.
CREATE TABLE IF NOT EXISTS "enterprise_flagged_transactions" (
    "id" TEXT NOT NULL,
    "client_user_id" TEXT NOT NULL,
    "transaction_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "date" DATE NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "type" TEXT NOT NULL,
    "tags" JSONB NOT NULL DEFAULT '[]',
    "client_note" VARCHAR(1000),
    "status" TEXT NOT NULL DEFAULT 'open',
    "read" BOOLEAN NOT NULL DEFAULT false,
    "sent_at" TIMESTAMP(3) NOT NULL,
    "resolved_at" TIMESTAMP(3),
    "resolved_by" TEXT,
    "resolution_note" VARCHAR(500),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "enterprise_flagged_transactions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "enterprise_flagged_transactions_client_user_id_transaction_id_key" ON "enterprise_flagged_transactions"("client_user_id", "transaction_id");
CREATE INDEX IF NOT EXISTS "enterprise_flagged_transactions_status_sent_at_idx" ON "enterprise_flagged_transactions"("status", "sent_at");
