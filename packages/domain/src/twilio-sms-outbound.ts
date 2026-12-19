import { createHash, randomUUID } from "node:crypto";

import type { Stage1NormalizationService } from "./normalization.js";
import type { CanonicalEventRecord } from "./records.js";
import type { Stage1RepositoryBundle } from "./repositories.js";

/**
 * Records an operator's one-to-one Twilio SMS in the canonical ledger and
 * applies it to the inbox projection, the same way inbound Twilio SMS is
 * recorded by the sms-capture webhook.
 *
 * Why: the chat bubble comes from `sms_messages`, but `lastOutboundAt` (the
 * Sent view, the unanswered dot) and projection rebuilds read the ledger.
 * Without this event a Houston SMS reply never counted as a reply.
 *
 * Only operator 1:1 sends call this. SMS broadcasts never do, so they stay
 * out of `lastOutboundAt` (D-063). The reducer keeps the bucket as it is, so
 * the New/Opened rules are unchanged.
 *
 * Idempotent on the Twilio message SID: a second call for the same SID
 * returns the existing event and does not touch the projection again.
 */
export async function recordTwilioOneToOneSmsOutbound(input: {
  readonly repositories: Pick<
    Stage1RepositoryBundle,
    "sourceEvidence" | "canonicalEvents"
  >;
  readonly normalization: Pick<
    Stage1NormalizationService,
    "applyInboxProjection"
  >;
  readonly contactId: string;
  readonly twilioMessageSid: string;
  readonly phoneE164: string;
  readonly senderPhoneE164: string | null;
  readonly body: string;
  readonly occurredAt: Date;
  readonly idGenerator?: () => string;
}): Promise<{
  readonly canonicalEvent: CanonicalEventRecord;
  readonly created: boolean;
}> {
  const sid = input.twilioMessageSid.trim();

  if (sid.length === 0) {
    throw new Error("A Twilio message SID is required to record an SMS send.");
  }

  const idempotencyKey = `twilio:message:${sid}:communication.sms.outbound`;
  const existing =
    await input.repositories.canonicalEvents.findByIdempotencyKey(
      idempotencyKey,
    );

  if (existing !== null) {
    return { canonicalEvent: existing, created: false };
  }

  const nextId = input.idGenerator ?? randomUUID;
  const occurredAtIso = input.occurredAt.toISOString();
  const sourceEvidence = await input.repositories.sourceEvidence.append({
    id: nextId(),
    provider: "twilio",
    providerRecordType: "message",
    providerRecordId: sid,
    receivedAt: occurredAtIso,
    occurredAt: occurredAtIso,
    payloadRef: `twilio:composer/sms-send:${sid}`,
    idempotencyKey: `twilio:message:${sid}`,
    checksum: createHash("sha256")
      .update(
        JSON.stringify({
          body: input.body,
          messageSid: sid,
          toE164: input.phoneE164,
          fromE164: input.senderPhoneE164,
        }),
      )
      .digest("hex"),
  });
  const canonicalEvent = await input.repositories.canonicalEvents.upsert({
    id: nextId(),
    contactId: input.contactId,
    eventType: "communication.sms.outbound",
    channel: "sms",
    occurredAt: occurredAtIso,
    contentFingerprint: null,
    sourceEvidenceId: sourceEvidence.id,
    idempotencyKey,
    provenance: {
      primaryProvider: "twilio",
      primarySourceEvidenceId: sourceEvidence.id,
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: "message",
      sourceRecordId: sid,
      messageKind: "one_to_one",
      campaignRef: null,
      threadRef: {
        crossProviderCollapseKey: input.phoneE164,
        providerThreadId: input.phoneE164,
      },
      direction: "outbound",
      notes: null,
      inboxProjectionExclusionReason: null,
    },
    reviewState: "clear",
  });

  await input.normalization.applyInboxProjection({
    canonicalEvent,
    snippet: input.body,
  });

  return { canonicalEvent, created: true };
}
