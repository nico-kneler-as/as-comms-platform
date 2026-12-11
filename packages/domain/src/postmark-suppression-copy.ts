import type { SuppressionReason } from "@as-comms/contracts";

/**
 * Copies the suppressions on another Postmark server (Endurance's, PRD #784
 * step 5) into Houston: into Houston's suppression list, keeping the original
 * reason, and onto Houston's transactional Postmark stream as manual
 * suppressions, so the provider blocks them too.
 *
 * Safe to run twice: an address already on Houston's list keeps its row
 * as it is (Houston's own reason and dates win), and an address Houston's
 * stream already suppresses is not sent to Postmark again. A dry run reads
 * both sides and counts what it would add. Counts only: no address is ever
 * returned or logged.
 */

export interface SourcePostmarkSuppression {
  readonly email: string;
  /** Postmark's reason: `HardBounce`, `SpamComplaint` or `ManualSuppression`. */
  readonly reason: string;
  readonly createdAt: string;
}

export interface SuppressionCopyEntry {
  readonly normalizedEmail: string;
  readonly reason: SuppressionReason;
  readonly suppressedAt: Date;
}

export interface SuppressionCopyPorts {
  readonly source: {
    dump(): Promise<readonly SourcePostmarkSuppression[]>;
  };
  readonly houstonStream: {
    dump(): Promise<readonly { readonly email: string }[]>;
    /** At most `batchSize` addresses per call; returns the ones now suppressed. */
    suppress(
      emails: readonly string[],
    ): Promise<readonly { readonly email: string; readonly suppressed: boolean }[]>;
    readonly batchSize: number;
  };
  readonly houstonList: {
    /** The normalized addresses among `emails` that already have a row. */
    findListed(emails: readonly string[]): Promise<ReadonlySet<string>>;
    /** Adds the row unless the address already has one; true when added. */
    insertIfAbsent(entry: SuppressionCopyEntry): Promise<boolean>;
  };
}

export interface SuppressionCopyCounts {
  readonly apply: boolean;
  /** Rows on the source stream. */
  readonly source: number;
  readonly hardBounce: number;
  readonly complaint: number;
  readonly manual: number;
  /** A reason Postmark did not document; not copied. */
  readonly unknownReason: number;
  /** No usable address or date; not copied. */
  readonly unreadable: number;
  /** The same address more than once on the source stream. */
  readonly duplicates: number;
  readonly alreadyOnHoustonList: number;
  /** Added (apply) or would be added (dry run). */
  readonly addedToHoustonList: number;
  readonly alreadyOnHoustonStream: number;
  /** Added (apply) or would be added (dry run). */
  readonly addedToHoustonStream: number;
  /** Postmark answered Failed for these; a rerun tries them again. */
  readonly houstonStreamFailed: number;
}

export function suppressionReasonFromPostmark(
  reason: string,
): SuppressionReason | null {
  switch (reason) {
    case "HardBounce":
      return "hard_bounce";
    case "SpamComplaint":
      return "complaint";
    case "ManualSuppression":
      return "manual";
    default:
      return null;
  }
}

const REASON_RANK: Record<SuppressionReason, number> = {
  manual: 0,
  soft_bounce_strike3: 1,
  hard_bounce: 2,
  complaint: 3,
};

function normalizeEmail(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  const at = normalized.indexOf("@");
  return at > 0 && at < normalized.length - 1 ? normalized : null;
}

export interface SuppressionCopyPlan {
  readonly entries: readonly SuppressionCopyEntry[];
  readonly hardBounce: number;
  readonly complaint: number;
  readonly manual: number;
  readonly unknownReason: number;
  readonly unreadable: number;
  readonly duplicates: number;
}

/**
 * One entry per address. An address listed twice keeps its earliest date and
 * its strongest reason (complaint over hard bounce over manual).
 */
export function planSuppressionCopy(
  source: readonly SourcePostmarkSuppression[],
): SuppressionCopyPlan {
  const byEmail = new Map<string, SuppressionCopyEntry>();
  let unknownReason = 0;
  let unreadable = 0;
  let duplicates = 0;

  for (const row of source) {
    const reason = suppressionReasonFromPostmark(row.reason);
    if (reason === null) {
      unknownReason += 1;
      continue;
    }
    const normalizedEmail = normalizeEmail(row.email);
    const suppressedAt = new Date(row.createdAt);
    if (normalizedEmail === null || Number.isNaN(suppressedAt.getTime())) {
      unreadable += 1;
      continue;
    }
    const existing = byEmail.get(normalizedEmail);
    if (existing === undefined) {
      byEmail.set(normalizedEmail, { normalizedEmail, reason, suppressedAt });
      continue;
    }
    duplicates += 1;
    byEmail.set(normalizedEmail, {
      normalizedEmail,
      reason:
        REASON_RANK[reason] > REASON_RANK[existing.reason]
          ? reason
          : existing.reason,
      suppressedAt:
        suppressedAt < existing.suppressedAt
          ? suppressedAt
          : existing.suppressedAt,
    });
  }

  const entries = [...byEmail.values()];
  return {
    entries,
    hardBounce: entries.filter((entry) => entry.reason === "hard_bounce").length,
    complaint: entries.filter((entry) => entry.reason === "complaint").length,
    manual: entries.filter((entry) => entry.reason === "manual").length,
    unknownReason,
    unreadable,
    duplicates,
  };
}

export async function copyPostmarkSuppressions(
  ports: SuppressionCopyPorts,
  options: { readonly apply: boolean },
): Promise<SuppressionCopyCounts> {
  const source = await ports.source.dump();
  const plan = planSuppressionCopy(source);
  const emails = plan.entries.map((entry) => entry.normalizedEmail);

  const listed = await ports.houstonList.findListed(emails);
  const onStream = new Set(
    (await ports.houstonStream.dump()).flatMap((row) => {
      const email = normalizeEmail(row.email);
      return email === null ? [] : [email];
    }),
  );

  const toList = plan.entries.filter(
    (entry) => !listed.has(entry.normalizedEmail),
  );
  const toStream = emails.filter((email) => !onStream.has(email));

  let addedToHoustonList = toList.length;
  let addedToHoustonStream = toStream.length;
  let houstonStreamFailed = 0;

  if (options.apply) {
    // The list first: it is what Houston's own send paths check.
    addedToHoustonList = 0;
    for (const entry of toList) {
      if (await ports.houstonList.insertIfAbsent(entry)) {
        addedToHoustonList += 1;
      }
    }

    addedToHoustonStream = 0;
    const size = Math.max(1, ports.houstonStream.batchSize);
    for (let start = 0; start < toStream.length; start += size) {
      const batch = toStream.slice(start, start + size);
      const results = await ports.houstonStream.suppress(batch);
      const suppressed = results.filter((result) => result.suppressed).length;
      addedToHoustonStream += suppressed;
      houstonStreamFailed += batch.length - suppressed;
    }
  }

  return {
    apply: options.apply,
    source: source.length,
    hardBounce: plan.hardBounce,
    complaint: plan.complaint,
    manual: plan.manual,
    unknownReason: plan.unknownReason,
    unreadable: plan.unreadable,
    duplicates: plan.duplicates,
    alreadyOnHoustonList: plan.entries.length - toList.length,
    addedToHoustonList,
    alreadyOnHoustonStream: emails.length - toStream.length,
    addedToHoustonStream,
    houstonStreamFailed,
  };
}
