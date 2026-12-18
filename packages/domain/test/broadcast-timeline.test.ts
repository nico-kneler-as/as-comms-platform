import { describe, expect, it, vi } from "vitest";

import type {
  CanonicalEventRecord,
  MailchimpCampaignActivityDetailRecord,
  SourceEvidenceRecord,
  TimelineProjectionRow,
} from "@as-comms/contracts";

import type {
  BroadcastTimelineLinkRecord,
  Stage1RepositoryBundle,
} from "../src/repositories.js";
import { createStage1TimelinePresentationService } from "../src/timeline.js";

type PostmarkActivity =
  | "delivered"
  | "opened"
  | "clicked"
  | "bounced"
  | "unsubscribed";

interface Fixture {
  readonly event: CanonicalEventRecord;
  readonly evidence: SourceEvidenceRecord;
  readonly row: TimelineProjectionRow;
  readonly mailchimpDetail?: MailchimpCampaignActivityDetailRecord;
}

const SUMMARY_BY_ACTIVITY: Record<PostmarkActivity, string> = {
  delivered: "Campaign email delivered",
  opened: "Campaign email opened",
  clicked: "Campaign email clicked",
  bounced: "Campaign email bounced",
  unsubscribed: "Campaign email unsubscribed",
};

function postmarkEvent(input: {
  readonly id: string;
  readonly messageId: string;
  readonly activity: PostmarkActivity;
  readonly occurredAt: string;
}): Fixture {
  const sourceEvidenceId = `sev_${input.id}`;

  return {
    event: {
      id: input.id,
      contactId: "contact_1",
      eventType: `campaign.email.${input.activity}`,
      channel: "campaign_email",
      occurredAt: input.occurredAt,
      contentFingerprint: null,
      sourceEvidenceId,
      idempotencyKey: `postmark:${input.messageId}:${input.activity}:${input.occurredAt}`,
      provenance: {
        primaryProvider: "postmark",
        primarySourceEvidenceId: sourceEvidenceId,
        supportingSourceEvidenceIds: [],
        winnerReason: "single_source",
        sourceRecordType: `postmark_webhook_${input.activity}`,
        sourceRecordId: input.messageId,
        messageKind: "campaign",
        campaignRef: {
          providerCampaignId: null,
          providerAudienceId: null,
          providerMessageName: null,
        },
        threadRef: null,
        direction: "outbound",
        notes: null,
      } as CanonicalEventRecord["provenance"],
      reviewState: "clear",
    },
    evidence: {
      id: sourceEvidenceId,
      provider: "postmark",
      providerRecordType: `postmark_webhook_${input.activity}`,
      providerRecordId: input.messageId,
      receivedAt: input.occurredAt,
      occurredAt: input.occurredAt,
      payloadRef: `postmark://${input.id}`,
      idempotencyKey: `sev:${input.id}`,
      checksum: `checksum:${input.id}`,
    },
    row: {
      id: `timeline:${input.id}`,
      contactId: "contact_1",
      canonicalEventId: input.id,
      occurredAt: input.occurredAt,
      sortKey: `${input.occurredAt}::${input.id}`,
      eventType: `campaign.email.${input.activity}`,
      summary: SUMMARY_BY_ACTIVITY[input.activity],
      channel: "campaign_email",
      primaryProvider: "postmark",
      reviewState: "clear",
    },
  };
}

function mailchimpEvent(input: {
  readonly id: string;
  readonly activity: "sent" | "opened";
  readonly occurredAt: string;
}): Fixture {
  const sourceEvidenceId = `sev_${input.id}`;

  return {
    event: {
      id: input.id,
      contactId: "contact_1",
      eventType: `campaign.email.${input.activity}`,
      channel: "email",
      occurredAt: input.occurredAt,
      contentFingerprint: `fp:${input.id}`,
      sourceEvidenceId,
      idempotencyKey: `canonical:${input.id}`,
      provenance: {
        primaryProvider: "mailchimp",
        primarySourceEvidenceId: sourceEvidenceId,
        supportingSourceEvidenceIds: [],
        winnerReason: "single_source",
        sourceRecordType: "campaign_email_activity",
        sourceRecordId: input.id,
        messageKind: "campaign",
        campaignRef: {
          providerMessageName: "Trailhead Update",
          providerCampaignId: "cmp-1",
          providerAudienceId: "aud-1",
        },
        threadRef: null,
        direction: "outbound",
        notes: null,
      } as CanonicalEventRecord["provenance"],
      reviewState: "clear",
    },
    evidence: {
      id: sourceEvidenceId,
      provider: "mailchimp",
      providerRecordType: "campaign_email_activity",
      providerRecordId: input.id,
      receivedAt: input.occurredAt,
      occurredAt: input.occurredAt,
      payloadRef: `mailchimp://${input.id}`,
      idempotencyKey: `sev:${input.id}`,
      checksum: `checksum:${input.id}`,
    },
    row: {
      id: `timeline:${input.id}`,
      contactId: "contact_1",
      canonicalEventId: input.id,
      occurredAt: input.occurredAt,
      sortKey: `${input.occurredAt}::${input.id}`,
      eventType: `campaign.email.${input.activity}`,
      summary: "Trailhead Update",
      channel: "email",
      primaryProvider: "mailchimp",
      reviewState: "clear",
    },
    mailchimpDetail: {
      sourceEvidenceId,
      providerRecordId: input.id,
      activityType: input.activity,
      campaignId: "cmp-1",
      audienceId: "aud-1",
      memberId: "member-1",
      campaignName: "Trailhead Update",
      snippet: "Subject: Trailhead Update\n\nBody:\nBring your field notebook.",
    },
  };
}

