import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  broadcastLinkClicks,
  broadcastOpens,
  campaignRuns,
  createStage5RepositoryBundle,
  newsletterSubscribers,
  postmarkWebhookDeadLetter,
  salesforceSubscriptionOutbox,
} from "@as-comms/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "../../app/api/webhooks/postmark/route";
import {
  createStage1WebTestRuntime,
  type Stage1WebTestRuntime,
} from "../../src/server/stage1-runtime.test-support";

type CampaignsBundle = ReturnType<typeof createStage5RepositoryBundle>;

const FIXTURE_DIR = path.resolve(
  __dirname,
  "../../../../packages/integrations/test/fixtures/postmark",
);
const FIXTURE_MESSAGE_ID = "883953f4-6105-42a2-a16a-77a8eac79483";
const SIGNING_SECRET = "test-webhook-secret";

function loadFixture(name: string): string {
  return readFileSync(path.join(FIXTURE_DIR, name), "utf8").trim();
}

function loadFixturePayload(name: string): unknown {
  return JSON.parse(loadFixture(name)) as unknown;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function buildOpenIdempotencyKey(event: {
  readonly MessageID: string | null;
  readonly ReceivedAt: string;
}): string {
  return sha256(
    JSON.stringify(["postmark-open", event.MessageID, event.ReceivedAt]),
  );
}

function signRequest(
  rawBody: string,
  extraHeaders: Record<string, string> = {},
): Request {
  // Postmark can't HMAC-sign payloads; the endpoint authenticates via a
  // static shared-secret custom header equal to POSTMARK_WEBHOOK_SIGNING_SECRET.
  return new Request("http://localhost/api/webhooks/postmark", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-postmark-signature": SIGNING_SECRET,
      ...extraHeaders,
    },
    body: rawBody,
  });
}

function deliveryFromAudienceSnapshot(): string {
  const delivery = loadFixturePayload("delivery.json") as Record<string, unknown>;
  return JSON.stringify({
    ...delivery,
    Metadata: {
      campaignRunId: "run-project-postmark",
      audienceSnapshotId: "snapshot-postmark",
    },
  });
}

function fromAudienceSnapshot(
  fixture: "delivery.json" | "bounce.json" | "open.json",
  metadata: { readonly campaignRunId: string; readonly audienceSnapshotId: string } = {
    campaignRunId: "run-project-postmark",
    audienceSnapshotId: "snapshot-postmark",
  },
): string {
  const event = loadFixturePayload(fixture) as Record<string, unknown>;
  return JSON.stringify({ ...event, Metadata: metadata });
}

function newsletterWelcomeEvent(
  fixture:
    | "bounce.json"
    | "spam-complaint.json"
    | "delivery.json"
    | "open.json",
  overrides: Record<string, unknown> = {},
): string {
  const event = loadFixturePayload(fixture) as Record<string, unknown>;
  return JSON.stringify({
    ...event,
    ...overrides,
    Metadata: { category: "newsletter_welcome" },
  });
}

function automatedEmailEvent(
  fixture: "bounce.json" | "spam-complaint.json" | "delivery.json",
  metadata: { readonly templateId: string; readonly sendId: string },
  overrides: Record<string, unknown> = {},
): string {
  const event = loadFixturePayload(fixture) as Record<string, unknown>;
  return JSON.stringify({
    ...event,
    ...overrides,
    Metadata: { ...metadata, expeditionMemberId: "a0B000000000001" },
  });
}

