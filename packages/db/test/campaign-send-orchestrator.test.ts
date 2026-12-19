import { afterEach, describe, expect, it, vi } from "vitest";

import type { CreateDraftInput } from "@as-comms/contracts";
import {
  createAudienceResolver,
  createCampaignSendOrchestrator,
  createExclusionFilter,
  createMergeRenderer,
  resolveUploadedAudienceForRun,
} from "@as-comms/domain";

import {
  createStage5RepositoryBundle,
  listBroadcastUploadedRecipientsForRun,
  listSendableNewsletterSubscribers,
  newsletterSubscribers,
  replaceBroadcastUploadedRecipientsForRun,
  salesforceAudienceListMembers,
  salesforceAudienceLists,
} from "../src/index.js";
import { createTestStage1Context } from "./helpers.js";

type Stage1Context = Awaited<ReturnType<typeof createTestStage1Context>>;

function buildAudienceCriteria(
  overrides: Readonly<Record<string, unknown>> = {},
): CreateDraftInput["audienceCriteria"] {
  return {
    projectId: "project-1",
    projectIds: ["project-1"],
    statuses: ["Waitlist"],
    contactIds: [],
    newsletterSubscriberIds: [],
    expeditionIds: [],
    lastActivityWindow: "all_time",
    hasReplied: "either",
    hasClicked: "either",
    ...overrides,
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
    subjectTemplate: "Hello {{firstName}}",
    subjectTemplateB: null,
    abTestEnabled: false,
    bodyHtmlTemplate: "<p>{{projectName}}</p>",
    bodyDesignJson: null,
    bodyTextTemplate: "{{aliasEmail}}",
    preheader: null,
    audienceCriteria: buildAudienceCriteria(),
    audienceSize: null,
    createdByUserId: null,
    lastEditedByUserId: null,
    ...overrides,
  };
}

