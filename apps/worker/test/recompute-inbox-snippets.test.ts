import { describe, expect, it } from "vitest";

import {
  parseRecomputeInboxSnippetsArgs,
  recomputeInboxSnippets,
} from "../src/ops/recompute-inbox-snippets.js";
import { createTestWorkerContext, type TestWorkerContext } from "./helpers.js";

const silentLogger = {
  log(..._args: readonly unknown[]) {
    void _args;
  },
  error(..._args: readonly unknown[]) {
    void _args;
  },
};

async function seedContact(
  context: TestWorkerContext,
  contactId: string,
  phone: string | null,
): Promise<void> {
  await context.normalization.upsertNormalizedContactGraph({
    contact: {
      id: contactId,
      salesforceContactId: null,
      displayName: contactId,
      primaryEmail: phone === null ? `${contactId}@example.org` : null,
      primaryPhone: phone,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    identities: [],
    memberships: [],
  });
}

async function seedTwilioInbound(context: TestWorkerContext): Promise<string> {
  await seedContact(context, "contact:sms-row", "+15550000011");
  await context.client.exec(`
    insert into sms_senders (id, phone_e164, display_name, monthly_cap, is_active, created_at, updated_at)
    values ('sender:ops-test', '+15550000003', 'AS SMS', null, true, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  `);
  await context.repositories.sourceEvidence.append({
    id: "source:sms-row",
    provider: "twilio",
    providerRecordType: "message",
    providerRecordId: "SMopsrow",
    receivedAt: "2026-12-17T12:00:00.000Z",
    occurredAt: "2026-12-17T12:00:00.000Z",
    payloadRef: "twilio:webhooks/inbound:SMopsrow",
    idempotencyKey: "twilio:message:SMopsrow",
    checksum: "checksum:sms-row",
  });
  await context.repositories.canonicalEvents.upsert({
    id: "event:sms-row",
    contactId: "contact:sms-row",
    eventType: "communication.sms.inbound",
    channel: "sms",
    occurredAt: "2026-12-17T12:00:00.000Z",
    sourceEvidenceId: "source:sms-row",
    idempotencyKey: "twilio:message:SMopsrow:communication.sms.inbound",
    contentFingerprint: null,
    provenance: {
      primaryProvider: "twilio",
      primarySourceEvidenceId: "source:sms-row",
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: "message",
      sourceRecordId: "SMopsrow",
      messageKind: "one_to_one",
      campaignRef: null,
      threadRef: null,
      direction: "inbound",
      notes: null,
    },
    reviewState: "clear",
  });
  await context.repositories.smsMessages.insert({
    id: "sms-message:ops-row",
    twilioMessageSid: "SMopsrow",
    direction: "inbound",
    contactId: "contact:sms-row",
    phoneE164: "+15550000011",
    senderId: "sender:ops-test",
    broadcastRunId: null,
    body: "Thank you",
    segments: 1,
    encoding: "GSM-7",
    mediaUrls: null,
    sendStatus: "received",
    failedReason: null,
    failedDetail: null,
    sentAt: null,
    receivedAt: new Date("2026-12-17T12:00:00.000Z"),
    actorId: null,
    createdAt: new Date("2026-12-17T12:00:00.000Z"),
    updatedAt: new Date("2026-12-17T12:00:00.000Z"),
  });
  await context.repositories.inboxProjection.upsert({
    contactId: "contact:sms-row",
    bucket: "New",
    needsFollowUp: false,
    hasUnresolved: false,
    lastInboundAt: "2026-12-17T12:00:00.000Z",
    lastOutboundAt: null,
    lastActivityAt: "2026-12-17T12:00:00.000Z",
    snippet: "",
    archivedAt: null,
    lastCanonicalEventId: "event:sms-row",
    lastEventType: "communication.sms.inbound",
  });

  return "contact:sms-row";
}

async function seedHtmlRow(context: TestWorkerContext): Promise<string> {
  await seedContact(context, "contact:html-row", null);
  await seedTwilioLessEvent(context);
  await context.repositories.inboxProjection.upsert({
    contactId: "contact:html-row",
    bucket: "Opened",
    needsFollowUp: false,
    hasUnresolved: false,
    lastInboundAt: null,
    lastOutboundAt: "2026-12-10T12:00:00.000Z",
    lastActivityAt: "2026-12-10T12:00:00.000Z",
    snippet: '<p><span style="font-size: 14px;">Hi Mar,</span></p><p>Your kit&nbsp;shipped.</p>',
    archivedAt: null,
    lastCanonicalEventId: "event:html-row",
    lastEventType: "communication.email.outbound",
  });

  return "contact:html-row";
}

async function seedTwilioLessEvent(context: TestWorkerContext): Promise<void> {
  await context.repositories.sourceEvidence.append({
    id: "source:html-row",
    provider: "gmail",
    providerRecordType: "message",
    providerRecordId: "gmail:html-row",
    receivedAt: "2026-12-10T12:00:00.000Z",
    occurredAt: "2026-12-10T12:00:00.000Z",
    payloadRef: "payloads/gmail/html-row.json",
    idempotencyKey: "gmail:message:html-row",
    checksum: "checksum:html-row",
  });
  await context.repositories.canonicalEvents.upsert({
    id: "event:html-row",
    contactId: "contact:html-row",
    eventType: "communication.email.outbound",
    channel: "email",
    occurredAt: "2026-12-10T12:00:00.000Z",
    sourceEvidenceId: "source:html-row",
    idempotencyKey: "canonical:html-row",
    contentFingerprint: null,
    provenance: {
      primaryProvider: "gmail",
      primarySourceEvidenceId: "source:html-row",
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: "message",
      sourceRecordId: "gmail:html-row",
      messageKind: "one_to_one",
      campaignRef: null,
      threadRef: null,
      direction: "outbound",
      notes: null,
    },
    reviewState: "clear",
  });
}

describe("recompute-inbox-snippets ops", () => {
  it("parses flags and refuses --rebuild-empty without --apply", () => {
    expect(parseRecomputeInboxSnippetsArgs([])).toEqual({
      apply: false,
      rebuildEmpty: false,
    });
    expect(parseRecomputeInboxSnippetsArgs(["--apply", "--rebuild-empty"])).toEqual({
      apply: true,
      rebuildEmpty: true,
    });
    expect(() => parseRecomputeInboxSnippetsArgs(["--rebuild-empty"])).toThrow();
  });

  it("only reports counts in dry-run mode", async () => {
    const context = await createTestWorkerContext();

    try {
      const htmlContactId = await seedHtmlRow(context);
      const smsContactId = await seedTwilioInbound(context);

      const result = await recomputeInboxSnippets({
        connection: { db: context.db },
        options: { apply: false, rebuildEmpty: false },
        logger: silentLogger,
      });

      expect(result).toMatchObject({
        mode: "dry-run",
        written: 0,
        rebuilt: 0,
        counts: {
          total: 2,
          withHtmlBefore: 1,
          withHtmlAfter: 0,
          cleaned: 1,
          cleanedWithInbound: 0,
          empty: 1,
          emptyWithInbound: 1,
        },
      });
      expect(
        (await context.repositories.inboxProjection.findByContactId(htmlContactId))
          ?.snippet,
      ).toContain("<p>");
      expect(
        (await context.repositories.inboxProjection.findByContactId(smsContactId))
          ?.snippet,
      ).toBe("");
    } finally {
      await context.dispose();
    }
  });

  it("writes plain-text snippets and refills empty SMS rows with --apply --rebuild-empty", async () => {
    const context = await createTestWorkerContext();

    try {
      const htmlContactId = await seedHtmlRow(context);
      const smsContactId = await seedTwilioInbound(context);

      const result = await recomputeInboxSnippets({
        connection: { db: context.db },
        options: { apply: true, rebuildEmpty: true },
        logger: silentLogger,
      });

      expect(result).toMatchObject({
        mode: "apply",
        written: 1,
        skippedConcurrent: 0,
        rebuilt: 1,
        rebuiltNowNonEmpty: 1,
      });
      expect(
        (await context.repositories.inboxProjection.findByContactId(htmlContactId))
          ?.snippet,
      ).toBe("Hi Mar, Your kit shipped.");
      expect(
        (await context.repositories.inboxProjection.findByContactId(smsContactId))
          ?.snippet,
      ).toBe("Thank you");
    } finally {
      await context.dispose();
    }
  });
});
