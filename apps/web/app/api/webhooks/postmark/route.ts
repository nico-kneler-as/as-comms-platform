import { createHash, randomUUID } from "node:crypto";

import { NextResponse } from "next/server";

import {
  applyExternalSendWebhookEvent,
  campaignTimelineSummary,
  classifyBroadcastActivity,
  classifyPostmarkMessageOrigin,
  createStage1PersistenceService,
  isDeliveredPostmarkBounceType,
  postmarkSuppressionReason,
  toExternalSendWebhookEvent,
  type CanonicalEventRecord,
  type IdentityResolutionCase,
} from "@as-comms/domain";
import {
  type BroadcastActivityBotReason,
  canonicalEventTypeSchema,
  type DeliveryStatus,
  type SuppressionReason,
} from "@as-comms/contracts";
import {
  createPostmarkClient,
  postmarkWebhookEventSchema,
  type PostmarkWebhookEvent,
} from "@as-comms/integrations";

import { readWebEnv } from "@/src/server/env";
import {
  getStage1WebRuntime,
  recordBroadcastLinkClick,
  recordBroadcastOpen,
} from "@/src/server/stage1-runtime";

export const dynamic = "force-dynamic";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function recipientLogId(recipient: string): string {
  return sha256(recipient.trim().toLowerCase()).slice(0, 16);
}

function toFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toOccurredAt(event: PostmarkWebhookEvent): string {
  switch (event.RecordType) {
    case "Delivery":
      return event.DeliveredAt;
    case "Bounce":
      return event.BouncedAt;
    case "SpamComplaint":
      return event.BouncedAt;
    case "Open":
      return event.ReceivedAt;
    case "Click":
      return event.ReceivedAt;
    case "SubscriptionChange":
      return event.ChangedAt;
  }
}

function toCanonicalEventType(
  event: PostmarkWebhookEvent,
): CanonicalEventRecord["eventType"] {
  switch (event.RecordType) {
    case "Delivery":
      return canonicalEventTypeSchema.parse("campaign.email.delivered");
    case "Bounce":
      return canonicalEventTypeSchema.parse("campaign.email.bounced");
    case "SpamComplaint":
      return canonicalEventTypeSchema.parse("campaign.email.complained");
    case "Open":
      return canonicalEventTypeSchema.parse("campaign.email.opened");
    case "Click":
      return canonicalEventTypeSchema.parse("campaign.email.clicked");
    case "SubscriptionChange":
      return canonicalEventTypeSchema.parse("campaign.email.unsubscribed");
  }
}

function toAudienceEventStatus(event: PostmarkWebhookEvent): DeliveryStatus {
  switch (event.RecordType) {
    case "Delivery":
      return "delivered";
    case "Bounce":
      return "bounced";
    case "SpamComplaint":
      return "complained";
    case "Open":
      return "delivered";
    case "Click":
      return "delivered";
    case "SubscriptionChange":
      return "unsubscribed";
  }
}

// Suppress only spam complaints and addresses Postmark itself deactivated
// (hard bounces, bad addresses); one rule for every Houston send.
function toBounceReason(event: PostmarkWebhookEvent): SuppressionReason | null {
  return postmarkSuppressionReason({
    recordType: event.RecordType,
    inactive:
      event.RecordType === "Bounce" || event.RecordType === "SpamComplaint"
        ? event.Inactive
        : false,
  });
}

function buildProviderRecordType(event: PostmarkWebhookEvent): string {
  return `postmark_webhook_${event.RecordType.toLowerCase()}`;
}

function buildProviderRecordId(event: PostmarkWebhookEvent): string {
  const occurredAt = toOccurredAt(event);
  return (
    event.MessageID ?? `${event.Recipient}:${event.RecordType}:${occurredAt}`
  );
}

function buildIdempotencyKey(event: PostmarkWebhookEvent): string {
  return [
    "postmark",
    event.MessageID ?? event.Recipient,
    event.RecordType,
    toOccurredAt(event),
  ].join(":");
}

function buildClickIdempotencyKey(
  event: Extract<PostmarkWebhookEvent, { RecordType: "Click" }>,
): string {
  return sha256(
    JSON.stringify([
      "postmark-click",
      event.MessageID,
      event.OriginalLink,
      event.ReceivedAt,
    ]),
  );
}

