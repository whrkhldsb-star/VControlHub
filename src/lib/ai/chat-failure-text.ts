/** What a person reads when an answer could not be given, or not to its end: in their language, with the provider's own reason. */
import { AppError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { ProviderStreamError } from "./chat-stream";
import { AiProviderHttpError } from "./provider-errors";

const withDetail = (message: string, detail: string | null, locale: Locale) =>
  detail ? t("apiAiChat.providerError.withDetail", locale, { message, detail }) : message;

/** A refused request: what to do where the person can do something (unknown model, oversized conversation, rejected key), its kind otherwise. */
export function providerHttpErrorMessage(error: AiProviderHttpError, locale: Locale): string {
  return withDetail(t(`apiAiChat.providerError.${error.requestReason ?? error.failureKind}`, locale, { status: error.status }), error.detail, locale);
}

/** An answer that broke off; `partial`: some of it had arrived and stands above. */
export function streamReadErrorText(error: unknown, partial: boolean, locale: Locale): string {
  if (!(error instanceof ProviderStreamError)) return getErrorMessage(error, t("apiAiChat.streamErrorFallback", locale));
  if (error.kind === "closed") return t(partial ? "apiAiChat.providerClosedMidway" : "apiAiChat.providerClosedBeforeAnswer", locale);
  return withDetail(t(`apiAiChat.providerStream.${error.kind}`, locale, { seconds: error.seconds }), error.detail, locale);
}

/** Why the model did not go on after its tools had run. */
export function followUpFailureText(error: unknown, locale: Locale): string {
  if (error instanceof AiProviderHttpError) return providerHttpErrorMessage(error, locale);
  if (error instanceof ProviderStreamError) return streamReadErrorText(error, false, locale);
  return error instanceof AppError ? error.message : t("apiAiChat.requestFailedFallback", locale);
}
