CREATE INDEX "command_requests_teamId_createdAt_id_idx" ON "command_requests" ("teamId", "createdAt" DESC, "id" DESC);
DROP INDEX "command_requests_teamId_idx";
