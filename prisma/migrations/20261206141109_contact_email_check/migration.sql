-- AlterTable
ALTER TABLE "contact" ADD COLUMN     "emailCheckedAt" TIMESTAMP(3),
ADD COLUMN     "invalidAt" TIMESTAMP(3),
ADD COLUMN     "invalidReason" TEXT,
ADD COLUMN     "riskyReason" TEXT;

-- CreateIndex
CREATE INDEX "contact_emailCheckedAt_idx" ON "contact"("emailCheckedAt");