function link(
  overrides: Partial<BroadcastTimelineLinkRecord> & {
    readonly providerMessageId: string;
  },
): BroadcastTimelineLinkRecord {
  return {
    campaignRunId: "run_dec",
    runName: "December update (internal name)",
    subjectTemplate: "Your December field notes, {{firstName}}",
    frozenFirstName: "Julie",
    frozenProjectName: "PNW Biodiversity",
    frozenAliasEmail: "pnwbio@example.org",
    ...overrides,
  };
}

/**
 * Only the repositories the timeline presenter reads. The rest of the bundle
 * is never touched by these paths.
 */
function createBundle(input: {
  readonly fixtures: readonly Fixture[];
  readonly links?: readonly BroadcastTimelineLinkRecord[];
}) {
  const events = input.fixtures.map((fixture) => fixture.event);
  const evidenceById = new Map(
    input.fixtures.map((fixture) => [fixture.evidence.id, fixture.evidence]),
  );
  const mailchimpBySourceEvidenceId = new Map(
    input.fixtures.flatMap((fixture) =>
      fixture.mailchimpDetail === undefined
        ? []
        : [[fixture.event.sourceEvidenceId, fixture.mailchimpDetail] as const],
    ),
  );
  const listByProviderMessageIds = vi.fn((ids: readonly string[]) =>
    Promise.resolve(
      (input.links ?? []).filter((candidate) =>
        ids.includes(candidate.providerMessageId),
      ),
    ),
  );
  const empty = () => Promise.resolve([]);

  const bundle = {
    sourceEvidence: {
      listByIds: (ids: readonly string[]) =>
        Promise.resolve(
          ids.flatMap((id) => {
            const evidence = evidenceById.get(id);
            return evidence === undefined ? [] : [evidence];
          }),
        ),
    },
    canonicalEvents: {
      listByContactId: () => Promise.resolve(events),
    },
    timelineProjection: {
      listByContactId: () =>
        Promise.resolve(input.fixtures.map((fixture) => fixture.row)),
    },
    pendingOutbounds: { findForContact: empty },
    smsMessages: { listByContact: empty },
    internalNotes: { findByContactId: empty },
    gmailMessageDetails: { listBySourceEvidenceIds: empty },
    salesforceEventContext: { listBySourceEvidenceIds: empty },
    salesforceCommunicationDetails: { listBySourceEvidenceIds: empty },
    simpleTextingMessageDetails: { listBySourceEvidenceIds: empty },
    mailchimpCampaignActivityDetails: {
      listBySourceEvidenceIds: (ids: readonly string[]) =>
        Promise.resolve(
          ids.flatMap((id) => {
            const detail = mailchimpBySourceEvidenceId.get(id);
            return detail === undefined ? [] : [detail];
          }),
        ),
    },
    projectDimensions: { listByIds: empty },
    expeditionDimensions: { listByIds: empty },
    ...(input.links === undefined
      ? {}
      : { broadcastTimelineLinks: { listByProviderMessageIds } }),
  } as unknown as Stage1RepositoryBundle;

  return { bundle, listByProviderMessageIds };
}

