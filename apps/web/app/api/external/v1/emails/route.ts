import { authenticateExternalSender } from "@as-comms/domain";

import {
  createExternalEmailSendServiceForRuntime,
  createExternalSenderAuthPorts,
} from "@/src/server/external-send/service";
import { errorResponse, outcomeResponse } from "@/src/server/external-send/http";
import {
  parseExternalEmailRequest,
  readIdempotencyKey,
} from "@/src/server/external-send/request";
import { getStage1WebRuntime } from "@/src/server/stage1-runtime";

export const dynamic = "force-dynamic";

/**
 * `POST /api/external/v1/emails`: an external system (Endurance) asks Houston
 * to send one finished email (PRD #784, API contract v1).
 *
 * Authenticated by `Authorization: Bearer <key>`; the key decides who the
 * caller is. `Idempotency-Key` makes the call safe to repeat: the same key is
 * sent at most once, and its final answer is replayed.
 */
export async function POST(request: Request) {
  const runtime = await getStage1WebRuntime();

  const sender = await authenticateExternalSender(
    createExternalSenderAuthPorts(runtime),
    request.headers.get("authorization"),
  );
  if (sender === null) {
    return errorResponse(401, "unauthorized", "Missing or unknown API key.");
  }
  if (sender.paused) {
    return errorResponse(503, "paused", "Sending is paused for this caller. Nothing was sent; try again later.");
  }

  const idempotencyKey = readIdempotencyKey(request.headers.get("idempotency-key"));
  if (idempotencyKey === null) {
    return errorResponse(
      400,
      "invalid_request",
      "Idempotency-Key header is missing or malformed.",
      { fields: ["Idempotency-Key"] },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(await request.text()) as unknown;
  } catch {
    return errorResponse(400, "invalid_request", "Body must be valid JSON.", {
      fields: ["body"],
    });
  }
  const parsed = parseExternalEmailRequest(body);
  if (!parsed.ok) {
    return errorResponse(400, "invalid_request", "Body is not a valid email request.", {
      fields: parsed.fields,
    });
  }

  const service = createExternalEmailSendServiceForRuntime(runtime);
  if (service === null) {
    return errorResponse(503, "not_configured", "Houston cannot send email right now. Nothing was sent; try again later.");
  }

  try {
    const outcome = await service.send(sender, idempotencyKey, parsed.request);
    if (outcome.status === "idempotency_key_reused") {
      return errorResponse(
        409,
        "idempotency_key_reused",
        "This Idempotency-Key was already used with a different body. Nothing was sent.",
        { sendId: outcome.sendId },
      );
    }
    return outcomeResponse(outcome);
  } catch (error) {
    // Never log the error message: it can carry the recipient's address.
    console.error(
      JSON.stringify({
        event: "external_email_route.failed",
        senderId: sender.id,
        errorName: error instanceof Error ? error.name : "unknown",
      }),
    );
    return errorResponse(
      500,
      "internal_error",
      "Houston could not finish this request. Ask again with the same Idempotency-Key.",
    );
  }
}
