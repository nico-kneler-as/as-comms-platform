import { inArray } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import type { SuppressionReason } from "@as-comms/contracts";

import type { DatabaseSchema } from "./schema/index.js";
import { suppressionList } from "./schema/index.js";

/**
 * Writes for copying another Postmark server's suppressions into Houston's
 * suppression list (PRD #784 step 5).
 *
 * Unlike a live bounce, a copied row never overwrites a row Houston already
 * has, and it enqueues no Salesforce subscription update: it is a one-off
 * import of history, not a new event.
 */

export type SuppressionCopyDatabase = PgDatabase<
  PgQueryResultHKT,
  DatabaseSchema
>;

export const COPIED_SUPPRESSION_PROVIDER_EVENT_ID = "endurance-postmark-suppression";

const LOOKUP_CHUNK = 500;

function normalize(email: string): string {
  return email.trim().toLowerCase();
}

/** The normalized addresses among `emails` that already have a row. */
export async function findListedSuppressionEmails(
  db: SuppressionCopyDatabase,
  emails: readonly string[],
): Promise<ReadonlySet<string>> {
  const normalized = [...new Set(emails.map(normalize))];
  const listed = new Set<string>();
  for (let start = 0; start < normalized.length; start += LOOKUP_CHUNK) {
    const chunk = normalized.slice(start, start + LOOKUP_CHUNK);
    const rows = await db
      .select({ normalizedEmail: suppressionList.normalizedEmail })
      .from(suppressionList)
      .where(inArray(suppressionList.normalizedEmail, chunk));
    for (const row of rows) listed.add(row.normalizedEmail);
  }
  return listed;
}

/** Adds the row unless the address already has one; true when added. */
export async function insertCopiedSuppressionIfAbsent(
  db: SuppressionCopyDatabase,
  input: {
    readonly normalizedEmail: string;
    readonly reason: SuppressionReason;
    readonly suppressedAt: Date;
    readonly notes: string;
    readonly at: Date;
  },
): Promise<boolean> {
  const rows = await db
    .insert(suppressionList)
    .values({
      id: crypto.randomUUID(),
      normalizedEmail: normalize(input.normalizedEmail),
      reason: input.reason,
      firstEventAt: input.suppressedAt,
      lastEventAt: input.suppressedAt,
      lastProviderEventId: COPIED_SUPPRESSION_PROVIDER_EVENT_ID,
      notes: input.notes,
      createdAt: input.at,
      updatedAt: input.at,
    })
    .onConflictDoNothing({ target: suppressionList.normalizedEmail })
    .returning({ id: suppressionList.id });
  return rows.length > 0;
}
