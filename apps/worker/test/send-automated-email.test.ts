import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createSendLogRow,
  createStage5RepositoryBundle,
  createTemplate,
  getSendLogRow,
  publishTemplate,
  setTemplateActive,
  updateSendStatus,
} from "@as-comms/db";
import { verifyExpeditionWithdrawToken } from "@as-comms/domain";
import { PostmarkProviderError } from "@as-comms/integrations";

import {
  createAutomatedEmailSendTask,
  createAutomatedEmailSendTaskDependencies,
} from "../src/jobs/send-automated-email/index.js";
import { createTestStage1Context } from "./helpers.js";

type Stage1Context = Awaited<ReturnType<typeof createTestStage1Context>>;

const NOW = new Date("2026-08-31T12:00:00.000Z");
const EXPEDITION_MEMBER_ID = "a0B000000000001";
const LOCAL_CONTACT_ID = "003000000000000001";

function documentBody() {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Hello " },
          { type: "mergeField", attrs: { key: "firstName" } },
          { type: "text", text: ", welcome aboard." },
        ],
      },
    ],
  };
}

function createSalesforceClient(input?: {
  readonly contactId?: string | null;
  readonly email?: string | null;
  readonly rows?: readonly Record<string, unknown>[];
}) {
  return {
    queryAll: vi.fn().mockResolvedValue(
      input?.rows ?? [
        {
          Contact__c: input?.contactId ?? LOCAL_CONTACT_ID,
          Contact__r: {
            FirstName: "Ada",
            LastName: "Lovelace",
            Email: input?.email === undefined ? "ada@example.org" : input.email,
          },
          Expedition__r: { Name: "Project Atlas" },
        },
      ],
    ),
  };
}

function createPostmarkClient() {
  return {
    sendBatch: vi.fn().mockResolvedValue({
      results: [
        {
          ErrorCode: 0,
          Message: "OK",
          MessageID: "postmark-message-1",
          SubmittedAt: "2026-08-31T12:01:00.000Z",
          To: "ada@example.org",
        },
      ],
    }),
  };
}

function createOpsAlert() {
  return {
    send: vi.fn().mockResolvedValue({
      kind: "sent",
      gmailMessageId: "ops-alert-1",
    }),
  };
}

async function seedProject(context: Stage1Context, includeAlias = true) {
  await context.repositories.projectDimensions.upsert({
    projectId: "a0PAUTOMATEDEML",
    projectName: "Project Atlas",
    source: "manual",
  });

  if (includeAlias) {
    await context.settings.aliases.create({
      id: "alias-automated-email",
      alias: "atlas@adventurescientists.org",
      signature: "",
      projectId: "a0PAUTOMATEDEML",
      createdAt: NOW,
      updatedAt: NOW,
      createdBy: null,
      updatedBy: null,
    });
  }
}

async function seedTemplate(
  context: Stage1Context,
  input: {
    readonly active: boolean;
    readonly published?: boolean;
    readonly kind?: "custom" | "training_reminder" | "denied" | "post_trip";
  },
) {
  const template = await createTemplate(context.db, {
    projectId: "a0PAUTOMATEDEML",
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    name: "Application received",
    draftSubject: "Welcome {{firstName}}",
    draftDoc: documentBody(),
    createdBy: null,
  });

  if (input.published ?? true) {
    await publishTemplate(context.db, template.id, null);
  }

  return setTemplateActive(context.db, template.id, input.active);
}

async function seedSend(context: Stage1Context, templateId: string) {
  return createSendLogRow(context.db, {
    templateId,
    projectId: "a0PAUTOMATEDEML",
    expeditionMemberId: EXPEDITION_MEMBER_ID,
    contactId: null,
    payload: {
      templateId,
      expeditionMemberId: EXPEDITION_MEMBER_ID,
    },
  });
}

async function seedLocalContact(context: Stage1Context) {
  await context.repositories.contacts.upsert({
    id: LOCAL_CONTACT_ID,
    salesforceContactId: LOCAL_CONTACT_ID,
    displayName: "Ada Lovelace",
    primaryEmail: "ada@example.org",
    primaryPhone: null,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  });
}

