CREATE TYPE "ApiTokenApprovalMode" AS ENUM ('always', 'high_risk', 'never');

-- Existing tokens and tokens issued by an older application keep their command policy.
ALTER TABLE "api_tokens"
  ADD COLUMN "approvalMode" "ApiTokenApprovalMode" NOT NULL DEFAULT 'high_risk';
