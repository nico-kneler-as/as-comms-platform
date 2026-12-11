import { describe, expect, it } from "vitest";

import type {
  ExternalEmailDeliveryStatus,
  ExternalEmailSendRecord,
  PostmarkWebhookEvent,
  SuppressionReason,
} from "@as-comms/contracts";
import { postmarkWebhookEventSchema } from "@as-comms/contracts";

import {
  applyExternalSendWebhookEvent,
  classifyPostmarkMessageOrigin,
  externalDeliveryStatusFor,
  toExternalSendWebhookEvent,
} from "../src/index.js";

const SEND_ID = "354af001-ed86-4c98-9203-a924d4a38584";
const MESSAGE_ID = "c4f01198-2b36-4621-b757-fa9196d3792e";

function send(overrides: Partial<ExternalEmailSendRecord> = {}): ExternalEmailSendRecord {
  return {
    id: SEND_ID,
    senderId: "endurance-staging",
    idempotencyKey: "endurance:staging:message_log:1",
    requestHash: "hash",
    projectKey: "twbp",
    projectId: "project-twbp",
    category: "lifecycle",
    messageKey: "training_reminder",
    recipientEmail: "volunteer@example.org",
    salesforceContactId: null,
    contactId: "contact:1",
    contactMatch: "matched",
    status: "sent",
    reason: null,
    providerMessageId: MESSAGE_ID,
    submittedAt: "2026-12-11T16:07:00.000Z",
    deliveryStatus: null,
    deliveryAt: null,
    subject: "Training reminder",
    textBody: "Hello",
    createdAt: "2026-12-11T16:07:00.000Z",
    updatedAt: "2026-12-11T16:07:00.000Z",
    ...overrides,
  };
}

function event(fields: Record<string, unknown>): PostmarkWebhookEvent {
  return postmarkWebhookEventSchema.parse({
    MessageID: MESSAGE_ID,
    Recipient: "volunteer@example.org",
    Metadata: { externalSendId: SEND_ID, externalSender: "endurance-staging" },
    MessageStream: "outbound",
    ServerID: 1,
    ...fields,
  });
}

const delivery = () =>
  event({ RecordType: "Delivery", DeliveredAt: "2026-12-11T16:07:19Z", Details: "ok" });
const hardBounce = () =>
  event({
    RecordType: "Bounce",
    ID: 1,
    Type: "HardBounce",
    Name: "Hard bounce",
    TypeCode: 1,
    Inactive: true,
    BouncedAt: "2026-12-11T16:08:00Z",
    Email: "volunteer@example.org",
  });
const softBounce = () =>
  event({
    RecordType: "Bounce",
    ID: 2,
    Type: "SoftBounce",
    Name: "Soft bounce",
    TypeCode: 4096,
    Inactive: false,
    BouncedAt: "2026-12-11T16:08:00Z",
    Email: "volunteer@example.org",
  });
const complaint = () =>
  event({
    RecordType: "SpamComplaint",
    ID: 3,
    Type: "SpamComplaint",
    Name: "Spam complaint",
    TypeCode: 512,
    Inactive: true,
    BouncedAt: "2026-12-11T16:09:00Z",
    Email: "volunteer@example.org",
  });

function harness(existing: ExternalEmailSendRecord | null = send()) {
  const recorded: { status: ExternalEmailDeliveryStatus; eventAt: Date }[] = [];
  const suppressed: { email: string; reason: SuppressionReason; id: string }[] = [];
  return {
    recorded,
    suppressed,
    ports: {
      sends: {
        findById: (id: string) =>
          Promise.resolve(existing !== null && existing.id === id ? existing : null),
        recordDelivery: (
          _id: string,
          status: ExternalEmailDeliveryStatus,
          eventAt: Date,
        ) => {
          recorded.push({ status, eventAt });
          return Promise.resolve(true);
        },
      },
      suppressionList: {
        upsertFromBounce: (email: string, reason: SuppressionReason, id: string) => {
          suppressed.push({ email, reason, id });
          return Promise.resolve();
        },
      },
      now: () => new Date("2026-12-11T17:00:00.000Z"),
    },
  };
}

describe("external send webhook events", () => {
  it("recognises an external send by its Metadata", () => {
    expect(classifyPostmarkMessageOrigin({ externalSendId: SEND_ID.toUpperCase() })).toEqual({
      kind: "external_send",
      externalSendId: SEND_ID,
    });
    expect(classifyPostmarkMessageOrigin({ externalSendId: "not-a-uuid" })).toEqual({
      kind: "unknown",
    });
  });

  it.each([
    ["Delivery", null, false, "delivered"],
    ["Bounce", "HardBounce", true, "bounced"],
    ["Bounce", "SoftBounce", false, null],
    ["Bounce", "AutoResponder", false, "delivered"],
    ["SpamComplaint", "SpamComplaint", true, "complained"],
    ["Open", null, false, null],
  ] as const)("%s (%s, inactive %s) → %s", (recordType, bounceType, inactive, expected) => {
    expect(externalDeliveryStatusFor({ recordType, bounceType, inactive })).toBe(expected);
  });

  it("records a delivery without suppressing", async () => {
    const h = harness();
    const result = await applyExternalSendWebhookEvent(
      h.ports,
      toExternalSendWebhookEvent(delivery(), SEND_ID),
    );
    expect(result).toMatchObject({ handled: true, deliveryStatus: "delivered", suppressed: null });
    expect(h.recorded).toEqual([
      { status: "delivered", eventAt: new Date("2026-12-11T16:07:19Z") },
    ]);
    expect(h.suppressed).toEqual([]);
  });

  it("suppresses the address on a hard bounce and a complaint", async () => {
    const h = harness();
    await applyExternalSendWebhookEvent(h.ports, toExternalSendWebhookEvent(hardBounce(), SEND_ID));
    await applyExternalSendWebhookEvent(h.ports, toExternalSendWebhookEvent(complaint(), SEND_ID));
    expect(h.suppressed).toEqual([
      { email: "volunteer@example.org", reason: "hard_bounce", id: MESSAGE_ID },
      { email: "volunteer@example.org", reason: "complaint", id: MESSAGE_ID },
    ]);
    expect(h.recorded.map((r) => r.status)).toEqual(["bounced", "complained"]);
  });

  it("leaves a soft bounce alone", async () => {
    const h = harness();
    const result = await applyExternalSendWebhookEvent(
      h.ports,
      toExternalSendWebhookEvent(softBounce(), SEND_ID),
    );
    expect(result).toMatchObject({ handled: true, deliveryStatus: null, suppressed: null });
    expect(h.recorded).toEqual([]);
    expect(h.suppressed).toEqual([]);
  });

  it("reports an unknown send id as not handled and writes nothing", async () => {
    const h = harness(null);
    const result = await applyExternalSendWebhookEvent(
      h.ports,
      toExternalSendWebhookEvent(hardBounce(), SEND_ID),
    );
    expect(result).toEqual({ handled: false });
    expect(h.recorded).toEqual([]);
    expect(h.suppressed).toEqual([]);
  });
});
