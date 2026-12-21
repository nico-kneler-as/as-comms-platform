import { describe, expect, it } from "vitest";

import type { IdentityResolutionCase } from "@as-comms/contracts";

import {
  closeStaffIdentityCases,
  runCloseStaffIdentityCasesCommand
} from "../src/ops/close-staff-identity-cases.js";
import { createTestWorkerContext, type TestWorkerContext } from "./helpers.js";

const MAILBOX = "volunteers@adventurescientists.org";
const STAFF = "samantha@adventurescientists.org";
const NOW = new Date("2026-03-01T00:00:00.000Z");
const silentLogger = { log: () => undefined, error: () => undefined };

async function seedContact(
  context: TestWorkerContext,
  input: {
    readonly id: string;
    readonly email: string;
    readonly displayName: string;
  }
): Promise<void> {
  await context.normalization.upsertNormalizedContactGraph({
    contact: {
      id: input.id,
      salesforceContactId: null,
      displayName: input.displayName,
      primaryEmail: input.email,
      primaryPhone: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    },
    identities: [
      {
        id: `identity:${input.id}:email`,
        contactId: input.id,
        kind: "email",
        normalizedValue: input.email,
        isPrimary: true,
        source: "gmail",
        verifiedAt: "2026-01-01T00:00:00.000Z"
      }
    ],
    memberships: []
  });
}

/** Stored Gmail evidence + detail with no canonical event: a held message. */
async function seedHeldGmail(
  context: TestWorkerContext,
  input: {
    readonly recordId: string;
    readonly occurredAt: string;
    readonly fromEmail: string;
  }
): Promise<string> {
  const sourceEvidenceId = `source-evidence:gmail:message:${input.recordId}`;

  await context.repositories.sourceEvidence.append({
    id: sourceEvidenceId,
    provider: "gmail",
    providerRecordType: "message",
    providerRecordId: input.recordId,
    receivedAt: input.occurredAt,
    occurredAt: input.occurredAt,
    payloadRef: `capture://gmail/${input.recordId}`,
    idempotencyKey: `source-evidence:gmail:message:${input.recordId}`,
    checksum: `checksum:${input.recordId}`
  });
  await context.repositories.gmailMessageDetails.upsert({
    sourceEvidenceId,
    providerRecordId: input.recordId,
    gmailThreadId: `thread:${input.recordId}`,
    rfc822MessageId: `<${input.recordId}@example.org>`,
    direction: "inbound",
    subject: `Subject ${input.recordId}`,
    fromHeader: input.fromEmail,
    toHeader: MAILBOX,
    ccHeader: null,
    fromEmails: [input.fromEmail],
    toEmails: [MAILBOX],
    ccEmails: [],
    bccEmails: [],
    snippetClean: `snippet:${input.recordId}`,
    bodyTextPreview: `body:${input.recordId}`,
    capturedMailbox: MAILBOX,
    projectInboxAlias: null
  });

  return sourceEvidenceId;
}

async function seedCase(
  context: TestWorkerContext,
  input: Partial<IdentityResolutionCase> & {
    readonly id: string;
    readonly sourceEvidenceId: string;
    readonly reasonCode: IdentityResolutionCase["reasonCode"];
    readonly normalizedIdentityValues: readonly string[];
  }
): Promise<void> {
  await context.repositories.identityResolutionQueue.upsert({
    candidateContactIds: [],
    status: "open",
    openedAt: "2026-02-01T00:00:00.000Z",
    resolvedAt: null,
    anchoredContactId: null,
    explanation: "Seeded case.",
    ...input,
    normalizedIdentityValues: [...input.normalizedIdentityValues]
  });
}

