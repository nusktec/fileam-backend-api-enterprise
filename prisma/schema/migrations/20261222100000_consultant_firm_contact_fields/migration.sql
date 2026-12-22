-- Firm TIN, address, city, state and phone for consultant organization settings.
ALTER TABLE "consultant_firm_identities" ADD COLUMN IF NOT EXISTS "tin" TEXT;
ALTER TABLE "consultant_firm_identities" ADD COLUMN IF NOT EXISTS "address" TEXT;
ALTER TABLE "consultant_firm_identities" ADD COLUMN IF NOT EXISTS "city" TEXT;
ALTER TABLE "consultant_firm_identities" ADD COLUMN IF NOT EXISTS "state" TEXT;
ALTER TABLE "consultant_firm_identities" ADD COLUMN IF NOT EXISTS "phone_number" TEXT;
