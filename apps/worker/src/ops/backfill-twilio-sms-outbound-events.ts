#!/usr/bin/env tsx
/**
 * Backfill the ledger events for operator 1:1 SMS sent from Houston via
 * Twilio, and with them each inbox row's `last_outbound_at`.
 *
 * Until the 2026-12-19 fix, `sendSmsAction` stored only an `sms_messages`
 * row. The inbox row never learned about the reply: no `last_outbound_at`,
 * so the contact was missing from the Sent view and looked unanswered.
 * This command records each such SMS the way the live send now does
 * (`recordTwilioOneToOneSmsOutbound`), so the rows are fixed and a later
 * projection rebuild keeps the fix.
 *
 * Scope: outbound `sms_messages` with no broadcast run (operator 1:1 only,
 * never SMS broadcasts: D-063), with a Twilio SID, that Twilio accepted
 * (`sent`, `delivered`, `undelivered`). Failed sends never left.
 *
 * The shared reducer only moves `last_outbound_at` / `last_activity_at`
 * forward, never changes the New/Opened bucket, and only replaces the
 * snippet when the SMS is the row's newest event.
 *
 * DRY-RUN BY DEFAULT: reads and prints what would change.
 *   --apply   write the events and update the inbox rows (one transaction
 *             per message; safe to re-run, keyed on the Twilio SID)
 */
import process from "node:process";
import { pathToFileURL } from "node:url";

import { sql } from "drizzle-orm";

import {
  closeDatabaseConnection,
  createDatabaseConnection,
  createStage1RepositoryBundle,
  type Stage1Database,
} from "@as-comms/db";
import {
  createStage1NormalizationService,
  createStage1PersistenceService,
  recordTwilioOneToOneSmsOutbound,
} from "@as-comms/domain";

interface Logger {
  log(...args: readonly unknown[]): void;
  error(...args: readonly unknown[]): void;
}

interface CandidateRow {
  readonly messageId: string;
  readonly contactId: string;
  readonly twilioMessageSid: string;
  readonly phoneE164: string;
  readonly senderPhoneE164: string | null;
  readonly body: string;
  readonly createdAt: string | Date;
  readonly hasEvent: boolean;
  readonly currentLastOutboundAt: string | Date | null;
}

export interface BackfillTwilioSmsOutboundOptions {
  readonly apply: boolean;
}

export interface BackfillTwilioSmsOutboundContactChange {
  readonly contactId: string;
  readonly messages: number;
  readonly lastOutboundAtBefore: string | null;
  readonly lastOutboundAtAfter: string;
}

export interface BackfillTwilioSmsOutboundResult {
  readonly mode: "dry-run" | "apply";
  readonly operatorSmsMessages: number;
  readonly messagesMissingEvent: number;
  readonly contactsWithOperatorSms: number;
  readonly contactsChanged: number;
  readonly contactsFromNoLastSent: number;
  readonly changes: readonly BackfillTwilioSmsOutboundContactChange[];
  readonly eventsWritten: number;
}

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

function toIso(value: string | Date): string {
  return new Date(value).toISOString();
}