function buildOpenIdempotencyKey(
  event: Extract<PostmarkWebhookEvent, { RecordType: "Open" }>,
): string {
  return sha256(
    JSON.stringify([
      "postmark-open",
      event.MessageID,
      event.ReceivedAt,
    ]),
  );
}

function buildPayloadRef(event: PostmarkWebhookEvent): string {
  return `postmark://webhooks/${event.RecordType}/${encodeURIComponent(buildProviderRecordId(event))}`;
}

function buildCanonicalEvent(input: {
  readonly event: PostmarkWebhookEvent;
  readonly sourceEvidenceId: string;
  readonly contactId: string;
}): CanonicalEventRecord {
  const eventType = toCanonicalEventType(input.event);
  const occurredAt = toOccurredAt(input.event);

  return {
    id: randomUUID(),
    contactId: input.contactId,
    eventType,
    channel: "campaign_email",
    occurredAt,
    contentFingerprint: null,
    sourceEvidenceId: input.sourceEvidenceId,
    idempotencyKey: buildIdempotencyKey(input.event),
    provenance: {
      primaryProvider: "postmark",
      primarySourceEvidenceId: input.sourceEvidenceId,
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: buildProviderRecordType(input.event),
      sourceRecordId: buildProviderRecordId(input.event),
      messageKind: "campaign",
      campaignRef: {
        providerCampaignId: null,
        providerAudienceId: null,
        providerMessageName: input.event.Tag ?? null,
      },
      threadRef: null,
      direction: "outbound",
      notes: input.event.RecordType,
    },
    reviewState: "clear",
  };
}

function isRecipientUnsubscribe(event: PostmarkWebhookEvent): boolean {
  return (
    event.RecordType === "SubscriptionChange" &&
    event.SuppressSending &&
    (event.Origin?.toLowerCase() === "recipient" ||
      event.SuppressionReason === "ManualSuppression")
  );
}

/** How far apart Postmark's repeated SubscriptionChange events can arrive. */
const REPEAT_UNSUBSCRIBE_WINDOW_MS = 48 * 60 * 60 * 1000;

async function isRepeatUnsubscribe(
  runtime: WebRuntime,
  snapshot: { readonly id: string; readonly frozenEmail: string },
  occurredAt: string,
): Promise<boolean> {
  const at = new Date(occurredAt).getTime();
  const earlier =
    await runtime.campaigns.audienceSnapshots.findOtherUnsubscribedForEmail({
      email: snapshot.frozenEmail,
      excludeId: snapshot.id,
      from: new Date(at - REPEAT_UNSUBSCRIBE_WINDOW_MS),
      to: new Date(at + REPEAT_UNSUBSCRIBE_WINDOW_MS),
    });

  if (earlier !== null) {
    console.info(
      JSON.stringify({
        event: "postmark.webhook.repeat_unsubscribe",
        snapshotId: snapshot.id,
        firstSnapshotId: earlier.id,
      }),
    );
  }

  return earlier !== null;
}

function readCampaignRunIdFromMetadata(event: PostmarkWebhookEvent): string | null {
  const campaignRunId = event.Metadata.campaignRunId;
  return typeof campaignRunId === "string" && campaignRunId.trim().length > 0
    ? campaignRunId.trim()
    : null;
}

function classifyActivity(input: {
  userAgent: string | null;
  platform: string | null;
  occurredAt: string;
  deliveredAt: string | Date | null;
}): { isBot: boolean; botReason: BroadcastActivityBotReason | null } {
  const result = classifyBroadcastActivity(input);

  return {
    isBot: result.isBot,
    botReason: result.reason,
  };
}

interface ActivitySnapshot {
  readonly id: string;
  readonly campaignRunId: string;
  readonly contactId: string | null;
  readonly deliveredAt: string | Date | null;
  readonly sentAt: string | Date | null;
}