async function applyGmail(
  context: TestWorkerContext,
  input: {
    readonly key: string;
    readonly occurredAt: string;
    readonly fromEmail: string;
    readonly identityEmails: readonly string[];
  }
): Promise<string> {
  const sourceEvidenceId = `sev_${input.key}`;
  const result = await context.normalization.applyNormalizedCanonicalEvent({
    sourceEvidence: {
      id: sourceEvidenceId,
      provider: "gmail",
      providerRecordType: "message",
      providerRecordId: `gmail-${input.key}`,
      receivedAt: input.occurredAt,
      occurredAt: input.occurredAt,
      payloadRef: `payloads/gmail/${input.key}.json`,
      idempotencyKey: `gmail:message:${input.key}`,
      checksum: `checksum:${input.key}`
    },
    canonicalEvent: {
      id: `evt_${input.key}`,
      eventType: "communication.email.inbound",
      occurredAt: input.occurredAt,
      idempotencyKey: `canonical:${input.key}`,
      summary: "Inbound email received",
      snippet: `Message ${input.key}`
    },
    communicationClassification: {
      messageKind: "one_to_one",
      sourceRecordType: "message",
      sourceRecordId: `gmail-${input.key}`,
      campaignRef: null,
      threadRef: { crossProviderCollapseKey: null, providerThreadId: null },
      direction: "inbound"
    },
    identity: {
      salesforceContactId: null,
      volunteerIdPlainValues: [],
      normalizedEmails: [...input.identityEmails],
      normalizedPhones: []
    },
    supportingSources: [],
    gmailMessageDetail: {
      sourceEvidenceId,
      providerRecordId: `gmail-${input.key}`,
      gmailThreadId: `thread-${input.key}`,
      rfc822MessageId: `<${input.key}@example.org>`,
      direction: "inbound",
      subject: `Subject ${input.key}`,
      fromHeader: input.fromEmail,
      toHeader: MAILBOX,
      ccHeader: null,
      fromEmails: [input.fromEmail],
      toEmails: [MAILBOX],
      ccEmails: [],
      bccEmails: [],
      snippetClean: `Message ${input.key}`,
      bodyTextPreview: `Message ${input.key}`,
      capturedMailbox: MAILBOX,
      projectInboxAlias: null
    }
  });

  expect(result.outcome).toBe("applied");
  return sourceEvidenceId;
}

/**
 * One fixture per group from PRD #807 section 5, plus cases the script must
 * leave alone.
 */
