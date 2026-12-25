import { createHmac } from "node:crypto";
import { config } from "@/lib/config/env";
import { ConflictError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { canonicalJson } from "@/lib/playbook/execution-definition";
import type { ServiceTemplate } from "./types";

/** Bind the review to the normalized definition before install-specific passwords are generated.
 * A keyed digest also keeps private environment defaults from being guessable from the public revision. */
export function templateRevision(template: ServiceTemplate): string {
  return createHmac("sha256", config.auth.secret).update("quick-service-review:v1\0").update(canonicalJson(template)).digest("hex");
}

export class ReviewChangedError extends ConflictError {
  constructor() {
    super(t("backend.quick-service.reviewChanged"));
  }
}
