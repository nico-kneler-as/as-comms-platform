import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  claimExternalEmailSend,
  countActiveExternalSenderKeys,
  findExternalEmailSendById,
  findExternalSenderByKeyHash,
  findExternalSenderProject,
  finishExternalEmailSend,
  insertExternalSenderKey,
  listPendingExternalSendDeadLetters,
  markStaleExternalEmailSendUnknown,
  reclaimRefusedExternalEmailSend,
  recordExternalEmailSendDelivery,
  revokeExternalSenderKey,
  upsertExternalSender,
  upsertExternalSenderProject,
} from "../src/external-email-sends-repository.js";
import { externalSenders, postmarkWebhookDeadLetter, projectDimensions } from "../src/index.js";
import { createTestStage1Context, type TestStage1Context } from "./helpers.js";

const AT = new Date("2026-12-11T12:00:00.000Z");

function claimInput(key: string) {
  return {
    senderId: "endurance-staging",
    idempotencyKey: key,
    requestHash: "hash-1",
    projectKey: "TWBP",
    projectId: "project:twbp",
    category: "lifecycle" as const,
    messageKey: "youre_in",
    recipientEmail: "tester@example.org",
    salesforceContactId: null,
    subject: "You're in",
    textBody: "Welcome",
    at: AT,
  };
}