export function parseBackfillTwilioSmsOutboundArgs(
  argv: readonly string[],
): BackfillTwilioSmsOutboundOptions {
  for (const arg of argv) {
    if (arg !== "--apply") {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { apply: argv.includes("--apply") };
}

async function loadCandidates(
  db: Stage1Database,
): Promise<readonly CandidateRow[]> {
  const result = await db.execute(sql<CandidateRow>`
    select
      m.id as "messageId",
      m.contact_id as "contactId",
      m.twilio_message_sid as "twilioMessageSid",
      m.phone_e164 as "phoneE164",
      s.phone_e164 as "senderPhoneE164",
      m.body as "body",
      m.created_at as "createdAt",
      exists (
        select 1
        from canonical_event_ledger e
        where e.idempotency_key =
          'twilio:message:' || m.twilio_message_sid || ':communication.sms.outbound'
      ) as "hasEvent",
      p.last_outbound_at as "currentLastOutboundAt"
    from sms_messages m
    left join sms_senders s on s.id = m.sender_id
    left join contact_inbox_projection p on p.contact_id = m.contact_id
    where m.direction = 'outbound'
      and m.broadcast_run_id is null
      and m.twilio_message_sid is not null
      and m.send_status in ('sent', 'delivered', 'undelivered')
    order by m.created_at asc, m.id asc
  `);

  return normalizeSqlResultRows(
    result as
      | readonly CandidateRow[]
      | { readonly rows?: readonly CandidateRow[] },
  );
}

function planChanges(
  rows: readonly CandidateRow[],
): readonly BackfillTwilioSmsOutboundContactChange[] {
  const byContact = new Map<
    string,
    { messages: number; before: string | null; latestSms: string }
  >();

  for (const row of rows) {
    const createdAt = toIso(row.createdAt);
    const current = byContact.get(row.contactId);

    byContact.set(row.contactId, {
      messages: (current?.messages ?? 0) + 1,
      before:
        row.currentLastOutboundAt === null
          ? null
          : toIso(row.currentLastOutboundAt),
      latestSms:
        current === undefined || createdAt > current.latestSms
          ? createdAt
          : current.latestSms,
    });
  }

  const changes: BackfillTwilioSmsOutboundContactChange[] = [];

  for (const [contactId, entry] of byContact) {
    if (entry.before !== null && entry.before >= entry.latestSms) {
      continue;
    }

    changes.push({
      contactId,
      messages: entry.messages,
      lastOutboundAtBefore: entry.before,
      lastOutboundAtAfter: entry.latestSms,
    });
  }

  return changes.sort((left, right) =>
    left.lastOutboundAtAfter.localeCompare(right.lastOutboundAtAfter),
  );
}

export async function backfillTwilioSmsOutboundEvents(input: {
  readonly connection: { readonly db: Stage1Database };
  readonly options: BackfillTwilioSmsOutboundOptions;
  readonly logger?: Logger;
}): Promise<BackfillTwilioSmsOutboundResult> {
  const logger = input.logger ?? console;
  const { db } = input.connection;
  const rows = await loadCandidates(db);
  const missing = rows.filter((row) => !row.hasEvent);
  const changes = planChanges(rows);
  const summary = {
    operatorSmsMessages: rows.length,
    messagesMissingEvent: missing.length,
    contactsWithOperatorSms: new Set(rows.map((row) => row.contactId)).size,
    contactsChanged: changes.length,
    contactsFromNoLastSent: changes.filter(
      (change) => change.lastOutboundAtBefore === null,
    ).length,
  };

  logger.log(
    `[backfill-twilio-sms-outbound-events] mode=${input.options.apply ? "apply" : "dry-run"} ${JSON.stringify(summary)}`,
  );

  for (const change of changes) {
    logger.log(
      `[backfill-twilio-sms-outbound-events] contact=${change.contactId} sms=${String(change.messages)} last_outbound_at ${change.lastOutboundAtBefore ?? "null"} -> ${change.lastOutboundAtAfter}`,
    );
  }

  if (!input.options.apply) {
    logger.log(
      "[backfill-twilio-sms-outbound-events] dry-run: nothing written. Re-run with --apply to write.",
    );

    return { mode: "dry-run", ...summary, changes, eventsWritten: 0 };
  }

  let eventsWritten = 0;

  for (const row of missing) {
    await db.transaction(async (tx) => {
      const repositories = createStage1RepositoryBundle(tx);
      const normalization = createStage1NormalizationService(
        createStage1PersistenceService(repositories),
      );
      const result = await recordTwilioOneToOneSmsOutbound({
        repositories,
        normalization,
        contactId: row.contactId,
        twilioMessageSid: row.twilioMessageSid,
        phoneE164: row.phoneE164,
        senderPhoneE164: row.senderPhoneE164,
        body: row.body,
        occurredAt: new Date(row.createdAt),
      });

      if (result.created) {
        eventsWritten += 1;
      }
    });
  }

  logger.log(
    `[backfill-twilio-sms-outbound-events] eventsWritten=${String(eventsWritten)}`,
  );

  return { mode: "apply", ...summary, changes, eventsWritten };
}

export async function runBackfillTwilioSmsOutboundEventsCommand(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = console,
): Promise<BackfillTwilioSmsOutboundResult> {
  const options = parseBackfillTwilioSmsOutboundArgs(argv);
  const connection = createDatabaseConnection({
    connectionString: readConnectionString(env),
  });

  try {
    return await backfillTwilioSmsOutboundEvents({
      connection,
      options,
      logger,
    });
  } finally {
    await closeDatabaseConnection(connection);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void runBackfillTwilioSmsOutboundEventsCommand().catch((error: unknown) => {
    const resolvedError =
      error instanceof Error ? error : new Error(String(error));

    console.error(
      `[backfill-twilio-sms-outbound-events:fatal] ${resolvedError.message}`,
    );
    process.exitCode = 1;
  });
}
