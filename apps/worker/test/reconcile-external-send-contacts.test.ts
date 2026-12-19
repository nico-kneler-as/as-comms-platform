import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  claimExternalEmailSend,
  findExternalEmailSendById,
  finishExternalEmailSend,
  projectDimensions,
  setExternalEmailSendContact,
  upsertExternalSender,
} from "@as-comms/db";
import type { ExternalEmailContactMatch, ExternalEmailSendStatus } from "@as-comms/contracts";

import { createReconcileExternalSendContactsTask } from "../src/jobs/reconcile-external-send-contacts.js";
import { reconcileExternalSendContacts } from "../src/ops/reconcile-external-send-contacts.js";
import { createTestStage1Context } from "./helpers.js";

type WorkerContext = Awaited<ReturnType<typeof createTestStage1Context>>;

const SENT_AT = new Date("2026-12-13T18:04:05.000Z");
const NOW = new Date("2026-12-19T12:00:00.000Z");
const CONTACT_ID = "contact:approved-volunteer";
const SF_ID = "003APPROVED000001";
const silentLogger = { log: () => undefined };

async function seedSend(
  context: WorkerContext,
  input: {
    readonly key: string;
    readonly email?: string;
    readonly salesforceContactId?: string | null;
    readonly status?: Exclude<ExternalEmailSendStatus, "sending">;
    readonly contactMatch?: ExternalEmailContactMatch;
    readonly category?: "lifecycle" | "staff_test";
    readonly at?: Date;
  },
): Promise<string> {
  const at = input.at ?? SENT_AT;
  const claim = await claimExternalEmailSend(context.db, {
    senderId: "endurance-production",
    idempotencyKey: input.key,
    requestHash: `hash-${input.key}`,
    projectKey: "TWBP",
    projectId: "project:twbp",
    category: input.category ?? "lifecycle",
    messageKey: "youre_in",
    recipientEmail: input.email ?? "approved@example.org",
    salesforceContactId:
      input.salesforceContactId === undefined ? SF_ID : input.salesforceContactId,
    subject: "You're in!",
    textBody: "Welcome to the winter season.",
    at,
  });
  if (!claim.claimed) throw new Error("seed claim failed");
  const status = input.status ?? "sent";
  await finishExternalEmailSend(
    context.db,
    claim.record.id,
    {
      status,
      reason: status === "sent" ? null : "manual",
      providerMessageId: status === "sent" ? `pm-${input.key}` : null,
      submittedAt: status === "sent" ? at : null,
    },
    at,
  );
  await setExternalEmailSendContact(
    context.db,
    claim.record.id,
    { contactId: null, contactMatch: input.contactMatch ?? "no_contact" },
    at,
  );
  return claim.record.id;
}

async function seedContact(context: WorkerContext): Promise<void> {
  await context.repositories.contacts.upsert({
    id: CONTACT_ID,
    salesforceContactId: SF_ID,
    displayName: "Approved Volunteer",
    // A different address than the one Endurance used: matched by SF id.
    primaryEmail: "other-address@example.org",
    primaryPhone: null,
    createdAt: "2026-12-13T18:10:00.000Z",
    updatedAt: "2026-12-13T18:10:00.000Z",
  });
}

function run(context: WorkerContext) {
  return reconcileExternalSendContacts({
    db: context.db,
    persistence: context.persistence,
    normalization: context.normalization,
    now: () => NOW,
    logger: silentLogger,
  });
}

