-- CreateEnum
CREATE TYPE "PlaybackTicketScope" AS ENUM ('STREAM', 'DOWNLOAD');

-- CreateTable
CREATE TABLE "RecordingPlaybackTicket" (
    "id" TEXT NOT NULL,
    "ticketHash" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "callSessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" "PlaybackTicketScope" NOT NULL,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "maxRequests" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RecordingPlaybackTicket_pkey" PRIMARY KEY ("id")
);

-- Enforce bounded positive request limits at the database layer
ALTER TABLE "RecordingPlaybackTicket" ADD CONSTRAINT "chk_recording_playback_ticket_bounds" CHECK (
    "maxRequests" > 0 AND "requestCount" >= 0 AND "requestCount" <= "maxRequests"
);

-- CreateIndex
CREATE UNIQUE INDEX "RecordingPlaybackTicket_ticketHash_key" ON "RecordingPlaybackTicket"("ticketHash");

-- CreateIndex
CREATE INDEX "RecordingPlaybackTicket_tenantId_callSessionId_idx" ON "RecordingPlaybackTicket"("tenantId", "callSessionId");

-- CreateIndex
CREATE INDEX "RecordingPlaybackTicket_userId_idx" ON "RecordingPlaybackTicket"("userId");

-- CreateIndex
CREATE INDEX "RecordingPlaybackTicket_expiresAt_idx" ON "RecordingPlaybackTicket"("expiresAt");

-- AddForeignKey
ALTER TABLE "RecordingPlaybackTicket" ADD CONSTRAINT "RecordingPlaybackTicket_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecordingPlaybackTicket" ADD CONSTRAINT "RecordingPlaybackTicket_callSessionId_fkey" FOREIGN KEY ("callSessionId") REFERENCES "CallSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecordingPlaybackTicket" ADD CONSTRAINT "RecordingPlaybackTicket_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
