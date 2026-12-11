import { authenticateExternalSender } from "@as-comms/domain";

import {
  createExternalEmailSendServiceForRuntime,
  createExternalSenderAuthPorts,
} from "@/src/server/external-send/service";
import { errorResponse, outcomeResponse } from "@/src/server/external-send/http";
import { readIdempotencyKey } from "@/src/server/external-send/request";
import { getStage1WebRuntime } from "@/src/server/stage1-runtime";

export const dynamic = "force-dynamic";

/**
 * `GET /api/external/v1/emails/{idempotencyKey}`: the answer Houston gave (or
 * would give) for a key, plus Postmark's delivery result once it is known.
 * `404` means Houston never claimed the key, so nothing was sent for it.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ idempotencyKey: string }> },
) {
  const runtime = await getStage1WebRuntime();

  const sender = await authenticateExternalSender(
    createExternalSenderAuthPorts(runtime),
    request.headers.get("authorization"),
  );
  if (sender === null) {
    return errorResponse(401, "unauthorized", "Missing or unknown API key.");
  }

  const { idempotencyKey: rawKey } = await context.params;
  const idempotencyKey = readIdempotencyKey(decodeURIComponent(rawKey));
  if (idempotencyKey === null) {
    return errorResponse(400, "invalid_request", "Idempotency key is malformed.", {
      fields: ["idempotencyKey"],
    });
  }

  const service = createExternalEmailSendServiceForRuntime(runtime);
  if (service === null) {
    return errorResponse(503, "not_configured", "Houston cannot look up sends right now.");
  }

  const found = await service.lookup(sender, idempotencyKey);
  if (found === null) {
    return errorResponse(404, "not_found", "Houston has never claimed this key. Nothing was sent for it.");
  }
  return outcomeResponse(found.outcome, { record: found.record });
}
