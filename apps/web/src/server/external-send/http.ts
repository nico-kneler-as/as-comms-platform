import { randomUUID } from "node:crypto";

import { NextResponse } from "next/server";

import type {
  ExternalEmailSendRecord,
} from "@as-comms/contracts";
import type { ExternalEmailOutcome } from "@as-comms/domain";

/**
 * HTTP answers for the send API for external systems (PRD #784, API
 * contract v1). No answer ever carries a recipient address or a body.
 */

export function errorResponse(
  status: number,
  code: string,
  message: string,
  extra: Readonly<Record<string, unknown>> = {},
) {
  return NextResponse.json(
    { status: code, message, requestId: randomUUID(), ...extra },
    { status },
  );
}

const HTTP_STATUS_BY_OUTCOME: Readonly<Record<ExternalEmailOutcome["status"], number>> = {
  sent: 200,
  suppressed: 200,
  unknown_outcome: 200,
  refused: 422,
  in_progress: 409,
  idempotency_key_reused: 409,
};

function deliveryOf(record: ExternalEmailSendRecord | null) {
  const status = record?.deliveryStatus ?? null;
  if (record === null || status === null) {
    return null;
  }
  return { status, at: record.deliveryAt };
}

export function outcomeResponse(
  outcome: ExternalEmailOutcome,
  options: { readonly record?: ExternalEmailSendRecord | null } = {},
) {
  const body: Record<string, unknown> = { ...outcome };
  if (options.record !== undefined) {
    body.delivery = deliveryOf(options.record);
  }
  return NextResponse.json(body, { status: HTTP_STATUS_BY_OUTCOME[outcome.status] });
}
