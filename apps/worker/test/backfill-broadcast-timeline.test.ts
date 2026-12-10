import { describe, expect, it } from "vitest";

import { createTestStage1Context } from "./helpers.js";
import { backfillBroadcastTimeline } from "../src/ops/backfill-broadcast-timeline.js";

type WorkerContext = Awaited<ReturnType<typeof createTestStage1Context>>;

const CONTACT_ID = "contact:broadcast-recipient";
const silentLogger = { log: () => undefined, error: () => undefined };

async function seedContact(context: WorkerContext): Promise<void> {
  await context.repositories.contacts.upsert({
    id: CONTACT_ID,
    salesforceContactId: null,
    displayName: "Broadcast Recipient",
    primaryEmail: "volunteer@example.org",
    primaryPhone: null,
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
  });
}

async function seedCampaignEvent(
  context: WorkerContext,
  input: {
    readonly id: string;
    readonly eventType: "campaign.email.delivered" | "campaign.email.opened";
    readonly occurredAt: string;
  },
): Promise<void> {
  const sourceEvidenceId = `source-evidence:${input.id}`;
  await context.repositories.sourceEvidence.append({
    id: sourceEvidenceId,
    provider: "postmark",
    providerRecordType: "webhook_event",
    providerRecordId: input.id,
    receivedAt: input.occurredAt,
    occurredAt: input.occurredAt,
    payloadRef: `postmark://webhooks/${input.id}`,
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
      sourceRecordId: input.id,
      messageKind: "campaign",
      campaignRef: {
        providerCampaignId: null,
        providerAudienceId: null,
        providerMessageName: "project",
      },
      threadRef: null,
      direction: "outbound",
      notes: null,
    },
    reviewState: "clear",
  });
}

describe("backfill-broadcast-timeline", () => {
  it("adds only the missing timeline rows, never the Inbox row, and is safe to re-run", async () => {
    const context = await createTestStage1Context();

    try {
      await seedContact(context);
      await seedCampaignEvent(context, {
        id: "event:delivered",
        eventType: "campaign.email.delivered",
        occurredAt: "2026-12-07T18:00:00.000Z",
      });
      await seedCampaignEvent(context, {
        id: "event:opened",
        eventType: "campaign.email.opened",
        occurredAt: "2026-12-07T19:00:00.000Z",
      });

      const dryRun = await backfillBroadcastTimeline({
        db: context.db,
        dryRun: true,
        logger: silentLogger,
      });
      expect(dryRun).toMatchObject({ dryRun: true, missing: 2, written: 0 });
      await expect(
        context.repositories.timelineProjection.listByContactId(CONTACT_ID),
      ).resolves.toHaveLength(0);

      const executed = await backfillBroadcastTimeline({
        db: context.db,
        dryRun: false,
        logger: silentLogger,
      });
      expect(executed).toMatchObject({
        dryRun: false,
        missing: 2,
        written: 2,
        failed: 0,
      });

      const timeline =
        await context.repositories.timelineProjection.listByContactId(
          CONTACT_ID,
        );
      expect(
        timeline.map((row) => [row.eventType, row.summary, row.channel]),
      ).toEqual(
        expect.arrayContaining([
          [
            "campaign.email.delivered",
            "Campaign email delivered",
            "campaign_email",
          ],
          ["campaign.email.opened", "Campaign email opened", "campaign_email"],
        ]),
      );
      await expect(
        context.repositories.inboxProjection.findByContactId(CONTACT_ID),
      ).resolves.toBeNull();

      const rerun = await backfillBroadcastTimeline({
        db: context.db,
        dryRun: false,
        logger: silentLogger,
      });
      expect(rerun).toMatchObject({ missing: 0, written: 0 });
      await expect(
        context.repositories.timelineProjection.listByContactId(CONTACT_ID),
      ).resolves.toHaveLength(2);
    } finally {
      await context.dispose();
    }
  });
});
