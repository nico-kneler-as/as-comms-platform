import { and, asc, eq, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import type {
  ExternalEmailCategory,
  ExternalEmailContactMatch,
  ExternalEmailDeliveryStatus,
  ExternalEmailSendRecord,
  ExternalEmailSendStatus,
  ExternalSenderProjectRecord,
  ExternalSenderRecord,
} from "@as-comms/contracts";

import type { DatabaseSchema } from "./schema/index.js";
import {
  externalEmailSends,
  externalSenderKeys,
  externalSenderProjects,
  externalSenders,
  postmarkWebhookDeadLetter,
} from "./schema/index.js";

/**
 * Storage for the send API for external systems (PRD #784 step 2).
 *
 * The one rule this file keeps: a send row is claimed (`sending`) by the
 * unique (sender, idempotency key) index before Postmark is called, so two
 * calls with one key cannot both send.
 */

export type ExternalEmailSendsDatabase = PgDatabase<
  PgQueryResultHKT,
  DatabaseSchema
>;

type SendRow = typeof externalEmailSends.$inferSelect;
type SenderRow = typeof externalSenders.$inferSelect;
type SenderProjectRow = typeof externalSenderProjects.$inferSelect;

function toIso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function mapSendRow(row: SendRow): ExternalEmailSendRecord {
  return {
    id: row.id,
    senderId: row.senderId,
    idempotencyKey: row.idempotencyKey,
    requestHash: row.requestHash,
    projectKey: row.projectKey,
    projectId: row.projectId,
    category: row.category as ExternalEmailCategory,
    messageKey: row.messageKey,
    recipientEmail: row.recipientEmail,
    salesforceContactId: row.salesforceContactId,
    contactId: row.contactId,
    contactMatch: row.contactMatch as ExternalEmailContactMatch | null,
    status: row.status as ExternalEmailSendStatus,
    reason: row.reason,
    providerMessageId: row.providerMessageId,
    submittedAt: toIso(row.submittedAt),
    deliveryStatus: row.deliveryStatus as ExternalEmailDeliveryStatus | null,
    deliveryAt: toIso(row.deliveryAt),
    subject: row.subject,
    textBody: row.textBody,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapSenderRow(row: SenderRow): ExternalSenderRecord {
  return {
    id: row.id,
    system: row.system as ExternalSenderRecord["system"],
    environment: row.environment as ExternalSenderRecord["environment"],
    paused: row.paused,
    recipientAllowlist: row.recipientAllowlist,
  };
}

function mapSenderProjectRow(
  row: SenderProjectRow,
): ExternalSenderProjectRecord {
  return {
    senderId: row.senderId,
    projectKey: row.projectKey,
    projectId: row.projectId,
    allowedFrom: row.allowedFrom,
    allowedReplyTo: row.allowedReplyTo,
  };
}

// ---------------------------------------------------------------------------
// Callers and keys
// ---------------------------------------------------------------------------

/** The caller an active (not revoked) key belongs to. */
export async function findExternalSenderByKeyHash(
  db: ExternalEmailSendsDatabase,
  keyHash: string,
): Promise<ExternalSenderRecord | null> {
  const [row] = await db
    .select({ sender: externalSenders })
    .from(externalSenderKeys)
    .innerJoin(
      externalSenders,
      eq(externalSenders.id, externalSenderKeys.senderId),
    )
    .where(
      and(
        eq(externalSenderKeys.keyHash, keyHash),
        isNull(externalSenderKeys.revokedAt),
      ),
    )
    .limit(1);
  return row === undefined ? null : mapSenderRow(row.sender);
}

export async function findExternalSenderById(
  db: ExternalEmailSendsDatabase,
  senderId: string,
): Promise<ExternalSenderRecord | null> {
  const [row] = await db
    .select()
    .from(externalSenders)
    .where(eq(externalSenders.id, senderId))
    .limit(1);
  return row === undefined ? null : mapSenderRow(row);
}

export async function findExternalSenderProject(
  db: ExternalEmailSendsDatabase,
  senderId: string,
  projectKey: string,
): Promise<ExternalSenderProjectRecord | null> {
  const [row] = await db
    .select()
    .from(externalSenderProjects)
    .where(
      and(
        eq(externalSenderProjects.senderId, senderId),
        eq(externalSenderProjects.projectKey, projectKey),
      ),
    )
    .limit(1);
  return row === undefined ? null : mapSenderProjectRow(row);
}

export interface UpsertExternalSenderInput {
  readonly id: string;
  readonly system: ExternalSenderRecord["system"];
  readonly environment: ExternalSenderRecord["environment"];
  readonly recipientAllowlist: readonly string[] | null;
}

export async function upsertExternalSender(
  db: ExternalEmailSendsDatabase,
  input: UpsertExternalSenderInput,
): Promise<ExternalSenderRecord> {
  const allowlist =
    input.recipientAllowlist === null
      ? null
      : input.recipientAllowlist.map((email) => email.trim().toLowerCase());
  const [row] = await db
    .insert(externalSenders)
    .values({
      id: input.id,
      system: input.system,
      environment: input.environment,
      recipientAllowlist: allowlist,
    })
    .onConflictDoUpdate({
      target: externalSenders.id,
      set: {
        system: input.system,
        environment: input.environment,
        recipientAllowlist: allowlist,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (row === undefined) {
    throw new Error("external_sender_upsert_returned_no_row");
  }
  return mapSenderRow(row);
}

export async function setExternalSenderPaused(
  db: ExternalEmailSendsDatabase,
  senderId: string,
  paused: boolean,
): Promise<boolean> {
  const rows = await db
    .update(externalSenders)
    .set({ paused, updatedAt: new Date() })
    .where(eq(externalSenders.id, senderId))
    .returning({ id: externalSenders.id });
  return rows.length > 0;
}

export async function upsertExternalSenderProject(
  db: ExternalEmailSendsDatabase,
  input: Omit<ExternalSenderProjectRecord, never>,
): Promise<ExternalSenderProjectRecord> {
  const allowedFrom = input.allowedFrom.map((a) => a.trim().toLowerCase());
  const allowedReplyTo = input.allowedReplyTo.map((a) =>
    a.trim().toLowerCase(),
  );
  const [row] = await db
    .insert(externalSenderProjects)
    .values({
      senderId: input.senderId,
      projectKey: input.projectKey,
      projectId: input.projectId,
      allowedFrom,
      allowedReplyTo,
    })
    .onConflictDoUpdate({
      target: [externalSenderProjects.senderId, externalSenderProjects.projectKey],
      set: {
        projectId: input.projectId,
        allowedFrom,
        allowedReplyTo,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (row === undefined) {
    throw new Error("external_sender_project_upsert_returned_no_row");
  }
  return mapSenderProjectRow(row);
}

export async function countActiveExternalSenderKeys(
  db: ExternalEmailSendsDatabase,
  senderId: string,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(externalSenderKeys)
    .where(
      and(
        eq(externalSenderKeys.senderId, senderId),
        isNull(externalSenderKeys.revokedAt),
      ),
    );
  return row?.count ?? 0;
}

export async function insertExternalSenderKey(
  db: ExternalEmailSendsDatabase,
  input: { readonly senderId: string; readonly keyHash: string; readonly label: string },
): Promise<{ readonly id: string }> {
  const [row] = await db
    .insert(externalSenderKeys)
    .values(input)
    .returning({ id: externalSenderKeys.id });
  if (row === undefined) {
    throw new Error("external_sender_key_insert_returned_no_row");
  }
  return row;
}

export async function listExternalSenderKeys(
  db: ExternalEmailSendsDatabase,
  senderId: string,
): Promise<
  readonly {
    readonly id: string;
    readonly label: string;
    readonly createdAt: string;
    readonly revokedAt: string | null;
  }[]
> {
  const rows = await db
    .select()
    .from(externalSenderKeys)
    .where(eq(externalSenderKeys.senderId, senderId));
  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    createdAt: row.createdAt.toISOString(),
    revokedAt: toIso(row.revokedAt),
  }));
}

export async function revokeExternalSenderKey(
  db: ExternalEmailSendsDatabase,
  keyId: string,
  at: Date,
): Promise<boolean> {
  const rows = await db
    .update(externalSenderKeys)
    .set({ revokedAt: at })
    .where(
      and(eq(externalSenderKeys.id, keyId), isNull(externalSenderKeys.revokedAt)),
    )
    .returning({ id: externalSenderKeys.id });
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Sends
// ---------------------------------------------------------------------------

export interface ClaimExternalEmailSendInput {
  readonly senderId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly projectKey: string;
  readonly projectId: string;
  readonly category: ExternalEmailCategory;
  readonly messageKey: string;
  readonly recipientEmail: string;
  readonly salesforceContactId: string | null;
  readonly subject: string;
  readonly textBody: string;
  readonly at: Date;
}

export type ClaimExternalEmailSendResult =
  | { readonly claimed: true; readonly record: ExternalEmailSendRecord }
  | { readonly claimed: false; readonly existing: ExternalEmailSendRecord };

export async function claimExternalEmailSend(
  db: ExternalEmailSendsDatabase,
  input: ClaimExternalEmailSendInput,
): Promise<ClaimExternalEmailSendResult> {
  const [inserted] = await db
    .insert(externalEmailSends)
    .values({
      senderId: input.senderId,
      idempotencyKey: input.idempotencyKey,
      requestHash: input.requestHash,
      projectKey: input.projectKey,
      projectId: input.projectId,
      category: input.category,
      messageKey: input.messageKey,
      recipientEmail: input.recipientEmail,
      salesforceContactId: input.salesforceContactId,
      status: "sending",
      subject: input.subject,
      textBody: input.textBody,
      createdAt: input.at,
      updatedAt: input.at,
    })
    .onConflictDoNothing({
      target: [externalEmailSends.senderId, externalEmailSends.idempotencyKey],
    })
    .returning();
  if (inserted !== undefined) {
    return { claimed: true, record: mapSendRow(inserted) };
  }

  const existing = await findExternalEmailSendByKey(
    db,
    input.senderId,
    input.idempotencyKey,
  );
  if (existing === null) {
    throw new Error("external_email_send_claim_conflict_without_row");
  }
  return { claimed: false, existing };
}

export async function findExternalEmailSendByKey(
  db: ExternalEmailSendsDatabase,
  senderId: string,
  idempotencyKey: string,
): Promise<ExternalEmailSendRecord | null> {
  const [row] = await db
    .select()
    .from(externalEmailSends)
    .where(
      and(
        eq(externalEmailSends.senderId, senderId),
        eq(externalEmailSends.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  return row === undefined ? null : mapSendRow(row);
}

/**
 * Takes a `refused` row back for another try (nothing was sent the first
 * time). Only one caller can win: the update is conditional on the status.
 */
export async function reclaimRefusedExternalEmailSend(
  db: ExternalEmailSendsDatabase,
  id: string,
  at: Date,
): Promise<ExternalEmailSendRecord | null> {
  const [row] = await db
    .update(externalEmailSends)
    .set({ status: "sending", reason: null, updatedAt: at })
    .where(
      and(eq(externalEmailSends.id, id), eq(externalEmailSends.status, "refused")),
    )
    .returning();
  return row === undefined ? null : mapSendRow(row);
}

/**
 * A `sending` row whose claim is older than `claimedBefore` can no longer be
 * finished by its caller: it becomes `unknown_outcome`, never a resend.
 */
export async function markStaleExternalEmailSendUnknown(
  db: ExternalEmailSendsDatabase,
  id: string,
  claimedBefore: Date,
  at: Date,
): Promise<ExternalEmailSendRecord | null> {
  const [row] = await db
    .update(externalEmailSends)
    .set({ status: "unknown_outcome", reason: "stale_claim", updatedAt: at })
    .where(
      and(
        eq(externalEmailSends.id, id),
        eq(externalEmailSends.status, "sending"),
        lt(externalEmailSends.updatedAt, claimedBefore),
      ),
    )
    .returning();
  return row === undefined ? null : mapSendRow(row);
}

export interface FinishExternalEmailSendInput {
  readonly status: Exclude<ExternalEmailSendStatus, "sending">;
  readonly reason: string | null;
  readonly providerMessageId?: string | null;
  readonly submittedAt?: Date | null;
}

/** Writes the result of a claimed send. Only a `sending` row is finished. */
export async function finishExternalEmailSend(
  db: ExternalEmailSendsDatabase,
  id: string,
  input: FinishExternalEmailSendInput,
  at: Date,
): Promise<ExternalEmailSendRecord | null> {
  const [row] = await db
    .update(externalEmailSends)
    .set({
      status: input.status,
      reason: input.reason,
      providerMessageId: input.providerMessageId ?? null,
      submittedAt: input.submittedAt ?? null,
      updatedAt: at,
    })
    .where(
      and(eq(externalEmailSends.id, id), eq(externalEmailSends.status, "sending")),
    )
    .returning();
  return row === undefined ? null : mapSendRow(row);
}

export async function setExternalEmailSendContact(
  db: ExternalEmailSendsDatabase,
  id: string,
  input: {
    readonly contactId: string | null;
    readonly contactMatch: ExternalEmailContactMatch;
  },
  at: Date,
): Promise<void> {
  await db
    .update(externalEmailSends)
    .set({
      contactId: input.contactId,
      contactMatch: input.contactMatch,
      updatedAt: at,
    })
    .where(eq(externalEmailSends.id, id));
}

export async function findExternalEmailSendById(
  db: ExternalEmailSendsDatabase,
  id: string,
): Promise<ExternalEmailSendRecord | null> {
  const [row] = await db
    .select()
    .from(externalEmailSends)
    .where(eq(externalEmailSends.id, id))
    .limit(1);
  return row === undefined ? null : mapSendRow(row);
}

/**
 * Lifecycle emails that went out before Houston had the recipient's contact
 * (Endurance sends "You're in" the moment someone is approved; Houston only
 * learns the contact at its next Salesforce poll). Oldest first, with the
 * sender's system, so the timeline event can be recorded the way the send
 * path does. Only `sent` rows with a Postmark message id: nothing else went
 * out.
 */
export async function listUnlinkedLifecycleExternalEmailSends(
  db: ExternalEmailSendsDatabase,
  input: { readonly createdSince: Date; readonly limit: number },
): Promise<
  readonly {
    readonly record: ExternalEmailSendRecord;
    readonly senderSystem: ExternalSenderRecord["system"];
  }[]
> {
  const rows = await db
    .select({ send: externalEmailSends, system: externalSenders.system })
    .from(externalEmailSends)
    .innerJoin(externalSenders, eq(externalSenders.id, externalEmailSends.senderId))
    .where(
      and(
        eq(externalEmailSends.category, "lifecycle"),
        eq(externalEmailSends.contactMatch, "no_contact"),
        eq(externalEmailSends.status, "sent"),
        isNotNull(externalEmailSends.providerMessageId),
        gte(externalEmailSends.createdAt, input.createdSince),
      ),
    )
    .orderBy(asc(externalEmailSends.createdAt), asc(externalEmailSends.id))
    .limit(Math.max(1, Math.min(input.limit, 500)));
  return rows.map((row) => ({
    record: mapSendRow(row.send),
    senderSystem: row.system as ExternalSenderRecord["system"],
  }));
}

/** Sent lifecycle emails Houston matched to more than one contact. */
export async function countAmbiguousLifecycleExternalEmailSends(
  db: ExternalEmailSendsDatabase,
  input: { readonly createdSince: Date },
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(externalEmailSends)
    .where(
      and(
        eq(externalEmailSends.category, "lifecycle"),
        eq(externalEmailSends.contactMatch, "ambiguous_contact"),
        eq(externalEmailSends.status, "sent"),
        gte(externalEmailSends.createdAt, input.createdSince),
      ),
    );
  return row?.count ?? 0;
}

/**
 * Links a `no_contact` send to the contact found later. Conditional on the
 * row still being `no_contact`, so a second run never rewrites it.
 */
export async function linkExternalEmailSendContact(
  db: ExternalEmailSendsDatabase,
  id: string,
  contactId: string,
  at: Date,
): Promise<boolean> {
  const rows = await db
    .update(externalEmailSends)
    .set({ contactId, contactMatch: "matched", updatedAt: at })
    .where(
      and(
        eq(externalEmailSends.id, id),
        eq(externalEmailSends.contactMatch, "no_contact"),
      ),
    )
    .returning({ id: externalEmailSends.id });
  return rows.length > 0;
}

const DELIVERY_STATUS_RANK_SQL = (column: typeof externalEmailSends.deliveryStatus) =>
  sql`CASE ${column} WHEN 'delivered' THEN 1 WHEN 'bounced' THEN 2 WHEN 'complained' THEN 3 ELSE 0 END`;

const DELIVERY_STATUS_RANK: Record<ExternalEmailDeliveryStatus, number> = {
  delivered: 1,
  bounced: 2,
  complained: 3,
};

/**
 * Records what Postmark reported for a send. The status only moves forward
 * (delivered < bounced < complained), so a late or replayed Delivery event
 * never hides a bounce or a complaint. Returns false when nothing changed.
 */
export async function recordExternalEmailSendDelivery(
  db: ExternalEmailSendsDatabase,
  id: string,
  status: ExternalEmailDeliveryStatus,
  eventAt: Date,
  at: Date,
): Promise<boolean> {
  const rows = await db
    .update(externalEmailSends)
    .set({ deliveryStatus: status, deliveryAt: eventAt, updatedAt: at })
    .where(
      and(
        eq(externalEmailSends.id, id),
        sql`${DELIVERY_STATUS_RANK_SQL(externalEmailSends.deliveryStatus)} < ${DELIVERY_STATUS_RANK[status]}`,
      ),
    )
    .returning({ id: externalEmailSends.id });
  return rows.length > 0;
}

/**
 * Pending Postmark webhook dead letters for external sends (Metadata carries
 * `externalSendId`), oldest first. Before the webhook knew these sends, their
 * events were dead-lettered; the replay command applies them.
 */
export async function listPendingExternalSendDeadLetters(
  db: ExternalEmailSendsDatabase,
  limit: number,
): Promise<readonly { readonly id: string; readonly payloadJson: unknown }[]> {
  return db
    .select({
      id: postmarkWebhookDeadLetter.id,
      payloadJson: postmarkWebhookDeadLetter.payloadJson,
    })
    .from(postmarkWebhookDeadLetter)
    .where(
      and(
        eq(postmarkWebhookDeadLetter.status, "pending"),
        sql`${postmarkWebhookDeadLetter.payloadJson} -> 'Metadata' ? 'externalSendId'`,
      ),
    )
    .orderBy(asc(postmarkWebhookDeadLetter.receivedAt), asc(postmarkWebhookDeadLetter.id))
    .limit(Math.max(1, Math.min(limit, 500)));
}
