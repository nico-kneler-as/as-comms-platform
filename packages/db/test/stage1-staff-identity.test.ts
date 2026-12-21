import { describe, expect, it } from "vitest";

import { createTestStage1Context } from "./helpers.js";
import { canonicalEventAudience } from "../src/schema/tables.js";

/**
 * D-067 / PRD #807 brick B2: staff addresses (`@adventurescientists.org`,
 * not an alias or the monitored mailbox) are never identity evidence, and
 * staff contacts open no identity-review cases.
 */

type Context = Awaited<ReturnType<typeof createTestStage1Context>>;

const MAILBOX = "volunteers@adventurescientists.org";
const STAFF = "samantha@adventurescientists.org";

async function seedContact(
  context: Context,
  input: {
    readonly id: string;
    readonly email: string;
    readonly displayName: string;
    readonly salesforceContactId?: string | null;
    readonly extraEmails?: readonly string[];
  },
) {
  const emails = [input.email, ...(input.extraEmails ?? [])];
  const isSalesforce =
    input.salesforceContactId !== undefined && input.salesforceContactId !== null;

  if (isSalesforce) {
    await context.repositories.projectDimensions.upsert({
      projectId: "project_default",
      projectName: "project_default",
      source: "salesforce",
    });
    await context.repositories.expeditionDimensions.upsert({
      expeditionId: "expedition_default",
      projectId: "project_default",
      expeditionName: "expedition_default",
      source: "salesforce",
    });
  }

  await context.normalization.upsertNormalizedContactGraph({
    contact: {
      id: input.id,
      salesforceContactId: input.salesforceContactId ?? null,
      displayName: input.displayName,
      primaryEmail: input.email,
      primaryPhone: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    identities: emails.map((email, index) => ({
      id: `identity:${input.id}:email:${String(index)}`,
      contactId: input.id,
      kind: "email" as const,
      normalizedValue: email,
      isPrimary: index === 0,
      source: "gmail" as const,
      verifiedAt: "2026-01-01T00:00:00.000Z",
    })),
    memberships: isSalesforce
      ? [
          {
            id: `membership:${input.id}:default`,
            contactId: input.id,
            projectId: "project_default",
            expeditionId: "expedition_default",
            salesforceMembershipId: `sf-membership:${input.id}:default`,
            role: "volunteer",
            status: "active",
            source: "salesforce" as const,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ]
      : [],
  });
}

/** One staff address on four contact records, like the Samantha records. */
async function seedSamanthaRecords(context: Context) {
  for (const suffix of ["a", "b", "c", "d"]) {
    await seedContact(context, {
      id: `contact_samantha_${suffix}`,
      email: STAFF,
      displayName: `Samantha ${suffix.toUpperCase()}`,
    });
  }
}

function buildGmailInbound(input: {
  readonly key: string;
  readonly occurredAt: string;
  readonly fromEmails: readonly string[];
  readonly toEmails: readonly string[];
  readonly ccEmails?: readonly string[];
  readonly toHeader?: string;
  readonly identityEmails: readonly string[];
  readonly projectInboxAlias?: string | null;
}) {
  return {
    sourceEvidence: {
      id: `sev_${input.key}`,
      provider: "gmail" as const,
      providerRecordType: "message",
      providerRecordId: `gmail-${input.key}`,
      receivedAt: input.occurredAt,
      occurredAt: input.occurredAt,
      payloadRef: `payloads/gmail/${input.key}.json`,
      idempotencyKey: `gmail:message:${input.key}`,
      checksum: `checksum:${input.key}`,
    },
    canonicalEvent: {
      id: `evt_${input.key}`,
      eventType: "communication.email.inbound" as const,
      occurredAt: input.occurredAt,
      idempotencyKey: `canonical:${input.key}`,
      summary: "Inbound email received",
      snippet: `Message ${input.key}`,
    },
    communicationClassification: {
      messageKind: "one_to_one" as const,
      sourceRecordType: "message",
      sourceRecordId: `gmail-${input.key}`,
      campaignRef: null,
      threadRef: {
        crossProviderCollapseKey: null,
        providerThreadId: null,
      },
      direction: "inbound" as const,
    },
    identity: {
      salesforceContactId: null,
      volunteerIdPlainValues: [],
      normalizedEmails: [...input.identityEmails],
      normalizedPhones: [],
    },
    supportingSources: [],
    gmailMessageDetail: {
      sourceEvidenceId: `sev_${input.key}`,
      providerRecordId: `gmail-${input.key}`,
      gmailThreadId: `thread-${input.key}`,
      rfc822MessageId: `<${input.key}@example.org>`,
      direction: "inbound" as const,
      subject: `Subject ${input.key}`,
      fromHeader: input.fromEmails.join(", "),
      toHeader: input.toHeader ?? input.toEmails.join(", "),
      ccHeader:
        input.ccEmails === undefined || input.ccEmails.length === 0
          ? null
          : input.ccEmails.join(", "),
      fromEmails: [...input.fromEmails],
      toEmails: [...input.toEmails].sort(),
      ccEmails: [...(input.ccEmails ?? [])].sort(),
      bccEmails: [],
      snippetClean: `Message ${input.key}`,
      bodyTextPreview: `Message ${input.key}`,
      capturedMailbox: MAILBOX,
      projectInboxAlias: input.projectInboxAlias ?? null,
    },
  };
}

async function listAllOpenIdentityCases(context: Context) {
  const [multi, mismatch, missing, conflict] = await Promise.all([
    context.repositories.identityResolutionQueue.listOpenByReasonCode(
      "identity_multi_candidate",
    ),
    context.repositories.identityResolutionQueue.listOpenByReasonCode(
      "identity_anchor_mismatch",
    ),
    context.repositories.identityResolutionQueue.listOpenByReasonCode(
      "identity_missing_anchor",
    ),
    context.repositories.identityResolutionQueue.listOpenByReasonCode(
      "identity_conflict",
    ),
  ]);

  return [...multi, ...mismatch, ...missing, ...conflict];
}

describe("D-067: staff addresses are not identity evidence", () => {
  it("writes internal staff mail to one staff record (deterministic winner) and opens no case", async () => {
    const context = await seedTestContext();
    await seedSamanthaRecords(context);

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "internal-1",
        occurredAt: "2026-02-01T10:00:00.000Z",
        fromEmails: [STAFF],
        toEmails: [MAILBOX],
        identityEmails: [STAFF],
      }),
    );

    expect(result.outcome).toBe("applied");
    if (result.outcome === "applied") {
      // No projection yet on any record: the id tie-break picks the first.
      expect(result.canonicalEvent.contactId).toBe("contact_samantha_a");
      expect(result.identityCase).toBeNull();
    }

    await expect(listAllOpenIdentityCases(context)).resolves.toEqual([]);
  });

  it("prefers the staff record with the latest inbound when several share the address", async () => {
    const context = await seedTestContext();
    await seedSamanthaRecords(context);

    // contact_samantha_c also owns a personal address; mail from it gives
    // that record the latest inbound.
    await context.repositories.contactIdentities.upsert({
      id: "identity:contact_samantha_c:personal",
      contactId: "contact_samantha_c",
      kind: "email",
      normalizedValue: "samantha.c@gmail.com",
      isPrimary: false,
      source: "gmail",
      verifiedAt: "2026-01-01T00:00:00.000Z",
    });
    await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "seed-c",
        occurredAt: "2026-02-01T09:00:00.000Z",
        fromEmails: ["samantha.c@gmail.com"],
        toEmails: [MAILBOX],
        identityEmails: ["samantha.c@gmail.com"],
      }),
    );

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "internal-2",
        occurredAt: "2026-02-02T10:00:00.000Z",
        fromEmails: [STAFF],
        toEmails: [MAILBOX],
        identityEmails: [STAFF],
      }),
    );

    expect(result.outcome).toBe("applied");
    if (result.outcome === "applied") {
      expect(result.canonicalEvent.contactId).toBe("contact_samantha_c");
    }
    await expect(listAllOpenIdentityCases(context)).resolves.toEqual([]);
  });

  it("does not open a fan-out case when a staff address on several records is copied", async () => {
    const context = await seedTestContext();
    await seedSamanthaRecords(context);
    await seedContact(context, {
      id: "contact_barbara",
      email: "barbara@example.org",
      displayName: "Barbara",
    });

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "volunteer-cc-staff",
        occurredAt: "2026-02-03T10:00:00.000Z",
        fromEmails: ["barbara@example.org"],
        toEmails: [MAILBOX],
        ccEmails: [STAFF],
        identityEmails: ["barbara@example.org"],
      }),
    );

    expect(result.outcome).toBe("applied");
    if (result.outcome === "applied") {
      expect(result.canonicalEvent.contactId).toBe("contact_barbara");
    }
    await expect(listAllOpenIdentityCases(context)).resolves.toEqual([]);

    const audience = await context.db.select().from(canonicalEventAudience);
    const contactIds = audience.map((row) => row.contactId).sort();
    // Barbara plus exactly one Samantha record (the deterministic winner).
    expect(contactIds.filter((id) => id.startsWith("contact_samantha_"))).toHaveLength(1);
    expect(contactIds).toContain("contact_barbara");
  });

  it("still opens a fan-out case for a volunteer address on several records", async () => {
    const context = await seedTestContext();
    await seedContact(context, {
      id: "contact_shared_1",
      email: "shared@example.org",
      displayName: "Shared One",
    });
    await seedContact(context, {
      id: "contact_shared_2",
      email: "shared@example.org",
      displayName: "Shared Two",
    });
    await seedContact(context, {
      id: "contact_barbara",
      email: "barbara@example.org",
      displayName: "Barbara",
    });

    await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "volunteer-cc-shared",
        occurredAt: "2026-02-03T10:00:00.000Z",
        fromEmails: ["barbara@example.org"],
        toEmails: [MAILBOX],
        ccEmails: ["shared@example.org"],
        identityEmails: ["barbara@example.org"],
      }),
    );

    const cases = await listAllOpenIdentityCases(context);
    expect(cases.map((entry) => entry.reasonCode)).toEqual([
      "identity_multi_candidate",
    ]);
  });

  it("still opens a fan-out case for a project alias on several records", async () => {
    const context = await seedTestContext();
    const alias = "pnwbio@adventurescientists.org";
    await seedContact(context, {
      id: "contact_alias_1",
      email: alias,
      displayName: "PNW alias one",
    });
    await seedContact(context, {
      id: "contact_alias_2",
      email: alias,
      displayName: "PNW alias two",
    });
    await seedContact(context, {
      id: "contact_barbara",
      email: "barbara@example.org",
      displayName: "Barbara",
    });

    await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "volunteer-to-alias",
        occurredAt: "2026-02-03T10:00:00.000Z",
        fromEmails: ["barbara@example.org"],
        toEmails: [alias],
        identityEmails: ["barbara@example.org"],
        projectInboxAlias: alias,
      }),
    );

    const cases = await listAllOpenIdentityCases(context);
    expect(cases.map((entry) => entry.reasonCode)).toEqual([
      "identity_multi_candidate",
    ]);
  });

  it("still holds a volunteer multi-candidate message for review", async () => {
    const context = await seedTestContext();
    await seedContact(context, {
      id: "contact_shared_1",
      email: "shared@example.org",
      displayName: "Shared One",
    });
    await seedContact(context, {
      id: "contact_shared_2",
      email: "shared@example.org",
      displayName: "Shared Two",
    });

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "volunteer-multi",
        occurredAt: "2026-02-03T10:00:00.000Z",
        fromEmails: ["shared@example.org"],
        toEmails: [MAILBOX],
        identityEmails: ["shared@example.org"],
      }),
    );

    expect(result.outcome).toBe("needs_identity_review");
  });

  it("ignores a staff address in mixed evidence and resolves to the volunteer", async () => {
    const context = await seedTestContext();
    await seedSamanthaRecords(context);
    await seedContact(context, {
      id: "contact_barbara",
      email: "barbara@example.org",
      displayName: "Barbara",
    });

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "mixed-evidence",
        occurredAt: "2026-02-03T10:00:00.000Z",
        fromEmails: [STAFF],
        toEmails: ["barbara@example.org", MAILBOX],
        identityEmails: ["barbara@example.org", STAFF],
      }),
    );

    expect(result.outcome).toBe("applied");
    if (result.outcome === "applied") {
      expect(result.canonicalEvent.contactId).toBe("contact_barbara");
      expect(result.identityCase).toBeNull();
    }
    await expect(listAllOpenIdentityCases(context)).resolves.toEqual([]);
  });

  it("anchors a staff message to two known volunteers on the first To recipient", async () => {
    const context = await seedTestContext();
    await seedContact(context, {
      id: "contact_adam",
      email: "adam@example.org",
      displayName: "Adam",
    });
    await seedContact(context, {
      id: "contact_zoe",
      email: "zoe@example.org",
      displayName: "Zoe",
    });

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "staff-two-volunteers",
        occurredAt: "2026-02-03T10:00:00.000Z",
        fromEmails: ["lila@adventurescientists.org"],
        // Header order puts Zoe first; the parsed arrays are alphabetical.
        toHeader: "Zoe <zoe@example.org>, Adam <adam@example.org>",
        toEmails: ["zoe@example.org", "adam@example.org"],
        ccEmails: [MAILBOX],
        identityEmails: ["adam@example.org", "zoe@example.org"],
      }),
    );

    expect(result.outcome).toBe("applied");
    if (result.outcome === "applied") {
      expect(result.canonicalEvent.contactId).toBe("contact_zoe");
      expect(result.identityCase).toBeNull();
    }
    await expect(listAllOpenIdentityCases(context)).resolves.toEqual([]);
  });

  it("keeps holding a non-staff message with two known volunteers", async () => {
    const context = await seedTestContext();
    await seedContact(context, {
      id: "contact_adam",
      email: "adam@example.org",
      displayName: "Adam",
    });
    await seedContact(context, {
      id: "contact_zoe",
      email: "zoe@example.org",
      displayName: "Zoe",
    });

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "external-two-senders",
        occurredAt: "2026-02-03T10:00:00.000Z",
        fromEmails: ["adam@example.org", "zoe@example.org"],
        toEmails: [MAILBOX],
        identityEmails: ["adam@example.org", "zoe@example.org"],
      }),
    );

    expect(result.outcome).toBe("needs_identity_review");
  });

  it("keeps D-041/D-063 queue truth: staff mail on a volunteer thread sets New without counting as a reply", async () => {
    const context = await seedTestContext();
    await seedContact(context, {
      id: "contact_barbara",
      email: "barbara@example.org",
      displayName: "Barbara",
    });
    await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "barbara-question",
        occurredAt: "2026-02-01T10:00:00.000Z",
        fromEmails: ["barbara@example.org"],
        toEmails: [MAILBOX],
        identityEmails: ["barbara@example.org"],
      }),
    );
    const reply = buildGmailInbound({
      key: "mailbox-reply",
      occurredAt: "2026-02-01T12:00:00.000Z",
      fromEmails: [MAILBOX],
      toEmails: ["barbara@example.org"],
      identityEmails: ["barbara@example.org"],
    });
    await context.normalization.applyNormalizedCanonicalEvent({
      ...reply,
      canonicalEvent: {
        ...reply.canonicalEvent,
        eventType: "communication.email.outbound" as const,
        summary: "Outbound email sent",
      },
      communicationClassification: {
        ...reply.communicationClassification,
        direction: "outbound" as const,
      },
      gmailMessageDetail: {
        ...reply.gmailMessageDetail,
        direction: "outbound" as const,
      },
    });
    await context.repositories.inboxProjection.setBucket({
      contactId: "contact_barbara",
      bucket: "Opened",
    });
    const before =
      await context.repositories.inboxProjection.findByContactId(
        "contact_barbara",
      );
    expect(before?.lastOutboundAt).toBe("2026-02-01T12:00:00.000Z");
    expect(before?.bucket).toBe("Opened");

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildGmailInbound({
        key: "staff-on-volunteer-thread",
        occurredAt: "2026-02-03T10:00:00.000Z",
        fromEmails: ["lila@adventurescientists.org"],
        toEmails: ["barbara@example.org"],
        ccEmails: [MAILBOX],
        identityEmails: ["barbara@example.org"],
      }),
    );

    expect(result.outcome).toBe("applied");
    const projection =
      await context.repositories.inboxProjection.findByContactId(
        "contact_barbara",
      );
    expect(projection?.bucket).toBe("New");
    expect(projection?.lastInboundAt).toBe("2026-02-03T10:00:00.000Z");
    expect(projection?.lastOutboundAt).toBe("2026-02-01T12:00:00.000Z");
  });
});

