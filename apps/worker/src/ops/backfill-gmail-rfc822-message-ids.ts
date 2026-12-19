#!/usr/bin/env tsx
/**
 * backfill-gmail-rfc822-message-ids
 *
 * Fills `gmail_message_details.rfc822_message_id` where capture left it empty
 * because the header was spelled `Message-Id` (Gmail's own SMTP casing, used
 * on every message the composer sends) and capture read only `Message-ID`.
 *
 * For each empty row it re-reads the message's headers from Gmail and takes
 * the Message-ID in any casing. Historical `mbox:*` rows are skipped: Gmail
 * cannot look them up by that id.
 *
 * DRY-RUN BY DEFAULT: it reads the database and Gmail and prints counts.
 *   --apply   write the Message-IDs (only into rows that are still empty)
 *
 * Only this one column changes. Canonical events, their idempotency keys and
 * the timeline stay as they are (re-capture keeps the existing event; see
 * findEventWithDriftedIdempotencyKey in @as-comms/domain normalization).
 *
 * Usage (worker env, DATABASE_URL pointing at the target database):
 *   pnpm --filter @as-comms/worker ops:backfill-gmail-rfc822-message-ids
 *   pnpm --filter @as-comms/worker ops:backfill-gmail-rfc822-message-ids --apply
 */
import process from "node:process";
import { pathToFileURL } from "node:url";

import { sql } from "drizzle-orm";

import {
  closeDatabaseConnection,
  createDatabaseConnection,
  type Stage1Database
} from "@as-comms/db";
import {
  createGmailMailboxApiClient,
  readGmailHeader,
  type GmailCaptureServiceConfig,
  type GmailMailboxApiClient
} from "@as-comms/integrations";

import { readStage1LaunchScopeGmailConfig } from "./config.js";

const LOG_PREFIX = "[backfill-gmail-rfc822-message-ids]";

interface Logger {
  log(...args: readonly unknown[]): void;
  error(...args: readonly unknown[]): void;
}

export interface MissingRfc822Row {
  readonly sourceEvidenceId: string;
  readonly providerRecordId: string;
  readonly capturedMailbox: string | null;
}

export interface BackfillGmailRfc822Result {
  readonly mode: "dry-run" | "apply";
  readonly emptyRows: number;
  readonly skippedMbox: number;
  readonly checked: number;
  readonly found: number;
  readonly notInGmail: number;
  readonly noHeader: number;
  readonly failed: number;
  readonly written: number;
}

function normalizeSqlResultRows<T>(
  result: readonly T[] | { readonly rows?: readonly T[] }
): readonly T[] {
  return Array.isArray(result)
    ? (result as readonly T[])
    : ((result as { readonly rows?: readonly T[] }).rows ?? []);
}

async function readMissingRows(
  db: Stage1Database
): Promise<readonly MissingRfc822Row[]> {
  const result = await db.execute(sql`
    select
      source_evidence_id as "sourceEvidenceId",
      provider_record_id as "providerRecordId",
      captured_mailbox as "capturedMailbox"
    from gmail_message_details
    where rfc822_message_id is null or btrim(rfc822_message_id) = ''
    order by source_evidence_id
  `);

  return normalizeSqlResultRows(
    result as
      | readonly MissingRfc822Row[]
      | { readonly rows?: readonly MissingRfc822Row[] }
  );
}

/** The Message-ID from Gmail's header list, any casing; null when absent. */
export function extractRfc822MessageId(
  headers: readonly { readonly name: string; readonly value: string }[]
): string | null {
  const record = Object.fromEntries(
    headers.map((header) => [header.name, header.value])
  );
  const value = readGmailHeader(record, "Message-ID")?.trim();

  return value === undefined || value.length === 0 ? null : value;
}

