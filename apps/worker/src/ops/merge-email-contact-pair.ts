#!/usr/bin/env tsx
/**
 * Merges one email-only contact into the Salesforce-anchored contact of the
 * same person, when the two have DIFFERENT email addresses (someone wrote from
 * a second address, so capture created a second contact).
 *
 * The pair is chosen by a person and passed explicitly; nothing is matched
 * here. Dry run by default. Unlike merge-email-only-into-sf-anchored, the
 * second address moves to the kept contact, so the next message from it lands
 * there instead of creating the duplicate again.
 */
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  closeDatabaseConnection,
  createDatabaseConnection,
  createStage1RepositoryBundle,
  type Stage1Database,
} from "@as-comms/db";
import { sql } from "drizzle-orm";

import {
  parseCliFlags,
  readOptionalBooleanFlag,
  readRequiredFlag,
} from "./helpers.js";
import {
  countOpenCases,
  listCollapsedHeldCaseIds,
  performPlatformRepoint,
  type PlatformMutationCounts,
  refreshMasterInboxState,
  resolveCollapsedIdentityCases,
} from "./merge-sf-contact-pair.js";
import { reconcileIdentityCasesByIds } from "./reconcile-identity-queue.js";

type Logger = Pick<Console, "log" | "error">;

export interface MergeEmailContactPairResult {
  readonly dryRun: boolean;
  readonly duplicateContactId: string;
  readonly masterContactId: string;
  readonly counts: PlatformMutationCounts;
  readonly heldMessagesReplayed: number;
  readonly heldMessagesLeftOpen: number;
  readonly identityCasesResolved: number;
  readonly bucketBefore: string | null;
  readonly bucketAfter: string | null;
}

class DryRunRollback extends Error {
  constructor() {
    super("dry-run-rollback");
  }
}

// Tables that reference a contact but that performPlatformRepoint does not
// move. Rows here would be lost or orphaned, so their presence stops the merge.
const UNHANDLED_TABLES = [
  "automated_email_sends",
  "external_email_sends",
  "broadcast_opens",
  "broadcast_link_clicks",
  "contact_consent_clears",
  "salesforce_subscription_outbox",
] as const;

async function assertNoUnhandledRows(
  db: Stage1Database,
  contactId: string,
): Promise<void> {
  for (const table of UNHANDLED_TABLES) {
    const result: unknown = await db.execute(
      sql`select 1 from ${sql.identifier(table)} where contact_id = ${contactId} limit 1`,
    );
    const rows = Array.isArray(result)
      ? (result as readonly unknown[])
      : (result as { readonly rows: readonly unknown[] }).rows;

    if (rows.length > 0) {
      throw new Error(
        `${contactId} has rows in ${table}, which this merge does not move.`,
      );
    }
  }
}

