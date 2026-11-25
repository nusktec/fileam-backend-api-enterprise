-- Consultant comments on pipeline transactions (sale-* / expense-*).
CREATE TABLE IF NOT EXISTS "enterprise_transaction_comments" (
    "id" TEXT NOT NULL,
    "client_user_id" TEXT NOT NULL,
    "transaction_id" TEXT NOT NULL,
    "author_user_id" TEXT NOT NULL,
    "author" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "enterprise_transaction_comments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "enterprise_transaction_comments_client_user_id_transaction_id_created_at_idx"
ON "enterprise_transaction_comments"("client_user_id", "transaction_id", "created_at");
