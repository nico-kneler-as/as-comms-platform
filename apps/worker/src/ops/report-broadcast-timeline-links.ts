import {
  closeDatabaseConnection,
  createDatabaseConnection,
  type Stage1Database,
} from "@as-comms/db";
import { sql as drizzleSql } from "drizzle-orm";

/**
 * Read-only report: how many Houston (Postmark) broadcast events in the ledger
 * the contact timeline can link to their campaign run.
 *
 * The timeline links an event to its run through the Postmark MessageID
 * (`provenance.sourceRecordId` on the event = `audience_snapshots.
 * provider_message_id`). Nothing is written: the link is read at display
 * time, so there is no backfill to run. This only shows how complete it is.
 *
 *   linked    – exactly one snapshot has the MessageID (shown as a broadcast)
 *   ambiguous – more than one snapshot has it (shown with the lowest run id)
 *   unlinked  – no snapshot has it (shown as before: bare event label)
 *   noMessageId – the event has no MessageID at all (shown as before)
 *   contactMismatch – linked, but the snapshot is for another contact (e.g.
 *     after a contact merge); still shown, counted so it can be checked.
 */

export interface BroadcastTimelineLinkCounts {
  readonly events: number;
  readonly linked: number;
  readonly ambiguous: number;
  readonly unlinked: number;
  readonly noMessageId: number;
  readonly contactMismatch: number;
  readonly contacts: number;
  /** Timeline items after the change: one per (contact, run) + unlinked events. */
  readonly itemsAfter: number;
}

export interface BroadcastTimelineLinkReport {
  readonly allTime: BroadcastTimelineLinkCounts;
  readonly last90Days: BroadcastTimelineLinkCounts;
  readonly byEventType: readonly {
    readonly eventType: string;
    readonly events: number;
    readonly linked: number;
  }[];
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

function toNumber(value: unknown): number {
  return Number(value ?? 0);
}

async function countLinks(
  db: Stage1Database,
  since: Date | null,
): Promise<BroadcastTimelineLinkCounts> {
  const sinceFilter =
    since === null
      ? drizzleSql``
      : drizzleSql`and l.occurred_at >= ${since.toISOString()}::timestamptz`;
  const rows = readRows(
    await db.execute(drizzleSql`
      with pm as (
        select
          l.id,
          l.contact_id,
          nullif(trim(l.provenance->>'sourceRecordId'), '') as message_id
        from canonical_event_ledger l
        where l.provenance->>'primaryProvider' = 'postmark'
          and l.event_type::text like 'campaign.email.%'
          ${sinceFilter}
      ),
      matched as (
        select
          pm.id,
          pm.contact_id,
          pm.message_id,
          count(s.id) as snapshot_count,
          min(s.campaign_run_id) as campaign_run_id,
          bool_or(s.contact_id is distinct from pm.contact_id) as other_contact
        from pm
        left join audience_snapshots s
          on pm.message_id is not null
         and s.provider_message_id = pm.message_id
        group by pm.id, pm.contact_id, pm.message_id
      )
      select
        count(*)::int as events,
        count(*) filter (where snapshot_count = 1)::int as linked,
        count(*) filter (where snapshot_count > 1)::int as ambiguous,
        count(*) filter (
          where message_id is not null and snapshot_count = 0
        )::int as unlinked,
        count(*) filter (where message_id is null)::int as no_message_id,
        count(*) filter (
          where snapshot_count >= 1 and other_contact
        )::int as contact_mismatch,
        count(distinct contact_id)::int as contacts,
        (
          count(distinct (contact_id, campaign_run_id)) filter (
            where snapshot_count >= 1
          )
          + count(*) filter (where snapshot_count = 0)
        )::int as items_after
      from matched
    `),
  );
  const row = rows[0] ?? {};

  return {
    events: toNumber(row.events),
    linked: toNumber(row.linked),
    ambiguous: toNumber(row.ambiguous),
    unlinked: toNumber(row.unlinked),
    noMessageId: toNumber(row.no_message_id),
    contactMismatch: toNumber(row.contact_mismatch),
    contacts: toNumber(row.contacts),
    itemsAfter: toNumber(row.items_after),
  };
}

async function countByEventType(db: Stage1Database) {
  const rows = readRows(
    await db.execute(drizzleSql`
      select
        l.event_type::text as event_type,
        count(*)::int as events,
        count(*) filter (where exists (
          select 1 from audience_snapshots s
          where s.provider_message_id =
            nullif(trim(l.provenance->>'sourceRecordId'), '')
        ))::int as linked
      from canonical_event_ledger l
      where l.provenance->>'primaryProvider' = 'postmark'
        and l.event_type::text like 'campaign.email.%'
      group by 1
      order by 2 desc
    `),
  );

  return rows.map((row) => ({
    eventType: String(row.event_type),
    events: toNumber(row.events),
    linked: toNumber(row.linked),
  }));
}

export async function reportBroadcastTimelineLinks(input: {
  readonly db: Stage1Database;
  readonly now?: Date;
}): Promise<BroadcastTimelineLinkReport> {
  const now = input.now ?? new Date();
  const since = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);

  return {
    allTime: await countLinks(input.db, null),
    last90Days: await countLinks(input.db, since),
    byEventType: await countByEventType(input.db),
  };
}

export async function runReportBroadcastTimelineLinksCommand(
  _args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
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
    const report = await reportBroadcastTimelineLinks({ db: connection.db });
    console.log(
      JSON.stringify(
        { event: "report_broadcast_timeline_links.completed", ...report },
        null,
        2,
      ),
    );
  } finally {
    await closeDatabaseConnection(connection);
  }
}