async function recordClickEvent(input: {
  readonly event: Extract<PostmarkWebhookEvent, { RecordType: "Click" }>;
  readonly snapshot: ActivitySnapshot | null;
}): Promise<boolean> {
  const campaignRunId =
    input.snapshot?.campaignRunId ?? readCampaignRunIdFromMetadata(input.event);

  if (campaignRunId === null) {
    return false;
  }

  const classification = classifyActivity({
    userAgent: input.event.UserAgent,
    platform: input.event.Platform,
    occurredAt: input.event.ReceivedAt,
    deliveredAt: input.snapshot?.deliveredAt ?? input.snapshot?.sentAt ?? null,
  });

  return recordBroadcastLinkClick({
    id: randomUUID(),
    campaignRunId,
    audienceSnapshotId: input.snapshot?.id ?? null,
    contactId: input.snapshot?.contactId ?? null,
    originalLink: input.event.OriginalLink,
    clickedAt: input.event.ReceivedAt,
    userAgent: input.event.UserAgent,
    platform: input.event.Platform,
    client: input.event.Client ?? null,
    os: input.event.OS ?? null,
    geo: input.event.Geo ?? null,
    isBot: classification.isBot,
    botReason: classification.botReason,
    idempotencyKey: buildClickIdempotencyKey(input.event),
    createdAt: new Date().toISOString(),
  });
}

async function recordOpenEvent(input: {
  readonly event: Extract<PostmarkWebhookEvent, { RecordType: "Open" }>;
  readonly snapshot: ActivitySnapshot | null;
}): Promise<boolean> {
  const campaignRunId =
    input.snapshot?.campaignRunId ?? readCampaignRunIdFromMetadata(input.event);

  if (campaignRunId === null) {
    return false;
  }

  const classification = classifyActivity({
    userAgent: input.event.UserAgent,
    platform: input.event.Platform,
    occurredAt: input.event.ReceivedAt,
    deliveredAt: input.snapshot?.deliveredAt ?? input.snapshot?.sentAt ?? null,
  });

  return recordBroadcastOpen({
    id: randomUUID(),
    campaignRunId,
    audienceSnapshotId: input.snapshot?.id ?? null,
    contactId: input.snapshot?.contactId ?? null,
    openedAt: input.event.ReceivedAt,
    userAgent: input.event.UserAgent,
    platform: input.event.Platform,
    client: input.event.Client ?? null,
    os: input.event.OS ?? null,
    geo: input.event.Geo ?? null,
    isBot: classification.isBot,
    botReason: classification.botReason,
    idempotencyKey: buildOpenIdempotencyKey(input.event),
    createdAt: new Date().toISOString(),
  });
}

async function writeSpamComplaintReview(input: {
  readonly runtime: Awaited<ReturnType<typeof getStage1WebRuntime>>;
  readonly sourceEvidenceId: string;
  readonly contactId: string;
  readonly recipient: string;
  readonly explanation?: string;
}): Promise<void> {
  const caseRecord: IdentityResolutionCase = {
    id: `postmark-spam-complaint:${input.sourceEvidenceId}`,
    sourceEvidenceId: input.sourceEvidenceId,
    candidateContactIds: [input.contactId],
    reasonCode: "identity_anchor_mismatch",
    status: "open",
    openedAt: new Date().toISOString(),
    resolvedAt: null,
    lastAttemptedAt: null,
    normalizedIdentityValues: [input.recipient.toLowerCase()],
    anchoredContactId: input.contactId,
    explanation:
      input.explanation ??
      "Postmark spam complaint received for a campaign recipient. Review before any future outreach.",
  };

  await input.runtime.repositories.identityResolutionQueue.upsert(caseRecord);
}

function safeError(code: string, message: string, status: number) {
  return NextResponse.json(
    {
      ok: false,
      code,
      message,
      requestId: randomUUID(),
    },
    {
      status,
    },
  );
}

function ok() {
  return NextResponse.json({ ok: true });
}

function isUnknownRecordType(payload: unknown): boolean {
  if (
    payload === null ||
    typeof payload !== "object" ||
    !("RecordType" in payload)
  ) {
    return false;
  }

  const recordType = (payload as { readonly RecordType?: unknown }).RecordType;
  return (
    typeof recordType === "string" &&
    ![
      "Delivery",
      "Bounce",
      "SpamComplaint",
      "Open",
      "Click",
      "SubscriptionChange",
    ].includes(recordType)
  );
}