async function seedAutomatedSend(runtime: Stage1WebTestRuntime) {
  await runtime.context.repositories.projectDimensions.upsert({
    projectId: "project-automated",
    projectName: "Automated Test Project",
    projectAlias: "automated-test",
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
  await runtime.context.repositories.contacts.upsert({
    id: "contact-automated",
    salesforceContactId: null,
    displayName: "Automated Test Contact",
    primaryEmail: "john@example.com",
    primaryPhone: null,
    createdAt: "2026-05-15T12:00:00.000Z",
    updatedAt: "2026-05-15T12:00:00.000Z",
  });
  const template = await runtime.runtime.automatedEmails.createTemplate({
    projectId: "project-automated",
    name: "You're accepted",
    draftSubject: "Welcome",
    draftDoc: { type: "doc", content: [] },
    createdBy: null,
  });
  const send = await runtime.runtime.automatedEmails.createSendLogRow({
    templateId: template.id,
    projectId: "project-automated",
    expeditionMemberId: "a0B000000000001",
    contactId: "contact-automated",
    payload: {},
  });
  return { templateId: template.id, sendId: send.id };
}

function externalSendEvent(
  fixture: "bounce.json" | "spam-complaint.json" | "delivery.json",
  externalSendId: string,
): string {
  const event = loadFixturePayload(fixture) as Record<string, unknown>;
  return JSON.stringify({
    ...event,
    Metadata: {
      externalSendId,
      externalSender: "endurance-staging",
      messageLogId: "1",
    },
  });
}

// An email Endurance sent through the send API, matched to a contact.
async function seedExternalSend(runtime: Stage1WebTestRuntime) {
  await seedAutomatedSend(runtime);
  const sends = runtime.runtime.externalSends;
  await sends.upsertSender({
    id: "endurance-staging",
    system: "endurance",
    environment: "staging",
    recipientAllowlist: ["john@example.com"],
  });
  const claim = await sends.claim({
    senderId: "endurance-staging",
    idempotencyKey: "endurance:staging:message_log:1",
    requestHash: "hash",
    projectKey: "twbp",
    projectId: "project-automated",
    category: "lifecycle",
    messageKey: "training_reminder",
    recipientEmail: "john@example.com",
    salesforceContactId: null,
    subject: "Training reminder",
    textBody: "Hello",
    at: new Date("2026-05-15T12:00:00.000Z"),
  });
  if (!claim.claimed) throw new Error("Expected a claimed send.");
  await sends.setContact(
    claim.record.id,
    { contactId: "contact-automated", contactMatch: "matched" },
    new Date("2026-05-15T12:00:00.000Z"),
  );
  return claim.record.id;
}

async function listDeadLetters(runtime: Stage1WebTestRuntime) {
  return runtime.context.db.select().from(postmarkWebhookDeadLetter);
}

async function listLinkClicks(runtime: Stage1WebTestRuntime) {
  return runtime.context.db.select().from(broadcastLinkClicks);
}

async function listOpenEvents(runtime: Stage1WebTestRuntime) {
  return runtime.context.db.select().from(broadcastOpens);
}

async function seedRunAndSnapshot(
  runtime: Stage1WebTestRuntime,
  campaigns: CampaignsBundle,
  overrides: {
    projectId?: string;
    runKind?: "newsletter" | "project";
    newsletterSubscriberId?: string;
    audienceListId?: string;
    deliveryStatus?: "pending" | "sent" | "failed";
    providerMessageId?: string | null;
  } = {},
) {
  const projectId = overrides.projectId ?? "project-postmark";
  const runKind = overrides.runKind ?? "project";
  const newsletterSubscriberId = overrides.newsletterSubscriberId ?? null;

  if (newsletterSubscriberId !== null) {
    await runtime.context.db.insert(newsletterSubscribers).values({
      id: newsletterSubscriberId,
      email: "john@example.com",
      status: "subscribed",
      source: "mailchimp_import",
    });
  }

  await runtime.context.repositories.projectDimensions.upsert({
    projectId,
    projectName: "Postmark Test Project",
    projectAlias: "postmark-test",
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

  await runtime.context.repositories.contacts.upsert({
    id: "contact-postmark",
    salesforceContactId: null,
    displayName: "Postmark Test Contact",
    primaryEmail: "john@example.com",
    primaryPhone: null,
    createdAt: "2026-05-15T12:00:00.000Z",
    updatedAt: "2026-05-15T12:00:00.000Z",
  });

  const run = await campaigns.campaignRuns.create({
    id: `run-${runKind}-postmark`,
    kind: runKind,
    launchType: "normal_email",
    projectId: runKind === "project" ? projectId : null,
    name: null,
    fromEmail: "postmark-test@adventurescientists.org",
    fromName: "AS Test",
    replyToEmail: "postmark-test@adventurescientists.org",
    subjectTemplate: "Test",
    bodyHtmlTemplate: "<p>Hello</p>",
    bodyTextTemplate: "Hello",
    preheader: null,
    audienceCriteria: {
      projectId,
      projectIds: [projectId],
      statuses: [],
      contactIds: [],
      newsletterSubscriberIds: [],
      expeditionIds: [],
      lastActivityWindow: "all_time",
      hasReplied: "either",
      hasClicked: "either",
      // The run's audience_list_id is derived from these criteria.
      ...(overrides.audienceListId === undefined
        ? {}
        : {
            initialFilter: "audience_list" as const,
            audienceListId: overrides.audienceListId,
            projectId: null,
            projectIds: [],
          }),
    },
    audienceSize: 1,
    createdByUserId: null,
    lastEditedByUserId: null,
  });

  await campaigns.audienceSnapshots.bulkInsert(run.id, [
    {
      id: "snapshot-postmark",
      contactId: newsletterSubscriberId === null ? "contact-postmark" : null,
      newsletterSubscriberId,
      frozenEmail: "john@example.com",
      frozenFirstName: "John",
      frozenProjectName: "Postmark Test Project",
      frozenProjectId: projectId,
      frozenAliasEmail: "postmark-test@adventurescientists.org",
      unsubscribeToken: "token-postmark",
      deliveryStatus: overrides.deliveryStatus ?? "sent",
      providerMessageId:
        overrides.providerMessageId === undefined
          ? FIXTURE_MESSAGE_ID
          : overrides.providerMessageId,
    },
  ]);

  return { run, snapshotId: "snapshot-postmark" };
}

describe("Postmark webhook route handler", () => {
  let runtime: Stage1WebTestRuntime | null = null;
  let campaigns: CampaignsBundle | null = null;
  const originalEnv = { ...process.env };

  function requireCampaigns(): CampaignsBundle {
    if (campaigns === null) {
      throw new Error("Test campaigns bundle not initialised.");
    }
    return campaigns;
  }

  beforeEach(async () => {
    process.env.POSTMARK_WEBHOOK_SIGNING_SECRET = SIGNING_SECRET;
    process.env.POSTMARK_SERVER_TOKEN = "test-server-token";
    runtime = await createStage1WebTestRuntime();
    campaigns = createStage5RepositoryBundle(runtime.context.db);
  });

  afterEach(async () => {
    campaigns = null;
    if (runtime !== null) {
      await runtime.dispose();
      runtime = null;
    }
    process.env = { ...originalEnv };
  });

  it("rejects an invalid signature with 401", async () => {
    const rawBody = loadFixture("delivery.json");
    const response = await POST(
      new Request("http://localhost/api/webhooks/postmark", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-postmark-signature": "not-the-right-signature",
        },
        body: rawBody,
      }),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      code: "invalid_signature",
      message: "Postmark webhook signature did not match.",
    });
  });

  it("rejects a missing signature with 400", async () => {
    const rawBody = loadFixture("delivery.json");
    const response = await POST(
      new Request("http://localhost/api/webhooks/postmark", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: rawBody,
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      code: "missing_signature",
      message: "Missing Postmark webhook signature.",
    });
  });

  it("rejects malformed JSON with 400 after signature verification", async () => {
    const rawBody = "{not-json";
    const response = await POST(signRequest(rawBody));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      code: "malformed_json",
      message: "Postmark webhook payload must be valid JSON.",
    });
  });

  it("returns 200 for unknown Postmark event types to avoid retries", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const rawBody = JSON.stringify({
      RecordType: "UnknownFutureEvent",
      MessageID: FIXTURE_MESSAGE_ID,
    });
    const response = await POST(signRequest(rawBody));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });

    const deadLetters = await listDeadLetters(runtime);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]).toMatchObject({
      recordType: "UnknownFutureEvent",
      messageId: FIXTURE_MESSAGE_ID,
      failureKind: "unknown_event_type",
      status: "terminal",
      terminalReason: "Postmark RecordType not handled by current code",
    });
  });

  it("records schema validation failures as terminal dead-letter rows and returns 200", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const rawBody = JSON.stringify({
      RecordType: "Delivery",
      MessageID: FIXTURE_MESSAGE_ID,
    });

    const response = await POST(signRequest(rawBody));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });

    const deadLetters = await listDeadLetters(runtime);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]).toMatchObject({
      recordType: null,
      messageId: null,
      failureKind: "schema_error",
      status: "terminal",
      terminalReason: "Malformed Postmark payload after signature verification",
    });
  });

  it("processes a Delivery event into audience_snapshots + canonical event", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);

    const rawBody = loadFixture("delivery.json");
    const response = await POST(signRequest(rawBody));
    expect(response.status).toBe(200);

    const snapshots = await campaigns.audienceSnapshots.listForRun(
      "run-project-postmark",
    );
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.deliveryStatus).toBe("delivered");
    expect(snapshots[0]?.deliveredAt).not.toBeNull();

    // The send shows in the contact's history, but never moves their Inbox row.
    const timeline =
      await runtime.context.repositories.timelineProjection.listByContactId(
        "contact-postmark",
      );
    expect(timeline).toHaveLength(1);
    expect(timeline[0]).toMatchObject({
      eventType: "campaign.email.delivered",
      channel: "campaign_email",
      summary: "Campaign email delivered",
      primaryProvider: "postmark",
    });
    await expect(
      runtime.context.repositories.inboxProjection.findByContactId(
        "contact-postmark",
      ),
    ).resolves.toBeNull();
  });

  it("processes a Bounce event into suppression_list + audience_snapshots", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);

    const rawBody = loadFixture("bounce.json");
    const response = await POST(signRequest(rawBody));
    expect(response.status).toBe(200);

    const snapshots = await campaigns.audienceSnapshots.listForRun(
      "run-project-postmark",
    );
    expect(snapshots[0]?.deliveryStatus).toBe("bounced");

    const suppressed = await campaigns.suppressionList.isSuppressed(
      "john@example.com",
      new Date("2099-01-01T00:00:00Z"),
    );
    expect(suppressed).toBe(true);
  });

  it("marks a Gmail rate-limit SpamNotification bounced without suppressing the address", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);

    const bounce = loadFixturePayload("bounce.json") as Record<string, unknown>;
    const response = await POST(
      signRequest(
        JSON.stringify({
          ...bounce,
          Type: "SpamNotification",
          TypeCode: 512,
          Inactive: false,
          CanActivate: false,
        }),
      ),
    );
    expect(response.status).toBe(200);

    const snapshots = await campaigns.audienceSnapshots.listForRun(
      "run-project-postmark",
    );
    expect(snapshots[0]?.deliveryStatus).toBe("bounced");
    expect(
      await campaigns.suppressionList.isSuppressed(
        "john@example.com",
        new Date("2099-01-01T00:00:00Z"),
      ),
    ).toBe(false);
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  it("ignores an out-of-office AutoResponder bounce because the message was delivered", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);

    const bounce = loadFixturePayload("bounce.json") as Record<string, unknown>;
    const response = await POST(
      signRequest(
        JSON.stringify({
          ...bounce,
          Type: "AutoResponder",
          TypeCode: 64,
          Inactive: false,
          CanActivate: false,
        }),
      ),
    );
    expect(response.status).toBe(200);

    const snapshots = await campaigns.audienceSnapshots.listForRun(
      "run-project-postmark",
    );
    expect(snapshots[0]?.deliveryStatus).toBe("sent");
    expect(
      await campaigns.suppressionList.isSuppressed(
        "john@example.com",
        new Date("2099-01-01T00:00:00Z"),
      ),
    ).toBe(false);
  });

  it("processes a SpamComplaint event into suppression_list + identity review queue", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);

    const rawBody = loadFixture("spam-complaint.json");
    const response = await POST(signRequest(rawBody));
    expect(response.status).toBe(200);

    const suppressed = await campaigns.suppressionList.isSuppressed(
      "john@example.com",
      new Date("2099-01-01T00:00:00Z"),
    );
    expect(suppressed).toBe(true);

    const openForContact =
      await runtime.context.repositories.identityResolutionQueue.listOpenByContactId(
        "contact-postmark",
      );
    expect(
      openForContact.some(
        (row) =>
          row.anchoredContactId === "contact-postmark" &&
          row.id.startsWith("postmark-spam-complaint:"),
      ),
    ).toBe(true);
  });

  it("suppresses an inactive welcome-email hard bounce without a snapshot dead letter", async () => {
    if (runtime === null) throw new Error("Runtime not initialized.");

    const response = await POST(
      signRequest(newsletterWelcomeEvent("bounce.json")),
    );

    expect(response.status).toBe(200);
    await expect(
      requireCampaigns().suppressionList.isSuppressed(
        "john@example.com",
        new Date("2099-01-01T00:00:00Z"),
      ),
    ).resolves.toBe(true);
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  it("does not suppress a soft welcome-email bounce or dead-letter it", async () => {
    if (runtime === null) throw new Error("Runtime not initialized.");

    const response = await POST(
      signRequest(newsletterWelcomeEvent("bounce.json", { Inactive: false })),
    );

    expect(response.status).toBe(200);
    await expect(
      requireCampaigns().suppressionList.isSuppressed(
        "john@example.com",
        new Date("2099-01-01T00:00:00Z"),
      ),
    ).resolves.toBe(false);
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  it("suppresses a welcome-email spam complaint without a snapshot dead letter", async () => {
    if (runtime === null) throw new Error("Runtime not initialized.");

    const response = await POST(
      signRequest(newsletterWelcomeEvent("spam-complaint.json")),
    );

    expect(response.status).toBe(200);
    await expect(
      requireCampaigns().suppressionList.isSuppressed(
        "john@example.com",
        new Date("2099-01-01T00:00:00Z"),
      ),
    ).resolves.toBe(true);
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  it("processes welcome-email delivery and open events without snapshot dead letters", async () => {
    if (runtime === null) throw new Error("Runtime not initialized.");

    const delivery = await POST(
      signRequest(newsletterWelcomeEvent("delivery.json")),
    );
    const open = await POST(signRequest(newsletterWelcomeEvent("open.json")));

    expect(delivery.status).toBe(200);
    expect(open.status).toBe(200);
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  it("suppresses an automated-email hard bounce without a snapshot dead letter", async () => {
    if (runtime === null) throw new Error("Runtime not initialized.");
    const metadata = await seedAutomatedSend(runtime);

    const response = await POST(
      signRequest(automatedEmailEvent("bounce.json", metadata)),
    );

    expect(response.status).toBe(200);
    await expect(
      requireCampaigns().suppressionList.findActive(
        "john@example.com",
        new Date("2099-01-01T00:00:00Z"),
      ),
    ).resolves.toMatchObject({ reason: "hard_bounce" });
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  it("does not suppress a soft automated-email bounce or dead-letter it", async () => {
    if (runtime === null) throw new Error("Runtime not initialized.");
    const metadata = await seedAutomatedSend(runtime);

    const response = await POST(
      signRequest(
        automatedEmailEvent("bounce.json", metadata, { Inactive: false }),
      ),
    );

    expect(response.status).toBe(200);
    await expect(
      requireCampaigns().suppressionList.isSuppressed(
        "john@example.com",
        new Date("2099-01-01T00:00:00Z"),
      ),
    ).resolves.toBe(false);
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  it("suppresses an automated-email spam complaint and opens a review for the contact", async () => {
    if (runtime === null) throw new Error("Runtime not initialized.");
    const metadata = await seedAutomatedSend(runtime);

    const response = await POST(
      signRequest(automatedEmailEvent("spam-complaint.json", metadata)),
    );

    expect(response.status).toBe(200);
    await expect(
      requireCampaigns().suppressionList.findActive(
        "john@example.com",
        new Date("2099-01-01T00:00:00Z"),
      ),
    ).resolves.toMatchObject({ reason: "complaint" });
    const reviews =
      await runtime.context.repositories.identityResolutionQueue.listOpenByContactId(
        "contact-automated",
      );
    expect(
      reviews.some(
        (row) =>
          row.id.startsWith("postmark-spam-complaint:") &&
          row.explanation.includes("automated email"),
      ),
    ).toBe(true);
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  it("processes an automated-email delivery without a snapshot dead letter", async () => {
    if (runtime === null) throw new Error("Runtime not initialized.");
    const metadata = await seedAutomatedSend(runtime);

    const response = await POST(
      signRequest(automatedEmailEvent("delivery.json", metadata)),
    );

    expect(response.status).toBe(200);
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  it("still dead-letters an event whose automated send id matches no send", async () => {
    if (runtime === null) throw new Error("Runtime not initialized.");
    const { templateId } = await seedAutomatedSend(runtime);

    const response = await POST(
      signRequest(
        automatedEmailEvent("bounce.json", {
          templateId,
          sendId: "6f1c2f4e-8a0b-4c7d-9e2f-1a2b3c4d5e6f",
        }),
      ),
    );

    expect(response.status).toBe(200);
    expect(await listDeadLetters(runtime)).toHaveLength(1);
  });

  describe("emails another system sent through the send API", () => {
    it("records a delivery on the send without a dead letter", async () => {
      if (runtime === null) throw new Error("Runtime not initialized.");
      const sendId = await seedExternalSend(runtime);

      const response = await POST(
        signRequest(externalSendEvent("delivery.json", sendId)),
      );

      expect(response.status).toBe(200);
      await expect(
        runtime.runtime.externalSends.findById(sendId),
      ).resolves.toMatchObject({ deliveryStatus: "delivered" });
      expect(await listDeadLetters(runtime)).toHaveLength(0);
    });

    it("marks a hard bounce bounced and suppresses the address", async () => {
      if (runtime === null) throw new Error("Runtime not initialized.");
      const sendId = await seedExternalSend(runtime);

      const response = await POST(
        signRequest(externalSendEvent("bounce.json", sendId)),
      );

      expect(response.status).toBe(200);
      await expect(
        runtime.runtime.externalSends.findById(sendId),
      ).resolves.toMatchObject({ deliveryStatus: "bounced" });
      await expect(
        requireCampaigns().suppressionList.findActive(
          "john@example.com",
          new Date("2099-01-01T00:00:00Z"),
        ),
      ).resolves.toMatchObject({ reason: "hard_bounce" });
      expect(await listDeadLetters(runtime)).toHaveLength(0);
    });

    it("suppresses a spam complaint and opens a review for the contact", async () => {
      if (runtime === null) throw new Error("Runtime not initialized.");
      const sendId = await seedExternalSend(runtime);

      const response = await POST(
        signRequest(externalSendEvent("spam-complaint.json", sendId)),
      );

      expect(response.status).toBe(200);
      await expect(
        runtime.runtime.externalSends.findById(sendId),
      ).resolves.toMatchObject({ deliveryStatus: "complained" });
      await expect(
        requireCampaigns().suppressionList.findActive(
          "john@example.com",
          new Date("2099-01-01T00:00:00Z"),
        ),
      ).resolves.toMatchObject({ reason: "complaint" });
      const reviews =
        await runtime.context.repositories.identityResolutionQueue.listOpenByContactId(
          "contact-automated",
        );
      expect(
        reviews.some((row) => row.explanation.includes("Endurance")),
      ).toBe(true);
      expect(await listDeadLetters(runtime)).toHaveLength(0);
    });

    it("still dead-letters an event whose send id matches no send", async () => {
      if (runtime === null) throw new Error("Runtime not initialized.");
      await seedExternalSend(runtime);

      const response = await POST(
        signRequest(
          externalSendEvent("bounce.json", "6f1c2f4e-8a0b-4c7d-9e2f-1a2b3c4d5e6f"),
        ),
      );

      expect(response.status).toBe(200);
      expect(await listDeadLetters(runtime)).toHaveLength(1);
      await expect(
        requireCampaigns().suppressionList.isSuppressed(
          "john@example.com",
          new Date("2099-01-01T00:00:00Z"),
        ),
      ).resolves.toBe(false);
    });
  });

  it("records scanner clicks as bot activity via machine user-agent detection", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);

    const clickEvent = loadFixturePayload("click.json") as {
      RecordType: "Click";
      UserAgent: string | null;
    };
    clickEvent.UserAgent =
      "Mozilla/5.0 (compatible; GoogleImageProxy/1.0; +https://google.com)";

    const rawBody = JSON.stringify(clickEvent);
    const response = await POST(signRequest(rawBody));
    expect(response.status).toBe(200);

    const linkClicks = await listLinkClicks(runtime);
    expect(linkClicks).toHaveLength(1);
    expect(linkClicks[0]).toMatchObject({
      isBot: true,
      botReason: "machine_user_agent",
    });
  });

  it("records the open event row and still updates the snapshot with activity='open'", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);

    const originalUpdateDeliveryEvent =
      runtime.runtime.campaigns.audienceSnapshots.updateDeliveryEvent.bind(
        runtime.runtime.campaigns.audienceSnapshots,
      );
    const updateDeliveryEventSpy = vi.fn(
      (...args: Parameters<typeof originalUpdateDeliveryEvent>) =>
        originalUpdateDeliveryEvent(...args),
    );
    runtime.runtime.campaigns.audienceSnapshots.updateDeliveryEvent =
      updateDeliveryEventSpy;

    const rawBody = loadFixture("open.json");
    const response = await POST(signRequest(rawBody));

    runtime.runtime.campaigns.audienceSnapshots.updateDeliveryEvent =
      originalUpdateDeliveryEvent;

    expect(response.status).toBe(200);

    const snapshots = await campaigns.audienceSnapshots.listForRun(
      "run-project-postmark",
    );
    expect(snapshots[0]?.openedAt).not.toBeNull();

    const openEvents = await listOpenEvents(runtime);
    expect(openEvents).toHaveLength(1);
    expect(openEvents[0]).toMatchObject({
      campaignRunId: "run-project-postmark",
      audienceSnapshotId: "snapshot-postmark",
      contactId: "contact-postmark",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_7_5)",
      platform: "WebMail",
      isBot: false,
      botReason: null,
    });
    expect(openEvents[0]?.openedAt.toISOString()).toBe(
      "2019-11-05T16:33:54.907Z",
    );
    expect(updateDeliveryEventSpy).toHaveBeenCalledWith(
      "snapshot-postmark",
      expect.objectContaining({
        activity: "open",
      }),
    );
  });

  it("records human clicks as non-bot activity when delivery is well before the click and stays idempotent on replay", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);
    await campaigns.audienceSnapshots.update("snapshot-postmark", {
      deliveredAt: "2017-10-25T15:00:00.000Z",
    });

    const rawBody = loadFixture("click.json");
    const firstResponse = await POST(signRequest(rawBody));
    const secondResponse = await POST(signRequest(rawBody));
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    const snapshots = await campaigns.audienceSnapshots.listForRun(
      "run-project-postmark",
    );
    expect(snapshots[0]?.clickedAt).not.toBeNull();

    const linkClicks = await listLinkClicks(runtime);
    expect(linkClicks).toHaveLength(1);
    expect(linkClicks[0]).toMatchObject({
      campaignRunId: "run-project-postmark",
      audienceSnapshotId: "snapshot-postmark",
      contactId: "contact-postmark",
      originalLink: "https://example.com",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_7_5)",
      platform: "Desktop",
      client: {
        Name: "Chrome 35.0.1916.153",
        Company: "Google",
        Family: "Chrome",
      },
      os: {
        Name: "OS X 10.7 Lion",
        Company: "Apple Computer, Inc.",
        Family: "OS X 10",
      },
      geo: {
        CountryISOCode: "RS",
        Country: "Serbia",
        RegionISOCode: "VO",
        Region: "Autonomna Pokrajina Vojvodina",
        City: "Novi Sad",
        Zip: "21000",
        Coords: "45.2517,19.8369",
        IP: "8.8.8.8",
      },
      isBot: false,
      botReason: null,
    });
    expect(linkClicks[0]?.clickedAt.toISOString()).toBe(
      "2017-10-25T15:21:11.906Z",
    );
  });

  it("records clicks within two seconds of delivery as fast_activity bot detections", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);
    await campaigns.audienceSnapshots.update("snapshot-postmark", {
      deliveredAt: "2017-10-25T15:21:10.500Z",
    });

    const rawBody = loadFixture("click.json");
    const response = await POST(signRequest(rawBody));
    expect(response.status).toBe(200);

    const linkClicks = await listLinkClicks(runtime);
    expect(linkClicks).toHaveLength(1);
    expect(linkClicks[0]).toMatchObject({
      isBot: true,
      botReason: "fast_activity",
    });
  });

  it("uses a stable open idempotency key derived from MessageID + ReceivedAt", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);

    const openEvent = loadFixturePayload("open.json") as {
      RecordType: "Open";
      MessageID: string | null;
      ReceivedAt: string;
    };
    const rawBody = JSON.stringify(openEvent);

    const firstResponse = await POST(signRequest(rawBody));
    const secondResponse = await POST(signRequest(rawBody));
    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    const openEvents = await listOpenEvents(runtime);
    expect(openEvents).toHaveLength(1);
    expect(openEvents[0]?.idempotencyKey).toBe(
      buildOpenIdempotencyKey(openEvent),
    );
  });

  it("records a recipient-initiated unsubscribe as contact_consent on the project scope", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns, { runKind: "project" });

    const rawBody = loadFixture("subscription-change.json");
    const response = await POST(signRequest(rawBody));
    expect(response.status).toBe(200);

    const consentRows =
      await campaigns.contactConsent.listForContact("contact-postmark");
    expect(consentRows).toHaveLength(1);
    expect(consentRows[0]?.scopeType).toBe("project");
    expect(consentRows[0]?.scopeId).toBe("project-postmark");
    expect(consentRows[0]?.source).toBe("provider_event");
    const outboxRows = await runtime.context.db
      .select()
      .from(salesforceSubscriptionOutbox);
    expect(outboxRows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        email: "john@example.com",
        contactId: "contact-postmark",
        eventKind: "project_opt_out",
      }),
    ]));
  });

  it("records only the first unsubscribe when Postmark repeats it for an older broadcast", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    const { run } = await seedRunAndSnapshot(runtime, campaigns, {
      runKind: "project",
    });

    // A newer broadcast already got the person's unsubscribe 5 minutes
    // before Postmark's repeat for this older one.
    const [runRow] = await runtime.context.db
      .select()
      .from(campaignRuns)
      .where(eq(campaignRuns.id, run.id));
    if (runRow === undefined) throw new Error("Expected the seeded run.");
    await runtime.context.db
      .insert(campaignRuns)
      .values({ ...runRow, id: "run-newer" });
    await campaigns.audienceSnapshots.bulkInsert("run-newer", [
      {
        id: "snapshot-newer",
        contactId: "contact-postmark",
        newsletterSubscriberId: null,
        frozenEmail: "JOHN@example.com",
        frozenFirstName: "John",
        frozenProjectName: "Postmark Test Project",
        frozenProjectId: "project-postmark",
        frozenAliasEmail: "postmark-test@adventurescientists.org",
        unsubscribeToken: "token-newer",
        deliveryStatus: "sent",
        providerMessageId: "newer-message-id",
      },
    ]);
    await campaigns.audienceSnapshots.updateDeliveryEvent("snapshot-newer", {
      status: "unsubscribed",
      at: new Date("2020-02-01T10:48:34.000Z"),
    });

    const response = await POST(
      signRequest(loadFixture("subscription-change.json")),
    );
    expect(response.status).toBe(200);

    const snapshots = await campaigns.audienceSnapshots.listForRun(run.id);
    const older = snapshots.find((row) => row.id === "snapshot-postmark");
    expect(older?.deliveryStatus).toBe("sent");
    expect(older?.unsubscribedAt).toBeNull();

    // No second "Unsubscribed" on the timeline, but the opt-out still holds.
    const timeline =
      await runtime.context.repositories.timelineProjection.listByContactId(
        "contact-postmark",
      );
    expect(timeline).toHaveLength(0);
    const consentRows =
      await campaigns.contactConsent.listForContact("contact-postmark");
    expect(consentRows).toHaveLength(1);
  });

  it("records a newsletter-kind unsubscribe with scope='newsletter'", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns, { runKind: "newsletter" });

    const rawBody = loadFixture("subscription-change.json");
    const response = await POST(signRequest(rawBody));
    expect(response.status).toBe(200);

    const consentRows =
      await campaigns.contactConsent.listForContact("contact-postmark");
    expect(consentRows).toHaveLength(1);
    expect(consentRows[0]?.scopeType).toBe("newsletter");
    expect(consentRows[0]?.scopeId).toBeNull();
  });

  it("records a one-click unsubscribe from a list send as leaving that list only", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns, {
      runKind: "newsletter",
      audienceListId: "insiders",
    });

    const response = await POST(
      signRequest(loadFixture("subscription-change.json")),
    );
    expect(response.status).toBe(200);

    await expect(
      campaigns.emailOptOuts.listEmails(
        { type: "list", listId: "insiders" },
        new Date("2030-01-01T00:00:00.000Z"),
      ),
    ).resolves.toEqual(new Set(["john@example.com"]));
    expect(
      await campaigns.contactConsent.listForContact("contact-postmark"),
    ).toHaveLength(0);
    expect(
      await campaigns.newsletterSuppressions.findByEmail("john@example.com"),
    ).toBeNull();
    await expect(
      campaigns.suppressionList.isSuppressed(
        "john@example.com",
        new Date("2030-01-01T00:00:00.000Z"),
      ),
    ).resolves.toBe(false);
  });

  it("opts a newsletter subscriber out on a Postmark one-click unsubscribe", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns, {
      runKind: "newsletter",
      newsletterSubscriberId: "11111111-1111-1111-1111-111111111111",
    });

    const response = await POST(
      signRequest(loadFixture("subscription-change.json")),
    );
    expect(response.status).toBe(200);

    expect(
      await campaigns.newsletterSuppressions.findByEmail("john@example.com"),
    ).toMatchObject({ reason: "platform_optout", source: "provider_event" });
  });

  it("asks Postmark to retry a real-send event that arrives before its snapshot is linked", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();

    const early = await POST(
      signRequest(deliveryFromAudienceSnapshot(), {
        "x-pm-retries-remaining": "6",
      }),
    );
    expect(early.status).toBe(503);
    expect(await listDeadLetters(runtime)).toHaveLength(0);

    await seedRunAndSnapshot(runtime, campaigns);
    const retried = await POST(
      signRequest(deliveryFromAudienceSnapshot(), {
        "x-pm-retries-remaining": "5",
      }),
    );
    expect(retried.status).toBe(200);

    const snapshots = await campaigns.audienceSnapshots.listForRun(
      "run-project-postmark",
    );
    expect(snapshots[0]?.deliveryStatus).toBe("delivered");
    expect(await listDeadLetters(runtime)).toHaveLength(0);
  });

  describe("recipients marked failed because the batch outcome was unknown", () => {
    async function listReconciledAudit(runId: string) {
      if (runtime === null) {
        throw new Error("Runtime not initialized.");
      }
      return (
        await runtime.context.repositories.auditEvidence.listByEntity({
          entityType: "campaign_run",
          entityId: runId,
        })
      ).filter((entry) => entry.action === "campaign_run.recipient_reconciled");
    }

    it("adopts the snapshot on a Delivery and marks it delivered", async () => {
      if (runtime === null) {
        throw new Error("Runtime not initialized.");
      }
      const campaigns = requireCampaigns();
      await seedRunAndSnapshot(runtime, campaigns, {
        deliveryStatus: "failed",
        providerMessageId: null,
      });

      const response = await POST(
        signRequest(fromAudienceSnapshot("delivery.json"), {
          "x-pm-retries-remaining": "6",
        }),
      );
      expect(response.status).toBe(200);

      const [snapshot] = await campaigns.audienceSnapshots.listForRun(
        "run-project-postmark",
      );
      expect(snapshot).toMatchObject({
        providerMessageId: FIXTURE_MESSAGE_ID,
        deliveryStatus: "delivered",
      });
      expect(snapshot?.sentAt).not.toBeNull();
      expect(snapshot?.deliveredAt).not.toBeNull();
      expect(await listDeadLetters(runtime)).toHaveLength(0);

      const audit = await listReconciledAudit("run-project-postmark");
      expect(audit).toHaveLength(1);
      expect(audit[0]?.metadataJson).toMatchObject({
        audienceSnapshotId: "snapshot-postmark",
        providerMessageId: FIXTURE_MESSAGE_ID,
        recordType: "Delivery",
      });

      // A replay finds the now-linked row by MessageID; no second adoption.
      const replay = await POST(
        signRequest(fromAudienceSnapshot("delivery.json")),
      );
      expect(replay.status).toBe(200);
      expect(await listReconciledAudit("run-project-postmark")).toHaveLength(1);
    });

    it("adopts the snapshot on a Bounce, marks it bounced and suppresses the address", async () => {
      if (runtime === null) {
        throw new Error("Runtime not initialized.");
      }
      const campaigns = requireCampaigns();
      await seedRunAndSnapshot(runtime, campaigns, {
        deliveryStatus: "failed",
        providerMessageId: null,
      });

      const response = await POST(
        signRequest(fromAudienceSnapshot("bounce.json"), {
          "x-pm-retries-remaining": "6",
        }),
      );
      expect(response.status).toBe(200);

      const [snapshot] = await campaigns.audienceSnapshots.listForRun(
        "run-project-postmark",
      );
      expect(snapshot).toMatchObject({
        providerMessageId: FIXTURE_MESSAGE_ID,
        deliveryStatus: "bounced",
      });
      expect(snapshot?.sentAt).not.toBeNull();
      expect(snapshot?.bouncedAt).not.toBeNull();
      await expect(
        campaigns.suppressionList.isSuppressed(
          "john@example.com",
          new Date("2099-01-01T00:00:00Z"),
        ),
      ).resolves.toBe(true);
      expect(await listReconciledAudit("run-project-postmark")).toHaveLength(1);
    });

    it("refuses a snapshot whose run id does not match the event", async () => {
      if (runtime === null) {
        throw new Error("Runtime not initialized.");
      }
      const campaigns = requireCampaigns();
      await seedRunAndSnapshot(runtime, campaigns, {
        deliveryStatus: "failed",
        providerMessageId: null,
      });
      const warnSpy = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);

      const response = await POST(
        signRequest(
          fromAudienceSnapshot("delivery.json", {
            campaignRunId: "run-someone-else",
            audienceSnapshotId: "snapshot-postmark",
          }),
          { "x-pm-retries-remaining": "0" },
        ),
      );
      expect(response.status).toBe(200);

      const [snapshot] = await campaigns.audienceSnapshots.listForRun(
        "run-project-postmark",
      );
      expect(snapshot).toMatchObject({
        providerMessageId: null,
        deliveryStatus: "failed",
      });
      expect(await listReconciledAudit("run-project-postmark")).toHaveLength(0);
      expect(await listDeadLetters(runtime)).toHaveLength(1);
      warnSpy.mockRestore();
    });

    it("refuses a snapshot that is not failed", async () => {
      if (runtime === null) {
        throw new Error("Runtime not initialized.");
      }
      const campaigns = requireCampaigns();
      await seedRunAndSnapshot(runtime, campaigns, {
        deliveryStatus: "sent",
        providerMessageId: null,
      });
      const warnSpy = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);

      const response = await POST(
        signRequest(fromAudienceSnapshot("delivery.json"), {
          "x-pm-retries-remaining": "0",
        }),
      );
      expect(response.status).toBe(200);

      const [snapshot] = await campaigns.audienceSnapshots.listForRun(
        "run-project-postmark",
      );
      expect(snapshot).toMatchObject({
        providerMessageId: null,
        deliveryStatus: "sent",
      });
      expect(await listReconciledAudit("run-project-postmark")).toHaveLength(0);
      warnSpy.mockRestore();
    });

    it("never re-points a failed snapshot that already has a different MessageID", async () => {
      if (runtime === null) {
        throw new Error("Runtime not initialized.");
      }
      const campaigns = requireCampaigns();
      await seedRunAndSnapshot(runtime, campaigns, {
        deliveryStatus: "failed",
        providerMessageId: "pm-rejected-by-postmark",
      });
      const warnSpy = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);

      const response = await POST(
        signRequest(fromAudienceSnapshot("delivery.json"), {
          "x-pm-retries-remaining": "0",
        }),
      );
      expect(response.status).toBe(200);

      const [snapshot] = await campaigns.audienceSnapshots.listForRun(
        "run-project-postmark",
      );
      expect(snapshot).toMatchObject({
        providerMessageId: "pm-rejected-by-postmark",
        deliveryStatus: "failed",
      });
      expect(await listReconciledAudit("run-project-postmark")).toHaveLength(0);
      expect(await listDeadLetters(runtime)).toHaveLength(1);
      warnSpy.mockRestore();
    });

    it("still asks Postmark to retry when the snapshot is pending", async () => {
      if (runtime === null) {
        throw new Error("Runtime not initialized.");
      }
      const campaigns = requireCampaigns();
      await seedRunAndSnapshot(runtime, campaigns, {
        deliveryStatus: "pending",
        providerMessageId: null,
      });

      const early = await POST(
        signRequest(fromAudienceSnapshot("delivery.json"), {
          "x-pm-retries-remaining": "6",
        }),
      );
      expect(early.status).toBe(503);

      const [snapshot] = await campaigns.audienceSnapshots.listForRun(
        "run-project-postmark",
      );
      expect(snapshot).toMatchObject({
        providerMessageId: null,
        deliveryStatus: "pending",
      });
      expect(await listReconciledAudit("run-project-postmark")).toHaveLength(0);
      expect(await listDeadLetters(runtime)).toHaveLength(0);
    });
  });

  it("dead-letters a real-send event once Postmark has no retries left", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    const response = await POST(
      signRequest(deliveryFromAudienceSnapshot(), {
        "x-pm-retries-remaining": "0",
      }),
    );
    expect(response.status).toBe(200);

    const deadLetters = await listDeadLetters(runtime);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]).toMatchObject({
      failureKind: "snapshot_not_found",
      status: "pending",
    });
    warnSpy.mockRestore();
  });

  it("returns 200 (no-op) and records a pending dead-letter when the MessageID has no matching audience snapshot", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    // Do NOT seed a snapshot — the lookup will return null.
    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    const rawBody = loadFixture("delivery.json");
    const response = await POST(signRequest(rawBody));
    expect(response.status).toBe(200);

    const suppressed = await campaigns.suppressionList.isSuppressed(
      "john@example.com",
      new Date("2099-01-01T00:00:00Z"),
    );
    expect(suppressed).toBe(false);

    const deadLetters = await listDeadLetters(runtime);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]).toMatchObject({
      recordType: "Delivery",
      messageId: FIXTURE_MESSAGE_ID,
      failureKind: "snapshot_not_found",
      status: "pending",
      terminalReason: null,
    });
    expect(deadLetters[0]?.sourceEvidenceId).not.toBeNull();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain("recipientHash");
    expect(warnSpy.mock.calls[0]?.[0]).not.toContain("john@example.com");
    warnSpy.mockRestore();
  });

  it("records retryable processing failures as pending dead-letter rows and returns 500", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    await seedRunAndSnapshot(runtime, requireCampaigns());

    const originalUpdateDeliveryEvent =
      runtime.runtime.campaigns.audienceSnapshots.updateDeliveryEvent.bind(
        runtime.runtime.campaigns.audienceSnapshots,
      );
    runtime.runtime.campaigns.audienceSnapshots.updateDeliveryEvent =
      () => Promise.reject(new Error("forced downstream failure"));

    const rawBody = loadFixture("delivery.json");
    const response = await POST(signRequest(rawBody));

    runtime.runtime.campaigns.audienceSnapshots.updateDeliveryEvent =
      originalUpdateDeliveryEvent;

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      code: "processing_failed",
      message: "Postmark webhook processing failed.",
    });

    const deadLetters = await listDeadLetters(runtime);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0]).toMatchObject({
      recordType: "Delivery",
      messageId: FIXTURE_MESSAGE_ID,
      failureKind: "processing_error",
      status: "pending",
      terminalReason: null,
    });
    expect(deadLetters[0]?.sourceEvidenceId).not.toBeNull();
  });

  it("is idempotent: re-delivering the same Delivery event does not double-write", async () => {
    if (runtime === null) {
      throw new Error("Runtime not initialized.");
    }
    const campaigns = requireCampaigns();
    await seedRunAndSnapshot(runtime, campaigns);

    const rawBody = loadFixture("delivery.json");
    const firstResponse = await POST(signRequest(rawBody));
    const secondResponse = await POST(signRequest(rawBody));

    expect(firstResponse.status).toBe(200);
    expect(secondResponse.status).toBe(200);

    const snapshots = await campaigns.audienceSnapshots.listForRun(
      "run-project-postmark",
    );
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.deliveryStatus).toBe("delivered");
    await expect(
      runtime.context.repositories.timelineProjection.listByContactId(
        "contact-postmark",
      ),
    ).resolves.toHaveLength(1);
  });
});
