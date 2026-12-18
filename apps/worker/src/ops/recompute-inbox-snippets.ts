#!/usr/bin/env tsx
/**
 * Recompute stored inbox row snippets as plain text.
 *
 * `contact_inbox_projection.snippet` is shown in inbox rows and searched by
 * inbox search. Older rows hold raw HTML (`<p><span style=…>`), CSS text or
 * entity codes; rows whose latest message is a Twilio SMS hold "" after a
 * projection rebuild. New writes are already plain text; this command fixes
 * the rows written before that.
 *
 * DRY-RUN BY DEFAULT: it only reads and prints counts.
 *   --apply         write the cleaned snippet (snippet column only, guarded
 *                   on the old value so a concurrent write is never undone)
 *   --rebuild-empty with --apply, also rebuild the projection of rows whose
 *                   snippet is empty, so Twilio SMS rows get their message
 *                   text (uses the shared rebuild, safe since #720)
 *
 * Message bodies (gmail_message_details, sms_messages, …) are never touched.
 */
import process from "node:process";
import { pathToFileURL } from "node:url";

import { and, eq, sql } from "drizzle-orm";

import {
  closeDatabaseConnection,
  contactInboxProjection,
  createDatabaseConnection,
  createStage1RepositoryBundle,
  type Stage1Database,
} from "@as-comms/db";
import {
  createStage1PersistenceService,
  rebuildInboxProjectionForContact,
  toInboxSnippetText,
} from "@as-comms/domain";

interface Logger {
  log(...args: readonly unknown[]): void;
  error(...args: readonly unknown[]): void;
}

interface SnippetRow {
  readonly contactId: string;
  readonly snippet: string;
  readonly hasInbound: boolean;
  readonly lastEventType: string;
}

export interface RecomputeInboxSnippetsOptions {
  readonly apply: boolean;
  readonly rebuildEmpty: boolean;
}

export interface RecomputeInboxSnippetsCounts {
  readonly total: number;
  readonly withHtmlBefore: number;
  readonly withHtmlAfter: number;
  readonly cleaned: number;
  readonly cleanedWithInbound: number;
  readonly empty: number;
  readonly emptyWithInbound: number;
}

export interface RecomputeInboxSnippetsResult {
  readonly mode: "dry-run" | "apply";
  readonly counts: RecomputeInboxSnippetsCounts;
  readonly written: number;
  readonly skippedConcurrent: number;
  readonly rebuilt: number;
  readonly rebuiltNowNonEmpty: number;
}

