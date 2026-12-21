-- AI cards proposed before the effectiveRisk column (2026-11-27) hold no authorizing risk level: the page showed them at
-- their tool's own level (riskLevel) and approval read nothing. Each such card now stores that level as the one that
-- governs it, so the page and approval read the same column (a critical one then needs the acknowledgement every
-- critical card needs). Rerunning changes nothing.
UPDATE "ai_hosted_actions" SET "effectiveRisk" = "riskLevel" WHERE "effectiveRisk" IS NULL;
