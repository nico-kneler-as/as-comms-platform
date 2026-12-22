import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { mergeEmailContactPair } from "../src/ops/merge-email-contact-pair.js";
import { createTestStage1Context } from "./helpers.js";

type Context = Awaited<ReturnType<typeof createTestStage1Context>>;

const DUPLICATE = "contact:email:second@example.org";
const MASTER = "contact:salesforce:003MASTER";
const NOW = "2026-05-02T01:00:00.000Z";

async function seedContact(
  context: Context,
  input: {
    readonly id: string;
    readonly salesforceContactId: string | null;
    readonly email: string;
    readonly occurredAt: string;
    readonly bucket: "New" | "Opened";
  },
): Promise<void> {
  const { repositories } = context;
  const key = input.email;
  await repositories.contacts.upsert({
    id: input.id,
    salesforceContactId: input.salesforceContactId,
    displayName: "Same Person",
    primaryEmail: input.email,
    primaryPhone: null,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await repositories.contactIdentities.upsert({
    id: `identity:${key}`,
    contactId: input.id,
    kind: "email",
    normalizedValue: input.email,
    isPrimary: true,
    source: input.salesforceContactId === null ? "gmail" : "salesforce",
    verifiedAt: null,
  });
  await repositories.sourceEvidence.append({
    id: `evidence:${key}`,
    provider: "gmail",
    providerRecordType: "message",
    providerRecordId: key,
    receivedAt: input.occurredAt,
    occurredAt: input.occurredAt,
    payloadRef: `gmail://message/${key}`,
    idempotencyKey: `evidence:${key}`,
    checksum: `checksum:${key}`,
  });
  await repositories.canonicalEvents.upsert({
    id: `event:${key}`,
    contactId: input.id,
    eventType: "communication.email.inbound",
    channel: "email",
    occurredAt: input.occurredAt,
    contentFingerprint: null,
    sourceEvidenceId: `evidence:${key}`,
    idempotencyKey: `event:${key}`,
    provenance: {
      primaryProvider: "gmail",
      primarySourceEvidenceId: `evidence:${key}`,
      supportingSourceEvidenceIds: [],
      winnerReason: "single_source",
      sourceRecordType: "message",
      sourceRecordId: key,
      messageKind: "one_to_one",
      campaignRef: null,
      threadRef: { crossProviderCollapseKey: null, providerThreadId: key },
      direction: "inbound",
      notes: null,
    },
    reviewState: "clear",
  });
  await repositories.inboxProjection.upsert({
    contactId: input.id,
    bucket: input.bucket,
    needsFollowUp: false,
    hasUnresolved: false,
    lastInboundAt: input.occurredAt,
    lastOutboundAt: null,
    lastActivityAt: input.occurredAt,
    snippet: "Hello",
    archivedAt: null,
    lastCanonicalEventId: `event:${key}`,
    lastEventType: "communication.email.inbound",
  });
}

async function withPair(
  duplicateBucket: "New" | "Opened",
  check: (context: Context) => Promise<void>,
): Promise<void> {
  const context = await createTestStage1Context();
  try {
    await seedContact(context, {
      id: MASTER,
      salesforceContactId: "003MASTER",
      email: "first@example.org",
      occurredAt: "2026-05-01T00:00:00.000Z",
      bucket: "Opened",
    });
    // Newer than anything on the kept contact: a plain rebuild would call it New.
    await seedContact(context, {
      id: DUPLICATE,
      salesforceContactId: null,
      email: "second@example.org",
      occurredAt: "2026-05-20T00:00:00.000Z",
      bucket: duplicateBucket,
    });
    await check(context);
  } finally {
    await context.dispose();
  }
}

const merge = (context: Context, dryRun: boolean) =>
  mergeEmailContactPair({
    db: context.db,
    duplicateContactId: DUPLICATE,
    masterContactId: MASTER,
    dryRun,
  });

describe("merge-email-contact-pair", () => {
  it("moves the history and the second address to the kept contact", async () => {
    await withPair("Opened", async (context) => {
      const result = await merge(context, false);

      expect(result.counts.canonicalEventLedger).toBe(1);
      await expect(
        context.repositories.contacts.findById(DUPLICATE),
      ).resolves.toBeNull();

      const identities =
        await context.repositories.contactIdentities.listByContactId(MASTER);
      expect(
        identities.map((row) => [row.normalizedValue, row.isPrimary]),
      ).toEqual([
        ["first@example.org", true],
        ["second@example.org", false],
      ]);

      const kept = await context.repositories.contacts.findById(MASTER);
      expect(kept?.primaryEmail).toBe("first@example.org");
    });
  });

  it("does not reopen a conversation the team already handled", async () => {
    await withPair("Opened", async (context) => {
      await merge(context, false);
      await expect(
        context.repositories.inboxProjection.findByContactId(MASTER),
      ).resolves.toMatchObject({
        bucket: "Opened",
        lastInboundAt: "2026-05-20T00:00:00.000Z",
      });
    });
  });

  it("keeps an unread duplicate unread", async () => {
    await withPair("New", async (context) => {
      await merge(context, false);
      await expect(
        context.repositories.inboxProjection.findByContactId(MASTER),
      ).resolves.toMatchObject({ bucket: "New" });
    });
  });

  it("changes nothing in a dry run", async () => {
    await withPair("Opened", async (context) => {
      const result = await merge(context, true);

      expect(result.counts.contactsDeleted).toBe(1);
      await expect(
        context.repositories.contacts.findById(DUPLICATE),
      ).resolves.not.toBeNull();
      await expect(
        context.repositories.contactIdentities.listByContactId(MASTER),
      ).resolves.toHaveLength(1);
    });
  });

  it("refuses a duplicate that is anchored to Salesforce", async () => {
    await withPair("Opened", async (context) => {
      await expect(
        mergeEmailContactPair({
          db: context.db,
          duplicateContactId: MASTER,
          masterContactId: DUPLICATE,
          dryRun: false,
        }),
      ).rejects.toThrow("email-only");
    });
  });

  it("refuses when a table it does not move has rows", async () => {
    await withPair("Opened", async (context) => {
      await context.db.execute(sql`
        insert into salesforce_subscription_outbox
          (id, email, contact_id, event_kind, occurred_at)
        values
          (gen_random_uuid(), 'second@example.org', ${DUPLICATE}, 'all_opt_out', now())
      `);
      await expect(merge(context, false)).rejects.toThrow("does not move");
    });
  });

  async function seedHeldMessage(
    context: Context,
    emails: readonly string[],
  ): Promise<void> {
    const { repositories } = context;
    await repositories.sourceEvidence.append({
      id: "evidence:held",
      provider: "gmail",
      providerRecordType: "message",
      providerRecordId: "held",
      receivedAt: "2026-05-10T00:00:00.000Z",
      occurredAt: "2026-05-10T00:00:00.000Z",
      payloadRef: "gmail://message/held",
      idempotencyKey: "evidence:held",
      checksum: "checksum:held",
    });
    await repositories.gmailMessageDetails.upsert({
      sourceEvidenceId: "evidence:held",
      providerRecordId: "held",
      gmailThreadId: "thread:held",
      rfc822MessageId: "<held@example.org>",
      direction: "outbound",
      subject: "Drop off",
      fromHeader: "pnwbio@adventurescientists.org",
      toHeader: emails.join(", "),
      ccHeader: null,
      fromEmails: [],
      toEmails: [],
      ccEmails: [],
      bccEmails: [],
      snippetClean: "See you there",
      bodyTextPreview: "See you there",
      capturedMailbox: "volunteers@adventurescientists.org",
      projectInboxAlias: null,
    });
    await repositories.identityResolutionQueue.upsert({
      id: "case:held",
      sourceEvidenceId: "evidence:held",
      candidateContactIds: [DUPLICATE, MASTER],
      reasonCode: "identity_multi_candidate",
      status: "open",
      openedAt: "2026-05-10T00:00:00.000Z",
      resolvedAt: null,
      normalizedIdentityValues: [...emails],
      anchoredContactId: null,
      explanation: "Multiple candidates before merge.",
    });
  }

  it("releases a held message sent to both of the person's addresses", async () => {
    await withPair("Opened", async (context) => {
      await seedHeldMessage(context, [
        "first@example.org",
        "second@example.org",
      ]);

      await expect(merge(context, false)).resolves.toMatchObject({
        heldMessagesReplayed: 1,
        heldMessagesLeftOpen: 0,
        bucketAfter: "Opened",
      });
      const events =
        await context.repositories.canonicalEvents.listByContactId(MASTER);
      expect(events.map((event) => event.sourceEvidenceId)).toContain(
        "evidence:held",
      );
    });
  });

  it("leaves a held message open when it also names an unknown address", async () => {
    await withPair("Opened", async (context) => {
      await seedHeldMessage(context, [
        "first@example.org",
        "second@example.org",
        "someone-else@example.org",
      ]);

      await expect(merge(context, false)).resolves.toMatchObject({
        heldMessagesReplayed: 0,
        heldMessagesLeftOpen: 1,
      });
    });
  });
});
