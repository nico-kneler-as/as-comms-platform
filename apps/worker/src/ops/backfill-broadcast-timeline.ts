import {
  closeDatabaseConnection,
  createDatabaseConnection,
  createStage1RepositoryBundle,
  type Stage1Database,
} from "@as-comms/db";
import {
  campaignTimelineSummary,
  createStage1NormalizationService,
  createStage1PersistenceService,
} from "@as-comms/domain";
import { sql as drizzleSql } from "drizzle-orm";

import { parseCliFlags, readOptionalBooleanFlag } from "./helpers.js";

/**
 * Adds the missing contact-history (timeline) rows for broadcast events.
 *
 * Until the Postmark webhook fix, Houston's own broadcast events (delivered,
 * opened, clicked, bounced, unsubscribed...) were written to the event ledger
 * but never to `contact_timeline_projection`, so they did not show in a
 * contact's history. This finds every `campaign.email.*` ledger event with no
 * timeline row and writes that row. It only inserts timeline rows: it never
 * deletes, never touches the Inbox projection, and is safe to re-run.
 *
 * Dry-run by default; pass --execute to write.
 */

const BATCH_SIZE = 500;

interface Logger {
  log(...args: readonly unknown[]): void;
  error(...args: readonly unknown[]): void;
}

export interface BackfillBroadcastTimelineResult {
  readonly dryRun: boolean;
  readonly missing: number;
  readonly written: number;
  readonly failed: number;
  readonly failedEventIds: readonly string[];
}

function readRows(result: unknown): readonly Record<string, unknown>[] {
  if (Array.isArray(result)) {
    return result as readonly Record<string, unknown>[];
  }
  return (
    (result as { readonly rows?: readonly Record<string, unknown>[] }).rows ??
    []
  );
}

async function countMissing(db: Stage1Database): Promise<number> {
  const rows = readRows(
    await db.execute(drizzleSql`
      select count(*)::int as value
      from canonical_event_ledger l
      where l.event_type::text like 'campaign.email.%'
        and not exists (
          select 1 from contact_timeline_projection t
          where t.canonical_event_id = l.id
        )
    `),
  );
  return Number(rows[0]?.value ?? 0);
}

async function listMissingIds(
  db: Stage1Database,
  afterId: string,
): Promise<readonly string[]> {
  const rows = readRows(
    await db.execute(drizzleSql`
      select l.id
      from canonical_event_ledger l
      where l.event_type::text like 'campaign.email.%'
        and l.id > ${afterId}
        and not exists (
          select 1 from contact_timeline_projection t
          where t.canonical_event_id = l.id
        )
      order by l.id
      limit ${BATCH_SIZE}
    `),
  );
  return rows.map((row) => String(row.id));
}

export async function backfillBroadcastTimeline(input: {
  readonly db: Stage1Database;
  readonly dryRun: boolean;
  readonly logger?: Logger;
}): Promise<BackfillBroadcastTimelineResult> {
  const logger = input.logger ?? console;
  const missing = await countMissing(input.db);

  if (input.dryRun || missing === 0) {
    return {
      dryRun: input.dryRun,
      missing,
      written: 0,
      failed: 0,
      failedEventIds: [],
    };
  }

  const repositories = createStage1RepositoryBundle(input.db);
  const persistence = createStage1PersistenceService(repositories);
  const normalization = createStage1NormalizationService(persistence);
  const failedEventIds: string[] = [];
  let written = 0;
  let afterId = "";

  for (;;) {
    const ids = await listMissingIds(input.db, afterId);
    if (ids.length === 0) {
      break;
    }

    for (const id of ids) {
      try {
        const event = await repositories.canonicalEvents.findById(id);
        if (event === null) {
          continue;
        }
        await normalization.applyTimelineProjection({
          canonicalEvent: event,
          summary: campaignTimelineSummary(event.eventType),
        });
        written += 1;
      } catch (error) {
        failedEventIds.push(id);
        logger.error(
          JSON.stringify({
            event: "backfill_broadcast_timeline.event_failed",
            canonicalEventId: id,
            error: error instanceof Error ? error.name : "unknown",
          }),
        );
      }
    }

    afterId = ids[ids.length - 1] ?? afterId;
    logger.log(
      JSON.stringify({
        event: "backfill_broadcast_timeline.progress",
        written,
        failed: failedEventIds.length,
        missing,
      }),
    );
  }

  return {
    dryRun: false,
    missing,
    written,
    failed: failedEventIds.length,
    failedEventIds: failedEventIds.slice(0, 50),
  };
}

export async function runBackfillBroadcastTimelineCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const flags = parseCliFlags(args);
  const execute = readOptionalBooleanFlag(flags, "execute", false);
  const connectionString =
    env.WORKER_DATABASE_URL ?? env.DATABASE_URL ?? env.DATABASE_PUBLIC_URL;

  if (connectionString === undefined || connectionString.trim().length === 0) {
    throw new Error(
      "DATABASE_PUBLIC_URL, DATABASE_URL, or WORKER_DATABASE_URL is required for this ops command.",
    );
  }

  const connection = createDatabaseConnection({
    connectionString: connectionString.trim(),
  });

  try {
    const result = await backfillBroadcastTimeline({
      db: connection.db,
      dryRun: !execute,
    });
    console.log(
      JSON.stringify({ event: "backfill_broadcast_timeline.completed", ...result }),
    );
  } finally {
    await closeDatabaseConnection(connection);
  }
}