export async function mergeEmailContactPair(input: {
  readonly db: Stage1Database;
  readonly duplicateContactId: string;
  readonly masterContactId: string;
  readonly dryRun: boolean;
  readonly now?: () => Date;
  readonly logger?: Logger;
}): Promise<MergeEmailContactPairResult> {
  const { duplicateContactId, masterContactId, dryRun } = input;
  const executedAt = (input.now?.() ?? new Date()).toISOString();
  let result: MergeEmailContactPairResult | null = null;

  const run = async (tx: Stage1Database): Promise<void> => {
    const repositories = createStage1RepositoryBundle(tx);
    const duplicate = await repositories.contacts.findById(duplicateContactId);
    const master = await repositories.contacts.findById(masterContactId);

    if (duplicate === null || master === null) {
      throw new Error("Both contacts must exist.");
    }

    if (
      !duplicate.id.startsWith("contact:email:") ||
      duplicate.salesforceContactId !== null
    ) {
      throw new Error("The duplicate must be an email-only contact.");
    }

    if (master.salesforceContactId === null) {
      throw new Error("The kept contact must be anchored to Salesforce.");
    }

    await assertNoUnhandledRows(tx, duplicateContactId);

    const duplicateInbox =
      await repositories.inboxProjection.findByContactId(duplicateContactId);
    const masterInbox =
      await repositories.inboxProjection.findByContactId(masterContactId);
    const movedIdentityIds = (
      await repositories.contactIdentities.listByContactId(duplicateContactId)
    ).map((identity) => identity.id);

    const { counts } = await performPlatformRepoint({
      db: tx,
      masterLocalId: masterContactId,
      duplicateLocalId: duplicateContactId,
      duplicateLocalRecordExists: true,
      executedAt,
      dryRun: false,
    });

    // Salesforce keeps deciding the primary address.
    for (const identityId of movedIdentityIds) {
      await tx.execute(
        sql`update contact_identities set is_primary = false where id = ${identityId}`,
      );
    }

    // Messages held because both contacts matched now have one match.
    const heldCaseIds = await listCollapsedHeldCaseIds({
      db: tx,
      masterLocalId: masterContactId,
    });
    const replay = await reconcileIdentityCasesByIds({
      db: tx,
      repositories,
      caseIds: heldCaseIds,
      dryRun: false,
      mergedContactEmails: new Set(
        (await repositories.contactIdentities.listByContactId(masterContactId))
          .filter((identity) => identity.kind === "email")
          .map((identity) => identity.normalizedValue),
      ),
      logger: { log: () => undefined },
    });
    if (replay.errors.length > 0) {
      throw new Error(
        `Replaying held messages failed for ${replay.errors.length.toString()} case(s).`,
      );
    }

    const identityCasesResolved = await resolveCollapsedIdentityCases({
      db: tx,
      masterLocalId: masterContactId,
      executedAt,
      resolutionExplanation: `merged duplicate contact ${duplicateContactId} into ${masterContactId}`,
    });

    await refreshMasterInboxState({ db: tx, masterLocalId: masterContactId });

    // The rebuild reads the moved history as newly arrived inbound and would
    // reopen conversations the team already handled. Keep the triage state:
    // New only if either side was New.
    if (duplicateInbox !== null || masterInbox !== null) {
      const bucket = [duplicateInbox, masterInbox].some(
        (row) => row?.bucket === "New",
      )
        ? "New"
        : "Opened";
      const needsFollowUp = [duplicateInbox, masterInbox].some(
        (row) => row?.needsFollowUp === true,
      );
      await tx.execute(
        sql`update contact_inbox_projection set bucket = ${bucket}, is_starred = ${needsFollowUp} where contact_id = ${masterContactId}`,
      );
    }

    const after =
      await repositories.inboxProjection.findByContactId(masterContactId);
    result = {
      dryRun,
      duplicateContactId,
      masterContactId,
      counts,
      heldMessagesReplayed: replay.resolved + replay.created,
      heldMessagesLeftOpen: await countOpenCases({
        db: tx,
        caseIds: heldCaseIds,
      }),
      identityCasesResolved,
      bucketBefore: masterInbox?.bucket ?? null,
      bucketAfter: after?.bucket ?? null,
    };

    if (dryRun) {
      throw new DryRunRollback();
    }
  };

  try {
    await input.db.transaction(run);
  } catch (error) {
    if (!(error instanceof DryRunRollback)) {
      throw error;
    }
  }

  // TS can't see the assignment inside the transaction callback.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (result === null) {
    throw new Error("Expected a merge result.");
  }

  input.logger?.log(
    JSON.stringify({ event: "merge_email_contact_pair", ...(result as object) }),
  );
  return result;
}

export async function main(
  args: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const flags = parseCliFlags(args);
  const connectionString =
    env.WORKER_DATABASE_URL ?? env.DATABASE_URL ?? env.DATABASE_PUBLIC_URL;

  if (connectionString === undefined || connectionString.trim() === "") {
    throw new Error("WORKER_DATABASE_URL or DATABASE_URL is required.");
  }

  const connection = createDatabaseConnection({
    connectionString: connectionString.trim(),
  });

  try {
    await mergeEmailContactPair({
      db: connection.db,
      duplicateContactId: readRequiredFlag(flags, "duplicate"),
      masterContactId: readRequiredFlag(flags, "master"),
      dryRun: !readOptionalBooleanFlag(flags, "execute", false),
      logger: console,
    });
  } finally {
    await closeDatabaseConnection(connection);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void main().catch((error: unknown) => {
    // Drizzle puts query parameters (addresses) in `message`; print the
    // driver's own error instead.
    const cause = error instanceof Error ? error.cause : undefined;
    console.error(
      cause instanceof Error
        ? cause.message
        : error instanceof Error
          ? error.message.split("\nparams:")[0]
          : "merge-email-contact-pair failed.",
    );
    process.exitCode = 1;
  });
}