async function seedProject(
  context: Stage1Context,
  input: {
    readonly signature?: string;
  } = {},
) {
  await context.repositories.projectDimensions.upsert({
    projectId: "project-1",
    projectName: "Project One",
    projectAlias: "project-one",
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
  await context.settings.aliases.create({
    id: "alias-project-1",
    alias: "project-one@example.org",
    signature: input.signature ?? "",
    projectId: "project-1",
    createdAt: new Date("2026-05-15T12:00:00.000Z"),
    updatedAt: new Date("2026-05-15T12:00:00.000Z"),
    createdBy: null,
    updatedBy: null,
  });
}

async function seedAudience(
  context: Stage1Context,
  count: number,
): Promise<string[]> {
  const contactIds: string[] = [];

  for (let index = 0; index < count; index += 1) {
    const contactId = `contact-${String(index + 1).padStart(2, "0")}`;
    contactIds.push(contactId);
    await context.repositories.contacts.upsert({
      id: contactId,
      salesforceContactId: null,
      displayName: `Volunteer ${String(index + 1)}`,
      primaryEmail: `${contactId}@example.org`,
      primaryPhone: null,
      createdAt: "2026-05-15T12:00:00.000Z",
      updatedAt: "2026-05-15T12:00:00.000Z",
    });
    await context.repositories.contactMemberships.upsert({
      id: `membership-${contactId}`,
      contactId,
      projectId: "project-1",
      expeditionId: null,
      salesforceMembershipId: `sf-membership-${contactId}`,
      role: "volunteer",
      status: "Waitlist",
      source: "salesforce",
      createdAt: "2026-05-15T12:00:00.000Z",
    });
  }

  return contactIds;
}

async function seedProjectContact(
  context: Stage1Context,
  input: {
    readonly id: string;
    readonly email: string;
    readonly displayName: string;
  },
) {
  await context.repositories.contacts.upsert({
    id: input.id,
    salesforceContactId: null,
    displayName: input.displayName,
    primaryEmail: input.email,
    primaryPhone: null,
    createdAt: "2026-05-15T12:00:00.000Z",
    updatedAt: "2026-05-15T12:00:00.000Z",
  });
  await context.repositories.contactMemberships.upsert({
    id: `membership-${input.id}`,
    contactId: input.id,
    projectId: "project-1",
    expeditionId: null,
    salesforceMembershipId: `sf-membership-${input.id}`,
    role: "volunteer",
    status: "Waitlist",
    source: "salesforce",
    createdAt: "2026-05-15T12:00:00.000Z",
  });
}

async function seedUploadedRecipients(
  context: Stage1Context,
  runId: string,
  rows: Parameters<typeof replaceBroadcastUploadedRecipientsForRun>[2],
) {
  await replaceBroadcastUploadedRecipientsForRun(context.db, runId, rows);
}

function createMockPostmarkClient(input: {
  onBatch?: (
    messages: readonly {
      readonly To: string;
      readonly Subject?: string;
      readonly HtmlBody?: string;
      readonly TextBody?: string;
      readonly MessageStream?: string;
      readonly TrackOpens?: boolean;
      readonly TrackLinks?: "None" | "HtmlAndText" | "HtmlOnly" | "TextOnly";
      readonly Metadata?: Readonly<Record<string, string>>;
    }[],
  ) => Promise<void> | void;
  resultFor?: (email: string) => { readonly errorCode: number; readonly message: string };
  throwOnCall?: readonly number[];
  unknownOutcomeOnCall?: readonly number[];
  dropLastResult?: boolean;
}) {
  let calls = 0;

  return {
    async sendBatch(req: {
      readonly messages: readonly {
        readonly To: string;
        readonly Subject?: string;
        readonly HtmlBody?: string;
        readonly TextBody?: string;
        readonly MessageStream?: string;
        readonly TrackOpens?: boolean;
        readonly TrackLinks?: "None" | "HtmlAndText" | "HtmlOnly" | "TextOnly";
        readonly Metadata?: Readonly<Record<string, string>>;
      }[];
    }) {
      calls += 1;
      if (input.throwOnCall?.includes(calls)) {
        throw new Error(`Simulated batch failure on call ${String(calls)}.`);
      }

      await input.onBatch?.(req.messages);

      if (input.unknownOutcomeOnCall?.includes(calls)) {
        // Shape of the Postmark client's error when no answer arrived.
        throw Object.assign(
          new Error(`Simulated timeout on call ${String(calls)}.`),
          { outcome: "unknown", retryable: false },
        );
      }

      return {
        results: req.messages
          .slice(0, input.dropLastResult === true ? -1 : undefined)
          .map((message) => {
          const outcome = input.resultFor?.(message.To) ?? {
            errorCode: 0,
            message: "OK",
          };

          return {
            ErrorCode: outcome.errorCode,
            Message: outcome.message,
            MessageID: `pm-${message.To}`,
            SubmittedAt: "2026-05-15T13:00:00.000Z",
            To: message.To,
          };
        }),
      };
    },
  };
}

function createOrchestrator(
  context: Stage1Context,
  postmarkClient: ReturnType<typeof createMockPostmarkClient>,
  batchSize = 500,
  broadcastMessageStream?: string,
  options: {
    readonly pacing?: {
      readonly thresholdRecipients: number;
      readonly batchesPerExecution: number;
      readonly intervalMs: number;
    };
    readonly scheduleContinuation?: (runId: string, runAt: Date) => Promise<void>;
    readonly scheduleResend?: (childRunId: string, runAt: Date) => Promise<void>;
    readonly now?: () => Date;
    readonly withComposition?: boolean;
    readonly withoutResidenceStates?: boolean;
  } = {},
) {
  const campaigns = createStage5RepositoryBundle(context.db);
  const { withComposition, withoutResidenceStates, ...orchestratorOptions } = options;

  return {
    campaigns,
    orchestrator: createCampaignSendOrchestrator({
      repositories: {
        campaignRuns: campaigns.campaignRuns,
        audienceSnapshots: campaigns.audienceSnapshots,
        settingsProjects: context.settings.projects,
        settingsAliases: context.settings.aliases,
        orgSettings: campaigns.orgSettings,
        broadcastWebVersions: {
          ensure: (runId) => campaigns.broadcastWebVersions.ensure(runId),
          async storeRendered(runId, rendered) {
            await campaigns.broadcastWebVersions.storeRendered(runId, rendered);
          },
        },
        auditEvidence: context.repositories.auditEvidence,
      },
      audienceResolver: createAudienceResolver({
        repositories: {
          contacts: context.repositories.contacts,
          contactMemberships: context.repositories.contactMemberships,
          canonicalEvents: context.repositories.canonicalEvents,
          projectDimensions: context.repositories.projectDimensions,
          settingsProjects: context.settings.projects,
        },
      }),
      resolveUploadedAudience: (run, at) => {
        void at;
        return resolveUploadedAudienceForRun(
          {
            uploadedRecipients: {
              listForRun: (runId) =>
                listBroadcastUploadedRecipientsForRun(context.db, runId),
            },
            contacts: context.repositories.contacts,
            settingsProjects: context.settings.projects,
            settingsAliases: context.settings.aliases,
          },
          {
            runId: run.id,
            fromEmail: run.fromEmail,
            projectId: run.projectId,
          },
        );
      },
      ...(withoutResidenceStates === true
        ? {}
        : { residenceStates: campaigns.salesforceContactStates }),
      exclusionFilter: createExclusionFilter({
        repositories: {
          campaignRuns: campaigns.campaignRuns,
          contactConsent: campaigns.contactConsent,
          suppressionList: campaigns.suppressionList,
          newsletterSuppressions: campaigns.newsletterSuppressions,
          salesforceEmailOptOuts: campaigns.salesforceContactStates,
          emailOptOuts: campaigns.emailOptOuts,
          repeatedBounces: campaigns.repeatedBounces,
        },
      }),
      mergeRenderer: createMergeRenderer(),
      postmarkClient,
      appUrl: "https://test.example",
      batchSize,
      ...orchestratorOptions,
      ...(broadcastMessageStream === undefined
        ? {}
        : { broadcastMessageStream }),
      ...(withComposition === true
        ? {
            resolveNewsletterAudience: async () =>
              (await listSendableNewsletterSubscribers(context.db)).map(
                (subscriber) => ({
                  contactId: null,
                  newsletterSubscriberId: subscriber.id,
                  frozenEmail: subscriber.email,
                  frozenFirstName: subscriber.firstName,
                  frozenProjectName: null,
                  frozenProjectId: null,
                  frozenAliasEmail: null,
                }),
              ),
            loadAudienceSets: (run: Parameters<typeof campaigns.audienceComposition.loadSets>[0]) =>
              campaigns.audienceComposition.loadSets(run),
          }
        : {}),
    }),
  };
}

async function seedNewsletterSubscriber(
  context: Stage1Context,
  id: string,
  email: string,
): Promise<void> {
  await context.db.insert(newsletterSubscribers).values({
    id,
    email,
    firstName: null,
    status: "subscribed",
    source: "mailchimp_import",
  });
}

async function seedSalesforceList(
  context: Stage1Context,
  listId: string,
  kind: "campaign" | "insiders",
  emails: readonly string[],
): Promise<void> {
  await context.db.insert(salesforceAudienceLists).values({
    id: listId,
    kind,
    salesforceId: kind === "campaign" ? listId.replace("campaign:", "") : null,
    name: listId,
    campaignType: null,
    campaignStatus: null,
    isActive: true,
    ownerName: null,
    memberCount: emails.length,
    salesforceLastModifiedAt: null,
    syncedAt: new Date("2026-10-14T12:00:00.000Z"),
  });
  if (emails.length > 0) {
    await context.db.insert(salesforceAudienceListMembers).values(
      emails.map((normalizedEmail) => ({
        listId,
        normalizedEmail,
        salesforceContactId: null,
        salesforceLeadId: null,
        memberStatus: null,
      })),
    );
  }
}

function buildNewsletterCriteria(
  overrides: Partial<CreateDraftInput["audienceCriteria"]> = {},
): CreateDraftInput["audienceCriteria"] {
  return {
    projectId: null,
    projectIds: [],
    statuses: [],
    contactIds: [],
    newsletterSubscriberIds: [],
    expeditionIds: [],
    lastActivityWindow: "all_time",
    hasReplied: "either",
    hasClicked: "either",
    ...overrides,
  };
}

describe("Campaign send orchestrator", () => {
  const contexts: Stage1Context[] = [];

  afterEach(async () => {
    await Promise.all(contexts.splice(0).map((context) => context.dispose()));
  });

  it("freezes and sends a 50-recipient audience on the happy path", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 50);
    const sentMessages: { readonly HtmlBody?: string; readonly TextBody?: string }[] = [];
    const { campaigns, orchestrator } = createOrchestrator(
      context,
      createMockPostmarkClient({
        onBatch(messages) {
          sentMessages.push(...messages);
        },
      }),
    );
    const run = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-happy-path", launchType: "html_email" }),
    );

    await expect(
      orchestrator.freeze(run.id, new Date("2026-05-15T12:00:00.000Z")),
    ).resolves.toEqual({
      audienceSize: 50,
      excludedCount: 0,
      excludedByReason: {},
    });
    await orchestrator.processSendRequest(run.id);

    const snapshots = await campaigns.audienceSnapshots.listForRun(run.id);
    const refreshedRun = await campaigns.campaignRuns.findById(run.id);

    expect(snapshots).toHaveLength(50);
    expect(snapshots.every((snapshot) => snapshot.deliveryStatus === "sent")).toBe(
      true,
    );
    expect(refreshedRun?.state).toBe("complete");
    const webVersion = await campaigns.broadcastWebVersions.findByRunId(run.id);
    expect(webVersion?.renderedHtml).not.toBeNull();
    expect(sentMessages).toHaveLength(50);
    expect(
      sentMessages.every(
        (message) =>
          message.HtmlBody?.includes(`/b/${webVersion?.publicToken ?? ""}`) &&
          message.TextBody?.includes(`/b/${webVersion?.publicToken ?? ""}`),
      ),
    ).toBe(true);
  });

  it("gives a plain typed email no web version and no browser link", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 3);
    const sentMessages: {
      readonly HtmlBody?: string;
      readonly TextBody?: string;
    }[] = [];
    const { campaigns, orchestrator } = createOrchestrator(
      context,
      createMockPostmarkClient({
        onBatch(messages) {
          sentMessages.push(...messages);
        },
      }),
    );
    const run = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-plain-email",
        kind: "project",
        launchType: "normal_email",
      }),
    );

    await orchestrator.freeze(run.id, new Date("2026-05-15T12:00:00.000Z"));
    await orchestrator.processSendRequest(run.id);

    await expect(
      campaigns.broadcastWebVersions.findByRunId(run.id),
    ).resolves.toBeNull();
    expect(sentMessages).toHaveLength(3);
    expect(
      sentMessages.every(
        (message) =>
          message.HtmlBody?.includes("/b/") !== true &&
          message.HtmlBody?.includes("View it in your browser") !== true &&
          message.TextBody?.includes("View in browser:") !== true,
      ),
    ).toBe(true);
  });

  it("assigns deterministic A/B subject variants at freeze and leaves non-A/B runs null", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 5);
    const runtime = createOrchestrator(context, createMockPostmarkClient({}));
    const abRunA = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-ab-freeze-a",
        subjectTemplateB: "Hello from B",
        abTestEnabled: true,
      }),
    );
    const abRunB = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-ab-freeze-b",
        subjectTemplateB: "Hello from B",
        abTestEnabled: true,
      }),
    );
    const controlRun = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-ab-freeze-control" }),
    );

    await runtime.orchestrator.freeze(
      abRunA.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    await runtime.orchestrator.freeze(
      abRunB.id,
      new Date("2026-05-15T12:01:00.000Z"),
    );
    await runtime.orchestrator.freeze(
      controlRun.id,
      new Date("2026-05-15T12:02:00.000Z"),
    );

    const firstSnapshots = await runtime.campaigns.audienceSnapshots.listForRun(
      abRunA.id,
    );
    const secondSnapshots = await runtime.campaigns.audienceSnapshots.listForRun(
      abRunB.id,
    );
    const controlSnapshots =
      await runtime.campaigns.audienceSnapshots.listForRun(controlRun.id);

    expect(
      firstSnapshots.filter((snapshot) => snapshot.subjectVariant === "a"),
    ).toHaveLength(3);
    expect(
      firstSnapshots.filter((snapshot) => snapshot.subjectVariant === "b"),
    ).toHaveLength(2);
    expect(
      firstSnapshots
        .map((snapshot) => ({
          email: snapshot.frozenEmail,
          subjectVariant: snapshot.subjectVariant,
        }))
        .sort((left, right) => left.email.localeCompare(right.email)),
    ).toEqual(
      secondSnapshots
        .map((snapshot) => ({
          email: snapshot.frozenEmail,
          subjectVariant: snapshot.subjectVariant,
        }))
        .sort((left, right) => left.email.localeCompare(right.email)),
    );
    expect(
      controlSnapshots.every((snapshot) => snapshot.subjectVariant === null),
    ).toBe(true);
  });

  it("rethrows batch send failures so the worker can retry", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 1);
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({ throwOnCall: [1] }),
      1,
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-batch-failure-rethrow" }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );

    await expect(runtime.orchestrator.processSendRequest(run.id)).rejects.toThrow(
      "Simulated batch failure on call 1.",
    );

    const [snapshot] = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    const refreshedRun = await runtime.campaigns.campaignRuns.findById(run.id);

    expect(snapshot?.deliveryStatus).toBe("pending");
    expect(refreshedRun?.state).toBe("sending");
  });

  it("uses the configured broadcast message stream", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 1);

    let streams: readonly string[] = [];
    const { campaigns, orchestrator } = createOrchestrator(
      context,
      createMockPostmarkClient({
        onBatch(messages) {
          streams = messages.map((message) => message.MessageStream ?? "");
        },
      }),
      500,
      "as-newsletter-stream",
    );
    const run = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-custom-stream" }),
    );

    await orchestrator.freeze(run.id, new Date("2026-05-15T12:00:00.000Z"));
    await orchestrator.processSendRequest(run.id);

    expect(streams).toEqual(["as-newsletter-stream"]);
  });

  it("keeps newsletter-subscriber metadata within Postmark's field limits", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await context.db.insert(newsletterSubscribers).values({
      id: "11111111-1111-1111-1111-111111111111",
      email: "subscriber@example.org",
      firstName: null,
      status: "subscribed",
      source: "mailchimp_import",
    });

    let metadata: readonly Readonly<Record<string, string>>[] = [];
    const { campaigns, orchestrator } = createOrchestrator(
      context,
      createMockPostmarkClient({
        onBatch(messages) {
          metadata = messages.map((message) => message.Metadata ?? {});
        },
      }),
    );
    const run = await campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-newsletter-metadata",
        kind: "newsletter",
        launchType: "html_email",
        projectId: null,
        fromEmail: "info@adventurescientists.org",
        bodyHtmlTemplate: "<p>Hi {{firstName}},</p>",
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
      }),
    );
    await campaigns.audienceSnapshots.bulkInsert(run.id, [
      {
        id: "snapshot-newsletter-metadata",
        contactId: null,
        newsletterSubscriberId: "11111111-1111-1111-1111-111111111111",
        frozenEmail: "subscriber@example.org",
        frozenFirstName: null,
        frozenProjectName: null,
        frozenProjectId: null,
        frozenAliasEmail: null,
        unsubscribeToken: "token-newsletter-metadata",
        deliveryStatus: "pending",
      },
    ]);
    await campaigns.campaignRuns.transitionState(run.id, "draft", "scheduled", {
      audienceSize: 1,
      scheduledAt: "2026-05-15T12:00:00.000Z",
    });

    await orchestrator.processSendRequest(run.id);

    expect(metadata).toEqual([
      {
        campaignRunId: "run-newsletter-metadata",
        audienceSnapshotId: "snapshot-newsletter-metadata",
        newsletterSubId: "11111111-1111-1111-1111-111111111111",
      },
    ]);
    // Past these limits Postmark rejects the whole message (ErrorCode 300).
    for (const fields of metadata) {
      for (const [name, value] of Object.entries(fields)) {
        expect(name.length).toBeLessThanOrEqual(20);
        expect(value.length).toBeLessThanOrEqual(80);
      }
    }
  });

  it("requests open and link tracking so Postmark emits Open/Click events", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 1);

    let trackOpens: readonly (boolean | undefined)[] = [];
    let trackLinks: readonly (string | undefined)[] = [];
    const { campaigns, orchestrator } = createOrchestrator(
      context,
      createMockPostmarkClient({
        onBatch(messages) {
          trackOpens = messages.map((message) => message.TrackOpens);
          trackLinks = messages.map((message) => message.TrackLinks);
        },
      }),
      500,
    );
    const run = await campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-tracking-flags" }),
    );

    await orchestrator.freeze(run.id, new Date("2026-05-15T12:00:00.000Z"));
    await orchestrator.processSendRequest(run.id);

    expect(trackOpens).toEqual([true]);
    expect(trackLinks).toEqual(["HtmlAndText"]);
  });

  it("schedules a configured non-cancelled resend when the parent completes", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 1);
    const scheduled: { childRunId: string; runAt: Date }[] = [];
    const now = new Date("2026-10-14T12:00:00.000Z");
    const runtime = createOrchestrator(context, createMockPostmarkClient({}), 500, undefined, {
      now: () => now,
      scheduleResend: (childRunId, runAt) => {
        scheduled.push({ childRunId, runAt });
        return Promise.resolve();
      },
    });
    const parent = await runtime.campaigns.campaignRuns.create(buildDraftInput({ id: "run-parent-resend" }));
    const child = await runtime.campaigns.campaignRuns.create(buildDraftInput({
      id: "run-child-resend", resendOfRunId: parent.id, resendDelayDays: 3,
      subjectTemplate: "A reminder", subjectTemplateB: null, abTestEnabled: false,
    }));

    await runtime.orchestrator.freeze(parent.id, now);
    await runtime.orchestrator.processSendRequest(parent.id);

    expect(scheduled).toEqual([{ childRunId: child.id, runAt: new Date("2026-10-17T12:00:00.000Z") }]);
    await expect(context.repositories.auditEvidence.listByEntity({ entityType: "campaign_run", entityId: child.id })).resolves.toContainEqual(
      expect.objectContaining({ action: "campaign_run.resend_scheduled" }),
    );
  });

  it("does not schedule a cancelled resend when the parent completes", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 1);
    const scheduled: string[] = [];
    const runtime = createOrchestrator(context, createMockPostmarkClient({}), 500, undefined, {
      scheduleResend: (childRunId) => {
        scheduled.push(childRunId);
        return Promise.resolve();
      },
    });
    const parent = await runtime.campaigns.campaignRuns.create(buildDraftInput({ id: "run-parent-cancelled-resend" }));
    const child = await runtime.campaigns.campaignRuns.create(buildDraftInput({
      id: "run-child-cancelled-resend", resendOfRunId: parent.id, resendDelayDays: 3,
    }));
    await runtime.campaigns.campaignRuns.transitionState(child.id, "draft", "cancelled", {
      cancelledAt: "2026-10-14T12:00:00.000Z", cancelledReason: "Cancelled",
    });

    await runtime.orchestrator.freeze(parent.id, new Date("2026-10-14T12:00:00.000Z"));
    await runtime.orchestrator.processSendRequest(parent.id);
    expect(scheduled).toEqual([]);
  });

  it("refuses to freeze an automatic resend outside the resend job", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 3);
    const runtime = createOrchestrator(context, createMockPostmarkClient({}));
    const parent = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-parent-guard" }),
    );
    const child = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-child-guard",
        resendOfRunId: parent.id,
        resendDelayDays: 3,
      }),
    );

    await expect(
      runtime.orchestrator.freeze(child.id, new Date("2026-10-14T12:00:00.000Z")),
    ).rejects.toThrow("frozen only by the resend job");
    await expect(
      runtime.campaigns.audienceSnapshots.listForRun(child.id),
    ).resolves.toEqual([]);
  });

  it("cancels a pending resend when its parent is cancelled", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    const runtime = createOrchestrator(context, createMockPostmarkClient({}));
    const parent = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-parent-cancel" }),
    );
    const child = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-child-cancel",
        resendOfRunId: parent.id,
        resendDelayDays: 2,
      }),
    );

    await runtime.orchestrator.cancel(parent.id, "operator_cancelled");

    await expect(
      runtime.campaigns.campaignRuns.findById(child.id),
    ).resolves.toMatchObject({ state: "cancelled" });
  });

  it("stops between batches when the run is cancelled mid-send", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 50);
    let orchestratorRef: ReturnType<typeof createOrchestrator>["orchestrator"] | null =
      null;
    let batchCalls = 0;
    const postmarkClient = createMockPostmarkClient({
      onBatch: async () => {
        batchCalls += 1;
        if (batchCalls === 2 && orchestratorRef !== null) {
          await orchestratorRef.cancel("run-cancel-mid-send", "operator_cancelled");
        }
      },
    });
    const runtime = createOrchestrator(context, postmarkClient, 10);
    orchestratorRef = runtime.orchestrator;
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-cancel-mid-send" }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    await runtime.orchestrator.processSendRequest(run.id);

    const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    const refreshedRun = await runtime.campaigns.campaignRuns.findById(run.id);

    expect(
      snapshots.filter((snapshot) => snapshot.deliveryStatus === "sent"),
    ).toHaveLength(20);
    expect(
      snapshots.filter((snapshot) => snapshot.deliveryStatus === "pending"),
    ).toHaveLength(30);
    expect(refreshedRun?.state).toBe("cancelled");
    expect(refreshedRun?.cancelledReason).toBe("operator_cancelled");
  });

  it("paces large audiences, resumes from pending snapshots, and completes the final chunk", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 50);
    const now = new Date("2026-05-15T12:00:00.000Z");
    const continuations: { readonly runId: string; readonly runAt: Date }[] = [];
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({}),
      10,
      undefined,
      {
        pacing: {
          thresholdRecipients: 25,
          batchesPerExecution: 2,
          intervalMs: 5 * 60 * 1000,
        },
        scheduleContinuation: (runId, runAt) => {
          continuations.push({ runId, runAt });
          return Promise.resolve();
        },
        now: () => now,
      },
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-paced-send" }),
    );

    await runtime.orchestrator.freeze(run.id, now);
    await runtime.orchestrator.processSendRequest(run.id);

    let snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    expect(snapshots.filter((snapshot) => snapshot.deliveryStatus === "sent")).toHaveLength(
      20,
    );
    expect(
      snapshots.filter((snapshot) => snapshot.deliveryStatus === "pending"),
    ).toHaveLength(30);
    await expect(runtime.campaigns.campaignRuns.findById(run.id)).resolves.toMatchObject({
      state: "sending",
    });
    expect(continuations).toEqual([
      {
        runId: run.id,
        runAt: new Date("2026-05-15T12:05:00.000Z"),
      },
    ]);
    const chunkAudit = (
      await context.repositories.auditEvidence.listByEntity({
        entityType: "campaign_run",
        entityId: run.id,
      })
    ).find((entry) => entry.action === "campaign_run.chunk_scheduled");
    expect(chunkAudit?.metadataJson).toEqual({
      detail: "Scheduled the next paced send chunk.",
      remainingCount: 30,
      nextRunAt: "2026-05-15T12:05:00.000Z",
    });

    await runtime.orchestrator.processSendRequest(run.id);
    snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    expect(snapshots.filter((snapshot) => snapshot.deliveryStatus === "sent")).toHaveLength(
      40,
    );
    expect(
      snapshots.filter((snapshot) => snapshot.deliveryStatus === "pending"),
    ).toHaveLength(10);
    expect(continuations).toHaveLength(2);

    await runtime.orchestrator.processSendRequest(run.id);
    snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    expect(snapshots.every((snapshot) => snapshot.deliveryStatus === "sent")).toBe(
      true,
    );
    await expect(runtime.campaigns.campaignRuns.findById(run.id)).resolves.toMatchObject({
      state: "complete",
    });
    expect(continuations).toHaveLength(2);
  });

  it("does not send or reschedule a paced run cancelled between chunks", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 30);
    let sentCount = 0;
    const continuations: string[] = [];
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({
        onBatch(messages) {
          sentCount += messages.length;
        },
      }),
      10,
      undefined,
      {
        pacing: {
          thresholdRecipients: 1,
          batchesPerExecution: 1,
          intervalMs: 5 * 60 * 1000,
        },
        scheduleContinuation: (runId) => {
          continuations.push(runId);
          return Promise.resolve();
        },
      },
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-paced-cancelled-between-chunks" }),
    );

    await runtime.orchestrator.freeze(run.id, new Date("2026-05-15T12:00:00.000Z"));
    await runtime.orchestrator.processSendRequest(run.id);
    await runtime.orchestrator.cancel(run.id, "operator_cancelled");
    await runtime.orchestrator.processSendRequest(run.id);

    expect(sentCount).toBe(10);
    expect(continuations).toEqual([run.id]);
    await expect(runtime.campaigns.campaignRuns.findById(run.id)).resolves.toMatchObject({
      state: "cancelled",
    });
  });

  it("does not pace runs at the recipient threshold", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 20);
    const continuations: string[] = [];
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({}),
      10,
      undefined,
      {
        pacing: {
          thresholdRecipients: 20,
          batchesPerExecution: 1,
          intervalMs: 5 * 60 * 1000,
        },
        scheduleContinuation: (runId) => {
          continuations.push(runId);
          return Promise.resolve();
        },
      },
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-at-pacing-threshold" }),
    );

    await runtime.orchestrator.freeze(run.id, new Date("2026-05-15T12:00:00.000Z"));
    await runtime.orchestrator.processSendRequest(run.id);

    const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    expect(snapshots.every((snapshot) => snapshot.deliveryStatus === "sent")).toBe(
      true,
    );
    expect(continuations).toEqual([]);
    await expect(runtime.campaigns.campaignRuns.findById(run.id)).resolves.toMatchObject({
      state: "complete",
    });
  });

  it("keeps large runs unpaced when pacing is not configured", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 30);
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({}),
      10,
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-unpaced-without-configuration" }),
    );

    await runtime.orchestrator.freeze(run.id, new Date("2026-05-15T12:00:00.000Z"));
    await runtime.orchestrator.processSendRequest(run.id);

    const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    expect(snapshots.every((snapshot) => snapshot.deliveryStatus === "sent")).toBe(
      true,
    );
    await expect(runtime.campaigns.campaignRuns.findById(run.id)).resolves.toMatchObject({
      state: "complete",
    });
  });

  it("retries pending rows cleanly after a batch failure", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 50);
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({ throwOnCall: [2] }),
      20,
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-worker-restart", launchType: "html_email" }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    await expect(runtime.orchestrator.processSendRequest(run.id)).rejects.toThrow(
      "Simulated batch failure on call 2.",
    );

    expect(
      (await runtime.campaigns.audienceSnapshots.listForRun(run.id)).filter(
        (snapshot) => snapshot.deliveryStatus === "pending",
      ),
    ).toHaveLength(30);

    const storeRendered = vi.spyOn(
      runtime.campaigns.broadcastWebVersions,
      "storeRendered",
    );

    await runtime.orchestrator.processSendRequest(run.id);

    const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    const refreshedRun = await runtime.campaigns.campaignRuns.findById(run.id);

    expect(snapshots.every((snapshot) => snapshot.deliveryStatus === "sent")).toBe(
      true,
    );
    expect(refreshedRun?.state).toBe("complete");
    expect(storeRendered).not.toHaveBeenCalled();
  });

  it("never resends a batch whose Postmark outcome is unknown", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 50);
    const submitted: string[] = [];
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({
        unknownOutcomeOnCall: [2],
        onBatch(messages) {
          submitted.push(...messages.map((message) => message.To));
        },
      }),
      20,
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-unknown-outcome", launchType: "html_email" }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    await expect(runtime.orchestrator.processSendRequest(run.id)).rejects.toThrow(
      /no readable answer for a batch of 20/,
    );

    let snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    const byStatus = (status: string) =>
      snapshots.filter((snapshot) => snapshot.deliveryStatus === status);
    expect(byStatus("sent")).toHaveLength(20);
    expect(byStatus("failed")).toHaveLength(20);
    expect(byStatus("pending")).toHaveLength(10);
    expect(byStatus("failed").every((snapshot) => snapshot.providerMessageId === null)).toBe(true);
    const unknownBatch = new Set(submitted.slice(20, 40));

    const audit = (
      await context.repositories.auditEvidence.listByEntity({
        entityType: "campaign_run",
        entityId: run.id,
      })
    ).find((entry) => entry.action === "campaign_run.batch_outcome_unknown");
    expect(audit?.metadataJson).toMatchObject({ batchSize: 20 });

    // What a graphile-worker job retry does: run the same request again.
    await runtime.orchestrator.processSendRequest(run.id);

    expect(submitted).toHaveLength(50);
    expect(new Set(submitted).size).toBe(50);
    expect(submitted.slice(40).some((email) => unknownBatch.has(email))).toBe(false);
    snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    expect(byStatus("sent")).toHaveLength(30);
    expect(byStatus("failed")).toHaveLength(20);
    expect(byStatus("pending")).toHaveLength(0);
    expect((await runtime.campaigns.campaignRuns.findById(run.id))?.state).toBe(
      "complete",
    );
  });

  it("marks a recipient failed when Postmark's answer has no result for it", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 3);
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({ dropLastResult: true }),
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-missing-result", launchType: "html_email" }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    await runtime.orchestrator.processSendRequest(run.id);

    const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    expect(
      snapshots.filter((snapshot) => snapshot.deliveryStatus === "sent"),
    ).toHaveLength(2);
    expect(
      snapshots.filter((snapshot) => snapshot.deliveryStatus === "failed"),
    ).toHaveLength(1);
    expect((await runtime.campaigns.campaignRuns.findById(run.id))?.state).toBe(
      "complete",
    );
  });

  it("re-checks exclusions at delivery time and suppresses opted-out recipients", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    const contactIds = await seedAudience(context, 1);
    const contactId = contactIds[0];
    if (contactId === undefined) {
      throw new Error("seedAudience did not return any contacts.");
    }
    const runtime = createOrchestrator(context, createMockPostmarkClient({}));
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-delivery-recheck" }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    await runtime.campaigns.contactConsent.recordOptOut(
      contactId,
      { type: "project", id: "project-1" },
      "recipient_click",
      run.id,
    );
    await runtime.orchestrator.processSendRequest(run.id);

    const [snapshot] = await runtime.campaigns.audienceSnapshots.listForRun(run.id);

    expect(snapshot?.deliveryStatus).toBe("suppressed_at_send");
  });

  it("re-checks newsletter suppressions at delivery time", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await context.db.insert(newsletterSubscribers).values({
      id: "22222222-2222-2222-2222-222222222222",
      email: "subscriber@example.org",
      firstName: "Subscriber",
      status: "subscribed",
      source: "mailchimp_import",
    });
    const sendBatch = vi.fn();
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({ onBatch: sendBatch }),
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-newsletter-delivery-recheck",
        kind: "newsletter",
        launchType: "html_email",
        projectId: null,
        fromEmail: "info@adventurescientists.org",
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
      }),
    );

    await runtime.campaigns.audienceSnapshots.bulkInsert(run.id, [
      {
        id: "snapshot-newsletter-delivery-recheck",
        contactId: null,
        newsletterSubscriberId: "22222222-2222-2222-2222-222222222222",
        frozenEmail: "subscriber@example.org",
        frozenFirstName: "Subscriber",
        frozenProjectName: null,
        frozenProjectId: null,
        frozenAliasEmail: null,
        unsubscribeToken: "token-newsletter-delivery-recheck",
        deliveryStatus: "pending",
      },
    ]);
    await runtime.campaigns.campaignRuns.transitionState(run.id, "draft", "scheduled", {
      audienceSize: 1,
      scheduledAt: new Date().toISOString(),
    });
    await runtime.campaigns.newsletterSuppressions.upsert({
      email: "subscriber@example.org",
      reason: "unsubscribed",
      source: "recipient_click",
    });
    await runtime.orchestrator.processSendRequest(run.id);

    const [snapshot] = await runtime.campaigns.audienceSnapshots.listForRun(run.id);

    expect(snapshot?.deliveryStatus).toBe("suppressed_at_send");
    expect(sendBatch).not.toHaveBeenCalled();
  });

  it("renders subject A and subject B per recipient variant assignment", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedProjectContact(context, {
      id: "contact-taylor",
      email: "taylor@example.org",
      displayName: "Taylor",
    });
    await seedProjectContact(context, {
      id: "contact-jordan",
      email: "jordan@example.org",
      displayName: "Jordan",
    });
    let sentMessages:
      | readonly {
          readonly To: string;
          readonly Subject?: string;
        }[]
      | undefined;
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({
        onBatch(messages) {
          sentMessages = messages;
        },
      }),
      2,
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-ab-subject-send",
        subjectTemplate: "Hello {{firstName}}",
        subjectTemplateB: "Hello {{projectName}}",
        abTestEnabled: true,
      }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);

    await runtime.orchestrator.processSendRequest(run.id);

    const subjectsByEmail = new Map(
      (sentMessages ?? []).map((message) => [
        message.To,
        message.Subject ?? null,
      ]),
    );

    expect(
      new Set(snapshots.map((snapshot) => snapshot.subjectVariant)),
    ).toEqual(new Set(["a", "b"]));
    for (const snapshot of snapshots) {
      expect(subjectsByEmail.get(snapshot.frozenEmail)).toBe(
        snapshot.subjectVariant === "b"
          ? "Hello Project One"
          : `Hello ${snapshot.frozenFirstName ?? ""}`,
      );
    }
  });

  it("uses the primary subject for non-A/B sends", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedProjectContact(context, {
      id: "contact-single",
      email: "single@example.org",
      displayName: "Taylor",
    });
    let sentMessages:
      | readonly {
          readonly To: string;
          readonly Subject?: string;
        }[]
      | undefined;
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({
        onBatch(messages) {
          sentMessages = messages;
        },
      }),
      1,
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-single-subject-send",
        subjectTemplate: "Hello {{firstName}}",
        subjectTemplateB: "Unused B subject",
        abTestEnabled: false,
      }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    const [snapshot] = await runtime.campaigns.audienceSnapshots.listForRun(run.id);

    await runtime.orchestrator.processSendRequest(run.id);

    expect(snapshot?.subjectVariant).toBeNull();
    expect(sentMessages?.[0]?.Subject).toBe("Hello Taylor");
  });

  it("freezes csv uploads through project exclusions and keeps newsletter-only opt-outs", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    // recordOptOut stamps optedOutAt with wall-clock now, and the freeze only
    // counts consent recorded at or before freezeAt (isOptedOut filters on
    // lte(optedOutAt, at)). freezeAt must therefore sit after those writes —
    // a hardcoded date silently stops excluding opt-outs once real time
    // passes it, which is how this test began failing on 2026-08-15.
    const freezeAt = new Date(Date.now() + 60_000);
    await seedProject(context);
    await seedProjectContact(context, {
      id: "contact-all-opt-out",
      email: "all-opt-out@example.org",
      displayName: "Global Opt Out",
    });
    await seedProjectContact(context, {
      id: "contact-newsletter-only",
      email: "newsletter-only@example.org",
      displayName: "Newsletter Only",
    });
    const runtime = createOrchestrator(context, createMockPostmarkClient({}));
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({
        id: "run-csv-freeze",
        fromEmail: "project-one@example.org",
        replyToEmail: "project-one@example.org",
        audienceCriteria: {
          projectId: "project-1",
          projectIds: ["project-1"],
          statuses: [],
          contactIds: [],
          newsletterSubscriberIds: [],
          expeditionIds: [],
          lastActivityWindow: "all_time",
          hasReplied: "either",
          hasClicked: "either",
          initialFilter: "csv_upload",
        },
      }),
    );
    await seedUploadedRecipients(context, run.id, [
      {
        email: "suppressed@example.org",
        firstName: "Suppressed",
        lastName: null,
      },
      {
        email: "all-opt-out@example.org",
        firstName: "Global",
        lastName: "Opt Out",
      },
      {
        email: "newsletter-only@example.org",
        firstName: "Newsletter",
        lastName: "Only",
      },
      {
        email: "new-person@example.org",
        firstName: "New",
        lastName: "Person",
      },
    ]);
    await runtime.campaigns.suppressionList.upsertFromBounce(
      "suppressed@example.org",
      "hard_bounce",
      "pm-suppressed",
      freezeAt,
    );
    await runtime.campaigns.contactConsent.recordOptOut(
      "contact-all-opt-out",
      { type: "all" },
      "recipient_click",
      run.id,
    );
    await runtime.campaigns.contactConsent.recordOptOut(
      "contact-newsletter-only",
      { type: "newsletter" },
      "recipient_click",
      run.id,
    );

    await expect(
      runtime.orchestrator.freeze(run.id, freezeAt),
    ).resolves.toEqual({
      audienceSize: 2,
      excludedCount: 2,
      excludedByReason: {},
    });

    const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
    const refreshedRun = await runtime.campaigns.campaignRuns.findById(run.id);
    const snapshotsByEmail = new Map(
      snapshots.map((snapshot) => [snapshot.frozenEmail, snapshot] as const),
    );

    expect(snapshots).toHaveLength(2);
    expect(refreshedRun?.audienceSize).toBe(2);
    expect(snapshotsByEmail.has("suppressed@example.org")).toBe(false);
    expect(snapshotsByEmail.has("all-opt-out@example.org")).toBe(false);
    expect(snapshotsByEmail.get("newsletter-only@example.org")).toMatchObject({
      contactId: "contact-newsletter-only",
      newsletterSubscriberId: null,
      frozenFirstName: "Newsletter",
      frozenProjectId: "project-1",
      frozenProjectName: "Project One",
      frozenAliasEmail: "project-one@example.org",
    });
    expect(snapshotsByEmail.get("new-person@example.org")).toMatchObject({
      contactId: null,
      newsletterSubscriberId: null,
      frozenFirstName: "New",
      frozenProjectId: "project-1",
      frozenProjectName: "Project One",
      frozenAliasEmail: "project-one@example.org",
    });
  });

  it("marks a single 4xx-like recipient response failed while continuing the rest", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context);
    await seedAudience(context, 3);
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({
        resultFor: (email) =>
          email === "contact-02@example.org"
            ? {
                errorCode: 300,
                message: "Inactive recipient.",
              }
            : {
                errorCode: 0,
                message: "OK",
              },
      }),
      3,
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-single-recipient-failure" }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    await runtime.orchestrator.processSendRequest(run.id);

    const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);

    expect(
      snapshots.find((snapshot) => snapshot.frozenEmail === "contact-02@example.org")
        ?.deliveryStatus,
    ).toBe("failed");
    expect(
      snapshots.filter((snapshot) => snapshot.deliveryStatus === "sent"),
    ).toHaveLength(2);
  });

  it("appends the alias signature and hidden Postmark placeholder to sent bodies", async () => {
    const context = await createTestStage1Context();
    contexts.push(context);
    await seedProject(context, {
      signature: "Thanks,\n{{firstName}} Team",
    });
    await seedAudience(context, 1);
    let capturedMessage:
      | {
          readonly HtmlBody?: string;
          readonly TextBody?: string;
        }
      | undefined;
    const runtime = createOrchestrator(
      context,
      createMockPostmarkClient({
        onBatch(messages) {
          capturedMessage = messages[0];
        },
      }),
      1,
    );
    const run = await runtime.campaigns.campaignRuns.create(
      buildDraftInput({ id: "run-signature-and-placeholder" }),
    );

    await runtime.orchestrator.freeze(
      run.id,
      new Date("2026-05-15T12:00:00.000Z"),
    );
    await runtime.orchestrator.processSendRequest(run.id);

    expect(capturedMessage).toBeDefined();
    const htmlBody = capturedMessage?.HtmlBody ?? "";
    const textBody = capturedMessage?.TextBody ?? "";
    expect(htmlBody).toContain(
      '<p>Project One</p><p style="margin-top:16px;">Thanks,<br>Volunteer Team</p><hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0 16px;">',
    );
    expect(textBody).toContain(
      "project-one@example.org\n\nThanks,\nVolunteer Team\n\nUnsubscribe from project-one emails · Unsubscribe from all Adventure Scientists emails",
    );
    expect(htmlBody.match(/\{\{\{ pm:unsubscribe \}\}\}/gu)).toHaveLength(1);
  });

  describe("audience composition", () => {
    const subscriberIds = {
      ana: "33333333-3333-3333-3333-333333333331",
      bo: "33333333-3333-3333-3333-333333333332",
      cy: "33333333-3333-3333-3333-333333333333",
    };

    async function seedThreeSubscribers(context: Stage1Context) {
      await seedNewsletterSubscriber(context, subscriberIds.ana, "ana@example.org");
      await seedNewsletterSubscriber(context, subscriberIds.bo, "bo@example.org");
      await seedNewsletterSubscriber(context, subscriberIds.cy, "cy@example.org");
    }

    function newsletterDraft(
      id: string,
      audienceCriteria: CreateDraftInput["audienceCriteria"],
    ): CreateDraftInput {
      return buildDraftInput({
        id,
        kind: "newsletter",
        launchType: "html_email",
        projectId: null,
        fromEmail: "donate@adventurescientists.org",
        audienceCriteria,
      });
    }

    it("narrows a newsletter run to the chosen Salesforce campaigns, never reaching non-subscribers", async () => {
      const context = await createTestStage1Context();
      contexts.push(context);
      await seedThreeSubscribers(context);
      await seedSalesforceList(context, "campaign:701A", "campaign", [
        "ana@example.org",
        "cy@example.org",
        "not-a-subscriber@example.org",
      ]);
      const runtime = createOrchestrator(
        context,
        createMockPostmarkClient({}),
        500,
        undefined,
        { withComposition: true },
      );
      const run = await runtime.campaigns.campaignRuns.create(
        newsletterDraft(
          "run-salesforce-lists",
          buildNewsletterCriteria({
            initialFilter: "salesforce_lists",
            salesforceListIds: ["campaign:701A"],
          }),
        ),
      );

      await expect(
        runtime.orchestrator.freeze(run.id, new Date("2026-10-14T13:00:00.000Z")),
      ).resolves.toMatchObject({ audienceSize: 2 });
      const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
      expect(snapshots.map((snapshot) => snapshot.frozenEmail).sort()).toEqual([
        "ana@example.org",
        "cy@example.org",
      ]);
    });

    it("removes excluded lists before the consent check and counts each reason", async () => {
      const context = await createTestStage1Context();
      contexts.push(context);
      await seedThreeSubscribers(context);
      await seedSalesforceList(context, "insiders", "insiders", ["bo@example.org"]);
      const runtime = createOrchestrator(
        context,
        createMockPostmarkClient({}),
        500,
        undefined,
        { withComposition: true },
      );
      await runtime.campaigns.newsletterSuppressions.upsert({
        email: "cy@example.org",
        reason: "unsubscribed",
        source: "recipient_click",
      });
      const run = await runtime.campaigns.campaignRuns.create(
        newsletterDraft(
          "run-exclude-insiders",
          buildNewsletterCriteria({
            initialFilter: "all_available",
            exclusions: {
              salesforceListIds: ["insiders"],
              useUploadedExclusions: false,
              previousRuns: [],
            },
          }),
        ),
      );

      const frozen = await runtime.orchestrator.freeze(
        run.id,
        new Date("2026-10-14T13:00:00.000Z"),
      );

      expect(frozen.excludedByReason).toEqual({ "salesforce_list:insiders": 1 });
      const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
      expect(snapshots.map((snapshot) => snapshot.frozenEmail)).toEqual([
        "ana@example.org",
      ]);
    });

    it("refuses to freeze a Salesforce-list run without the audience-set loader", async () => {
      const context = await createTestStage1Context();
      contexts.push(context);
      await seedThreeSubscribers(context);
      const runtime = createOrchestrator(context, createMockPostmarkClient({}));
      const run = await runtime.campaigns.campaignRuns.create(
        newsletterDraft(
          "run-no-loader",
          buildNewsletterCriteria({
            initialFilter: "salesforce_lists",
            salesforceListIds: ["campaign:701A"],
          }),
        ),
      );

      await expect(
        runtime.orchestrator.freeze(run.id, new Date("2026-10-14T13:00:00.000Z")),
      ).rejects.toThrow("needs audience sets");
      await expect(
        runtime.campaigns.audienceSnapshots.listForRun(run.id),
      ).resolves.toEqual([]);
    });

    it("refuses to freeze a Salesforce-list run with no campaign selected", async () => {
      const context = await createTestStage1Context();
      contexts.push(context);
      await seedThreeSubscribers(context);
      const runtime = createOrchestrator(
        context,
        createMockPostmarkClient({}),
        500,
        undefined,
        { withComposition: true },
      );
      const run = await runtime.campaigns.campaignRuns.create(
        newsletterDraft(
          "run-empty-selection",
          buildNewsletterCriteria({ initialFilter: "salesforce_lists" }),
        ),
      );

      await expect(
        runtime.orchestrator.freeze(run.id, new Date("2026-10-14T13:00:00.000Z")),
      ).rejects.toThrow("none are selected");
    });
  });
  describe("audience narrowing matches the wizard", () => {
    async function seedStates(
      campaigns: ReturnType<typeof createStage5RepositoryBundle>,
      states: Readonly<Record<string, "OR" | "WA" | null>>,
    ) {
      await campaigns.salesforceContactStates.replaceAll(
        Object.entries(states).map(([normalizedEmail, stateCode], index) => ({
          normalizedEmail,
          stateCode,
          rawState: stateCode,
          hasOptedOutOfEmail: false,
          salesforceContactId: `003state${String(index)}`,
          salesforceLastModifiedAt: new Date("2026-11-01T00:00:00.000Z"),
        })),
        new Date("2026-11-10T00:00:00.000Z"),
      );
    }

    it("freezes a state-filtered project run to the chosen states only", async () => {
      const context = await createTestStage1Context();
      contexts.push(context);
      await seedProject(context);
      await seedAudience(context, 4);
      const runtime = createOrchestrator(context, createMockPostmarkClient({}));
      await seedStates(runtime.campaigns, {
        "contact-01@example.org": "OR",
        "contact-02@example.org": "WA",
        "contact-03@example.org": null,
        "contact-04@example.org": "OR",
      });
      const run = await runtime.campaigns.campaignRuns.create(
        buildDraftInput({
          id: "run-states",
          audienceCriteria: buildAudienceCriteria({ states: ["OR"] }),
        }),
      );

      await expect(
        runtime.orchestrator.preview(run.id, new Date("2026-11-10T13:00:00.000Z")),
      ).resolves.toMatchObject({ total: 2 });
      await expect(
        runtime.orchestrator.freeze(run.id, new Date("2026-11-10T13:00:00.000Z")),
      ).resolves.toMatchObject({ audienceSize: 2 });
      const snapshots = await runtime.campaigns.audienceSnapshots.listForRun(run.id);
      expect(snapshots.map((snapshot) => snapshot.frozenEmail).sort()).toEqual([
        "contact-01@example.org",
        "contact-04@example.org",
      ]);
    });

    it("refuses to freeze a state-filtered run without the state lookup", async () => {
      const context = await createTestStage1Context();
      contexts.push(context);
      await seedProject(context);
      await seedAudience(context, 2);
      const runtime = createOrchestrator(context, createMockPostmarkClient({}), 500, undefined, {
        withoutResidenceStates: true,
      });
      const run = await runtime.campaigns.campaignRuns.create(
        buildDraftInput({
          id: "run-states-no-lookup",
          audienceCriteria: buildAudienceCriteria({ states: ["OR"] }),
        }),
      );

      await expect(
        runtime.orchestrator.freeze(run.id, new Date("2026-11-10T13:00:00.000Z")),
      ).rejects.toThrow("filtered by state");
      await expect(
        runtime.campaigns.audienceSnapshots.listForRun(run.id),
      ).resolves.toEqual([]);
    });

    it("freezes nobody for a specific-people run with nobody picked", async () => {
      const context = await createTestStage1Context();
      contexts.push(context);
      await seedProject(context);
      await seedAudience(context, 3);
      const runtime = createOrchestrator(context, createMockPostmarkClient({}));
      const run = await runtime.campaigns.campaignRuns.create(
        buildDraftInput({
          id: "run-specific-empty",
          audienceCriteria: buildAudienceCriteria({ initialFilter: "specific", states: ["OR"] }),
        }),
      );

      await expect(
        runtime.orchestrator.freeze(run.id, new Date("2026-11-10T13:00:00.000Z")),
      ).resolves.toMatchObject({ audienceSize: 0 });
      await expect(
        runtime.campaigns.audienceSnapshots.listForRun(run.id),
      ).resolves.toEqual([]);
    });

    it("ignores the state filter for hand-picked people", async () => {
      const context = await createTestStage1Context();
      contexts.push(context);
      await seedProject(context);
      const contactIds = await seedAudience(context, 3);
      const runtime = createOrchestrator(context, createMockPostmarkClient({}));
      const run = await runtime.campaigns.campaignRuns.create(
        buildDraftInput({
          id: "run-specific-picked",
          audienceCriteria: buildAudienceCriteria({
            initialFilter: "specific",
            contactIds: [contactIds[1] ?? ""],
            states: ["OR"],
          }),
        }),
      );

      await expect(
        runtime.orchestrator.freeze(run.id, new Date("2026-11-10T13:00:00.000Z")),
      ).resolves.toMatchObject({ audienceSize: 1 });
    });
  });
});
