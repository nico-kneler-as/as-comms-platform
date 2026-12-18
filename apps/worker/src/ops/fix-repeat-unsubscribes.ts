#!/usr/bin/env tsx
/**
 * Undo repeated broadcast unsubscribes on older sends.
 *
 * When a recipient unsubscribes once, Postmark sends a SubscriptionChange for
 * each earlier message they got too (newest first, minutes apart). Before the
 * webhook fix, each one marked that older send "unsubscribed", so one person
 * counted as an unsubscribe on up to 9 broadcasts, some sent months earlier.
 *
 * For each email address this keeps the first unsubscribe and, for other
 * snapshots of the same address unsubscribed within 48 hours after it, clears
 * `unsubscribed_at` and puts `delivery_status` back to what the send reached
 * (complained, bounced, delivered or sent).
 *
 * DRY-RUN BY DEFAULT: it only reads and prints counts.
 *   --apply   write the change (guarded on the old values)
 *
 * Opt-outs (contact_consent, email opt-outs, suppressions) are never touched:
 * the person did unsubscribe. The ledger events stay too; the timeline hides
 * the repeats (dropRepeatUnsubscribes).
 */
import process from "node:process";
import { pathToFileURL } from "node:url";

import { sql } from "drizzle-orm";

import {
  closeDatabaseConnection,
  createDatabaseConnection,
  type Stage1Database,
} from "@as-comms/db";

interface Logger {
  log(...args: readonly unknown[]): void;
  error(...args: readonly unknown[]): void;
}

export interface UnsubscribedSnapshotRow {
  readonly id: string;
  readonly email: string;
  readonly campaignRunId: string;
  readonly unsubscribedAt: string;
  readonly deliveryStatus: string;
  readonly sentAt: string | null;
  readonly deliveredAt: string | null;
  readonly openedAt: string | null;
  readonly clickedAt: string | null;
  readonly bouncedAt: string | null;
  readonly complainedAt: string | null;
}

export interface RepeatUnsubscribeFix {
  readonly id: string;
  readonly campaignRunId: string;
  readonly unsubscribedAt: string;
  readonly fromStatus: string;
  readonly toStatus: string;
}

const REPEAT_UNSUBSCRIBE_WINDOW_MS = 48 * 60 * 60 * 1000;

function normalizeSqlResultRows<TRow>(
  result: readonly TRow[] | { readonly rows?: readonly TRow[] },
): readonly TRow[] {
  if (Array.isArray(result)) {
    return result as readonly TRow[];
  }

  return (result as { readonly rows?: readonly TRow[] }).rows ?? [];
}

function restoredStatus(row: UnsubscribedSnapshotRow): string {
  if (row.deliveryStatus !== "unsubscribed") {
    return row.deliveryStatus;
  }
  if (row.complainedAt !== null) return "complained";
  if (row.bouncedAt !== null) return "bounced";
  if (
    row.deliveredAt !== null ||
    row.openedAt !== null ||
    row.clickedAt !== null
  ) {
    return "delivered";
  }
  return "sent";
}

/** Pure: which snapshots hold a repeat of an earlier unsubscribe. */
export function planRepeatUnsubscribeFixes(
  rows: readonly UnsubscribedSnapshotRow[],
): readonly RepeatUnsubscribeFix[] {
  const byEmail = new Map<string, UnsubscribedSnapshotRow[]>();

  for (const row of rows) {
    const key = row.email.trim().toLowerCase();
    const list = byEmail.get(key) ?? [];
    list.push(row);
    byEmail.set(key, list);
  }

  const fixes: RepeatUnsubscribeFix[] = [];

  for (const list of byEmail.values()) {
    const sorted = [...list].sort(
      (left, right) =>
        Date.parse(left.unsubscribedAt) - Date.parse(right.unsubscribedAt),
    );
    let anchor: UnsubscribedSnapshotRow | null = null;

    for (const row of sorted) {
      const isRepeat =
        anchor !== null &&
        Date.parse(row.unsubscribedAt) - Date.parse(anchor.unsubscribedAt) <=
          REPEAT_UNSUBSCRIBE_WINDOW_MS;

      if (!isRepeat) {
        anchor = row;
        continue;
      }

      fixes.push({
        id: row.id,
        campaignRunId: row.campaignRunId,
        unsubscribedAt: row.unsubscribedAt,
        fromStatus: row.deliveryStatus,
        toStatus: restoredStatus(row),
      });
    }
  }

  return fixes;
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") {
    return new Date(value).toISOString();
  }
  throw new Error("Expected a timestamp from audience_snapshots.");
}