async function createFixture() {
  const context = await createTestWorkerContext();

  for (const suffix of ["a", "b", "c", "d"]) {
    await seedContact(context, {
      id: `contact_samantha_${suffix}`,
      email: STAFF,
      displayName: `Samantha ${suffix.toUpperCase()}`
    });
  }
  await seedContact(context, {
    id: "contact_lila",
    email: "lila@adventurescientists.org",
    displayName: "Lila Sadler"
  });
  await seedContact(context, {
    id: "contact_barbara",
    email: "barbara@example.org",
    displayName: "Barbara"
  });
  await seedContact(context, {
    id: "contact_shared_1",
    email: "shared@example.org",
    displayName: "Shared One"
  });
  await seedContact(context, {
    id: "contact_shared_2",
    email: "shared@example.org",
    displayName: "Shared Two"
  });

  // Written messages that existing cases point at.
  const barbaraSev = await applyGmail(context, {
    key: "barbara-1",
    occurredAt: "2026-02-10T10:00:00.000Z",
    fromEmail: "barbara@example.org",
    identityEmails: ["barbara@example.org"]
  });
  const lilaSev = await applyGmail(context, {
    key: "lila-internal",
    occurredAt: "2026-02-11T10:00:00.000Z",
    fromEmail: "lila@adventurescientists.org",
    identityEmails: ["lila@adventurescientists.org"]
  });
  const samanthaSev = await applyGmail(context, {
    key: "samantha-internal",
    occurredAt: "2026-02-12T10:00:00.000Z",
    fromEmail: STAFF,
    identityEmails: [STAFF]
  });

  // 1. Fan-out staff case (old capture), anchored on a Samantha record.
  await seedCase(context, {
    id: `identity-review:${barbaraSev}:${STAFF}:identity_multi_candidate`,
    sourceEvidenceId: barbaraSev,
    reasonCode: "identity_multi_candidate",
    normalizedIdentityValues: [STAFF],
    anchoredContactId: "contact_samantha_a",
    candidateContactIds: ["contact_samantha_b", "contact_samantha_c"]
  });
  // 2. Held staff-only, recent.
  const heldRecent = await seedHeldGmail(context, {
    recordId: "held-recent",
    occurredAt: "2026-02-20T10:00:00.000Z",
    fromEmail: STAFF
  });
  await seedCase(context, {
    id: `identity-review:${heldRecent}:identity_multi_candidate`,
    sourceEvidenceId: heldRecent,
    reasonCode: "identity_multi_candidate",
    normalizedIdentityValues: [STAFF],
    candidateContactIds: [
      "contact_samantha_a",
      "contact_samantha_b",
      "contact_samantha_c",
      "contact_samantha_d"
    ]
  });
  // 3. Held staff-only, old: a record with no inbound would go to New.
  await seedContact(context, {
    id: "contact_rick_1",
    email: "rick@adventurescientists.org",
    displayName: "Rick one"
  });
  await seedContact(context, {
    id: "contact_rick_2",
    email: "rick@adventurescientists.org",
    displayName: "Rick two"
  });
  const heldOld = await seedHeldGmail(context, {
    recordId: "held-old",
    occurredAt: "2025-06-01T10:00:00.000Z",
    fromEmail: "rick@adventurescientists.org"
  });
  await seedCase(context, {
    id: `identity-review:${heldOld}:identity_multi_candidate`,
    sourceEvidenceId: heldOld,
    reasonCode: "identity_multi_candidate",
    normalizedIdentityValues: ["rick@adventurescientists.org"],
    candidateContactIds: ["contact_rick_1", "contact_rick_2"]
  });
  // 4. Anchor-mismatch on a staff contact, no staff address in the evidence.
  await seedCase(context, {
    id: `identity-review:${lilaSev}:identity_anchor_mismatch`,
    sourceEvidenceId: lilaSev,
    reasonCode: "identity_anchor_mismatch",
    normalizedIdentityValues: ["lila.sadler@gmail.com"],
    anchoredContactId: "contact_lila",
    candidateContactIds: ["contact_barbara"]
  });
  // 5a. Mixed evidence that resolves to one contact once staff is dropped.
  await seedCase(context, {
    id: `identity-review:${samanthaSev}:identity_multi_candidate`,
    sourceEvidenceId: samanthaSev,
    reasonCode: "identity_multi_candidate",
    normalizedIdentityValues: [STAFF, "barbara@example.org"],
    candidateContactIds: ["contact_samantha_a", "contact_barbara"]
  });
  // 5b. Mixed evidence that stays ambiguous (volunteer address on 2 records).
  await seedCase(context, {
    id: `identity-review:${barbaraSev}:identity_multi_candidate`,
    sourceEvidenceId: barbaraSev,
    reasonCode: "identity_multi_candidate",
    normalizedIdentityValues: [STAFF, "shared@example.org"],
    candidateContactIds: ["contact_shared_1", "contact_shared_2"]
  });
  // 6. Missing anchor with staff evidence: counted, left open.
  await seedCase(context, {
    id: `identity-review:${lilaSev}:identity_missing_anchor`,
    sourceEvidenceId: lilaSev,
    reasonCode: "identity_missing_anchor",
    normalizedIdentityValues: ["lila@adventurescientists.org"]
  });
  // 7. A volunteer-only multi-candidate case: not ours to touch.
  await seedCase(context, {
    id: `identity-review:${samanthaSev}:shared@example.org:identity_multi_candidate`,
    sourceEvidenceId: samanthaSev,
    reasonCode: "identity_multi_candidate",
    normalizedIdentityValues: ["shared@example.org"],
    anchoredContactId: "contact_shared_1",
    candidateContactIds: ["contact_shared_2"]
  });

  for (const contactId of [
    "contact_samantha_a",
    "contact_lila",
    "contact_shared_1"
  ]) {
    await context.normalization.refreshInboxReviewOverlay({ contactId });
  }

  return { context, heldRecent, heldOld };
}

async function countProjectionRows(context: TestWorkerContext) {
  return (await context.repositories.inboxProjection.listAllOrderedByRecency())
    .length;
}

