-- Every AI card records the risk level that authorizes it: 20261222010300 gave the cards proposed before the column
-- existed their tool's level, and both card writers always set it. The page and approval read the column as it is, so
-- it no longer accepts a card without one.
ALTER TABLE "ai_hosted_actions" ALTER COLUMN "effectiveRisk" SET NOT NULL;
