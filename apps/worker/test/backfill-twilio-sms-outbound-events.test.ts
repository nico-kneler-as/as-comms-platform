import { describe, expect, it } from "vitest";

import {
  backfillTwilioSmsOutboundEvents,
  parseBackfillTwilioSmsOutboundArgs,
} from "../src/ops/backfill-twilio-sms-outbound-events.js";
import { createTestWorkerContext, type TestWorkerContext } from "./helpers.js";

const silentLogger = {
  log(..._args: readonly unknown[]) {
    void _args;
  },
  error(..._args: readonly unknown[]) {
    void _args;
  },
};

const CONTACT_ID = "contact:sms-reply";
const PHONE = "+15550000021";

async function seed(context: TestWorkerContext): Promise<void> {
  await context.normalization.upsertNormalizedContactGraph({
    contact: {
      id: CONTACT_ID,
      salesforceContactId: null,
      displayName: "SMS Reply",
      primaryEmail: null,
      primaryPhone: PHONE,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
    },
    identities: [],
    memberships: [],
  });
  await context.client.exec(`
    insert into sms_senders (id, phone_e164, display_name, monthly_cap, is_active, created_at, updated_at)
    values ('sender:backfill', '+15550000003', 'AS SMS', null, true, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
  `);
  await context.repositories.sourceEvidence.append({
    id: "source:inbound",
    provider: "twilio",
    providerRecordType: "message",
    providerRecordId: "SMinbound",
    receivedAt: "2026-07-30T17:00:00.000Z",
    occurredAt: "2026-07-30T17:00:00.000Z",
    payloadRef: "twilio:webhooks/inbound:SMinbound",
    idempotencyKey: "twilio:message:SMinbound",
    checksum: "checksum:inbound",
  });
  await context.repositories.canonicalEvents.upsert({
    id: "event:inbound",
    contactId: CONTACT_ID,
    eventType: "communication.sms.inbound",
    channel: "sms",
    occurredAt: "2026-07-30T17:00:00.000Z",
    sourceEvidenceId: "source:inbound",
    idempotencyKey: "twilio:message:SMinbound:communication.sms.inbound",
    contentFingerprint: null,
    provenance: {
      primaryProvider: "twilio",
      primarySourceEvidenceId: "source:inbound",
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: "message",
      sourceRecordId: "SMinbound",
      messageKind: "one_to_one",
      campaignRef: null,
      threadRef: null,
      direction: "inbound",
      notes: null,
    },
    reviewState: "clear",
  });
  await context.repositories.inboxProjection.upsert({
    contactId: CONTACT_ID,
    bucket: "Opened",
    needsFollowUp: false,
    hasUnresolved: false,
    lastInboundAt: "2026-07-30T17:00:00.000Z",
    lastOutboundAt: null,
    lastActivityAt: "2026-10-22T21:10:50.000Z",
    snippet: "Later activity",
    archivedAt: null,
    lastCanonicalEventId: "event:inbound",
    lastEventType: "communication.sms.inbound",
  });

  const base = {
    contactId: CONTACT_ID,
    phoneE164: PHONE,
    senderId: "sender:backfill",
    broadcastRunId: null,
    segments: 1,
    encoding: "GSM-7" as const,
    mediaUrls: null,
    failedReason: null,
    failedDetail: null,
    receivedAt: null,
    actorId: null,
  };
  await context.repositories.smsMessages.insert({
    ...base,
    id: "sms:reply-1",
    twilioMessageSid: "SMreply1",
    direction: "outbound",
    body: "Yes, Saturday works.",
    sendStatus: "delivered",
    sentAt: new Date("2026-07-30T17:20:00.000Z"),
    createdAt: new Date("2026-07-30T17:20:00.000Z"),
    updatedAt: new Date("2026-07-30T17:20:00.000Z"),
  });
  await context.repositories.smsMessages.insert({
    ...base,
    id: "sms:reply-failed",
    twilioMessageSid: null,
    direction: "outbound",
    body: "Never left.",
    sendStatus: "failed",
    failedReason: "twilio_send_failed",
    sentAt: null,
    createdAt: new Date("2026-07-31T09:00:00.000Z"),
    updatedAt: new Date("2026-07-31T09:00:00.000Z"),
  });
}

describe("backfill-twilio-sms-outbound-events ops", () => {
  it("is dry-run unless --apply is passed", () => {
    expect(parseBackfillTwilioSmsOutboundArgs([])).toEqual({ apply: false });
    expect(parseBackfillTwilioSmsOutboundArgs(["--apply"])).toEqual({
      apply: true,
    });
    expect(() => parseBackfillTwilioSmsOutboundArgs(["--force"])).toThrow();
  });

  it("reports in dry-run, fixes the row on --apply, and re-runs as a no-op", async () => {
    const context = await createTestWorkerContext();

    try {
      await seed(context);

      const dryRun = await backfillTwilioSmsOutboundEvents({
        connection: { db: context.db },
        options: { apply: false },
        logger: silentLogger,
      });

      expect(dryRun).toMatchObject({
        mode: "dry-run",
        operatorSmsMessages: 1,
        messagesMissingEvent: 1,
        contactsWithOperatorSms: 1,
        contactsChanged: 1,
        contactsFromNoLastSent: 1,
        eventsWritten: 0,
      });
      expect(dryRun.changes).toEqual([
        {
          contactId: CONTACT_ID,
          messages: 1,
          lastOutboundAtBefore: null,
          lastOutboundAtAfter: "2026-07-30T17:20:00.000Z",
        },
      ]);
      await expect(
        context.repositories.inboxProjection.findByContactId(CONTACT_ID),
      ).resolves.toMatchObject({ lastOutboundAt: null });

      const applied = await backfillTwilioSmsOutboundEvents({
        connection: { db: context.db },
        options: { apply: true },
        logger: silentLogger,
      });

      expect(applied.eventsWritten).toBe(1);
      await expect(
        context.repositories.inboxProjection.findByContactId(CONTACT_ID),
      ).resolves.toMatchObject({
        bucket: "Opened",
        lastInboundAt: "2026-07-30T17:00:00.000Z",
        lastOutboundAt: "2026-07-30T17:20:00.000Z",
        lastActivityAt: "2026-10-22T21:10:50.000Z",
        snippet: "Later activity",
      });

      const rerun = await backfillTwilioSmsOutboundEvents({
        connection: { db: context.db },
        options: { apply: true },
        logger: silentLogger,
      });

      expect(rerun).toMatchObject({
        messagesMissingEvent: 0,
        contactsChanged: 0,
        eventsWritten: 0,
      });
    } finally {
      await context.dispose();
    }
  });
});