async function readUnsubscribedSnapshots(
  db: Stage1Database,
): Promise<readonly UnsubscribedSnapshotRow[]> {
  const result = await db.execute(sql`
    select id, frozen_email, campaign_run_id, unsubscribed_at, delivery_status,
      sent_at, delivered_at, opened_at, clicked_at, bounced_at, complained_at
    from audience_snapshots
    where unsubscribed_at is not null
  `);
  const rows = normalizeSqlResultRows(
    result as
      | readonly Record<string, unknown>[]
      | { readonly rows?: readonly Record<string, unknown>[] },
  );

  return rows.map((row) => ({
    id: String(row.id),
    email: String(row.frozen_email),
    campaignRunId: String(row.campaign_run_id),
    unsubscribedAt: toIso(row.unsubscribed_at) ?? "",
    deliveryStatus: String(row.delivery_status),
    sentAt: toIso(row.sent_at),
    deliveredAt: toIso(row.delivered_at),
    openedAt: toIso(row.opened_at),
    clickedAt: toIso(row.clicked_at),
    bouncedAt: toIso(row.bounced_at),
    complainedAt: toIso(row.complained_at),
  }));
}

export interface FixRepeatUnsubscribesResult {
  readonly mode: "dry-run" | "apply";
  readonly unsubscribedSnapshots: number;
  readonly people: number;
  readonly repeats: number;
  readonly runsTouched: number;
  readonly written: number;
}

export async function fixRepeatUnsubscribes(input: {
  readonly db: Stage1Database;
  readonly apply: boolean;
  readonly logger: Logger;
}): Promise<FixRepeatUnsubscribesResult> {
  const rows = await readUnsubscribedSnapshots(input.db);
  const fixes = planRepeatUnsubscribeFixes(rows);
  const people = new Set(rows.map((row) => row.email.trim().toLowerCase()))
    .size;
  const runsTouched = new Set(fixes.map((fix) => fix.campaignRunId)).size;
  const mode = input.apply ? "apply" : "dry-run";

  input.logger.log(
    `[fix-repeat-unsubscribes] mode=${mode} ${JSON.stringify({
      unsubscribedSnapshots: rows.length,
      people,
      repeats: fixes.length,
      runsTouched,
    })}`,
  );

  let written = 0;

  if (input.apply) {
    for (const fix of fixes) {
      const result = await input.db.execute(sql`
        update audience_snapshots
        set unsubscribed_at = null, delivery_status = ${fix.toStatus}
        where id = ${fix.id}
          and unsubscribed_at = ${fix.unsubscribedAt}::timestamptz
          and delivery_status = ${fix.fromStatus}
        returning id
      `);
      written += normalizeSqlResultRows(
        result as
          | readonly { readonly id: string }[]
          | { readonly rows?: readonly { readonly id: string }[] },
      ).length;
    }
    input.logger.log(`[fix-repeat-unsubscribes] written=${String(written)}`);
  } else {
    input.logger.log(
      "[fix-repeat-unsubscribes] dry-run: nothing written. Re-run with --apply.",
    );
  }

  return {
    mode,
    unsubscribedSnapshots: rows.length,
    people,
    repeats: fixes.length,
    runsTouched,
    written,
  };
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

export async function runFixRepeatUnsubscribesCommand(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = console,
): Promise<FixRepeatUnsubscribesResult> {
  const connection = createDatabaseConnection({
    connectionString: readConnectionString(env),
  });

  try {
    return await fixRepeatUnsubscribes({
      db: connection.db,
      apply: argv.includes("--apply"),
      logger,
    });
  } finally {
    await closeDatabaseConnection(connection);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void runFixRepeatUnsubscribesCommand().catch((error: unknown) => {
    const resolvedError =
      error instanceof Error ? error : new Error(String(error));

    console.error(`[fix-repeat-unsubscribes:fatal] ${resolvedError.message}`);
    process.exitCode = 1;
  });
}