describe("Houston broadcast items in the contact timeline", () => {
  it("shows one item per broadcast run with the subject the contact received", async () => {
    const { bundle } = createBundle({
      fixtures: [
        postmarkEvent({
          id: "evt_delivered",
          messageId: "pm-msg-1",
          activity: "delivered",
          occurredAt: "2026-12-01T16:00:05.000Z",
        }),
        postmarkEvent({
          id: "evt_opened",
          messageId: "pm-msg-1",
          activity: "opened",
          occurredAt: "2026-12-01T18:30:00.000Z",
        }),
        postmarkEvent({
          id: "evt_clicked",
          messageId: "pm-msg-1",
          activity: "clicked",
          occurredAt: "2026-12-02T09:00:00.000Z",
        }),
      ],
      links: [link({ providerMessageId: "pm-msg-1" })],
    });
    const presenter = createStage1TimelinePresentationService(bundle);

    const items = await presenter.listTimelineItemsByContactId("contact_1");

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      family: "campaign_email",
      // The item sits at the send (delivery), not at the later open/click.
      canonicalEventId: "evt_delivered",
      occurredAt: "2026-12-01T16:00:05.000Z",
      activityType: "delivered",
      campaignName: "Your December field notes, Julie",
      campaignId: "run_dec",
      campaignRunId: "run_dec",
    });
  });

  it("carries every Postmark event as a status on the one item", async () => {
    const { bundle } = createBundle({
      fixtures: [
        postmarkEvent({
          id: "evt_delivered",
          messageId: "pm-msg-1",
          activity: "delivered",
          occurredAt: "2026-12-01T16:00:05.000Z",
        }),
        postmarkEvent({
          id: "evt_opened_1",
          messageId: "pm-msg-1",
          activity: "opened",
          occurredAt: "2026-12-01T18:30:00.000Z",
        }),
        postmarkEvent({
          id: "evt_opened_2",
          messageId: "pm-msg-1",
          activity: "opened",
          occurredAt: "2026-12-03T07:00:00.000Z",
        }),
        postmarkEvent({
          id: "evt_clicked",
          messageId: "pm-msg-1",
          activity: "clicked",
          occurredAt: "2026-12-02T09:00:00.000Z",
        }),
      ],
      links: [link({ providerMessageId: "pm-msg-1" })],
    });
    const presenter = createStage1TimelinePresentationService(bundle);

    const page = await presenter.listTimelineItemsPageByContactId("contact_1", {
      limit: 20,
      beforeSortKey: null,
    });

    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({
      activitySummary: {
        deliveredAt: "2026-12-01T16:00:05.000Z",
        openedAt: "2026-12-01T18:30:00.000Z",
        clickedAt: "2026-12-02T09:00:00.000Z",
        bouncedAt: null,
        complainedAt: null,
        unsubscribedAt: null,
      },
    });
  });

  it("collapses repeated unsubscribe events for one run into the same item", async () => {
    const { bundle } = createBundle({
      fixtures: [
        postmarkEvent({
          id: "evt_delivered",
          messageId: "pm-msg-1",
          activity: "delivered",
          occurredAt: "2026-12-01T16:00:05.000Z",
        }),
        ...[0, 5, 10, 15].map((minutes) =>
          postmarkEvent({
            id: `evt_unsub_${minutes.toString()}`,
            messageId: "pm-msg-1",
            activity: "unsubscribed",
            occurredAt: new Date(
              Date.parse("2026-12-04T10:00:00.000Z") + minutes * 60_000,
            ).toISOString(),
          }),
        ),
      ],
      links: [link({ providerMessageId: "pm-msg-1" })],
    });
    const presenter = createStage1TimelinePresentationService(bundle);

    const items = await presenter.listTimelineItemsByContactId("contact_1");

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      canonicalEventId: "evt_delivered",
      activitySummary: { unsubscribedAt: "2026-12-04T10:00:00.000Z" },
    });
  });

  it("shows one unsubscribe when Postmark repeats it for older broadcasts", async () => {
    const { bundle } = createBundle({
      fixtures: [
        postmarkEvent({
          id: "evt_oct_delivered",
          messageId: "pm-msg-oct",
          activity: "delivered",
          occurredAt: "2026-10-22T17:18:00.000Z",
        }),
        postmarkEvent({
          id: "evt_sep_delivered",
          messageId: "pm-msg-sep",
          activity: "delivered",
          occurredAt: "2026-09-24T20:54:00.000Z",
        }),
        postmarkEvent({
          id: "evt_oct_unsub",
          messageId: "pm-msg-oct",
          activity: "unsubscribed",
          occurredAt: "2026-10-25T19:21:36.000Z",
        }),
        postmarkEvent({
          id: "evt_sep_unsub",
          messageId: "pm-msg-sep",
          activity: "unsubscribed",
          occurredAt: "2026-10-26T07:36:00.000Z",
        }),
      ],
      links: [
        link({ providerMessageId: "pm-msg-oct", campaignRunId: "run_oct" }),
        link({ providerMessageId: "pm-msg-sep", campaignRunId: "run_sep" }),
      ],
    });
    const presenter = createStage1TimelinePresentationService(bundle);

    const items = await presenter.listTimelineItemsByContactId("contact_1");

    expect(items).toHaveLength(2);
    const byRun = new Map(
      items.map((item) => [
        item.family === "campaign_email" ? item.campaignRunId : null,
        item.family === "campaign_email" ? item.activitySummary : null,
      ]),
    );
    expect(byRun.get("run_oct")).toMatchObject({
      unsubscribedAt: "2026-10-25T19:21:36.000Z",
    });
    expect(byRun.get("run_sep")).toMatchObject({
      deliveredAt: "2026-09-24T20:54:00.000Z",
      unsubscribedAt: null,
    });
  });

  it("keeps two different broadcasts apart and uses variant B's subject", async () => {
    const { bundle } = createBundle({
      fixtures: [
        postmarkEvent({
          id: "evt_dec",
          messageId: "pm-msg-dec",
          activity: "delivered",
          occurredAt: "2026-12-01T16:00:05.000Z",
        }),
        postmarkEvent({
          id: "evt_nov",
          messageId: "pm-msg-nov",
          activity: "delivered",
          occurredAt: "2026-11-01T16:00:05.000Z",
        }),
      ],
      links: [
        link({ providerMessageId: "pm-msg-dec" }),
        link({
          providerMessageId: "pm-msg-nov",
          campaignRunId: "run_nov",
          subjectTemplate: "Subject B for {{projectName}}",
        }),
      ],
    });
    const presenter = createStage1TimelinePresentationService(bundle);

    const items = await presenter.listTimelineItemsByContactId("contact_1");

    expect(
      items.map(
        (item) => item.family === "campaign_email" && item.campaignName,
      ),
    ).toEqual([
      "Subject B for PNW Biodiversity",
      "Your December field notes, Julie",
    ]);
  });

  it("shows a bounce as the item's status when the email never arrived", async () => {
    const { bundle } = createBundle({
      fixtures: [
        postmarkEvent({
          id: "evt_bounced",
          messageId: "pm-msg-1",
          activity: "bounced",
          occurredAt: "2026-12-01T16:00:09.000Z",
        }),
      ],
      links: [link({ providerMessageId: "pm-msg-1" })],
    });
    const presenter = createStage1TimelinePresentationService(bundle);

    const items = await presenter.listTimelineItemsByContactId("contact_1");

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      activityType: "bounced",
      campaignName: "Your December field notes, Julie",
      activitySummary: { bouncedAt: "2026-12-01T16:00:09.000Z" },
    });
  });

  it("falls back to today's per-event rows when a MessageID links to no run", async () => {
    const { bundle } = createBundle({
      fixtures: [
        postmarkEvent({
          id: "evt_delivered",
          messageId: "pm-unknown",
          activity: "delivered",
          occurredAt: "2026-12-01T16:00:05.000Z",
        }),
      ],
      links: [],
    });
    const presenter = createStage1TimelinePresentationService(bundle);

    const items = await presenter.listTimelineItemsByContactId("contact_1");

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      campaignName: null,
      campaignId: null,
      summary: "Campaign email delivered",
    });
    expect(items[0]).not.toHaveProperty("campaignRunId");
  });

  it("leaves Mailchimp-era campaign items exactly as before", async () => {
    const { bundle, listByProviderMessageIds } = createBundle({
      fixtures: [
        mailchimpEvent({
          id: "evt_mc_sent",
          activity: "sent",
          occurredAt: "2025-04-01T16:00:00.000Z",
        }),
        mailchimpEvent({
          id: "evt_mc_opened",
          activity: "opened",
          occurredAt: "2025-04-02T08:00:00.000Z",
        }),
      ],
      links: [],
    });
    const presenter = createStage1TimelinePresentationService(bundle);

    const items = await presenter.listTimelineItemsByContactId("contact_1");

    expect(items).toHaveLength(1);
    expect(items[0]).toEqual(
      expect.objectContaining({
        canonicalEventId: "evt_mc_sent",
        activityType: "sent",
        campaignName: "Trailhead Update",
        campaignId: "cmp-1",
        snippet:
          "Subject: Trailhead Update\n\nBody:\nBring your field notebook.",
      }),
    );
    expect(items[0]).not.toHaveProperty("campaignRunId");
    expect(items[0]).not.toHaveProperty("activitySummary");
    expect(listByProviderMessageIds).not.toHaveBeenCalled();
  });
});
