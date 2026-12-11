import { randomUUID, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import {
  createStage1PersistenceService,
  externalAutomatedEmailFromPostmarkDetails,
  recordExternalAutomatedEmail,
} from "@as-comms/domain";
import { createPostmarkMessagesClient } from "@as-comms/integrations";

import { readWebEnv } from "@/src/server/env";
import { getStage1WebRuntime } from "@/src/server/stage1-runtime";

export const dynamic = "force-dynamic";

/**
 * Postmark webhook for Endurance's own Postmark server.
 *
 * Endurance sends its automated emails (you're in, appeal decisions, ...)
 * itself. Postmark calls this route when one is delivered or bounces; Houston
 * then reads the email's subject and text from Postmark and records it in the
 * recipient's history. Timeline only, never the Inbox (D-063).
 *
 * Authenticated by a shared secret in the `x-postmark-signature` header, the
 * same scheme as Houston's own Postmark webhook, with its own secret.
 *
 * Answers 500 only when Postmark or the database failed, so Postmark retries.
 * Everything Houston chooses not to record (other event types, an unknown
 * recipient) answers 200.
 */

const RECORDED_EVENT_TYPES = new Set(["Delivery", "Bounce"]);

function secretMatches(expected: string, received: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(received.trim(), "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function safeError(code: string, message: string, status: number) {
  return NextResponse.json(
    { ok: false, code, message, requestId: randomUUID() },
    { status },
  );
}

function ok(outcome: string) {
  return NextResponse.json({ ok: true, outcome });
}

function readMessageReference(payload: unknown): {
  readonly recordType: string;
  readonly messageId: string;
} | null {
  if (payload === null || typeof payload !== "object") {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const recordType = record.RecordType;
  const messageId = record.MessageID;
  if (
    typeof recordType !== "string" ||
    typeof messageId !== "string" ||
    messageId.trim().length === 0
  ) {
    return null;
  }
  return { recordType, messageId: messageId.trim() };
}

export async function POST(request: Request) {
  const env = readWebEnv();
  const secret = env.ENDURANCE_POSTMARK_WEBHOOK_SECRET;
  const serverToken = env.ENDURANCE_POSTMARK_SERVER_TOKEN;

  if (secret === undefined || serverToken === undefined) {
    return safeError(
      "not_configured",
      "The Endurance Postmark webhook is not configured.",
      503,
    );
  }

  const signature = request.headers.get("x-postmark-signature");
  if (signature === null || signature.trim().length === 0) {
    return safeError("missing_signature", "Missing webhook signature.", 400);
  }
  if (!secretMatches(secret, signature)) {
    return safeError(
      "invalid_signature",
      "Webhook signature did not match.",
      401,
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(await request.text()) as unknown;
  } catch {
    return safeError(
      "malformed_json",
      "Webhook payload must be valid JSON.",
      400,
    );
  }

  const reference = readMessageReference(payload);
  if (reference === null) {
    return safeError(
      "invalid_payload",
      "Webhook payload has no MessageID.",
      400,
    );
  }
  if (!RECORDED_EVENT_TYPES.has(reference.recordType)) {
    return ok("ignored_record_type");
  }

  try {
    const client = createPostmarkMessagesClient({
      serverToken,
      baseUrl: env.POSTMARK_BASE_URL,
    });
    const details = await client.getOutboundMessageDetails(reference.messageId);
    if (details === null) {
      return ok("message_not_found");
    }

    const email = externalAutomatedEmailFromPostmarkDetails(
      "endurance",
      details,
    );
    if (email === null) {
      return ok("no_recipient");
    }

    const runtime = await getStage1WebRuntime();
    const result = await recordExternalAutomatedEmail(
      {
        persistence: createStage1PersistenceService(runtime.repositories),
        normalization: runtime.normalization,
      },
      email,
    );

    console.info(
      JSON.stringify({
        event: "endurance_email_webhook.recorded",
        messageId: reference.messageId,
        recordType: reference.recordType,
        outcome: result.outcome,
      }),
    );
    return ok(result.outcome);
  } catch (error) {
    // Never log the error message: it can carry the recipient's address.
    console.error(
      JSON.stringify({
        event: "endurance_email_webhook.failed",
        messageId: reference.messageId,
        errorName: error instanceof Error ? error.name : "unknown",
      }),
    );
    return safeError("record_failed", "Could not record the email.", 500);
  }
}