function createTask(
  context: Stage1Context,
  input: {
    readonly salesforceClient: ReturnType<typeof createSalesforceClient> | null;
    readonly postmarkClient?: ReturnType<typeof createPostmarkClient> | null;
    readonly opsAlert?: ReturnType<typeof createOpsAlert>;
    readonly withdrawLink?: { readonly baseUrl: string; readonly secret: string } | null;
  },
) {
  const opsAlert = input.opsAlert ?? createOpsAlert();
  const task = createAutomatedEmailSendTask(
    createAutomatedEmailSendTaskDependencies({
      db: context.db,
      persistence: context.persistence,
      contacts: context.repositories.contacts,
      projects: context.settings.projects,
      salesforceClient: input.salesforceClient,
      postmarkClient: input.postmarkClient ?? createPostmarkClient(),
      suppressionList: createStage5RepositoryBundle(context.db).suppressionList,
      ...(input.withdrawLink === undefined ? {} : { withdrawLink: input.withdrawLink }),
      opsAlert,
      now: () => NOW,
    }),
  );

  return { task, opsAlert };
}

function firstSentMessage(postmarkClient: ReturnType<typeof createPostmarkClient>) {
  const call = postmarkClient.sendBatch.mock.calls[0]?.[0] as
    | { readonly messages: readonly [{ readonly HtmlBody: string; readonly TextBody: string }] }
    | undefined;
  return call?.messages[0];
}

