import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const requireSession = vi.hoisted(() => vi.fn());
const sendSmsViaTwilio = vi.hoisted(() => vi.fn());

vi.mock("next/cache", () => ({
  unstable_cache: (loader: () => unknown) => loader,
}));

vi.mock("@/src/server/auth/session", () => ({
  requireSession,
}));

vi.mock("@/src/server/composer/twilio-send", () => ({
  sendSmsViaTwilio,
}));

import { sendSmsAction, type SendSmsActionInput } from "../../app/inbox/actions";
import {
  createStage1WebTestRuntime,
  type Stage1WebTestRuntime,
} from "../../src/server/stage1-runtime.test-support";

function buildCurrentUser() {
  const now = new Date("2026-05-03T12:00:00.000Z");
  return {
    id: "user:operator",
    name: "Operator",
    email: "operator@example.org",
    emailVerified: now,
    image: null,
    role: "operator" as const,
    deactivatedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function buildInput(
  overrides?: Partial<SendSmsActionInput>,
): SendSmsActionInput {
  return {
    recipient: {
      kind: "contact",
      contactId: "contact-1",
    },
    senderId: "sender-1",
    body: "Field update confirmed.",
    clientGeneratedId: "client-1",
    ...overrides,
  };
}

async function seedInboundSmsEvent(
  repositories: {
    readonly sourceEvidence: {
      append(record: {
        id: string;
        provider: "twilio";
        providerRecordType: string;
        providerRecordId: string;
        receivedAt: string;
        occurredAt: string;
        payloadRef: string;
        idempotencyKey: string;
        checksum: string;
      }): Promise<unknown>;
    };
    readonly canonicalEvents: {
      upsert(record: never): Promise<unknown>;
    };
  },
  input: { readonly contactId: string; readonly occurredAt: string },
) {
  await repositories.sourceEvidence.append({
    id: "evidence:inbound-1",
    provider: "twilio",
    providerRecordType: "message",
    providerRecordId: "SMinbound1",
    receivedAt: input.occurredAt,
    occurredAt: input.occurredAt,
    payloadRef: "twilio:webhooks/inbound:SMinbound1",
    idempotencyKey: "twilio:message:SMinbound1",
    checksum: "checksum",
  });
  await repositories.canonicalEvents.upsert({
    id: "event:inbound-1",
    contactId: input.contactId,
    eventType: "communication.sms.inbound",
    channel: "sms",
    occurredAt: input.occurredAt,
    contentFingerprint: null,
    sourceEvidenceId: "evidence:inbound-1",
    idempotencyKey: "twilio:message:SMinbound1:communication.sms.inbound",
    provenance: {
      primaryProvider: "twilio",
      primarySourceEvidenceId: "evidence:inbound-1",
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: "message",
      sourceRecordId: "SMinbound1",
      messageKind: "one_to_one",
      campaignRef: null,
      threadRef: {
        crossProviderCollapseKey: null,
        providerThreadId: null,
      },
      direction: "inbound",
      notes: null,
      inboxProjectionExclusionReason: null,
    },
    reviewState: "clear",
  } as never);
}

describe("sendSmsAction", () => {
  let runtime: Stage1WebTestRuntime | null = null;
  const originalSmsEnabled = process.env.SMS_ENABLED;

  beforeEach(async () => {
    requireSession.mockReset();
    sendSmsViaTwilio.mockReset();
    requireSession.mockResolvedValue(buildCurrentUser());
    process.env.SMS_ENABLED = "true";
    runtime = await createStage1WebTestRuntime();
    await runtime.context.settings.users.upsert(buildCurrentUser());
    const now = new Date("2026-05-03T12:00:00.000Z");
    await runtime.context.repositories.contacts.upsert({
      id: "contact-1",
      salesforceContactId: null,
      displayName: "Maya Lee",
      primaryEmail: null,
      primaryPhone: "+14065550123",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
    await runtime.context.repositories.contactIdentities.upsert({
      id: "identity:contact-1:phone",
      contactId: "contact-1",
      kind: "phone",
      normalizedValue: "+14065550123",
      isPrimary: true,
      source: "manual",
      verifiedAt: now.toISOString(),
    });
    await runtime.context.client.exec(`
      insert into sms_senders (
        id,
        phone_e164,
        display_name,
        monthly_cap,
        is_active,
        created_at,
        updated_at
      ) values (
        'sender-1',
        '+14065550142',
        'Adventure Scientists',
        null,
        true,
        '${now.toISOString()}',
        '${now.toISOString()}'
      );
    `);
  });

  afterEach(async () => {
    if (originalSmsEnabled === undefined) {
      delete process.env.SMS_ENABLED;
    } else {
      process.env.SMS_ENABLED = originalSmsEnabled;
    }
    await runtime?.dispose();
    runtime = null;
  });

  it("returns feature_disabled when the flag is off", async () => {
    process.env.SMS_ENABLED = "false";

    const result = await sendSmsAction(buildInput());

    expect(result).toEqual({
      ok: false,
      code: "feature_disabled",
      message: "SMS is not enabled.",
    });
  });

  it("returns consent_denied without prior consent or inbound", async () => {
    const result = await sendSmsAction(buildInput());

    expect(result).toEqual({
      ok: false,
      code: "consent_denied",
      message: "This recipient has not opted in to SMS.",
      retryable: false,
    });
  });

  it("returns validation_error when the body exceeds 10 segments", async () => {
    await runtime?.context.repositories.consentRecords.insert({
      id: "consent-1",
      contactId: "contact-1",
      phoneE164: "+14065550123",
      status: "opted_in",
      source: "operator_attestation",
      sourceDetail: null,
      consentedAt: new Date("2026-05-03T12:00:00.000Z"),
      revokedAt: null,
      recordedByUserId: "user:operator",
      notes: null,
      createdAt: new Date("2026-05-03T12:00:00.000Z"),
      updatedAt: new Date("2026-05-03T12:00:00.000Z"),
    });

    const result = await sendSmsAction({
      ...buildInput(),
      body: "a".repeat(1601),
    });

    expect(result).toEqual({
      ok: false,
      code: "validation_error",
      message: "SMS messages are limited to 10 segments.",
      retryable: false,
    });
  });

  it("marks the row failed and returns twilio_error when Twilio send fails", async () => {
    if (!runtime) {
      throw new Error("Expected runtime.");
    }

    await runtime.context.repositories.consentRecords.insert({
      id: "consent-2",
      contactId: "contact-1",
      phoneE164: "+14065550123",
      status: "opted_in",
      source: "operator_attestation",
      sourceDetail: null,
      consentedAt: new Date("2026-05-03T12:00:00.000Z"),
      revokedAt: null,
      recordedByUserId: "user:operator",
      notes: null,
      createdAt: new Date("2026-05-03T12:00:00.000Z"),
      updatedAt: new Date("2026-05-03T12:00:00.000Z"),
    });
    sendSmsViaTwilio.mockRejectedValue(new Error("twilio down"));

    const result = await sendSmsAction(buildInput());

    expect(result).toEqual({
      ok: false,
      code: "twilio_error",
      message: "SMS sending failed.",
      retryable: true,
    });
    const rows = await runtime.context.repositories.smsMessages.listByContact(
      "contact-1",
      10,
    );
    expect(rows[0]).toMatchObject({
      sendStatus: "failed",
      failedReason: "twilio_send_failed",
    });
  });

  it("succeeds and stores the Twilio sid", async () => {
    if (!runtime) {
      throw new Error("Expected runtime.");
    }

    await runtime.context.repositories.consentRecords.insert({
      id: "consent-3",
      contactId: "contact-1",
      phoneE164: "+14065550123",
      status: "opted_in",
      source: "operator_attestation",
      sourceDetail: null,
      consentedAt: new Date("2026-05-03T12:00:00.000Z"),
      revokedAt: null,
      recordedByUserId: "user:operator",
      notes: null,
      createdAt: new Date("2026-05-03T12:00:00.000Z"),
      updatedAt: new Date("2026-05-03T12:00:00.000Z"),
    });
    sendSmsViaTwilio.mockResolvedValue({
      messageSid: "SM123",
      segments: 1,
    });

    const result = await sendSmsAction(buildInput());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("Expected success result.");
    }
    expect(typeof result.data.messageId).toBe("string");
    expect(result.data.clientGeneratedId).toBe("client-1");
    const rows = await runtime.context.repositories.smsMessages.listByContact(
      "contact-1",
      10,
    );
    expect(rows[0]).toMatchObject({
      twilioMessageSid: "SM123",
      sendStatus: "sent",
    });
  });

  it("counts an operator SMS as a reply: sets lastOutboundAt, keeps the bucket", async () => {
    if (!runtime) {
      throw new Error("Expected runtime.");
    }

    await runtime.context.repositories.consentRecords.insert({
      id: "consent-reply",
      contactId: "contact-1",
      phoneE164: "+14065550123",
      status: "opted_in",
      source: "operator_attestation",
      sourceDetail: null,
      consentedAt: new Date("2026-05-03T12:00:00.000Z"),
      revokedAt: null,
      recordedByUserId: "user:operator",
      notes: null,
      createdAt: new Date("2026-05-03T12:00:00.000Z"),
      updatedAt: new Date("2026-05-03T12:00:00.000Z"),
    });
    await seedInboundSmsEvent(runtime.context.repositories, {
      contactId: "contact-1",
      occurredAt: "2026-05-03T11:00:00.000Z",
    });
    await runtime.context.repositories.inboxProjection.upsert({
      contactId: "contact-1",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-03T11:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-03T11:00:00.000Z",
      snippet: "Can I swap my survey date?",
      archivedAt: null,
      lastCanonicalEventId: "event:inbound-1",
      lastEventType: "communication.sms.inbound",
    });
    sendSmsViaTwilio.mockResolvedValue({
      messageSid: "SMreply1",
      segments: 1,
    });

    const result = await sendSmsAction(buildInput());

    expect(result.ok).toBe(true);
    const event =
      await runtime.context.repositories.canonicalEvents.findByIdempotencyKey(
        "twilio:message:SMreply1:communication.sms.outbound",
      );
    expect(event).toMatchObject({
      contactId: "contact-1",
      eventType: "communication.sms.outbound",
      channel: "sms",
      provenance: {
        primaryProvider: "twilio",
        messageKind: "one_to_one",
        sourceRecordId: "SMreply1",
        direction: "outbound",
      },
    });
    const projection =
      await runtime.context.repositories.inboxProjection.findByContactId(
        "contact-1",
      );
    expect(projection?.lastOutboundAt).toBe(event?.occurredAt);
    expect(projection?.lastActivityAt).toBe(event?.occurredAt);
    expect(projection?.lastInboundAt).toBe("2026-05-03T11:00:00.000Z");
    // D-063 / inbox bundle: sending does not move New -> Opened here.
    expect(projection?.bucket).toBe("New");
    expect(projection?.snippet).toBe("Field update confirmed.");
  });

  it("does not record a reply when the Twilio send fails", async () => {
    if (!runtime) {
      throw new Error("Expected runtime.");
    }

    await runtime.context.repositories.consentRecords.insert({
      id: "consent-fail",
      contactId: "contact-1",
      phoneE164: "+14065550123",
      status: "opted_in",
      source: "operator_attestation",
      sourceDetail: null,
      consentedAt: new Date("2026-05-03T12:00:00.000Z"),
      revokedAt: null,
      recordedByUserId: "user:operator",
      notes: null,
      createdAt: new Date("2026-05-03T12:00:00.000Z"),
      updatedAt: new Date("2026-05-03T12:00:00.000Z"),
    });
    sendSmsViaTwilio.mockRejectedValue(new Error("twilio down"));

    await sendSmsAction(buildInput());

    await expect(
      runtime.context.repositories.inboxProjection.findByContactId("contact-1"),
    ).resolves.toBeNull();
  });

  it("captures project knowledge for SMS when saveAsKnowledge is true", async () => {
    if (!runtime) {
      throw new Error("Expected runtime.");
    }

    sendSmsViaTwilio.mockResolvedValue({
      messageSid: "SM456",
      segments: 1,
    });
    await runtime.context.repositories.consentRecords.insert({
      id: "consent-4",
      contactId: "contact-1",
      phoneE164: "+14065550123",
      status: "opted_in",
      source: "operator_attestation",
      sourceDetail: null,
      consentedAt: new Date("2026-05-03T12:00:00.000Z"),
      revokedAt: null,
      recordedByUserId: "user:operator",
      notes: null,
      createdAt: new Date("2026-05-03T12:00:00.000Z"),
      updatedAt: new Date("2026-05-03T12:00:00.000Z"),
    });

    const result = await sendSmsAction({
      ...buildInput(),
      projectId: "project:antarctica",
      saveAsKnowledge: true,
    });

    expect(result.ok).toBe(true);

    const entries = await runtime.context.repositories.projectKnowledge.list({
      projectId: "project:antarctica",
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "canonical_reply",
      sourceKind: "captured_from_send",
      // Phase 3 of PRD #366: SMS captures land approved-for-AI immediately.
      // The "Save for AI" toggle on send IS the approval signal.
      approvedForAi: true,
      questionSummary: "SMS to Maya Lee",
      maskedExample: "Field update confirmed.",
    });
    expect(entries[0]?.metadataJson).toMatchObject({
      channel: "sms",
      bodyPlaintext: "Field update confirmed.",
      createdByUserId: "user:operator",
      twilioMessageSid: "SM456",
    });
  });

  it("does not capture project knowledge for SMS when saveAsKnowledge is false", async () => {
    if (!runtime) {
      throw new Error("Expected runtime.");
    }

    sendSmsViaTwilio.mockResolvedValue({
      messageSid: "SM789",
      segments: 1,
    });
    await runtime.context.repositories.consentRecords.insert({
      id: "consent-5",
      contactId: "contact-1",
      phoneE164: "+14065550123",
      status: "opted_in",
      source: "operator_attestation",
      sourceDetail: null,
      consentedAt: new Date("2026-05-03T12:00:00.000Z"),
      revokedAt: null,
      recordedByUserId: "user:operator",
      notes: null,
      createdAt: new Date("2026-05-03T12:00:00.000Z"),
      updatedAt: new Date("2026-05-03T12:00:00.000Z"),
    });

    const result = await sendSmsAction({
      ...buildInput(),
      projectId: "project:antarctica",
      saveAsKnowledge: false,
    });

    expect(result.ok).toBe(true);
    await expect(
      runtime.context.repositories.projectKnowledge.list({
        projectId: "project:antarctica",
      }),
    ).resolves.toEqual([]);
  });
});
