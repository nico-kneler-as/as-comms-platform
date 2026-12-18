import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const requireApiSession = vi.hoisted(() => vi.fn());

vi.mock("@/src/server/auth/api", () => ({
  requireApiSession,
}));

vi.mock("next/cache", () => ({
  unstable_cache: (loader: () => unknown) => loader,
  revalidateTag: vi.fn(),
}));

// Keeps selectors.ts from importing next-auth (see inbox-selectors.test.ts).
vi.mock("@/src/server/auth/session", () => ({
  getCurrentUser: vi.fn().mockResolvedValue(null),
}));

import { GET } from "../../app/api/inbox/contact/[contactId]/broadcasts/[runId]/route";
import { getInboxDetail } from "../../app/inbox/_lib/selectors";
import {
  createInboxTestRuntime,
  seedInboxCampaignEmailEvent,
  seedInboxContact,
  seedInboxProjection,
  type InboxTestRuntime,
} from "./inbox-stage1-helpers";

const CONTACT_ID = "contact:julie";

async function seedHoustonRun(runtime: InboxTestRuntime) {
  await runtime.context.repositories.projectDimensions.upsert({
    projectId: "project:pnw",
    projectName: "PNW Biodiversity",
    projectAlias: "PNW Biodiversity",
    connectedToProjectId: null,
    source: "manual",
    isActive: true,
    aiKnowledgeUrl: null,
    aiKnowledgeSyncedAt: null,
    aiKnowledgeSources: [],
    aiOperatingContext: "",
    aiAutoSyncSchedule: "never",
    aiOptimizedSynthesizedAt: null,
    aiOptimizedInputHash: null,
  });
  await runtime.runtime.campaigns.campaignRuns.create({
    id: "run:dec",
    kind: "project",
    launchType: "normal_email",
    projectId: "project:pnw",
    name: "Dec update (internal)",
    fromEmail: "pnwbio@example.org",
    fromName: "Adventure Scientists",
    replyToEmail: "pnwbio@example.org",
    subjectTemplate: "Your December field notes, {{firstName}}",
    bodyHtmlTemplate: "<p>Hi {{firstName}}, thanks for surveying.</p>",
    bodyTextTemplate: "Hi {{firstName}}, thanks for surveying.",
    bodyDesignJson: null,
    preheader: null,
    audienceCriteria: {
      projectId: "project:pnw",
      projectIds: ["project:pnw"],
      statuses: [],
      contactIds: [],
      newsletterSubscriberIds: [],
      expeditionIds: [],
      lastActivityWindow: "all_time",
      hasReplied: "either",
      hasClicked: "either",
    },
    audienceSize: 1,
    createdByUserId: null,
    lastEditedByUserId: null,
  });
  await runtime.runtime.campaigns.audienceSnapshots.bulkInsert("run:dec", [
    {
      id: "snapshot:julie",
      contactId: CONTACT_ID,
      newsletterSubscriberId: null,
      frozenEmail: "julie@example.org",
      frozenFirstName: "Julie",
      frozenProjectName: "PNW Biodiversity",
      frozenProjectId: "project:pnw",
      frozenAliasEmail: "pnwbio@example.org",
      unsubscribeToken: "token-julie",
      deliveryStatus: "delivered",
      providerMessageId: "pm-julie-dec",
    },
  ]);
}

async function seedPostmarkEvent(
  runtime: InboxTestRuntime,
  input: {
    readonly id: string;
    readonly activity: "delivered" | "opened" | "clicked" | "unsubscribed";
    readonly occurredAt: string;
  },
) {
  const { repositories } = runtime.context;
  const sourceEvidenceId = `source:${input.id}`;
  const canonicalEventId = `event:${input.id}`;
  const eventType = `campaign.email.${input.activity}` as const;

  await repositories.sourceEvidence.append({
    id: sourceEvidenceId,
    provider: "postmark",
    providerRecordType: `postmark_webhook_${input.activity}`,
    providerRecordId: "pm-julie-dec",
    receivedAt: input.occurredAt,
    occurredAt: input.occurredAt,
    payloadRef: `postmark://${input.id}`,
    idempotencyKey: `postmark:${input.id}`,
    checksum: `checksum:${input.id}`,
  });
  await repositories.canonicalEvents.upsert({
    id: canonicalEventId,
    contactId: CONTACT_ID,
    eventType,
    channel: "campaign_email",
    occurredAt: input.occurredAt,
    sourceEvidenceId,
    idempotencyKey: `canonical:${input.id}`,
    contentFingerprint: null,
    provenance: {
      primaryProvider: "postmark",
      primarySourceEvidenceId: sourceEvidenceId,
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: `postmark_webhook_${input.activity}`,
      sourceRecordId: "pm-julie-dec",
      messageKind: "campaign",
      campaignRef: {
        providerCampaignId: null,
        providerAudienceId: null,
        providerMessageName: null,
      },
      threadRef: null,
      direction: "outbound",
      notes: null,
    },
    reviewState: "clear",
  });
  await repositories.timelineProjection.upsert({
    id: `timeline:${input.id}`,
    contactId: CONTACT_ID,
    canonicalEventId,
    occurredAt: input.occurredAt,
    sortKey: `${input.occurredAt}::${canonicalEventId}`,
    eventType,
    summary: `Campaign email ${input.activity}`,
    channel: "campaign_email",
    primaryProvider: "postmark",
    reviewState: "clear",
  });
}

