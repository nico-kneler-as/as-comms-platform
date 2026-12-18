import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CreateDraftInput } from "@as-comms/contracts";

import { createStage5RepositoryBundle } from "../src/index.js";
import { createTestStage1Context, type TestStage1Context } from "./helpers.js";

function buildDraftInput(
  id: string,
  overrides: Partial<CreateDraftInput> = {},
): CreateDraftInput {
  return {
    id,
    kind: "project",
    launchType: "normal_email",
    projectId: "project-1",
    name: "December update (internal)",
    fromEmail: "project@example.org",
    fromName: "Adventure Scientists",
    replyToEmail: "project@example.org",
    subjectTemplate: "December notes for {{firstName}}",
    bodyHtmlTemplate: "<p>Hello</p>",
    bodyTextTemplate: "Hello",
    bodyDesignJson: null,
    preheader: null,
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
    },
    audienceSize: 2,
    createdByUserId: null,
    lastEditedByUserId: null,
    ...overrides,
  };
}

async function seedContact(context: TestStage1Context, contactId: string) {
  await context.repositories.contacts.upsert({
    id: contactId,
    salesforceContactId: null,
    displayName: contactId,
    primaryEmail: `${contactId}@example.org`,
    primaryPhone: null,
    createdAt: "2026-12-01T12:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
  });
}

function snapshot(input: {
  readonly id: string;
  readonly contactId: string;
  readonly providerMessageId: string | null;
  readonly subjectVariant?: "a" | "b" | null;
}) {
  return {
    id: input.id,
    contactId: input.contactId,
    newsletterSubscriberId: null,
    frozenEmail: `${input.contactId}@example.org`,
    frozenFirstName: input.contactId === "contact-1" ? "Julie" : "Sam",
    frozenProjectName: "PNW Biodiversity",
    frozenProjectId: "project-1",
    frozenAliasEmail: "project@example.org",
    unsubscribeToken: `token-${input.id}`,
    deliveryStatus: "delivered" as const,
    providerMessageId: input.providerMessageId,
    subjectVariant: input.subjectVariant ?? null,
  };
}

describe("broadcast timeline links", () => {
  let context: TestStage1Context;

  beforeEach(async () => {
    context = await createTestStage1Context();
    await context.repositories.projectDimensions.upsert({
      projectId: "project-1",
      projectName: "PNW Biodiversity",
      projectAlias: "pnwbio",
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
    await seedContact(context, "contact-1");
    await seedContact(context, "contact-2");

    const campaigns = createStage5RepositoryBundle(context.db);
    await campaigns.campaignRuns.create(
      buildDraftInput("run-1", { subjectTemplateB: "Variant B subject" }),
    );
    await campaigns.audienceSnapshots.bulkInsert("run-1", [
      snapshot({
        id: "snap-1",
        contactId: "contact-1",
        providerMessageId: "pm-1",
      }),
      snapshot({
        id: "snap-2",
        contactId: "contact-2",
        providerMessageId: "pm-2",
        subjectVariant: "b",
      }),
    ]);
  });

  afterEach(async () => {
    await context.dispose();
  });

  it("links Postmark MessageIDs to their run and the subject each recipient got", async () => {
    const links =
      await context.repositories.broadcastTimelineLinks?.listByProviderMessageIds(
        ["pm-1", "pm-2", "pm-unknown", " "],
      );

    expect(
      [...(links ?? [])].sort((left, right) =>
        left.providerMessageId.localeCompare(right.providerMessageId),
      ),
    ).toEqual([
      {
        providerMessageId: "pm-1",
        campaignRunId: "run-1",
        runName: "December update (internal)",
        subjectTemplate: "December notes for {{firstName}}",
        frozenFirstName: "Julie",
        frozenProjectName: "PNW Biodiversity",
        frozenAliasEmail: "project@example.org",
      },
      {
        providerMessageId: "pm-2",
        campaignRunId: "run-1",
        runName: "December update (internal)",
        subjectTemplate: "Variant B subject",
        frozenFirstName: "Sam",
        frozenProjectName: "PNW Biodiversity",
        frozenAliasEmail: "project@example.org",
      },
    ]);
  });

  it("finds the snapshot one contact got in one run", async () => {
    const campaigns = createStage5RepositoryBundle(context.db);

    await expect(
      campaigns.audienceSnapshots.findForRunAndContact?.("run-1", "contact-2"),
    ).resolves.toMatchObject({ id: "snap-2", subjectVariant: "b" });
    await expect(
      campaigns.audienceSnapshots.findForRunAndContact?.("run-1", "nobody"),
    ).resolves.toBeNull();
  });
});