// Real broadcast sends tag every message with its audience snapshot id; test
// sends don't, and never get a snapshot row.
function isFromAudienceSnapshot(event: PostmarkWebhookEvent): boolean {
  return (event.Metadata.audienceSnapshotId ?? "").length > 0;
}

function parseRetriesRemaining(value: string | null): number | null {
  if (value === null) {
    return null;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

type WebRuntime = Awaited<ReturnType<typeof getStage1WebRuntime>>;
type AudienceSnapshot = NonNullable<
  Awaited<
    ReturnType<WebRuntime["campaigns"]["audienceSnapshots"]["findByProviderMessageId"]>
  >
>;

function readAudienceSnapshotIdFromMetadata(
  event: PostmarkWebhookEvent,
): string | null {
  const audienceSnapshotId = event.Metadata.audienceSnapshotId;
  return typeof audienceSnapshotId === "string" &&
    audienceSnapshotId.trim().length > 0
    ? audienceSnapshotId.trim()
    : null;
}

// When Postmark gave no readable answer to a batch, the send marks those
// recipients failed with no MessageID so they are never sent twice. If
// Postmark did accept the batch, its webhooks still carry our run and
// snapshot ids: link the MessageID to that snapshot, then process the event
// as usual. Only a failed, unlinked snapshot of the same run is adopted.
async function adoptUnknownOutcomeSnapshot(
  runtime: WebRuntime,
  event: PostmarkWebhookEvent,
): Promise<AudienceSnapshot | null> {
  const messageId = event.MessageID?.trim() ?? "";
  const audienceSnapshotId = readAudienceSnapshotIdFromMetadata(event);
  const campaignRunId = readCampaignRunIdFromMetadata(event);
  if (
    messageId.length === 0 ||
    audienceSnapshotId === null ||
    campaignRunId === null
  ) {
    return null;
  }

  const adopted =
    await runtime.campaigns.audienceSnapshots.adoptUnlinkedFailed({
      id: audienceSnapshotId,
      campaignRunId,
      providerMessageId: messageId,
      sentAt: new Date(toOccurredAt(event)),
    });
  if (adopted === null) {
    // Another webhook for this message may have linked it a moment ago.
    return runtime.campaigns.audienceSnapshots.findByProviderMessageId(
      messageId,
    );
  }

  await runtime.repositories.auditEvidence.append({
    id: randomUUID(),
    actorType: "system",
    actorId: "postmark-webhook",
    action: "campaign_run.recipient_reconciled",
    entityType: "campaign_run",
    entityId: adopted.campaignRunId,
    occurredAt: new Date().toISOString(),
    result: "recorded",
    policyCode: "stage5a.campaign_run.recipient_reconciled",
    metadataJson: {
      detail: `Postmark reported a ${event.RecordType} for a recipient marked failed because its batch outcome was unknown. The message is now linked and its status updated.`,
      audienceSnapshotId: adopted.id,
      providerMessageId: messageId,
      recordType: event.RecordType,
    },
  });
  console.info(
    JSON.stringify({
      event: "postmark.webhook.snapshot_reconciled",
      recordType: event.RecordType,
      messageId,
      campaignRunId: adopted.campaignRunId,
      audienceSnapshotId: adopted.id,
    }),
  );

  return adopted;
}

async function processEvent(
  runtime: WebRuntime,
  rawBody: string,
  event: PostmarkWebhookEvent,
  retriesRemaining: number | null,
): Promise<"processed" | "retry_later"> {
  let snapshot =
    event.MessageID === null
      ? null
      : await runtime.campaigns.audienceSnapshots.findByProviderMessageId(
          event.MessageID,
        );
  if (snapshot === null && isFromAudienceSnapshot(event)) {
    snapshot = await adoptUnknownOutcomeSnapshot(runtime, event);
  }

  // Postmark can fire a Delivery webhook before the batch response that stores
  // provider_message_id is written (the snapshot is still pending, so the
  // adoption above leaves it alone). Ask it to retry (1 min, then 5, 10...)
  // before anything is recorded, so the retry is processed from scratch.
  if (
    snapshot === null &&
    isFromAudienceSnapshot(event) &&
    retriesRemaining !== null &&
    retriesRemaining > 0
  ) {
    return "retry_later";
  }

  const persistence = createStage1PersistenceService(runtime.repositories);
  const occurredAt = toOccurredAt(event);
  const sourceEvidence = await persistence.recordSourceEvidence({
    id: randomUUID(),
    provider: "postmark",
    providerRecordType: buildProviderRecordType(event),
    providerRecordId: buildProviderRecordId(event),
    receivedAt: new Date().toISOString(),
    occurredAt,
    payloadRef: buildPayloadRef(event),
    idempotencyKey: buildIdempotencyKey(event),
    checksum: sha256(rawBody),
  });
  if (sourceEvidence.outcome === "conflict") {
    // Should not happen in practice — webhook events are uniquely keyed by
    // RecordType + MessageID + DeliveredAt. If we ever see a conflict, log
    // and bail rather than silently routing the event.
    console.error(
      JSON.stringify({
        event: "postmark.webhook.source_evidence_conflict",
        recordType: event.RecordType,
        messageId: event.MessageID,
      }),
    );
    return "processed";
  }
  const sourceEvidenceId = sourceEvidence.record.id;

  if (
    event.RecordType === "SubscriptionChange" &&
    !isRecipientUnsubscribe(event)
  ) {
    return "processed";
  }

  if (event.RecordType === "Bounce" && isDeliveredPostmarkBounceType(event.Type)) {
    return "processed";
  }

  // Houston's one-to-one sends (the newsletter welcome email, automated
  // lifecycle emails) deliberately have no broadcast audience snapshot. They
  // still need source evidence and bounce/complaint suppression, so a blocked
  // address is blocked for every Houston send, but no campaign metrics,
  // click/open rows, or dead-letter retry workflow.
  const origin =
    snapshot === null ? classifyPostmarkMessageOrigin(event.Metadata) : null;
  const automatedSend =
    origin?.kind === "automated_email"
      ? await runtime.automatedEmails.getSendLogRow(origin.sendId)
      : null;
  if (origin?.kind === "newsletter_welcome" || automatedSend !== null) {
    const bounceReason = toBounceReason(event);
    if (bounceReason !== null) {
      await runtime.campaigns.suppressionList.upsertFromBounce(
        event.Recipient,
        bounceReason,
        buildProviderRecordId(event),
        new Date(occurredAt),
      );
    }
    if (
      event.RecordType === "SpamComplaint" &&
      automatedSend !== null &&
      automatedSend.contactId !== null
    ) {
      await writeSpamComplaintReview({
        runtime,
        sourceEvidenceId,
        contactId: automatedSend.contactId,
        recipient: event.Recipient,
        explanation:
          "Postmark spam complaint received for an automated email. Review before any future outreach.",
      });
    }
    return "processed";
  }

  // An email another system (Endurance) sent through Houston's send API:
  // delivery status on its send row, and hard bounces and complaints on the
  // suppression list. An unknown send id falls through to the dead letter.
  if (origin?.kind === "external_send") {
    const result = await applyExternalSendWebhookEvent(
      {
        sends: runtime.externalSends,
        suppressionList: runtime.campaigns.suppressionList,
        now: () => new Date(),
      },
      toExternalSendWebhookEvent(event, origin.externalSendId),
    );
    if (result.handled) {
      if (
        event.RecordType === "SpamComplaint" &&
        result.send.contactId !== null
      ) {
        await writeSpamComplaintReview({
          runtime,
          sourceEvidenceId,
          contactId: result.send.contactId,
          recipient: event.Recipient,
          explanation:
            "Postmark spam complaint received for an email Endurance sent through Houston. Review before any future outreach.",
        });
      }
      return "processed";
    }
  }

  try {
    if (event.RecordType === "Click") {
      await recordClickEvent({
        event,
        snapshot,
      });
    }

    if (event.RecordType === "Open") {
      await recordOpenEvent({
        event,
        snapshot,
      });
    }

    if (snapshot === null) {
      await runtime.campaigns.webhookDeadLetter.record({
        recordType: event.RecordType,
        messageId: event.MessageID,
        sourceEvidenceId,
        payloadJson: event,
        failureKind: "snapshot_not_found",
        failureMessage:
          "Postmark MessageID has no matching audience snapshot",
      });

      console.warn(
        JSON.stringify({
          event: "postmark.webhook.snapshot_not_found",
          recordType: event.RecordType,
          messageId: event.MessageID,
          recipientHash: recipientLogId(event.Recipient),
        }),
      );
      return "processed";
    }

    const run = await runtime.campaigns.campaignRuns.findById(
      snapshot.campaignRunId,
    );
    const shouldUpdateAggregateMetrics =
      run?.state !== "finalized" ||
      run.finalizedAt === null ||
      new Date(occurredAt).getTime() <= new Date(run.finalizedAt).getTime();

    // Postmark sends one SubscriptionChange per earlier message when a
    // recipient unsubscribes once (newest message first, minutes apart). Only
    // the first marks a send and shows on the timeline; the repeats still
    // record the opt-out below, which is idempotent.
    const repeatUnsubscribe =
      isRecipientUnsubscribe(event) &&
      (await isRepeatUnsubscribe(runtime, snapshot, occurredAt));

    const activity: "open" | "click" | undefined =
      event.RecordType === "Open"
        ? "open"
        : event.RecordType === "Click"
          ? "click"
          : undefined;
    if (shouldUpdateAggregateMetrics && !repeatUnsubscribe) {
      await runtime.campaigns.audienceSnapshots.updateDeliveryEvent(
        snapshot.id,
        activity === undefined
          ? {
              status: toAudienceEventStatus(event),
              at: new Date(occurredAt),
              providerEventId: buildProviderRecordId(event),
            }
          : {
              status: toAudienceEventStatus(event),
              at: new Date(occurredAt),
              activity,
              providerEventId: buildProviderRecordId(event),
            },
      );
    }

    const bounceReason = toBounceReason(event);
    if (bounceReason !== null) {
      await runtime.campaigns.suppressionList.upsertFromBounce(
        event.Recipient,
        bounceReason,
        buildProviderRecordId(event),
        new Date(occurredAt),
      );
    }

    if (event.RecordType === "SpamComplaint") {
      if (snapshot.contactId !== null) {
        await writeSpamComplaintReview({
          runtime,
          sourceEvidenceId,
          contactId: snapshot.contactId,
          recipient: event.Recipient,
        });
      }
    }

    const listId = run?.audienceListId ?? null;
    if (isRecipientUnsubscribe(event) && run !== null && listId !== null) {
      // A Houston list send (PRD #768): a one-click unsubscribe means leaving
      // this list, whatever kind of recipient it is. It must not become a
      // newsletter or project opt-out.
      await runtime.campaigns.emailOptOuts.record({
        email: snapshot.frozenEmail,
        scope: { type: "list", listId },
        source: "provider_event",
        sourceRunId: run.id,
        occurredAt: new Date(occurredAt),
      });
    } else if (isRecipientUnsubscribe(event)) {
      if (run !== null && snapshot.contactId !== null) {
        await runtime.campaigns.contactConsent.recordOptOut(
          snapshot.contactId,
          run.kind === "project" && run.projectId !== null
            ? { type: "project", id: run.projectId }
            : { type: "newsletter" },
          "provider_event",
          run.id,
          snapshot.frozenEmail,
          new Date(occurredAt),
        );
      }

      // Same split as the /u/[token]/confirm route: a newsletter subscriber
      // opts out through newsletter_suppressions, a one-off CSV recipient
      // through the suppression list.
      if (
        snapshot.contactId === null &&
        snapshot.newsletterSubscriberId !== null
      ) {
        await runtime.campaigns.newsletterSuppressions.upsert({
          email: snapshot.frozenEmail,
          reason: "platform_optout",
          source: "provider_event",
        }, new Date(occurredAt));
      }
      if (
        snapshot.contactId === null &&
        snapshot.newsletterSubscriberId === null
      ) {
        await runtime.campaigns.suppressionList.upsertFromBounce(
          snapshot.frozenEmail,
          "manual",
          `recipient-unsubscribe:${snapshot.campaignRunId}`,
          new Date(occurredAt),
        );
      }
    }

    if (snapshot.contactId !== null && !repeatUnsubscribe) {
      const eventWrite = await persistence.persistCanonicalEvent(
        buildCanonicalEvent({
          event,
          sourceEvidenceId,
          contactId: snapshot.contactId,
        }),
      );

      // Broadcast activity belongs in the contact's history (timeline only).
      // It must never touch the Inbox row: D-063 and the campaigns bundle keep
      // automated sends out of queue state.
      if (eventWrite.outcome !== "conflict") {
        await runtime.normalization.applyTimelineProjection({
          canonicalEvent: eventWrite.record,
          summary: campaignTimelineSummary(eventWrite.record.eventType),
        });
      }
    }
  } catch (error) {
    await runtime.campaigns.webhookDeadLetter.record({
      recordType: event.RecordType,
      messageId: event.MessageID,
      sourceEvidenceId,
      payloadJson: event,
      failureKind: "processing_error",
      failureMessage: toFailureMessage(error),
    });
    throw error;
  }

  return "processed";
}

export async function POST(request: Request) {
  const env = readWebEnv();
  const rawBody = await request.text();
  const signature = request.headers.get("x-postmark-signature");
  const client = createPostmarkClient({
    serverToken: env.POSTMARK_SERVER_TOKEN ?? "",
    accountToken: env.POSTMARK_ACCOUNT_TOKEN ?? null,
    webhookSigningSecret: env.POSTMARK_WEBHOOK_SIGNING_SECRET ?? "",
    baseUrl: env.POSTMARK_BASE_URL,
  });

  if (signature === null || signature.trim().length === 0) {
    return safeError(
      "missing_signature",
      "Missing Postmark webhook signature.",
      400,
    );
  }

  if (!client.verifyWebhookSignature(signature)) {
    return safeError(
      "invalid_signature",
      "Postmark webhook signature did not match.",
      401,
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return safeError(
        "malformed_json",
        "Postmark webhook payload must be valid JSON.",
        400,
      );
    }

    console.error(error instanceof Error ? error.message : String(error));
    return ok();
  }

  if (isUnknownRecordType(payload)) {
    const runtime = await getStage1WebRuntime();
    const recordType =
      typeof payload === "object" &&
      payload !== null &&
      "RecordType" in payload &&
      typeof payload.RecordType === "string"
        ? payload.RecordType
        : null;
    const messageId =
      typeof payload === "object" &&
      payload !== null &&
      "MessageID" in payload &&
      typeof payload.MessageID === "string" &&
      payload.MessageID.trim().length > 0
        ? payload.MessageID
        : null;

    await runtime.campaigns.webhookDeadLetter.record({
      recordType,
      messageId,
      sourceEvidenceId: null,
      payloadJson: payload,
      failureKind: "unknown_event_type",
      failureMessage: `Postmark RecordType ${recordType ?? "unknown"} is not handled by current code`,
      terminalReason: "Postmark RecordType not handled by current code",
    });
    return ok();
  }

  let event: PostmarkWebhookEvent;
  try {
    event = postmarkWebhookEventSchema.parse(payload);
  } catch (error) {
    console.error("Postmark webhook payload validation failed.");
    console.error(toFailureMessage(error));
    const runtime = await getStage1WebRuntime();
    await runtime.campaigns.webhookDeadLetter.record({
      recordType: null,
      messageId: null,
      sourceEvidenceId: null,
      payloadJson: payload,
      failureKind: "schema_error",
      failureMessage: toFailureMessage(error),
      terminalReason: "Malformed Postmark payload after signature verification",
    });
    return ok();
  }

  try {
    const runtime = await getStage1WebRuntime();
    const outcome = await processEvent(
      runtime,
      rawBody,
      event,
      parseRetriesRemaining(request.headers.get("x-pm-retries-remaining")),
    );
    if (outcome === "retry_later") {
      return safeError(
        "snapshot_not_linked",
        "Audience snapshot not linked to this message yet; retry later.",
        503,
      );
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "postmark.webhook.processing_error",
        recordType: event.RecordType,
        messageId: event.MessageID,
        error: toFailureMessage(error),
      }),
    );
    return safeError(
      "processing_failed",
      "Postmark webhook processing failed.",
      500,
    );
  }

  return ok();
}
