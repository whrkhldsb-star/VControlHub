import { NextResponse } from "next/server";
import type { ActionResult } from "@/lib/action-result";
import { downloadDto } from "@/lib/downloads/dto";
import type { ApiErrorCode } from "@/lib/http/api-error-codes";

const failureStatus: Partial<Record<ApiErrorCode, number>> = {
  INVALID_INPUT: 400,
  FORBIDDEN: 403,
  CONFLICT: 409,
  INTERNAL_ERROR: 500,
  EXTERNAL_SERVICE_ERROR: 502,
};

/** Conflicts can report the winning task state. A partial batch reports exactly which URLs remain. */
export function downloadResponse(result: ActionResult<unknown>) {
  if (result.ok) return NextResponse.json(downloadDto(result.data));
  return NextResponse.json(downloadDto(result.details ?? { error: result.message }), {
    status: failureStatus[result.code] ?? 500,
  });
}
