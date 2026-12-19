import { describe, expect, it } from "vitest";

import { createStage1TimelinePresentationService } from "@as-comms/domain";
import {
  buildGmailMessageRecord,
  mapGmailRecord,
  type GmailProviderCloseMessageInput
} from "@as-comms/integrations";

import { backfillGmailRfc822MessageIds } from "../src/ops/backfill-gmail-rfc822-message-ids.js";
import { createTestWorkerContext, type TestWorkerContext } from "./helpers.js";

const contactId = "contact:salesforce:003-header-case";
const salesforceContactId = "003-header-case";
const volunteerEmail = "volunteer@example.org";
const mailbox = "volunteers@adventurescientists.org";
const projectAlias = "project-antarctica@adventurescientists.org";

async function seedContact(context: TestWorkerContext) {
  await context.normalization.upsertNormalizedContactGraph({
    contact: {
      id: contactId,
      salesforceContactId,
      displayName: "Header Case Volunteer",
      primaryEmail: volunteerEmail,
      primaryPhone: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    },
    identities: [
      {
        id: `identity:${contactId}:salesforce`,
        contactId,
        kind: "salesforce_contact_id",
        normalizedValue: salesforceContactId,
        isPrimary: true,
        source: "salesforce",
        verifiedAt: "2026-01-01T00:00:00.000Z"
      },
      {
        id: `identity:${contactId}:email`,
        contactId,
        kind: "email",
        normalizedValue: volunteerEmail,
        isPrimary: true,
        source: "salesforce",
        verifiedAt: "2026-01-01T00:00:00.000Z"
      }
    ],
    memberships: [
      {
        id: `membership:${contactId}:project`,
        contactId,
        salesforceMembershipId: `membership:${contactId}:project:sf`,
        projectId: "project-header-case",
        expeditionId: "expedition-header-case",
        role: "volunteer",
        status: "active",
        source: "salesforce",
        createdAt: "2026-01-01T00:00:00.000Z"
      }
    ]
  });
}

function buildCommand(input: {
  readonly recordId: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly checksum: string;
  readonly receivedAt: string;
}) {
  const builderInput: GmailProviderCloseMessageInput = {
    recordId: input.recordId,
    threadId: `thread-${input.recordId}`,
    labelIds: ["INBOX"],
    snippet: "Message body",
    snippetClean: "Message body",
    bodyTextPreview: "Message body",
    internalDate: "1767225600000",
    headers: input.headers,
    payloadRef: `gmail://${mailbox}/messages/${input.recordId}`,
    checksum: input.checksum,
    capturedMailbox: mailbox,
    receivedAt: input.receivedAt,
    internalAddresses: [mailbox, projectAlias],
    projectInboxAliases: [projectAlias]
  };
  const mapped = mapGmailRecord(buildGmailMessageRecord(builderInput));

  if (mapped.outcome !== "command" || mapped.command.kind !== "canonical_event") {
    throw new Error("Expected a Gmail canonical event command.");
  }

  return mapped.command.input;
}

describe("Gmail re-capture after a header-casing fix", () => {
  it("keeps one canonical event when the re-captured message gains a Message-ID collapse key", async () => {
    const context = await createTestWorkerContext();
    await seedContact(context);
    const baseHeaders = {
      From: `Volunteer <${volunteerEmail}>`,
      To: projectAlias,
      Subject: "Hex 09509",
      Date: "Thu, 01 Jan 2026 00:00:00 +0000"
    };

    // First capture: the old builder missed `Message-Id`, so no collapse key.
    const firstCapture = buildCommand({
      recordId: "gmail-header-case-1",
      headers: baseHeaders,
      checksum: "checksum:v1",
      receivedAt: "2026-01-01T00:01:00.000Z"
    });
    expect(firstCapture.gmailMessageDetail?.rfc822MessageId).toBeNull();
    await context.normalization.applyNormalizedCanonicalEvent(firstCapture);
    const [originalEvent] =
      await context.repositories.canonicalEvents.listByContactId(contactId);

    // Re-capture: the header is now read, which changes the canonical
    // idempotency key. Once with a new checksum (supersede), once unchanged.
    for (const checksum of ["checksum:v2", "checksum:v2"]) {
      const recapture = buildCommand({
        recordId: "gmail-header-case-1",
        headers: {
          ...baseHeaders,
          "Message-Id": "<CABMOGC-abc@mail.gmail.com>"
        },
        checksum,
        receivedAt: "2026-01-02T00:00:00.000Z"
      });
      expect(recapture.canonicalEvent.idempotencyKey).not.toBe(
        firstCapture.canonicalEvent.idempotencyKey
      );
      await context.normalization.applyNormalizedCanonicalEvent(recapture);
    }

    const events =
      await context.repositories.canonicalEvents.listByContactId(contactId);
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe(originalEvent?.id);

    const timeline =
      await context.repositories.timelineProjection.listByContactId(contactId);
    expect(timeline).toHaveLength(1);

    const [detail] =
      await context.repositories.gmailMessageDetails.listBySourceEvidenceIds([
        firstCapture.sourceEvidence.id
      ]);
    expect(detail?.rfc822MessageId).toBe("<CABMOGC-abc@mail.gmail.com>");
  });
});

