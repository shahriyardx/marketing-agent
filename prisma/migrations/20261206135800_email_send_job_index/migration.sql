-- CreateIndex
CREATE INDEX "email_send_sendJobId_contactId_idx" ON "email_send"("sendJobId", "contactId");