export async function backfillGmailRfc822MessageIds(input: {
  readonly db: Stage1Database;
  readonly gmail: GmailMailboxApiClient;
  readonly defaultMailbox: string;
  readonly apply: boolean;
  readonly logger: Logger;
}): Promise<BackfillGmailRfc822Result> {
  const mode = input.apply ? "apply" : "dry-run";
  const rows = await readMissingRows(input.db);
  const liveRows = rows.filter((row) => !row.providerRecordId.startsWith("mbox:"));
  let found = 0;
  let notInGmail = 0;
  let noHeader = 0;
  let failed = 0;
  let written = 0;

  for (const row of liveRows) {
    let rfc822MessageId: string | null;

    try {
      const message = await input.gmail.getMessage({
        mailbox: row.capturedMailbox ?? input.defaultMailbox,
        messageId: row.providerRecordId
      });

      if (message === null) {
        notInGmail += 1;
        continue;
      }

      rfc822MessageId = extractRfc822MessageId(message.payload.headers ?? []);
    } catch (error) {
      failed += 1;
      input.logger.error(
        `${LOG_PREFIX} gmail read failed for ${row.providerRecordId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      continue;
    }

    if (rfc822MessageId === null) {
      noHeader += 1;
      continue;
    }

    found += 1;

    if (input.apply) {
      const result = await input.db.execute(sql`
        update gmail_message_details
        set rfc822_message_id = ${rfc822MessageId}, updated_at = now()
        where source_evidence_id = ${row.sourceEvidenceId}
          and (rfc822_message_id is null or btrim(rfc822_message_id) = '')
        returning source_evidence_id
      `);
      written += normalizeSqlResultRows(
        result as
          | readonly unknown[]
          | { readonly rows?: readonly unknown[] }
      ).length;
    }
  }

  const summary: BackfillGmailRfc822Result = {
    mode,
    emptyRows: rows.length,
    skippedMbox: rows.length - liveRows.length,
    checked: liveRows.length,
    found,
    notInGmail,
    noHeader,
    failed,
    written
  };

  input.logger.log(`${LOG_PREFIX} mode=${mode} ${JSON.stringify(summary)}`);

  if (!input.apply) {
    input.logger.log(
      `${LOG_PREFIX} dry-run: nothing written. Re-run with --apply to fill ${String(found)} rows.`
    );
  }

  return summary;
}

function readRequiredStringEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];

  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${key} is required for this ops command.`);
  }

  return value.trim();
}

function readConnectionString(env: NodeJS.ProcessEnv): string {
  const connectionString = env.WORKER_DATABASE_URL ?? env.DATABASE_URL;

  if (connectionString === undefined || connectionString.trim().length === 0) {
    throw new Error(
      "DATABASE_URL or WORKER_DATABASE_URL is required for this ops command."
    );
  }

  return connectionString;
}

function buildGmailClientFromEnv(env: NodeJS.ProcessEnv): {
  readonly mailbox: string;
  readonly client: GmailMailboxApiClient;
} {
  const gmailConfig = readStage1LaunchScopeGmailConfig(env);
  const clientConfig: GmailCaptureServiceConfig = {
    bearerToken: "ops-backfill-gmail-rfc822-message-ids",
    liveAccount: gmailConfig.liveAccount,
    projectInboxAliases: [...gmailConfig.projectInboxAliases],
    oauthClientId: readRequiredStringEnv(env, "GMAIL_GOOGLE_OAUTH_CLIENT_ID"),
    oauthClientSecret: readRequiredStringEnv(
      env,
      "GMAIL_GOOGLE_OAUTH_CLIENT_SECRET"
    ),
    oauthRefreshToken: readRequiredStringEnv(
      env,
      "GMAIL_GOOGLE_OAUTH_REFRESH_TOKEN"
    ),
    tokenUri:
      env.GMAIL_GOOGLE_TOKEN_URI?.trim().length
        ? env.GMAIL_GOOGLE_TOKEN_URI.trim()
        : "https://oauth2.googleapis.com/token"
  };

  return {
    mailbox: gmailConfig.liveAccount,
    client: createGmailMailboxApiClient(clientConfig)
  };
}

export async function runBackfillGmailRfc822MessageIdsCommand(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = console
): Promise<BackfillGmailRfc822Result> {
  const gmail = buildGmailClientFromEnv(env);
  const connection = createDatabaseConnection({
    connectionString: readConnectionString(env)
  });

  try {
    return await backfillGmailRfc822MessageIds({
      db: connection.db,
      gmail: gmail.client,
      defaultMailbox: gmail.mailbox,
      apply: argv.includes("--apply"),
      logger
    });
  } finally {
    await closeDatabaseConnection(connection);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void runBackfillGmailRfc822MessageIdsCommand().catch((error: unknown) => {
    const resolvedError =
      error instanceof Error ? error : new Error(String(error));

    console.error(`${LOG_PREFIX}:fatal ${resolvedError.message}`);
    process.exitCode = 1;
  });
}
