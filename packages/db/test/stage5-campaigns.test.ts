import { afterEach, describe, expect, it } from "vitest";

import { eq, sql } from "drizzle-orm";
import type {
  CreateDraftInput,
} from "@as-comms/contracts";

import {
  StaleCampaignRunDraftError,
  createStage5RepositoryBundle,
  type Stage5RepositoryBundle,
} from "../src/index.js";
import {
  audienceSnapshots,
  campaignRuns,
  contactConsent,
  mailchimpCampaignActivityDetails,
  newsletterSubscribers,
  projectDimensions,
  sourceEvidenceLog,
} from "../src/index.js";
import { createTestStage1Context } from "./helpers.js";

type Stage1Context = Awaited<ReturnType<typeof createTestStage1Context>>;

function buildAudienceCriteria(): NonNullable<
  CreateDraftInput["audienceCriteria"]
> {
  return {
    projectId: "project-1",
    projectIds: ["project-1"],
    statuses: ["Waitlist"],
    contactIds: [],
    newsletterSubscriberIds: [],
    expeditionIds: ["expedition-1"],
    lastActivityWindow: "last_90_days",
    hasReplied: "either",
    hasClicked: "no",
  };
}

function buildDraftInput(
  overrides: Partial<CreateDraftInput> = {},
): CreateDraftInput {
  return {
    id: "run-1",
    kind: "project",
    launchType: "normal_email",
    projectId: "project-1",
    name: null,
    fromEmail: null,
    fromName: null,
    replyToEmail: null,
    subjectTemplate: null,
    subjectTemplateB: null,
    abTestEnabled: false,
    bodyHtmlTemplate: null,
    bodyDesignJson: null,
    bodyTextTemplate: null,
    preheader: null,
    audienceCriteria: buildAudienceCriteria(),
    audienceSize: null,
    createdByUserId: null,
    lastEditedByUserId: null,
    ...overrides,
  };
}

