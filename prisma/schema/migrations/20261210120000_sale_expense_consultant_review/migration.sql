-- Consultant review flag on sales and expenses (unsent | pending | resolved).
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "review_status" TEXT NOT NULL DEFAULT 'unsent';
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "review_status" TEXT NOT NULL DEFAULT 'unsent';