describe("Gmail automatic replies", () => {
  it("keeps an out-of-office reply on the timeline without reopening the row or counting as a reply", async () => {
    const context = await createTestWorkerContext();
    await seedContact(context);
    const realReply = buildCommand({
      recordId: "gmail-real-reply",
      headers: {
        From: `Volunteer <${volunteerEmail}>`,
        To: projectAlias,
        Subject: "Re: Gear kit",
        Date: "Thu, 01 Jan 2026 00:00:00 +0000",
        "Message-ID": "<real-reply@example.org>"
      },
      checksum: "checksum:real",
      receivedAt: "2026-01-01T00:01:00.000Z"
    });
    await context.normalization.applyNormalizedCanonicalEvent(realReply);
    const before =
      await context.repositories.inboxProjection.findByContactId(contactId);
    if (before === null) {
      throw new Error("Expected an inbox row after the first reply.");
    }
    expect(before.bucket).toBe("New");
    await context.repositories.inboxProjection.upsert({
      ...before,
      bucket: "Opened"
    });

    const autoReply = buildCommand({
      recordId: "gmail-auto-reply",
      headers: {
        From: `Volunteer <${volunteerEmail}>`,
        To: projectAlias,
        Subject: "Automatic reply: Not finding a butternut is still data",
        Date: "Fri, 02 Jan 2026 00:00:00 +0000",
        "Message-ID": "<auto-reply@example.org>",
        "auto-submitted": "auto-generated"
      },
      checksum: "checksum:auto",
      receivedAt: "2026-01-02T00:01:00.000Z"
    });
    expect(autoReply.communicationClassification?.messageKind).toBe("auto");
    await context.normalization.applyNormalizedCanonicalEvent(autoReply);

    const after =
      await context.repositories.inboxProjection.findByContactId(contactId);
    expect(after?.bucket).toBe("Opened");
    expect(after?.lastInboundAt).toBe(before.lastInboundAt);
    expect(after?.lastActivityAt).toBe("2026-01-02T00:00:00.000Z");

    const timeline = await createStage1TimelinePresentationService(
      context.repositories
    ).listTimelineItemsByContactId(contactId);
    const autoItem = timeline.find(
      (item) => item.canonicalEventId === autoReply.canonicalEvent.id
    );
    expect(autoItem).toMatchObject({
      family: "one_to_one_email",
      direction: "inbound",
      isAutoReply: true
    });
    const realItem = timeline.find(
      (item) => item.canonicalEventId === realReply.canonicalEvent.id
    );
    expect(realItem).not.toHaveProperty("isAutoReply");
  });
});

describe("backfill-gmail-rfc822-message-ids", () => {
  it("reads Message-Id in any casing, writes nothing on dry-run, and fills only empty live rows on --apply", async () => {
    const context = await createTestWorkerContext();
    await seedContact(context);
    const live = buildCommand({
      recordId: "gmail-missing-id",
      headers: {
        From: projectAlias,
        To: volunteerEmail,
        Subject: "Re: Hex",
        Date: "Thu, 01 Jan 2026 00:00:00 +0000"
      },
      checksum: "checksum:missing",
      receivedAt: "2026-01-01T00:01:00.000Z"
    });
    await context.normalization.applyNormalizedCanonicalEvent(live);
    const gmailCalls: string[] = [];
    const gmail = {
      listMessageIds: () => Promise.resolve([]),
      getMessage: ({ messageId }: { readonly messageId: string }) => {
        gmailCalls.push(messageId);
        return Promise.resolve({
          id: messageId,
          threadId: null,
          labelIds: [],
          snippet: "",
          internalDate: "0",
          payload: {
            headers: [{ name: "Message-Id", value: " <gmail-own@mail.gmail.com> " }]
          }
        });
      }
    };
    const logger = { log: () => undefined, error: () => undefined };
    const readStored = async () =>
      (
        await context.repositories.gmailMessageDetails.listBySourceEvidenceIds([
          live.sourceEvidence.id
        ])
      )[0]?.rfc822MessageId ?? null;

    const dryRun = await backfillGmailRfc822MessageIds({
      db: context.db,
      gmail,
      defaultMailbox: mailbox,
      apply: false,
      logger
    });
    expect(dryRun).toMatchObject({ mode: "dry-run", checked: 1, found: 1, written: 0 });
    expect(await readStored()).toBeNull();

    const applied = await backfillGmailRfc822MessageIds({
      db: context.db,
      gmail,
      defaultMailbox: mailbox,
      apply: true,
      logger
    });
    expect(applied).toMatchObject({ mode: "apply", found: 1, written: 1 });
    expect(await readStored()).toBe("<gmail-own@mail.gmail.com>");
    expect(gmailCalls).toEqual(["gmail-missing-id", "gmail-missing-id"]);

    const again = await backfillGmailRfc822MessageIds({
      db: context.db,
      gmail,
      defaultMailbox: mailbox,
      apply: true,
      logger
    });
    expect(again).toMatchObject({ emptyRows: 0, written: 0 });
    expect(
      await context.repositories.canonicalEvents.listByContactId(contactId)
    ).toHaveLength(1);
  });
});