async function seedProject(context: Stage1Context, projectId = "project-1") {
  await context.repositories.projectDimensions.upsert({
    projectId,
    projectName: "Test Project",
    projectAlias: "test-project",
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
}

async function seedContact(context: Stage1Context, contactId = "contact-1") {
  await context.repositories.contacts.upsert({
    id: contactId,
    salesforceContactId: null,
    displayName: "Volunteer One",
    primaryEmail: `${contactId}@example.org`,
    primaryPhone: null,
    createdAt: "2026-05-15T12:00:00.000Z",
    updatedAt: "2026-05-15T12:00:00.000Z",
  });
}

async function seedNewsletterSubscriber(
  context: Stage1Context,
  id = "11111111-1111-1111-1111-111111111111",
) {
  await context.db.insert(newsletterSubscribers).values({
    id,
    email: "subscriber@example.org",
    firstName: "Subscriber",
    status: "subscribed",
    source: "mailchimp_import",
    createdAt: new Date("2026-05-15T12:00:00.000Z"),
    updatedAt: new Date("2026-05-15T12:00:00.000Z"),
  });
}

async function seedMailchimpActivity(
  context: Stage1Context,
  input: {
    readonly sourceEvidenceId: string;
    readonly providerRecordId: string;
    readonly campaignId: string;
    readonly campaignName: string;
    readonly createdAt: Date;
    readonly updatedAt: Date;
  },
) {
  await context.db.insert(sourceEvidenceLog).values({
    id: input.sourceEvidenceId,
    provider: "mailchimp",
    providerRecordType: "campaign_activity",
    providerRecordId: input.providerRecordId,
    receivedAt: input.createdAt,
    occurredAt: input.createdAt,
    payloadRef: `payloads/mailchimp/${input.providerRecordId}.json`,
    idempotencyKey: `mailchimp:${input.providerRecordId}`,
    checksum: `checksum:${input.providerRecordId}`,
    createdAt: input.createdAt,
  });

  await context.db.insert(mailchimpCampaignActivityDetails).values({
    sourceEvidenceId: input.sourceEvidenceId,
    providerRecordId: input.providerRecordId,
    activityType: "sent",
    campaignId: input.campaignId,
    audienceId: "aud-1",
    memberId: "member-1",
    campaignName: input.campaignName,
    snippet: "Mailchimp activity",
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  });
}

describe("Stage 5 campaigns repositories", () => {
  const contexts: Stage1Context[] = [];

  afterEach(async () => {
    await Promise.all(contexts.splice(0).map((context) => context.dispose()));
  });

  it("inserts and reads the new Stage 5 tables through their repositories", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);
    await seedContact(context);

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-insert-read",
        fromEmail: "forest@adventurescientists.org",
        fromName: "Adventure Scientists",
        replyToEmail: "forest@adventurescientists.org",
        subjectTemplate: "Field update",
        subjectTemplateB: "Field update B",
        abTestEnabled: true,
        bodyHtmlTemplate: "<p>Hello</p>",
        bodyTextTemplate: "Hello",
        preheader: "Important field update",
        audienceSize: 1,
      }),
    );
    const fetched = await campaigns.campaignRuns.findById(created.id);

    await campaigns.audienceSnapshots.bulkInsert(created.id, [
      {
        id: "snapshot-insert-read",
        contactId: "contact-1",
        newsletterSubscriberId: null,
        frozenEmail: "contact-1@example.org",
        frozenFirstName: "Volunteer",
        frozenProjectName: "Test Project",
        frozenProjectId: "project-1",
        frozenAliasEmail: "forest@adventurescientists.org",
        unsubscribeToken: "token-insert-read",
        deliveryStatus: "pending",
        providerMessageId: "pm-insert-read",
        subjectVariant: "b",
      },
    ]);
    const snapshots = await campaigns.audienceSnapshots.listForRun(created.id);
    const byToken = await campaigns.audienceSnapshots.findByUnsubscribeToken(
      "token-insert-read",
    );
    const byProviderMessage =
      await campaigns.audienceSnapshots.findByProviderMessageId(
        "pm-insert-read",
      );

    await campaigns.contactConsent.recordOptOut(
      "contact-1",
      { type: "project", id: "project-1" },
      "admin_action",
      created.id,
    );
    const consentRows = await campaigns.contactConsent.listForContact("contact-1");

    const suppressedBefore = await campaigns.suppressionList.isSuppressed(
      "contact-1@example.org",
      new Date("2026-05-15T12:00:00.000Z"),
    );
    await campaigns.suppressionList.upsertFromBounce(
      "Contact-1@example.org",
      "hard_bounce",
      "provider-event-1",
      new Date("2026-05-15T12:05:00.000Z"),
    );
    const suppressedAfter = await campaigns.suppressionList.isSuppressed(
      "contact-1@example.org",
      new Date("2026-05-15T12:06:00.000Z"),
    );
    const suppressionRows = await campaigns.suppressionList.listAll();
    expect(
      await campaigns.suppressionList.listSuppressedEmails(
        new Date("2026-05-15T12:00:00.000Z"),
      ),
    ).toEqual(new Set());
    expect(
      await campaigns.suppressionList.listSuppressedEmails(
        new Date("2026-05-15T12:06:00.000Z"),
      ),
    ).toEqual(new Set(["contact-1@example.org"]));

    const orgSettingsBefore = await campaigns.orgSettings.read();
    const orgSettingsAfter = await campaigns.orgSettings.update({
      physicalAddressLine1: "123 Main St",
      physicalCity: "Bozeman",
      physicalState: "MT",
      physicalZip: "59715",
    });

    expect(fetched).toEqual(created);
    expect(created.subjectTemplateB).toBe("Field update B");
    expect(created.abTestEnabled).toBe(true);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.subjectVariant).toBe("b");
    expect(byToken?.id).toBe("snapshot-insert-read");
    expect(byProviderMessage?.id).toBe("snapshot-insert-read");
    expect(consentRows).toHaveLength(1);
    expect(consentRows[0]?.scopeType).toBe("project");
    expect(suppressedBefore).toBe(false);
    expect(suppressedAfter).toBe(true);
    expect(suppressionRows[0]?.normalizedEmail).toBe("contact-1@example.org");
    expect(orgSettingsBefore.id).toBe("singleton");
    expect(orgSettingsAfter.physicalAddressLine1).toBe("123 Main St");
    expect(orgSettingsAfter.physicalCity).toBe("Bozeman");
    expect(orgSettingsAfter.physicalState).toBe("MT");
    expect(orgSettingsAfter.physicalZip).toBe("59715");
  });

  it("bulk inserts audiences larger than one statement's bind-parameter limit", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);
    const run = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-bulk-insert-large" }),
    );
    // 22 bind parameters per row: 3,500 rows = 77,000, over Postgres' 65,534.
    const members = Array.from({ length: 3_500 }, (_, index) => ({
      id: `snapshot-bulk-${String(index)}`,
      contactId: null,
      newsletterSubscriberId: null,
      frozenEmail: `recipient-${String(index)}@example.org`,
      frozenFirstName: null,
      frozenProjectName: null,
      frozenProjectId: null,
      frozenAliasEmail: null,
      unsubscribeToken: `token-bulk-${String(index)}`,
      deliveryStatus: "pending" as const,
    }));

    await campaigns.audienceSnapshots.bulkInsert(run.id, members);

    const [row] = await context.db
      .select({ count: sql<number>`count(*)::int` })
      .from(audienceSnapshots)
      .where(eq(audienceSnapshots.campaignRunId, run.id));
    expect(row?.count).toBe(3_500);
  });

  it("keeps the name given when a campaign run is created", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-named", name: "Resend: Year-end ask" }),
    );
    const fetched = await campaigns.campaignRuns.findById(created.id);

    expect(created.name).toBe("Resend: Year-end ask");
    expect(fetched?.name).toBe("Resend: Year-end ask");
  });

  it("round-trips bodyDesignJson for html_email campaign runs", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);

    const bodyDesignJson = {
      rows: [
        {
          cells: [
            {
              contents: [
                {
                  type: "text",
                  values: { text: "hello" },
                },
              ],
            },
          ],
        },
      ],
    };

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-html-design-json",
        launchType: "html_email",
        bodyHtmlTemplate: "<p>hello</p>",
        bodyDesignJson,
        bodyTextTemplate: "hello",
      }),
    );
    const fetched = await campaigns.campaignRuns.findById(created.id);

    expect(created.bodyDesignJson).toEqual(bodyDesignJson);
    expect(fetched?.bodyDesignJson).toEqual(bodyDesignJson);
  });

  it("round-trips null bodyDesignJson for normal_email campaign runs", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-normal-null-design-json",
        launchType: "normal_email",
        bodyDesignJson: null,
      }),
    );
    const fetched = await campaigns.campaignRuns.findById(created.id);

    expect(created.bodyDesignJson).toBeNull();
    expect(fetched?.bodyDesignJson).toBeNull();
  });

  it("enforces the audience snapshot run/contact uniqueness constraint", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);
    await seedContact(context);

    const run = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-unique-constraint" }),
    );

    await context.db.insert(audienceSnapshots).values({
      id: "snapshot-unique-1",
      campaignRunId: run.id,
      contactId: "contact-1",
      newsletterSubscriberId: null,
      frozenEmail: "contact-1@example.org",
      frozenFirstName: "Volunteer",
      frozenProjectName: "Test Project",
      frozenProjectId: "project-1",
      frozenAliasEmail: "forest@adventurescientists.org",
      unsubscribeToken: "token-unique-1",
      deliveryStatus: "pending",
      createdAt: new Date("2026-05-15T12:00:00.000Z"),
    });

    await expect(
      context.db.insert(audienceSnapshots).values({
        id: "snapshot-unique-2",
        campaignRunId: run.id,
        contactId: "contact-1",
        newsletterSubscriberId: null,
        frozenEmail: "contact-1@example.org",
        frozenFirstName: "Volunteer",
        frozenProjectName: "Test Project",
        frozenProjectId: "project-1",
        frozenAliasEmail: "forest@adventurescientists.org",
        unsubscribeToken: "token-unique-2",
        deliveryStatus: "pending",
        createdAt: new Date("2026-05-15T12:01:00.000Z"),
      }),
    ).rejects.toThrow();
  });

  it("allows newsletter-subscriber and uploaded-email snapshots while rejecting dual recipient ids", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);
    await seedContact(context);
    await seedNewsletterSubscriber(context);

    const run = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-newsletter-snapshot-checks" }),
    );

    await expect(
      context.db.insert(audienceSnapshots).values({
        id: "snapshot-newsletter-1",
        campaignRunId: run.id,
        contactId: null,
        newsletterSubscriberId: "11111111-1111-1111-1111-111111111111",
        frozenEmail: "subscriber@example.org",
        frozenFirstName: "Subscriber",
        frozenProjectName: null,
        frozenProjectId: null,
        frozenAliasEmail: null,
        unsubscribeToken: "token-newsletter-1",
        deliveryStatus: "pending",
        createdAt: new Date("2026-05-15T12:00:00.000Z"),
      }),
    ).resolves.toBeDefined();

    await expect(
      context.db.insert(audienceSnapshots).values({
        id: "snapshot-invalid-both-null",
        campaignRunId: run.id,
        contactId: null,
        newsletterSubscriberId: null,
        frozenEmail: "nobody@example.org",
        frozenFirstName: null,
        frozenProjectName: null,
        frozenProjectId: null,
        frozenAliasEmail: null,
        unsubscribeToken: "token-invalid-both-null",
        deliveryStatus: "pending",
        createdAt: new Date("2026-05-15T12:01:00.000Z"),
      }),
    ).resolves.toBeDefined();

    await expect(
      context.db.insert(audienceSnapshots).values({
        id: "snapshot-invalid-both-set",
        campaignRunId: run.id,
        contactId: "contact-1",
        newsletterSubscriberId: "11111111-1111-1111-1111-111111111111",
        frozenEmail: "both@example.org",
        frozenFirstName: "Both",
        frozenProjectName: "Test Project",
        frozenProjectId: "project-1",
        frozenAliasEmail: "forest@adventurescientists.org",
        unsubscribeToken: "token-invalid-both-set",
        deliveryStatus: "pending",
        createdAt: new Date("2026-05-15T12:02:00.000Z"),
      }),
    ).rejects.toThrow();
  });

  it("enforces partial recipient uniqueness for contacts and newsletter subscribers independently", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);
    await seedContact(context);
    await seedNewsletterSubscriber(context);

    const run = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-recipient-uniques" }),
    );

    await context.db.insert(audienceSnapshots).values([
      {
        id: "snapshot-contact-unique-1",
        campaignRunId: run.id,
        contactId: "contact-1",
        newsletterSubscriberId: null,
        frozenEmail: "contact-1@example.org",
        frozenFirstName: "Volunteer",
        frozenProjectName: "Test Project",
        frozenProjectId: "project-1",
        frozenAliasEmail: "forest@adventurescientists.org",
        unsubscribeToken: "token-contact-unique-1",
        deliveryStatus: "pending",
        createdAt: new Date("2026-05-15T12:00:00.000Z"),
      },
      {
        id: "snapshot-subscriber-unique-1",
        campaignRunId: run.id,
        contactId: null,
        newsletterSubscriberId: "11111111-1111-1111-1111-111111111111",
        frozenEmail: "subscriber@example.org",
        frozenFirstName: "Subscriber",
        frozenProjectName: null,
        frozenProjectId: null,
        frozenAliasEmail: null,
        unsubscribeToken: "token-subscriber-unique-1",
        deliveryStatus: "pending",
        createdAt: new Date("2026-05-15T12:01:00.000Z"),
      },
    ]);

    await expect(
      context.db.insert(audienceSnapshots).values({
        id: "snapshot-contact-unique-2",
        campaignRunId: run.id,
        contactId: "contact-1",
        newsletterSubscriberId: null,
        frozenEmail: "contact-1@example.org",
        frozenFirstName: "Volunteer",
        frozenProjectName: "Test Project",
        frozenProjectId: "project-1",
        frozenAliasEmail: "forest@adventurescientists.org",
        unsubscribeToken: "token-contact-unique-2",
        deliveryStatus: "pending",
        createdAt: new Date("2026-05-15T12:02:00.000Z"),
      }),
    ).rejects.toThrow();

    await expect(
      context.db.insert(audienceSnapshots).values({
        id: "snapshot-subscriber-unique-2",
        campaignRunId: run.id,
        contactId: null,
        newsletterSubscriberId: "11111111-1111-1111-1111-111111111111",
        frozenEmail: "subscriber@example.org",
        frozenFirstName: "Subscriber",
        frozenProjectName: null,
        frozenProjectId: null,
        frozenAliasEmail: null,
        unsubscribeToken: "token-subscriber-unique-2",
        deliveryStatus: "pending",
        createdAt: new Date("2026-05-15T12:03:00.000Z"),
      }),
    ).rejects.toThrow();
  });

  it("enforces the contact consent scope check constraint", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);

    await seedContact(context);

    await expect(
      context.db.insert(contactConsent).values({
        id: "consent-invalid-project-scope",
        contactId: "contact-1",
        scopeType: "project",
        scopeId: null,
        source: "admin_action",
        sourceRunId: null,
        optedOutAt: new Date("2026-05-15T12:00:00.000Z"),
        createdAt: new Date("2026-05-15T12:00:00.000Z"),
      }),
    ).rejects.toThrow();

    await expect(
      context.db.insert(contactConsent).values({
        id: "consent-invalid-newsletter-scope",
        contactId: "contact-1",
        scopeType: "newsletter",
        scopeId: "project-1",
        source: "admin_action",
        sourceRunId: null,
        optedOutAt: new Date("2026-05-15T12:01:00.000Z"),
        createdAt: new Date("2026-05-15T12:01:00.000Z"),
      }),
    ).rejects.toThrow();
  });

  it("treats project and all-scope opt-outs correctly", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedContact(context);

    // `recordOptOut` stamps `optedOutAt` with `new Date()`. To make the
    // `optedOutAt <= at` query check meaningful regardless of when the test
    // runs, query at a timestamp comfortably after any recorded opt-out.
    const futureAt = () => new Date(Date.now() + 60_000);

    const beforeAnyOptOut = await campaigns.contactConsent.isOptedOut(
      "contact-1",
      { type: "project", id: "project-1" },
      futureAt(),
    );

    await campaigns.contactConsent.recordOptOut(
      "contact-1",
      { type: "project", id: "project-1" },
      "recipient_click",
    );
    const scopedProjectOptOut = await campaigns.contactConsent.isOptedOut(
      "contact-1",
      { type: "project", id: "project-1" },
      futureAt(),
    );
    const unrelatedNewsletterOptOut = await campaigns.contactConsent.isOptedOut(
      "contact-1",
      { type: "newsletter" },
      futureAt(),
    );

    await campaigns.contactConsent.recordOptOut(
      "contact-1",
      { type: "all" },
      "admin_action",
    );
    const allScopeProjectOptOut = await campaigns.contactConsent.isOptedOut(
      "contact-1",
      { type: "project", id: "project-99" },
      futureAt(),
    );
    const allScopeNewsletterOptOut = await campaigns.contactConsent.isOptedOut(
      "contact-1",
      { type: "newsletter" },
      futureAt(),
    );

    expect(beforeAnyOptOut).toBe(false);
    expect(scopedProjectOptOut).toBe(true);
    expect(unrelatedNewsletterOptOut).toBe(false);
    expect(allScopeProjectOptOut).toBe(true);
    expect(allScopeNewsletterOptOut).toBe(true);
  });

  it("lists contact all opt-outs by normalized primary and identity email", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);
    const at = new Date("2026-05-15T12:00:00.000Z");

    await context.repositories.contacts.upsert({
      id: "contact-primary",
      salesforceContactId: null,
      displayName: "Primary",
      primaryEmail: " Primary@Example.ORG ",
      primaryPhone: null,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    });
    await context.repositories.contacts.upsert({
      id: "contact-identity",
      salesforceContactId: null,
      displayName: "Identity",
      primaryEmail: null,
      primaryPhone: null,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    });
    await context.repositories.contacts.upsert({
      id: "contact-project-only",
      salesforceContactId: null,
      displayName: "Project only",
      primaryEmail: "project-only@example.org",
      primaryPhone: null,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    });
    await context.repositories.contacts.upsert({
      id: "contact-future",
      salesforceContactId: null,
      displayName: "Future",
      primaryEmail: "future@example.org",
      primaryPhone: null,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    });
    await context.repositories.contactIdentities.upsert({
      id: "identity-email",
      contactId: "contact-identity",
      kind: "email",
      normalizedValue: " Identity@Example.ORG ",
      isPrimary: false,
      source: "manual",
      verifiedAt: null,
    });

    await campaigns.contactConsent.recordOptOut(
      "contact-primary",
      { type: "all" },
      "admin_action",
      undefined,
      "primary@example.org",
      at,
    );
    await campaigns.contactConsent.recordOptOut(
      "contact-identity",
      { type: "all" },
      "admin_action",
      undefined,
      "identity@example.org",
      at,
    );
    await campaigns.contactConsent.recordOptOut(
      "contact-project-only",
      { type: "project", id: "project-1" },
      "admin_action",
      undefined,
      "project-only@example.org",
      at,
    );
    await campaigns.contactConsent.recordOptOut(
      "contact-future",
      { type: "all" },
      "admin_action",
      undefined,
      "future@example.org",
      new Date("2026-05-16T12:00:00.000Z"),
    );

    expect(await campaigns.contactConsent.listOptedOutEmails("all", at)).toEqual(
      new Set(["primary@example.org", "identity@example.org"]),
    );
  });

  it("returns a unified projection across Postmark and Mailchimp-backed runs", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);

    await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "postmark-run-1",
        subjectTemplate: "Project dispatch",
      }),
    );

    await seedMailchimpActivity(context, {
      sourceEvidenceId: "sev-mailchimp-1",
      providerRecordId: "mailchimp-activity-1",
      campaignId: "mailchimp-run-1",
      campaignName: "Historical Newsletter",
      createdAt: new Date("2026-05-10T09:00:00.000Z"),
      updatedAt: new Date("2026-05-10T09:30:00.000Z"),
    });
    await seedMailchimpActivity(context, {
      sourceEvidenceId: "sev-mailchimp-2",
      providerRecordId: "mailchimp-activity-2",
      campaignId: "mailchimp-run-1",
      campaignName: "Historical Newsletter",
      createdAt: new Date("2026-05-10T09:15:00.000Z"),
      updatedAt: new Date("2026-05-10T10:00:00.000Z"),
    });

    const rows = await campaigns.campaignRunProjection.listRecent({ limit: 10 });
    const postmarkRuns = await campaigns.campaignRuns.listByIds([
      "postmark-run-1",
      "missing-run",
    ]);
    const postmarkRow = rows.find((row) => row.provider === "postmark");
    const mailchimpRow = rows.find((row) => row.provider === "mailchimp");
    const mailchimpDetail = await campaigns.campaignRunProjection.getDetail(
      "mailchimp-run-1",
      "mailchimp",
    );

    expect(postmarkRow).toMatchObject({
      runId: "postmark-run-1",
      provider: "postmark",
      kind: "project",
      launchType: "normal_email",
      state: "draft",
    });
    expect(postmarkRuns).toHaveLength(1);
    expect(postmarkRuns[0]?.id).toBe("postmark-run-1");
    expect(mailchimpRow).toMatchObject({
      runId: "mailchimp-run-1",
      provider: "mailchimp",
      kind: "newsletter",
      launchType: "html_email",
      state: "complete",
      subject: "Historical Newsletter",
    });
    expect(mailchimpDetail?.startedAt).toBe("2026-05-10T09:00:00.000Z");
    expect(mailchimpDetail?.completedAt).toBe("2026-05-10T09:15:00.000Z");
    expect(mailchimpDetail?.updatedAt).toBe("2026-05-10T10:00:00.000Z");
  });

  it("filters and counts the unified projection consistently", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context, "project-1");
    await context.repositories.projectDimensions.upsert({
      projectId: "project-2",
      projectName: "Whales",
      projectAlias: "whales",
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

    await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-filter-1",
        subjectTemplate: "Forests draft",
      }),
    );
    await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-filter-2",
        projectId: "project-2",
        subjectTemplate: "Whales send",
      }),
    );
    await campaigns.campaignRuns.transitionState(
      "run-filter-2",
      "draft",
      "scheduled",
      {
        scheduledAt: "2026-05-16T09:00:00.000Z",
      },
    );

    await seedMailchimpActivity(context, {
      sourceEvidenceId: "sev-mailchimp-filter-1",
      providerRecordId: "mailchimp-filter-1",
      campaignId: "mailchimp-filter-run",
      campaignName: "Archive newsletter",
      createdAt: new Date("2026-05-01T09:00:00.000Z"),
      updatedAt: new Date("2026-05-01T10:00:00.000Z"),
    });

    const scheduledRows = await campaigns.campaignRunProjection.listRecent({
      states: ["scheduled"],
    });
    const projectRows = await campaigns.campaignRunProjection.listRecent({
      projectIds: ["project-2"],
    });
    const searchRows = await campaigns.campaignRunProjection.listRecent({
      searchQuery: "archive",
    });
    const scheduledCount = await campaigns.campaignRunProjection.count({
      states: ["scheduled"],
    });
    const projectCount = await campaigns.campaignRunProjection.count({
      projectIds: ["project-2"],
    });
    const countsByState = await campaigns.campaignRunProjection.countByState();
    const projectCountsByState =
      await campaigns.campaignRunProjection.countByState({
        projectIds: ["project-2"],
      });

    expect(scheduledRows).toHaveLength(1);
    expect(scheduledRows[0]?.runId).toBe("run-filter-2");
    expect(projectRows).toHaveLength(1);
    expect(projectRows[0]?.projectId).toBe("project-2");
    expect(searchRows).toHaveLength(1);
    expect(searchRows[0]?.provider).toBe("mailchimp");
    expect(scheduledCount).toBe(1);
    expect(projectCount).toBe(1);
    expect(countsByState.draft).toBe(1);
    expect(countsByState.scheduled).toBe(1);
    expect(countsByState.complete).toBe(1);
    expect(projectCountsByState.scheduled).toBe(1);
    expect(projectCountsByState.draft ?? 0).toBe(0);
  });

  it("allows draft to scheduled but rejects draft to sending directly", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns: Stage5RepositoryBundle = createStage5RepositoryBundle(
      context.db,
    );

    await seedProject(context);

    const scheduledRun = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-schedule-ok" }),
    );
    const directSendRun = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-schedule-fail" }),
    );

    const transitioned = await campaigns.campaignRuns.transitionState(
      scheduledRun.id,
      "draft",
      "scheduled",
      {
        scheduledAt: "2026-05-16T09:00:00.000Z",
      },
    );

    await expect(
      campaigns.campaignRuns.transitionState(
        directSendRun.id,
        "draft",
        "sending",
      ),
    ).rejects.toThrow(/draft -> sending/i);

    expect(transitioned.state).toBe("scheduled");
    expect(transitioned.scheduledAt).toBe("2026-05-16T09:00:00.000Z");
  });

  it("updates draft content in place", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);

    // The `last_edited_by_user_id` FK requires a real users row.
    const editorUserCreatedAt = new Date("2026-05-01T12:00:00.000Z");
    await context.settings.users.upsert({
      id: "user-99",
      name: "Editor",
      email: "editor@example.org",
      emailVerified: editorUserCreatedAt,
      image: null,
      role: "operator",
      deactivatedAt: null,
      createdAt: editorUserCreatedAt,
      updatedAt: editorUserCreatedAt,
    });

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-update-draft",
        subjectTemplate: "Before",
      }),
    );

    const updated = await campaigns.campaignRuns.updateDraft(created.id, {
      observedUpdatedAt: created.updatedAt,
      subjectTemplate: "After",
      fromEmail: "forest@adventurescientists.org",
      lastEditedByUserId: "user-99",
    });

    expect(updated.subjectTemplate).toBe("After");
    expect(updated.fromEmail).toBe("forest@adventurescientists.org");
    expect(updated.lastEditedByUserId).toBe("user-99");
    expect(new Date(updated.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(created.updatedAt).getTime(),
    );
  });

  it("derives the durable audience list id from draft criteria on create and update", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);
    // Migration 0103 seeds the "insiders" list.

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-audience-list-sync",
        kind: "newsletter",
        projectId: null,
        audienceListId: null,
        audienceCriteria: {
          ...buildAudienceCriteria(),
          projectId: null,
          projectIds: [],
          initialFilter: "audience_list",
          audienceListId: "insiders",
        },
      }),
    );
    expect(created.audienceListId).toBe("insiders");

    const cleared = await campaigns.campaignRuns.updateDraft(created.id, {
      observedUpdatedAt: created.updatedAt,
      audienceCriteria: {
        ...created.audienceCriteria,
        initialFilter: "all_available",
        audienceListId: "insiders",
      },
    });
    expect(cleared.audienceListId).toBeNull();

    const restored = await campaigns.campaignRuns.updateDraft(cleared.id, {
      observedUpdatedAt: cleared.updatedAt,
      audienceCriteria: {
        ...cleared.audienceCriteria,
        initialFilter: "audience_list",
        audienceListId: "insiders",
      },
    });
    expect(restored.audienceListId).toBe("insiders");
  });

  it("saves a draft whose stored updated_at carries sub-millisecond precision", async () => {
    // Regression: the concurrency guard compares the client's baseline (an
    // ISO string, millisecond precision) against updated_at, which is
    // timestamptz(6). An exact `date_trunc(col) = ${date}` compare bound the
    // Date as text in production Postgres ("operator does not exist:
    // timestamp with time zone = text") and broke every draft save; the
    // millisecond-window range must still match a microsecond-precision row.
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-update-micros",
        subjectTemplate: "Before",
      }),
    );

    // Force a microsecond-precision updated_at that a JS Date cannot express.
    await context.db.execute(
      sql`update campaign_runs set updated_at = '2026-07-30T15:27:05.984567+00'::timestamptz where id = ${created.id}`,
    );

    // The client only ever observed the millisecond-truncated value.
    const updated = await campaigns.campaignRuns.updateDraft(created.id, {
      observedUpdatedAt: "2026-07-30T15:27:05.984Z",
      subjectTemplate: "After",
    });

    expect(updated.subjectTemplate).toBe("After");
  });

  it("rejects stale draft updates and leaves the stored row unchanged", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-update-stale",
        subjectTemplate: "Before",
      }),
    );
    const concurrentUpdatedAt = new Date(
      new Date(created.updatedAt).getTime() + 1_000,
    );
    await context.db
      .update(campaignRuns)
      .set({
        subjectTemplate: "From another tab",
        updatedAt: concurrentUpdatedAt,
      })
      .where(eq(campaignRuns.id, created.id));

    await expect(
      campaigns.campaignRuns.updateDraft(created.id, {
        observedUpdatedAt: created.updatedAt,
        subjectTemplate: "After",
      }),
    ).rejects.toBeInstanceOf(StaleCampaignRunDraftError);

    await expect(campaigns.campaignRuns.findById(created.id)).resolves.toMatchObject(
      {
        subjectTemplate: "From another tab",
        updatedAt: concurrentUpdatedAt.toISOString(),
      },
    );
  });

  it("hard deletes draft runs", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-delete-draft",
      }),
    );

    await expect(campaigns.campaignRuns.deleteDraft(created.id)).resolves.toBe(
      true,
    );
    await expect(campaigns.campaignRuns.findById(created.id)).resolves.toBeNull();
  });

  it("does not hard delete non-draft runs", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await seedProject(context);

    const created = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-delete-scheduled",
      }),
    );
    await campaigns.campaignRuns.transitionState(
      created.id,
      "draft",
      "scheduled",
      {
        scheduledAt: "2026-05-16T09:00:00.000Z",
      },
    );

    await expect(campaigns.campaignRuns.deleteDraft(created.id)).resolves.toBe(
      false,
    );
    await expect(campaigns.campaignRuns.findById(created.id)).resolves.toMatchObject(
      {
        id: created.id,
        state: "scheduled",
      },
    );
  });

  it("returns false when deleting a missing draft", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    const campaigns = createStage5RepositoryBundle(context.db);

    await expect(campaigns.campaignRuns.deleteDraft("run-missing")).resolves.toBe(
      false,
    );
  });

  it("adds the postmark sender status column to project_dimensions", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);

    const columnResult: unknown = await context.db.execute(sql<{
      readonly columnName: string;
      readonly columnDefault: string | null;
      readonly isNullable: "YES" | "NO";
    }>`
      select
        column_name as "columnName",
        column_default as "columnDefault",
        is_nullable as "isNullable"
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'project_dimensions'
        and column_name = 'postmark_sender_status'
    `);
    const rows = Array.isArray(columnResult)
      ? columnResult
      : (
          columnResult as {
            readonly rows: readonly {
              readonly columnName: string;
              readonly columnDefault: string | null;
              readonly isNullable: "YES" | "NO";
            }[];
          }
        ).rows;

    await context.db.insert(projectDimensions).values({
      projectId: "project-column-check",
      projectName: "Column Check",
      projectAlias: "column-check",
      postmarkSenderStatus: "verified",
      isActive: false,
      connectedToProjectId: null,
      aiKnowledgeUrl: null,
      aiKnowledgeSyncedAt: null,
      aiKnowledgeSources: [],
      aiOperatingContext: "",
      aiAutoSyncSchedule: "never",
      aiOptimizedSynthesizedAt: null,
      aiOptimizedInputHash: null,
      source: "manual",
      createdAt: new Date("2026-05-15T12:00:00.000Z"),
      updatedAt: new Date("2026-05-15T12:00:00.000Z"),
    });

    expect(rows).toEqual([
      {
        columnName: "postmark_sender_status",
        columnDefault: "'unverified'::text",
        isNullable: "NO",
      },
    ]);
  });
});
