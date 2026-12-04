-- Logout denylist, notifications, capital allowance schedules, tax adjustments, sync conflict resolution.

ALTER TABLE "enterprise_sync_conflicts" ADD COLUMN IF NOT EXISTS "resolution" TEXT;

CREATE TABLE IF NOT EXISTS "revoked_sessions" (
    "sid" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "revoked_sessions_pkey" PRIMARY KEY ("sid")
);
CREATE INDEX IF NOT EXISTS "revoked_sessions_expires_at_idx" ON "revoked_sessions"("expires_at");

CREATE TABLE IF NOT EXISTS "enterprise_notifications" (
    "id" TEXT NOT NULL,
    "consultant_user_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "client_id" TEXT,
    "client_name" TEXT,
    "read" BOOLEAN NOT NULL DEFAULT false,
    "read_at" TIMESTAMP(3),
    "action_url" TEXT,
    "dedupe_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "enterprise_notifications_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "enterprise_notifications_dedupe_key_key" ON "enterprise_notifications"("dedupe_key");
CREATE INDEX IF NOT EXISTS "enterprise_notifications_consultant_user_id_read_created_at_idx"
ON "enterprise_notifications"("consultant_user_id", "read", "created_at");

CREATE TABLE IF NOT EXISTS "capital_allowance_schedules" (
    "id" TEXT NOT NULL,
    "client_user_id" TEXT NOT NULL,
    "tax_year" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "regenerated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "capital_allowance_schedules_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "capital_allowance_schedules_client_user_id_tax_year_key"
ON "capital_allowance_schedules"("client_user_id", "tax_year");

CREATE TABLE IF NOT EXISTS "tax_adjustments" (
    "id" TEXT NOT NULL,
    "client_user_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "tax_year" INTEGER NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "status" TEXT NOT NULL DEFAULT 'confirmed',
    "evidence_file_url" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "tax_adjustments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "tax_adjustments_client_user_id_tax_year_idx"
ON "tax_adjustments"("client_user_id", "tax_year");

CREATE TABLE IF NOT EXISTS "tax_adjustment_reviews" (
    "id" TEXT NOT NULL,
    "client_user_id" TEXT NOT NULL,
    "tax_year" INTEGER NOT NULL,
    "note" TEXT,
    "reviewed_by" TEXT NOT NULL,
    "reviewed_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "tax_adjustment_reviews_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "tax_adjustment_reviews_client_user_id_tax_year_key"
ON "tax_adjustment_reviews"("client_user_id", "tax_year");