describe("close-staff-identity-cases (D-067 B3)", () => {
  it("dry run reports every group and writes nothing", async () => {
    const { context, heldRecent } = await createFixture();
    const rowsBefore = await countProjectionRows(context);

    const report = await closeStaffIdentityCases({
      db: context.db,
      apply: false,
      now: NOW,
      logger: silentLogger
    });

    expect(report.groups).toEqual({
      multi_candidate_staff_only: { total: 3, held: 2 },
      anchor_mismatch_staff_contact: { total: 1, held: 0 },
      multi_candidate_mixed: { total: 2, held: 0 },
      missing_anchor_staff_evidence: { total: 1, held: 0 }
    });
    expect(report.multiCandidateStaffOnly).toEqual({
      fanOut: 1,
      primaryResolution: 2
    });
    expect(report.anchorMismatchStaffContact).toEqual({
      withStaffEvidence: 0,
      withoutStaffEvidence: 1
    });
    expect(report.actions).toMatchObject({
      close: 3,
      release_and_close: 1,
      leave_open_still_ambiguous: 1,
      leave_open_old_would_flip_new: 1,
      leave_open_out_of_scope: 1,
      error: 0
    });
    expect(report.casesClosed).toBe(4);
    expect(report.heldMessages).toMatchObject({
      total: 2,
      released: 1,
      recent: 1,
      keptHeldOldWouldFlipNew: 1
    });
    expect(report.overlay.rowsLosingUnresolved).toBe(2);
    expect(report.overlay.staffRowsLosingUnresolved).toBe(2);
    expect(report.errors).toEqual([]);

    // Nothing written.
    const held = await context.repositories.identityResolutionQueue.findById(
      `identity-review:${heldRecent}:identity_multi_candidate`
    );
    expect(held?.status).toBe("open");
    await expect(countProjectionRows(context)).resolves.toBe(rowsBefore);
    const samantha =
      await context.repositories.inboxProjection.findByContactId(
        "contact_samantha_a"
      );
    expect(samantha?.hasUnresolved).toBe(true);
  });

  it("output carries no email addresses", async () => {
    const { context } = await createFixture();
    const report = await closeStaffIdentityCases({
      db: context.db,
      apply: false,
      now: NOW,
      logger: silentLogger
    });

    expect(JSON.stringify(report)).not.toMatch(/@/u);
  });

  it("apply closes cases, releases recent held mail, refreshes rows and is idempotent", async () => {
    const { context, heldRecent, heldOld } = await createFixture();
    const rowsBefore = await countProjectionRows(context);

    const report = await closeStaffIdentityCases({
      db: context.db,
      apply: true,
      now: NOW,
      logger: silentLogger
    });

    expect(report.casesClosed).toBe(4);
    expect(report.errors).toEqual([]);

    const released = await context.repositories.identityResolutionQueue.findById(
      `identity-review:${heldRecent}:identity_multi_candidate`
    );
    expect(released?.status).toBe("resolved");
    expect(released?.resolvedAt).toBe(NOW.toISOString());
    const stillHeld = await context.repositories.identityResolutionQueue.findById(
      `identity-review:${heldOld}:identity_multi_candidate`
    );
    expect(stillHeld?.status).toBe("open");

    // The released message is now a canonical event on a Samantha record.
    const samanthaEvents = (
      await Promise.all(
        ["a", "b", "c", "d"].map((suffix) =>
          context.repositories.canonicalEvents.listByContactId(
            `contact_samantha_${suffix}`
          )
        )
      )
    ).flat();
    expect(
      samanthaEvents.some((event) => event.sourceEvidenceId === heldRecent)
    ).toBe(true);

    // Staff rows lose the unresolved overlay; the volunteer case stays.
    for (const contactId of ["contact_samantha_a", "contact_lila"]) {
      const row =
        await context.repositories.inboxProjection.findByContactId(contactId);
      expect(row?.hasUnresolved).toBe(false);
    }
    const volunteerCases =
      await context.repositories.identityResolutionQueue.listOpenByContactId(
        "contact_shared_1"
      );
    expect(volunteerCases.map((entry) => entry.normalizedIdentityValues)).toContainEqual([
      "shared@example.org"
    ]);

    // Never deletes a projection row.
    expect(await countProjectionRows(context)).toBeGreaterThanOrEqual(
      rowsBefore
    );

    const second = await closeStaffIdentityCases({
      db: context.db,
      apply: true,
      now: NOW,
      logger: silentLogger
    });
    expect(second.casesClosed).toBe(0);
  });

  it("refuses --apply without --confirm-b2-deployed", async () => {
    await expect(
      runCloseStaffIdentityCasesCommand(
        ["--apply"],
        { DATABASE_URL: "postgres://unused" },
        silentLogger
      )
    ).rejects.toThrow(/confirm-b2-deployed/u);
  });
});