describe("D-067: Salesforce anchor-mismatch and staff", () => {
  it("opens no case when the anchored contact is a staff contact", async () => {
    const context = await seedTestContext();
    await seedContact(context, {
      id: "contact_staff_anchor",
      email: "lila@adventurescientists.org",
      displayName: "Lila Sadler",
      salesforceContactId: "003-staff",
    });
    await seedContact(context, {
      id: "contact_personal",
      email: "lila.sadler@gmail.com",
      displayName: "Lila (personal)",
    });

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildSalesforceTask({
        key: "staff-anchor",
        salesforceContactId: "003-staff",
        emails: ["lila.sadler@gmail.com"],
      }),
    );

    expect(result.outcome).toBe("applied");
    if (result.outcome === "applied") {
      expect(result.canonicalEvent.contactId).toBe("contact_staff_anchor");
      expect(result.identityCase).toBeNull();
    }
    await expect(listAllOpenIdentityCases(context)).resolves.toEqual([]);
  });

  it("ignores conflicting contacts reached only through a staff address", async () => {
    const context = await seedTestContext();
    await seedContact(context, {
      id: "contact_volunteer_anchor",
      email: "barbara@example.org",
      displayName: "Barbara",
      salesforceContactId: "003-barbara",
    });
    await seedSamanthaRecords(context);

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildSalesforceTask({
        key: "volunteer-anchor-staff-email",
        salesforceContactId: "003-barbara",
        emails: [STAFF],
      }),
    );

    expect(result.outcome).toBe("applied");
    if (result.outcome === "applied") {
      expect(result.canonicalEvent.contactId).toBe("contact_volunteer_anchor");
      expect(result.identityCase).toBeNull();
    }
    await expect(listAllOpenIdentityCases(context)).resolves.toEqual([]);
  });

  it("still opens anchor-mismatch for a volunteer conflict", async () => {
    const context = await seedTestContext();
    await seedContact(context, {
      id: "contact_volunteer_anchor",
      email: "barbara@example.org",
      displayName: "Barbara",
      salesforceContactId: "003-barbara",
    });
    await seedContact(context, {
      id: "contact_conflict",
      email: "shared-anchor@example.org",
      displayName: "Conflict",
      salesforceContactId: "003-other",
    });

    const result = await context.normalization.applyNormalizedCanonicalEvent(
      buildSalesforceTask({
        key: "volunteer-anchor-conflict",
        salesforceContactId: "003-barbara",
        emails: ["shared-anchor@example.org"],
      }),
    );

    expect(result.outcome).toBe("applied");
    if (result.outcome === "applied") {
      expect(result.identityCase?.reasonCode).toBe("identity_anchor_mismatch");
    }
  });
});