const HTML_LIKE_PATTERN = /<\/?[a-z][\w:-]*[\s>/]|&(?:nbsp|amp|lt|gt|quot|#\d+);/i;

function readConnectionString(env: NodeJS.ProcessEnv): string {
  const connectionString = env.WORKER_DATABASE_URL ?? env.DATABASE_URL;

  if (connectionString === undefined || connectionString.trim().length === 0) {
    throw new Error(
      "DATABASE_URL or WORKER_DATABASE_URL is required for this ops command.",
    );
  }

  return connectionString;
}

function normalizeSqlResultRows<TRow>(
  result: readonly TRow[] | { readonly rows?: readonly TRow[] },
): readonly TRow[] {
  if (Array.isArray(result)) {
    return result as readonly TRow[];
  }

  return (result as { readonly rows?: readonly TRow[] }).rows ?? [];
}

export function parseRecomputeInboxSnippetsArgs(
  argv: readonly string[],
): RecomputeInboxSnippetsOptions {
  const apply = argv.includes("--apply");
  const rebuildEmpty = argv.includes("--rebuild-empty");

  if (rebuildEmpty && !apply) {
    throw new Error("--rebuild-empty only works together with --apply.");
  }

  return { apply, rebuildEmpty };
}

async function loadSnippetRows(
  db: Stage1Database,
): Promise<readonly SnippetRow[]> {
  const result = await db.execute(sql<SnippetRow>`
    select
      ${contactInboxProjection.contactId} as "contactId",
      ${contactInboxProjection.snippet} as "snippet",
      (${contactInboxProjection.lastInboundAt} is not null) as "hasInbound",
      ${contactInboxProjection.lastEventType} as "lastEventType"
    from ${contactInboxProjection}
    order by ${contactInboxProjection.contactId} asc
  `);

  return normalizeSqlResultRows(
    result as readonly SnippetRow[] | { readonly rows?: readonly SnippetRow[] },
  );
}

export async function recomputeInboxSnippets(input: {
  readonly connection: { readonly db: Stage1Database };
  readonly options: RecomputeInboxSnippetsOptions;
  readonly logger?: Logger;
}): Promise<RecomputeInboxSnippetsResult> {
  const logger = input.logger ?? console;
  const { db } = input.connection;
  const rows = await loadSnippetRows(db);
  const changes: { readonly contactId: string; readonly from: string; readonly to: string }[] = [];
  const emptyRows: SnippetRow[] = [];
  let withHtmlBefore = 0;
  let withHtmlAfter = 0;
  let cleanedWithInbound = 0;
  let emptyWithInbound = 0;

  for (const row of rows) {
    const next = toInboxSnippetText(row.snippet);

    if (HTML_LIKE_PATTERN.test(row.snippet)) {
      withHtmlBefore += 1;
    }

    if (HTML_LIKE_PATTERN.test(next)) {
      withHtmlAfter += 1;
    }

    if (next !== row.snippet) {
      changes.push({ contactId: row.contactId, from: row.snippet, to: next });

      if (row.hasInbound) {
        cleanedWithInbound += 1;
      }
    }

    if (next.length === 0) {
      emptyRows.push(row);

      if (row.hasInbound) {
        emptyWithInbound += 1;
      }
    }
  }

  const counts: RecomputeInboxSnippetsCounts = {
    total: rows.length,
    withHtmlBefore,
    withHtmlAfter,
    cleaned: changes.length,
    cleanedWithInbound,
    empty: emptyRows.length,
    emptyWithInbound,
  };

  logger.log(
    `[recompute-inbox-snippets] mode=${input.options.apply ? "apply" : "dry-run"} ${JSON.stringify(counts)}`,
  );

  if (!input.options.apply) {
    logger.log(
      "[recompute-inbox-snippets] dry-run: nothing written. Re-run with --apply (and --rebuild-empty to refill empty rows).",
    );

    return {
      mode: "dry-run",
      counts,
      written: 0,
      skippedConcurrent: 0,
      rebuilt: 0,
      rebuiltNowNonEmpty: 0,
    };
  }

  let written = 0;
  let skippedConcurrent = 0;

  for (const change of changes) {
    const updated = await db
      .update(contactInboxProjection)
      .set({ snippet: change.to })
      .where(
        and(
          eq(contactInboxProjection.contactId, change.contactId),
          eq(contactInboxProjection.snippet, change.from),
        ),
      )
      .returning({ contactId: contactInboxProjection.contactId });

    if (updated.length === 0) {
      skippedConcurrent += 1;
    } else {
      written += 1;
    }
  }

  let rebuilt = 0;
  let rebuiltNowNonEmpty = 0;

  if (input.options.rebuildEmpty) {
    const persistence = createStage1PersistenceService(
      createStage1RepositoryBundle(db),
    );

    for (const row of emptyRows) {
      const projection = await rebuildInboxProjectionForContact(
        persistence,
        row.contactId,
      );
      rebuilt += 1;

      if ((projection?.snippet ?? "").length > 0) {
        rebuiltNowNonEmpty += 1;
      }
    }
  }

  logger.log(
    `[recompute-inbox-snippets] written=${String(written)} skippedConcurrent=${String(skippedConcurrent)} rebuilt=${String(rebuilt)} rebuiltNowNonEmpty=${String(rebuiltNowNonEmpty)}`,
  );

  return {
    mode: "apply",
    counts,
    written,
    skippedConcurrent,
    rebuilt,
    rebuiltNowNonEmpty,
  };
}

export async function runRecomputeInboxSnippetsCommand(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = console,
): Promise<RecomputeInboxSnippetsResult> {
  const options = parseRecomputeInboxSnippetsArgs(argv);
  const connection = createDatabaseConnection({
    connectionString: readConnectionString(env),
  });

  try {
    return await recomputeInboxSnippets({ connection, options, logger });
  } finally {
    await closeDatabaseConnection(connection);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void runRecomputeInboxSnippetsCommand().catch((error: unknown) => {
    const resolvedError =
      error instanceof Error ? error : new Error(String(error));

    console.error(`[recompute-inbox-snippets:fatal] ${resolvedError.message}`);
    process.exitCode = 1;
  });
}