describe("Houston broadcasts in the inbox timeline", () => {
  let runtime: InboxTestRuntime | null = null;

  beforeEach(async () => {
    runtime = await createInboxTestRuntime();
    await seedInboxContact(runtime.context, {
      contactId: CONTACT_ID,
      salesforceContactId: "003-julie",
      displayName: "Julie Example",
      primaryEmail: "julie@example.org",
      primaryPhone: null,
    });
    await seedHoustonRun(runtime);
    for (const event of [
      {
        id: "pm-delivered",
        activity: "delivered",
        occurredAt: "2026-12-01T16:00:05.000Z",
      },
      {
        id: "pm-opened",
        activity: "opened",
        occurredAt: "2026-12-01T18:30:00.000Z",
      },
      {
        id: "pm-clicked",
        activity: "clicked",
        occurredAt: "2026-12-02T09:00:00.000Z",
      },
      {
        id: "pm-unsub-1",
        activity: "unsubscribed",
        occurredAt: "2026-12-04T10:00:00.000Z",
      },
      {
        id: "pm-unsub-2",
        activity: "unsubscribed",
        occurredAt: "2026-12-04T10:05:00.000Z",
      },
      {
        id: "pm-unsub-3",
        activity: "unsubscribed",
        occurredAt: "2026-12-04T10:10:00.000Z",
      },
    ] as const) {
      await seedPostmarkEvent(runtime, event);
    }
    await seedInboxProjection(runtime.context, {
      contactId: CONTACT_ID,
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: null,
      lastActivityAt: "2026-12-04T10:15:00.000Z",
      snippet: "",
      lastCanonicalEventId: "event:pm-delivered",
      lastEventType: "campaign.email.delivered",
    });
    // A Mailchimp-era broadcast for the same contact keeps today's shape.
    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "mailchimp-april",
      contactId: CONTACT_ID,
      occurredAt: "2025-04-12T15:00:00.000Z",
      activityType: "sent",
      campaignName: "April Volunteer Update",
      snippet: "Subject: April field update\nBody:\nBring your field notebook.",
    });
  });

  afterEach(async () => {
    await runtime?.dispose();
    runtime = null;
    vi.restoreAllMocks();
  });

  it("shows one broadcast row per run with its subject and statuses", async () => {
    const detail = await getInboxDetail(CONTACT_ID);
    const campaignEntries =
      detail?.timeline.filter(
        (entry) => entry.kind === "outbound-campaign-email",
      ) ?? [];

    expect(campaignEntries).toHaveLength(2);
    const houston = campaignEntries.find(
      (entry) => entry.broadcastEmailUrl !== undefined,
    );
    expect(houston).toMatchObject({
      occurredAt: "2026-12-01T16:00:05.000Z",
      subject: "Your December field notes, Julie",
      body: "",
      broadcastEmailUrl:
        "/api/inbox/contact/contact%3Ajulie/broadcasts/run%3Adec",
    });
    expect(
      houston?.campaignActivity.map((activity) => activity.activityType),
    ).toEqual(["delivered", "opened", "clicked", "unsubscribed"]);

    const mailchimp = campaignEntries.find(
      (entry) => entry.broadcastEmailUrl === undefined,
    );
    expect(mailchimp).toMatchObject({
      subject: "April Volunteer Update",
      body: "Bring your field notebook.",
    });
  });

  it("serves the email this contact was sent, only for a run they were in", async () => {
    requireApiSession.mockResolvedValue({
      ok: true,
      user: { id: "user:operator", role: "operator" },
    });

    const response = await GET(new Request("http://localhost/api"), {
      params: Promise.resolve({
        contactId: encodeURIComponent(CONTACT_ID),
        runId: encodeURIComponent("run:dec"),
      }),
    });
    const body = (await response.json()) as {
      readonly subject: string;
      readonly html: string | null;
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body.subject).toBe("Your December field notes, Julie");
    expect(body.html).toContain("Hi Julie, thanks for surveying.");
    expect(body.html).not.toContain("token-julie");

    const otherContact = await GET(new Request("http://localhost/api"), {
      params: Promise.resolve({
        contactId: "contact%3Asomeone-else",
        runId: encodeURIComponent("run:dec"),
      }),
    });
    expect(otherContact.status).toBe(404);
  });

  it("refuses without a session", async () => {
    requireApiSession.mockResolvedValue({
      ok: false,
      response: Response.json({ ok: false }, { status: 401 }),
    });

    const response = await GET(new Request("http://localhost/api"), {
      params: Promise.resolve({ contactId: "x", runId: "y" }),
    });

    expect(response.status).toBe(401);
  });
});