function buildSalesforceTask(input: {
  readonly key: string;
  readonly salesforceContactId: string;
  readonly emails: readonly string[];
}) {
  return {
    sourceEvidence: {
      id: `sev_${input.key}`,
      provider: "salesforce" as const,
      providerRecordType: "task",
      providerRecordId: `task-${input.key}`,
      receivedAt: "2026-02-03T10:00:00.000Z",
      occurredAt: "2026-02-03T10:00:00.000Z",
      payloadRef: `payloads/salesforce/${input.key}.json`,
      idempotencyKey: `salesforce:task:${input.key}`,
      checksum: `checksum:${input.key}`,
    },
    canonicalEvent: {
      id: `evt_${input.key}`,
      eventType: "communication.email.outbound" as const,
      occurredAt: "2026-02-03T10:00:00.000Z",
      idempotencyKey: `canonical:salesforce:${input.key}`,
      summary: "Outbound email logged",
      snippet: "Salesforce outbound",
    },
    communicationClassification: {
      messageKind: "one_to_one" as const,
      sourceRecordType: "task",
      sourceRecordId: `task-${input.key}`,
      campaignRef: null,
      threadRef: {
        crossProviderCollapseKey: null,
        providerThreadId: null,
      },
      direction: "outbound" as const,
    },
    identity: {
      salesforceContactId: input.salesforceContactId,
      volunteerIdPlainValues: [],
      normalizedEmails: [...input.emails],
      normalizedPhones: [],
    },
    supportingSources: [],
  };
}

async function seedTestContext(): Promise<Context> {
  return createTestStage1Context();
}