describe("reconcileExternalSendContacts", () => {
  let context: WorkerContext;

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
      id: "endurance-production",
      system: "endurance",
      environment: "production",
      recipientAllowlist: null,
    });
  });

  afterEach(async () => {
    await context.dispose();
  });

  it("leaves a row alone while the contact still does not exist", async () => {
    const sendId = await seedSend(context, { key: "a" });

    const report = await run(context);

    expect(report).toMatchObject({ scanned: 1, linked: 0, stillNoContact: 1 });
    const row = await findExternalEmailSendById(context.db, sendId);
    expect(row).toMatchObject({ contactMatch: "no_contact", contactId: null });
  });

  it("links the row once the contact exists and puts the email on the timeline, dated when it was sent, never in the Inbox", async () => {
    const sendId = await seedSend(context, { key: "a" });
    await seedContact(context);

    const report = await run(context);

    expect(report).toMatchObject({ scanned: 1, linked: 1, errors: [] });
    expect(await findExternalEmailSendById(context.db, sendId)).toMatchObject({
      contactMatch: "matched",
      contactId: CONTACT_ID,
    });

    const timeline =
      await context.repositories.timelineProjection.listByContactId(CONTACT_ID);
    expect(timeline).toHaveLength(1);
    expect(timeline[0]).toMatchObject({
      eventType: "automated.email.sent",
      occurredAt: SENT_AT.toISOString(),
    });
    const details =
      await context.repositories.salesforceCommunicationDetails.listBySourceEvidenceIds(
        ["source:endurance-email:pm-a"],
      );
    expect(details[0]).toMatchObject({
      subject: "You're in!",
      snippet: "Welcome to the winter season.",
      sourceLabel: "Endurance",
    });
    // D-063: automated sends never reach the Inbox.
    expect(
      await context.repositories.inboxProjection.findByContactId(CONTACT_ID),
    ).toBeNull();
  });

  it("records nothing twice when it runs again", async () => {
    await seedSend(context, { key: "a" });
    await seedContact(context);

    await run(context);
    const second = await run(context);

    expect(second).toMatchObject({ scanned: 0, linked: 0 });
    expect(
      await context.repositories.timelineProjection.listByContactId(CONTACT_ID),
    ).toHaveLength(1);
    expect(
      await context.repositories.canonicalEvents.listByContactId(CONTACT_ID),
    ).toHaveLength(1);
  });

  it("matches by email when there is no Salesforce id", async () => {
    await seedContact(context);
    const sendId = await seedSend(context, {
      key: "b",
      email: "other-address@example.org",
      salesforceContactId: null,
    });

    const report = await run(context);

    expect(report.linked).toBe(1);
    expect(await findExternalEmailSendById(context.db, sendId)).toMatchObject({
      contactId: CONTACT_ID,
    });
  });

  it("skips ambiguous, unsent, non-lifecycle and old rows", async () => {
    await seedContact(context);
    const ambiguous = await seedSend(context, {
      key: "amb",
      contactMatch: "ambiguous_contact",
    });
    const suppressed = await seedSend(context, { key: "sup", status: "suppressed" });
    const test = await seedSend(context, { key: "test", category: "staff_test" });
    const old = await seedSend(context, {
      key: "old",
      at: new Date("2026-09-01T00:00:00.000Z"),
    });

    const report = await run(context);

    expect(report).toMatchObject({ scanned: 0, linked: 0, ambiguousRows: 1 });
    for (const id of [suppressed, test, old]) {
      expect(await findExternalEmailSendById(context.db, id)).toMatchObject({
        contactMatch: "no_contact",
        contactId: null,
      });
    }
    expect(await findExternalEmailSendById(context.db, ambiguous)).toMatchObject({
      contactMatch: "ambiguous_contact",
      contactId: null,
    });
    expect(
      await context.repositories.timelineProjection.listByContactId(CONTACT_ID),
    ).toEqual([]);
  });

  it("runs as a worker task", async () => {
    await seedSend(context, { key: "a" });
    await seedContact(context);
    const task = createReconcileExternalSendContactsTask({
      db: context.db,
      persistence: context.persistence,
      normalization: context.normalization,
      now: () => NOW,
      logger: silentLogger,
    });

    await task({}, {} as never);

    expect(
      await context.repositories.timelineProjection.listByContactId(CONTACT_ID),
    ).toHaveLength(1);
  });
});
