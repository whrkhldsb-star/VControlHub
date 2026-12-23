-- The devices an account is signed in on, for its security page: one row per sign-in, keyed by the session's
-- revocation identity. A row is written only after a cookie was accepted and is never read to accept one, so a
-- release that does not know the table (a rolled-back one) works beside it unchanged. A new, empty table: instant,
-- and FK-less like "revoked_session_ids", so the upgrade preflight approves it without review.
CREATE TABLE "user_sessions" (
    "sid" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "signedInAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "epoch" INTEGER NOT NULL,
    "ip" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "user_sessions_pkey" PRIMARY KEY ("sid")
);

CREATE INDEX "user_sessions_userId_idx" ON "user_sessions"("userId");

CREATE INDEX "user_sessions_expiresAt_idx" ON "user_sessions"("expiresAt");
