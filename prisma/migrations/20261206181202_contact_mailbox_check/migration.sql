-- AlterTable
ALTER TABLE "contact" ADD COLUMN     "mailboxCheckedAt" TIMESTAMP(3),
ADD COLUMN     "mailboxResult" TEXT;

-- CreateIndex
CREATE INDEX "contact_mailboxCheckedAt_idx" ON "contact"("mailboxCheckedAt");
