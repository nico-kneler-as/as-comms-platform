import type {
  PostmarkMessagesClient,
  PostmarkOutboundMessageDetails,
} from "@as-comms/integrations";
import { describe, expect, it } from "vitest";

import { createTestStage1Context } from "./helpers.js";
import { backfillEnduranceEmails } from "../src/ops/backfill-endurance-emails.js";

type WorkerContext = Awaited<ReturnType<typeof createTestStage1Context>>;

const CONTACT_ID = "contact:endurance-volunteer";
const silentLogger = { log: () => undefined, error: () => undefined };

async function seedContact(context: WorkerContext): Promise<void> {
  await context.repositories.contacts.upsert({
    id: CONTACT_ID,
    salesforceContactId: "003ENDURANCE00001",
    displayName: "Endurance Volunteer",
    primaryEmail: "volunteer@example.org",
    primaryPhone: null,
    createdAt: "2026-12-01T08:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
  });
}

function message(
  id: string,
  recipient: string,
  overrides: Partial<PostmarkOutboundMessageDetails> = {},
): PostmarkOutboundMessageDetails {
  return {
    MessageID: id,
    MessageStream: "outbound",
    To: [{ Email: recipient, Name: null }],
    Recipients: [recipient],
    ReceivedAt: "2026-12-07T15:30:00-05:00",
    Subject: "You're in for winter",
    TextBody: "Hi there,\n\nYou're in for the winter season.",
    HtmlBody: null,
    Tag: "youre_in",
    Status: "Sent",
    Metadata: null,
    ...overrides,
  };
}

function fakeClient(
  messages: readonly PostmarkOutboundMessageDetails[],
  options: { readonly goneIds?: readonly string[] } = {},
): PostmarkMessagesClient & { detailCalls: string[] } {
  const detailCalls: string[] = [];
  return {
    detailCalls,
    listOutboundMessages: ({ count, offset }) =>
      Promise.resolve({
        totalCount: messages.length,
        messages: messages.slice(offset, offset + count).map((item) => ({
          MessageID: item.MessageID,
          MessageStream: item.MessageStream,
          Recipients: item.Recipients,
          ReceivedAt: item.ReceivedAt,
          Subject: item.Subject,
          Tag: item.Tag,
          Status: item.Status,
        })),
      }),
    getOutboundMessageDetails: (messageId) => {
      detailCalls.push(messageId);
      if (options.goneIds?.includes(messageId) === true) {
        return Promise.resolve(null);
      }
      return Promise.resolve(
        messages.find((item) => item.MessageID === messageId) ?? null,
      );
    },
  };
}

describe("backfillEnduranceEmails", () => {
  it("dry-run matches recipients and writes nothing", async () => {
    const context = await createTestStage1Context();
    try {
      await seedContact(context);
      const client = fakeClient([
        message("pm-1", "volunteer@example.org"),
        message("pm-2", "stranger@example.org"),
      ]);

      const result = await backfillEnduranceEmails({
        db: context.db,
        client,
        dryRun: true,
        logger: silentLogger,
      });

      expect(result).toMatchObject({
        dryRun: true,
        listed: 2,
        matchedContact: 1,
        noContact: 1,
        recorded: 0,
      });
      expect(client.detailCalls).toEqual([]);
      expect(
        await context.repositories.timelineProjection.listByContactId(
          CONTACT_ID,
        ),
      ).toEqual([]);
    } finally {
      await context.dispose();
    }
  });

  it("records each email on the timeline only, with its subject and text, and re-runs as a no-op", async () => {
    const context = await createTestStage1Context();
    try {
      await seedContact(context);
      const client = fakeClient(
        [
          message("pm-1", "Volunteer@Example.org"),
          message("pm-2", "stranger@example.org"),
          message("pm-3", "volunteer@example.org", {
            Subject: "Not this winter",
            Tag: "not_this_winter",
            TextBody: null,
            HtmlBody: "<p>Thanks for applying.</p><p>Not this winter.</p>",
          }),
          message("pm-4", "volunteer@example.org"),
        ],
        { goneIds: ["pm-4"] },
      );

      const result = await backfillEnduranceEmails({
        db: context.db,
        client,
        dryRun: false,
        logger: silentLogger,
      });

      expect(result).toMatchObject({
        listed: 4,
        recorded: 2,
        alreadyRecorded: 0,
        contentGone: 1,
        failed: 0,
      });

      const timeline =
        await context.repositories.timelineProjection.listByContactId(
          CONTACT_ID,
        );
      expect(timeline).toHaveLength(2);
      expect(timeline.map((row) => row.eventType)).toEqual([
        "automated.email.sent",
        "automated.email.sent",
      ]);
      expect(
        await context.repositories.inboxProjection.findByContactId(CONTACT_ID),
      ).toBeNull();

      const details =
        await context.repositories.salesforceCommunicationDetails.listBySourceEvidenceIds(
          ["source:endurance-email:pm-1", "source:endurance-email:pm-3"],
        );
      const byId = new Map(
        details.map((detail) => [detail.providerRecordId, detail]),
      );
      expect(byId.get("pm-1")).toMatchObject({
        subject: "You're in for winter",
        sourceLabel: "Endurance",
        messageKind: "auto",
      });
      expect(byId.get("pm-3")?.snippet).toBe(
        "Thanks for applying.\nNot this winter.",
      );

      const rerun = await backfillEnduranceEmails({
        db: context.db,
        client,
        dryRun: false,
        logger: silentLogger,
      });
      expect(rerun).toMatchObject({ recorded: 0, alreadyRecorded: 2 });
      expect(
        await context.repositories.timelineProjection.listByContactId(
          CONTACT_ID,
        ),
      ).toHaveLength(2);
    } finally {
      await context.dispose();
    }
  });
});