describe("send-automated-email task", () => {
  let context: Stage1Context | null = null;

  beforeEach(async () => {
    context = await createTestStage1Context();
    await seedProject(context);
  });

  afterEach(async () => {
    await context?.dispose();
    context = null;
  });

  it("short-circuits a recent successful duplicate", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, { active: true });
    const previous = await seedSend(context, template.id);
    await updateSendStatus(context.db, previous.id, {
      status: "sent",
      providerMessageId: "postmark-previous",
    });
    const send = await seedSend(context, template.id);
    const { task, opsAlert } = createTask(context, {
      salesforceClient: null,
      postmarkClient: null,
    });

    await task({ sendId: send.id }, {} as never);

    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "duplicate",
      statusReason: "duplicate_recent_send",
    });
    expect(opsAlert.send).not.toHaveBeenCalled();
  });

  it("renders inactive templates into a held dry-run preview without sending", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, { active: false });
    const send = await seedSend(context, template.id);
    const postmarkClient = createPostmarkClient();
    const { task, opsAlert } = createTask(context, {
      salesforceClient: createSalesforceClient(),
      postmarkClient,
    });

    await task({ sendId: send.id }, {} as never);

    const processed = await getSendLogRow(context.db, send.id);
    expect(processed).toMatchObject({
      status: "held",
      statusReason: "inactive_dry_run",
    });
    const renderedPreview = processed?.renderedPreview;
    if (renderedPreview === null || renderedPreview === undefined) {
      throw new Error("Expected inactive dry-run preview.");
    }
    expect(renderedPreview.subject).toBe("Welcome Ada");
    expect(renderedPreview.text).toContain("Hello Ada");
    expect(postmarkClient.sendBatch).not.toHaveBeenCalled();
    expect(opsAlert.send).not.toHaveBeenCalled();
  });

  it("holds active templates without a published snapshot and alerts", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, {
      active: true,
      published: false,
    });
    const send = await seedSend(context, template.id);
    const { task, opsAlert } = createTask(context, {
      salesforceClient: createSalesforceClient(),
      postmarkClient: null,
    });

    await task({ sendId: send.id }, {} as never);

    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "held",
      statusReason: "no_published_copy",
    });
    expect(opsAlert.send).toHaveBeenCalledTimes(1);
  });

  it("holds unresolved required merge values and alerts", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const { task, opsAlert } = createTask(context, {
      salesforceClient: createSalesforceClient({ email: null }),
      postmarkClient: null,
    });

    await task({ sendId: send.id }, {} as never);

    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "held",
      statusReason: "missing_required:email",
    });
    expect(opsAlert.send).toHaveBeenCalledTimes(1);
  });

  it("fails Salesforce not-found resolutions and alerts", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const { task, opsAlert } = createTask(context, {
      salesforceClient: createSalesforceClient({ rows: [] }),
      postmarkClient: null,
    });

    await task({ sendId: send.id }, {} as never);

    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "failed",
      statusReason: "not_found",
    });
    expect(opsAlert.send).toHaveBeenCalledTimes(1);
  });

  it("sends, persists a local-contact ledger event, and remains idempotent", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    await seedLocalContact(context);
    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const postmarkClient = createPostmarkClient();
    const { task } = createTask(context, {
      salesforceClient: createSalesforceClient(),
      postmarkClient,
    });

    await task({ sendId: send.id }, {} as never);

    const processed = await getSendLogRow(context.db, send.id);
    expect(processed).toMatchObject({
      status: "sent",
      contactId: LOCAL_CONTACT_ID,
      providerMessageId: "postmark-message-1",
    });
    const ledgerEventId = processed?.ledgerEventId;
    const renderedPreview = processed?.renderedPreview;
    if (!ledgerEventId || !renderedPreview) {
      throw new Error("Expected a ledger event and rendered preview.");
    }
    expect(renderedPreview.subject).toBe("Welcome Ada");
    expect(renderedPreview.html).toContain("Hello Ada");
    const event =
      await context.repositories.canonicalEvents.findById(ledgerEventId);
    expect(event).toMatchObject({
      contactId: LOCAL_CONTACT_ID,
      eventType: "automated.email.sent",
      provenance: {
        campaignRef: { providerMessageName: "Welcome Ada" },
      },
    });
    expect(JSON.stringify(event)).not.toContain("Hello Ada");

    await task({ sendId: send.id }, {} as never);
    expect(postmarkClient.sendBatch).toHaveBeenCalledTimes(1);
  });

  it.each(["custom", "training_reminder"] as const)(
    "adds a signed withdraw link to %s transactional emails",
    async (kind) => {
      if (context === null) throw new Error("Expected test context.");

      const template = await seedTemplate(context, { active: true, kind });
      const send = await seedSend(context, template.id);
      const postmarkClient = createPostmarkClient();
      const { task } = createTask(context, {
        salesforceClient: createSalesforceClient(),
        postmarkClient,
        withdrawLink: {
          baseUrl: "https://comms.example.test/",
          secret: "a-very-long-test-secret-that-is-at-least-32-characters",
        },
      });

      await task({ sendId: send.id }, {} as never);

      const message = firstSentMessage(postmarkClient);
      expect(message?.HtmlBody).toContain("https://comms.example.test/w/w1.");
      expect(message?.TextBody).toContain("https://comms.example.test/w/w1.");
      const token = message?.TextBody.match(/https:\/\/comms\.example\.test\/w\/(w1\.[^\s]+)/u)?.[1];
      expect(token).toBeDefined();
      expect(
        verifyExpeditionWithdrawToken(token ?? "", {
          secret: "a-very-long-test-secret-that-is-at-least-32-characters",
          now: NOW,
        }),
      ).toEqual({
        expeditionMemberId: EXPEDITION_MEMBER_ID,
        projectId: "a0PAUTOMATEDEML",
      });
    },
  );

  it.each(["denied", "post_trip"] as const)(
    "does not add a withdraw link to %s messages",
    async (kind) => {
      if (context === null) throw new Error("Expected test context.");

      const template = await seedTemplate(context, { active: true, kind });
      const send = await seedSend(context, template.id);
      const postmarkClient = createPostmarkClient();
      const { task } = createTask(context, {
        salesforceClient: createSalesforceClient(),
        postmarkClient,
        withdrawLink: {
          baseUrl: "https://comms.example.test",
          secret: "a-very-long-test-secret-that-is-at-least-32-characters",
        },
      });

      await task({ sendId: send.id }, {} as never);

      const message = firstSentMessage(postmarkClient);
      expect(message?.HtmlBody).not.toContain("/w/w1.");
      expect(message?.TextBody).not.toContain("/w/w1.");
    },
  );

  it("does not send to a suppressed address and records why, without an alert", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    await createStage5RepositoryBundle(context.db).suppressionList.upsertFromBounce(
      "ADA@example.org",
      "complaint",
      "postmark-event-1",
      new Date("2026-08-01T00:00:00.000Z"),
    );
    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const postmarkClient = createPostmarkClient();
    const { task, opsAlert } = createTask(context, {
      salesforceClient: createSalesforceClient(),
      postmarkClient,
    });

    await task({ sendId: send.id }, {} as never);

    const processed = await getSendLogRow(context.db, send.id);
    expect(processed).toMatchObject({
      status: "suppressed",
      statusReason: "suppressed:complaint",
      providerMessageId: null,
      ledgerEventId: null,
    });
    expect(processed?.renderedPreview?.subject).toBe("Welcome Ada");
    expect(postmarkClient.sendBatch).not.toHaveBeenCalled();
    expect(opsAlert.send).not.toHaveBeenCalled();

    // A suppressed send is final: running the job again does nothing.
    await task({ sendId: send.id }, {} as never);
    expect(postmarkClient.sendBatch).not.toHaveBeenCalled();
  });

  it("still sends when the address was suppressed only after this moment", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    await createStage5RepositoryBundle(context.db).suppressionList.upsertFromBounce(
      "ada@example.org",
      "hard_bounce",
      "postmark-event-2",
      new Date("2026-09-30T00:00:00.000Z"),
    );
    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const postmarkClient = createPostmarkClient();
    const { task } = createTask(context, {
      salesforceClient: createSalesforceClient(),
      postmarkClient,
    });

    await task({ sendId: send.id }, {} as never);

    expect(postmarkClient.sendBatch).toHaveBeenCalledTimes(1);
    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "sent",
    });
  });

  it("records Postmark's inactive-recipient refusal as suppressed, without an alert", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const postmarkClient = {
      sendBatch: vi.fn().mockResolvedValue({
        results: [
          {
            ErrorCode: 406,
            Message: "You tried to send to recipient(s) that have been marked as inactive.",
            MessageID: "",
            SubmittedAt: "2026-08-31T12:01:00.000Z",
            To: "ada@example.org",
          },
        ],
      }),
    };
    const { task, opsAlert } = createTask(context, {
      salesforceClient: createSalesforceClient(),
      postmarkClient,
    });

    await task({ sendId: send.id }, {} as never);

    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "suppressed",
      statusReason: "suppressed:inactive_recipient",
      providerMessageId: null,
    });
    expect(opsAlert.send).not.toHaveBeenCalled();
  });

  it("fails for good, with an alert, when Postmark's answer never arrived", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const postmarkClient = {
      sendBatch: vi.fn().mockRejectedValue(
        new PostmarkProviderError({
          message: "Postmark request timed out. Token ser***.",
          outcome: "unknown",
        }),
      ),
    };
    const { task, opsAlert } = createTask(context, {
      salesforceClient: createSalesforceClient(),
      postmarkClient,
    });

    // Resolves instead of throwing, so graphile-worker does not retry it.
    await expect(task({ sendId: send.id }, {} as never)).resolves.toBeUndefined();
    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "failed",
      statusReason: "postmark_outcome_unknown",
      providerMessageId: null,
    });
    expect(opsAlert.send).toHaveBeenCalledTimes(1);

    // A second run of the same job (a retry or a re-enqueue) sends nothing.
    await task({ sendId: send.id }, {} as never);
    expect(postmarkClient.sendBatch).toHaveBeenCalledTimes(1);
  });

  it("rethrows a rate-limited send so the job retries it", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const rateLimited = new PostmarkProviderError({
      message: "Postmark request failed with status 429.",
      status: 429,
      retryable: true,
      outcome: "rejected",
    });
    const postmarkClient = {
      sendBatch: vi.fn().mockRejectedValue(rateLimited),
    };
    const { task } = createTask(context, {
      salesforceClient: createSalesforceClient(),
      postmarkClient,
    });

    await expect(task({ sendId: send.id }, {} as never)).rejects.toBe(
      rateLimited,
    );
    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "received",
    });
  });

  it("sends normally without a withdraw link when link configuration is null", async () => {
    if (context === null) throw new Error("Expected test context.");

    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const postmarkClient = createPostmarkClient();
    const { task } = createTask(context, {
      salesforceClient: createSalesforceClient(),
      postmarkClient,
      withdrawLink: null,
    });

    await task({ sendId: send.id }, {} as never);

    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "sent",
    });
    expect(firstSentMessage(postmarkClient)?.TextBody).not.toContain("/w/w1.");
  });

  it("sends without a ledger event when Salesforce contact has no local match", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const { task } = createTask(context, {
      salesforceClient: createSalesforceClient({
        contactId: "003000000000000002",
      }),
    });

    await task({ sendId: send.id }, {} as never);

    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "sent",
      providerMessageId: "postmark-message-1",
      ledgerEventId: null,
      contactId: null,
    });
    await expect(context.repositories.canonicalEvents.countAll()).resolves.toBe(
      0,
    );
  });

  it("fails cleanly when direct Salesforce credentials are absent", async () => {
    if (context === null) {
      throw new Error("Expected test context.");
    }

    const template = await seedTemplate(context, { active: true });
    const send = await seedSend(context, template.id);
    const { task, opsAlert } = createTask(context, {
      salesforceClient: null,
      postmarkClient: null,
    });

    await task({ sendId: send.id }, {} as never);

    await expect(getSendLogRow(context.db, send.id)).resolves.toMatchObject({
      status: "failed",
      statusReason: "salesforce_not_configured",
    });
    expect(opsAlert.send).toHaveBeenCalledTimes(1);
  });
});
