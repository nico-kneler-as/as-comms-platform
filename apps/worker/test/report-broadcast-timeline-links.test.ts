import { describe, expect, it } from "vitest";

import { createStage5RepositoryBundle } from "@as-comms/db";

import { createTestStage1Context } from "./helpers.js";
import { reportBroadcastTimelineLinks } from "../src/ops/report-broadcast-timeline-links.js";

type WorkerContext = Awaited<ReturnType<typeof createTestStage1Context>>;

const CONTACT_ID = "contact:recipient";

async function seedContact(context: WorkerContext, id: string) {
  await context.repositories.contacts.upsert({
    id,
    salesforceContactId: null,
    displayName: id,
    primaryEmail: `${id.replace(/\W/gu, "")}@example.org`,
    primaryPhone: null,
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
  });
}

async function seedRun(context: WorkerContext, id: string) {
  const campaigns = createStage5RepositoryBundle(context.db);
  await campaigns.campaignRuns.create({
    id,
    kind: "project",
    launchType: "normal_email",
    projectId: null,
    name: null,
    fromEmail: "project@example.org",
    fromName: "Adventure Scientists",
    replyToEmail: "project@example.org",
    subjectTemplate: "Hello",
    bodyHtmlTemplate: "<p>Hello</p>",
    bodyTextTemplate: "Hello",
    bodyDesignJson: null,
    preheader: null,
    audienceCriteria: {
      projectId: null,
      projectIds: [],
      statuses: [],
      contactIds: [],
      newsletterSubscriberIds: [],
      expeditionIds: [],
      lastActivityWindow: "all_time",
      hasReplied: "either",
      hasClicked: "either",
    },
    audienceSize: 3,
    createdByUserId: null,
    lastEditedByUserId: null,
  });
}

async function seedSnapshots(context: WorkerContext) {
  const campaigns = createStage5RepositoryBundle(context.db);
  const snapshot = (id: string, contactId: string, messageId: string) => ({
    id,
    contactId,
    newsletterSubscriberId: null,
    frozenEmail: `${id}@example.org`,
    frozenFirstName: null,
    frozenProjectName: null,
    frozenProjectId: null,
    frozenAliasEmail: "project@example.org",
    unsubscribeToken: `token-${id}`,
    deliveryStatus: "delivered" as const,
    providerMessageId: messageId,
  });
  await campaigns.audienceSnapshots.bulkInsert("run-1", [
    snapshot("snap-linked", CONTACT_ID, "pm-linked"),
    snapshot("snap-dup-b", "contact:other", "pm-dup"),
  ]);
  // One contact has one snapshot per run, so the duplicate MessageID lives
  // in a second run.
  await campaigns.audienceSnapshots.bulkInsert("run-2", [
    snapshot("snap-dup-a", CONTACT_ID, "pm-dup"),
  ]);
}

async function seedEvent(
  context: WorkerContext,
  input: {
    readonly id: string;
    readonly messageId: string | null;
    readonly eventType: "campaign.email.delivered" | "campaign.email.opened";
    readonly occurredAt: string;
  },
) {
  const sourceEvidenceId = `sev:${input.id}`;
  await context.repositories.sourceEvidence.append({
    id: sourceEvidenceId,
    provider: "postmark",
    providerRecordType: "webhook_event",
    providerRecordId: input.messageId ?? input.id,
    receivedAt: input.occurredAt,
    occurredAt: input.occurredAt,
    payloadRef: `postmark://${input.id}`,
    idempotencyKey: sourceEvidenceId,
    checksum: `checksum:${input.id}`,
  });
  await context.repositories.canonicalEvents.upsert({
    id: input.id,
    contactId: CONTACT_ID,
    eventType: input.eventType,
    channel: "campaign_email",
    occurredAt: input.occurredAt,
    contentFingerprint: null,
    sourceEvidenceId,
    idempotencyKey: input.id,
    provenance: {
      primaryProvider: "postmark",
      primarySourceEvidenceId: sourceEvidenceId,
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: "webhook_event",
      sourceRecordId: input.messageId,
      messageKind: "campaign",
      campaignRef: null,
      threadRef: null,
      direction: "outbound",
      notes: null,
    },
    reviewState: "clear",
  });
}

describe("report-broadcast-timeline-links", () => {
  it("counts linked, ambiguous, unlinked and MessageID-less events without writing", async () => {
    const context = await createTestStage1Context();

    try {
      await seedContact(context, CONTACT_ID);
      await seedContact(context, "contact:other");
      await seedRun(context, "run-1");
      await seedRun(context, "run-2");
      await seedSnapshots(context);
      await seedEvent(context, {
        id: "evt-linked-delivered",
        messageId: "pm-linked",
        eventType: "campaign.email.delivered",
        occurredAt: "2026-12-10T10:00:00.000Z",
      });
      await seedEvent(context, {
        id: "evt-linked-opened",
        messageId: "pm-linked",
        eventType: "campaign.email.opened",
        occurredAt: "2026-12-10T12:00:00.000Z",
      });
      await seedEvent(context, {
        id: "evt-dup",
        messageId: "pm-dup",
        eventType: "campaign.email.delivered",
        occurredAt: "2026-12-10T10:00:00.000Z",
      });
      await seedEvent(context, {
        id: "evt-missing",
        messageId: "pm-missing",
        eventType: "campaign.email.delivered",
        occurredAt: "2026-06-01T10:00:00.000Z",
      });
      await seedEvent(context, {
        id: "evt-no-id",
        messageId: null,
        eventType: "campaign.email.delivered",
        occurredAt: "2026-12-10T10:00:00.000Z",
      });

      const report = await reportBroadcastTimelineLinks({
        db: context.db,
        now: new Date("2026-12-18T00:00:00.000Z"),
      });

      expect(report.allTime).toEqual({
        events: 5,
        linked: 2,
        ambiguous: 1,
        unlinked: 1,
        noMessageId: 1,
        contactMismatch: 1,
        contacts: 1,
        // The ambiguous event resolves to the lowest run id (run-1), so it
        // joins the linked item: 1 item for run-1 + 2 unlinked events.
        itemsAfter: 3,
      });
      expect(report.last90Days.events).toBe(4);
      expect(report.byEventType).toEqual([
        { eventType: "campaign.email.delivered", events: 4, linked: 2 },
        { eventType: "campaign.email.opened", events: 1, linked: 1 },
      ]);
    } finally {
      await context.dispose();
    }
  });
});
