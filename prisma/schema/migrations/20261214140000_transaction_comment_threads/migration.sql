-- Mobile transaction comment threads (one per sale/expense) and messages.
CREATE TABLE IF NOT EXISTS "transaction_comment_threads" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "transaction_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'unread',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "transaction_comment_threads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "transaction_comment_threads_user_id_kind_transaction_id_key"
  ON "transaction_comment_threads"("user_id", "kind", "transaction_id");

CREATE INDEX IF NOT EXISTS "transaction_comment_threads_user_id_status_updated_at_idx"
  ON "transaction_comment_threads"("user_id", "status", "updated_at");

CREATE TABLE IF NOT EXISTS "transaction_comment_messages" (
  "id" TEXT NOT NULL,
  "thread_id" TEXT NOT NULL,
  "sender" TEXT NOT NULL,
  "sender_user_id" TEXT NOT NULL,
  "text" TEXT,
  "image_url" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "transaction_comment_messages_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "transaction_comment_messages_thread_id_created_at_idx"
  ON "transaction_comment_messages"("thread_id", "created_at");

ALTER TABLE "transaction_comment_messages"
  DROP CONSTRAINT IF EXISTS "transaction_comment_messages_thread_id_fkey";
ALTER TABLE "transaction_comment_messages"
  ADD CONSTRAINT "transaction_comment_messages_thread_id_fkey"
  FOREIGN KEY ("thread_id") REFERENCES "transaction_comment_threads"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