describe("external email send repository", () => {
  let context: TestStage1Context;

  beforeEach(async () => {
    context = await createTestStage1Context();
    await context.db.insert(projectDimensions).values({
      projectId: "project:twbp",
      projectName: "Whitebark Pine",
      aiKnowledgeSources: [],
      aiOperatingContext: "",
      aiAutoSyncSchedule: "never",
      source: "manual",
    });
    await upsertExternalSender(context.db, {
      id: "endurance-staging",
      system: "endurance",
      environment: "staging",
      recipientAllowlist: ["Tester@Example.org"],
    });
  });

  afterEach(async () => {
    await context.dispose();
  });

  it("lets only one of two concurrent calls claim a key", async () => {
    const [a, b] = await Promise.all([
      claimExternalEmailSend(context.db, claimInput("endurance:staging:message_log:1")),
      claimExternalEmailSend(context.db, claimInput("endurance:staging:message_log:1")),
    ]);

    expect([a.claimed, b.claimed].sort()).toEqual([false, true]);
    const winner = a.claimed ? a.record : b.claimed ? b.record : null;
    const loser = a.claimed ? b : a;
    expect(loser.claimed).toBe(false);
    if (!loser.claimed) {
      expect(loser.existing.id).toBe(winner?.id);
      expect(loser.existing.status).toBe("sending");
    }
  });

  it("finishes only a claimed row, reclaims only a refused one, and settles a stale claim", async () => {
    const claim = await claimExternalEmailSend(context.db, claimInput("k:1"));
    if (!claim.claimed) throw new Error("expected a claim");
    const id = claim.record.id;

    const refused = await finishExternalEmailSend(
      context.db,
      id,
      { status: "refused", reason: "postmark_300" },
      AT,
    );
    expect(refused?.status).toBe("refused");
    expect(
      await finishExternalEmailSend(context.db, id, { status: "sent", reason: null }, AT),
    ).toBeNull();

    const reclaimed = await reclaimRefusedExternalEmailSend(context.db, id, AT);
    expect(reclaimed).toMatchObject({ status: "sending", reason: null });
    expect(await reclaimRefusedExternalEmailSend(context.db, id, AT)).toBeNull();

    // Not stale yet: the claim is newer than the cut-off.
    expect(
      await markStaleExternalEmailSendUnknown(context.db, id, new Date(AT.getTime() - 1), AT),
    ).toBeNull();
    const stale = await markStaleExternalEmailSendUnknown(
      context.db,
      id,
      new Date(AT.getTime() + 1),
      AT,
    );
    expect(stale).toMatchObject({ status: "unknown_outcome", reason: "stale_claim" });
  });

  it("moves the delivery status forward only", async () => {
    const claim = await claimExternalEmailSend(context.db, claimInput("k:delivery"));
    if (!claim.claimed) throw new Error("expected a claim");
    const id = claim.record.id;
    const t = (minute: number) => new Date(`2026-12-11T12:${String(minute).padStart(2, "0")}:00.000Z`);

    expect(await recordExternalEmailSendDelivery(context.db, id, "delivered", t(1), t(1))).toBe(true);
    expect(await recordExternalEmailSendDelivery(context.db, id, "bounced", t(2), t(2))).toBe(true);
    // A late or replayed Delivery never hides the bounce.
    expect(await recordExternalEmailSendDelivery(context.db, id, "delivered", t(3), t(3))).toBe(false);
    expect(await recordExternalEmailSendDelivery(context.db, id, "complained", t(4), t(4))).toBe(true);
    expect(await recordExternalEmailSendDelivery(context.db, id, "complained", t(5), t(5))).toBe(false);

    const row = await findExternalEmailSendById(context.db, id);
    expect(row).toMatchObject({ deliveryStatus: "complained", deliveryAt: t(4).toISOString() });
    expect(await findExternalEmailSendById(context.db, "00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  it("lists pending dead letters for external sends only", async () => {
    const base = {
      recordType: "Delivery",
      messageId: "c4f01198-2b36-4621-b757-fa9196d3792e",
      failureKind: "snapshot_not_found" as const,
      failureMessage: "Postmark MessageID has no matching audience snapshot",
    };
    await context.db.insert(postmarkWebhookDeadLetter).values([
      { ...base, payloadJson: { Metadata: { externalSendId: "a" } } },
      { ...base, payloadJson: { Metadata: { externalSendId: "b" } }, status: "retried" },
      { ...base, payloadJson: { Metadata: { audienceSnapshotId: "c" } } },
      { ...base, payloadJson: { Metadata: null } },
    ]);

    const rows = await listPendingExternalSendDeadLetters(context.db, 100);
    expect(rows.map((row) => row.payloadJson)).toEqual([
      { Metadata: { externalSendId: "a" } },
    ]);
  });

  it("finds a caller by an active key hash only", async () => {
    const key = await insertExternalSenderKey(context.db, {
      senderId: "endurance-staging",
      keyHash: "hash-of-key",
      label: "staging",
    });
    expect(await findExternalSenderByKeyHash(context.db, "hash-of-key")).toMatchObject({
      id: "endurance-staging",
      environment: "staging",
      recipientAllowlist: ["tester@example.org"],
    });
    expect(await countActiveExternalSenderKeys(context.db, "endurance-staging")).toBe(1);

    expect(await revokeExternalSenderKey(context.db, key.id, AT)).toBe(true);
    expect(await findExternalSenderByKeyHash(context.db, "hash-of-key")).toBeNull();
    expect(await countActiveExternalSenderKeys(context.db, "endurance-staging")).toBe(0);
  });

  it("stores the registry with lower-cased addresses", async () => {
    await upsertExternalSenderProject(context.db, {
      senderId: "endurance-staging",
      projectKey: "TWBP",
      projectId: "project:twbp",
      allowedFrom: ["Whitebark@AdventureScientists.org"],
      allowedReplyTo: [],
    });
    expect(
      await findExternalSenderProject(context.db, "endurance-staging", "TWBP"),
    ).toMatchObject({ allowedFrom: ["whitebark@adventurescientists.org"] });
    expect(await findExternalSenderProject(context.db, "endurance-staging", "OTHER")).toBeNull();
  });

  it("refuses a staging caller without a recipient allowlist", async () => {
    await expect(
      context.db.insert(externalSenders).values({
        id: "endurance-staging-2",
        system: "endurance",
        environment: "staging",
        recipientAllowlist: null,
      }),
    ).rejects.toThrow();
  });
});
