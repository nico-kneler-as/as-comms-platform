#!/usr/bin/env tsx
/**
 * close-staff-identity-cases (D-067, PRD #807 brick B3)
 *
 * Closes the identity-review cases that exist only because a staff address
 * (`@adventurescientists.org`, not a project alias or a monitored mailbox) was
 * used as evidence, and releases the staff mail those cases held back.
 *
 * Groups (open cases only):
 *   - multi_candidate, staff evidence only          → close (held mail is replayed)
 *   - anchor_mismatch on a staff contact            → close
 *   - multi_candidate, staff + other evidence       → re-check without staff
 *                                                     addresses; close only when
 *                                                     one contact remains
 *   - missing_anchor with staff evidence            → left open, counted only
 *
 * Held mail (a case whose message has no canonical event) is replayed from its
 * stored evidence through the normal ingest path, which since B2 drops staff
 * addresses from identity evidence. A replay that would put a row in `New` is
 * released only when the message is from the last 90 days (Nico, decision 4,
 * 2026-12-19); older ones stay held and are listed.
 *
 * Cases are closed, never deleted (status `resolved`, `resolved_at`). Inbox
 * rows get their `has_unresolved` overlay refreshed through the normalization
 * service. No projection row is deleted or rebuilt.
 *
 * DRY-RUN BY DEFAULT. Each replay preview runs inside a transaction that is
 * always rolled back (with a short lock timeout), so nothing is written.
 *   --apply --confirm-b2-deployed   close cases, replay held mail, refresh rows
 *   --report-file <path>            write the full JSON report there
 *   --status-file <path>            progress JSON, rewritten as the run goes
 *   --recent-days <n>               New-flip window for held mail (default 90)
 *
 * Output never contains message bodies or email addresses: cases are listed by
 * source evidence id and reason only.
 *
 * Usage (DATABASE_URL pointing at the target database):
 *   pnpm --filter @as-comms/worker ops:close-staff-identity-cases
 *   pnpm --filter @as-comms/worker ops:close-staff-identity-cases --apply --confirm-b2-deployed
 */
import { writeFile } from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { eq, sql } from "drizzle-orm";

import type {
  IdentityResolutionCase,
  InboxProjectionRow
} from "@as-comms/contracts";
import {
  canonicalEventLedger,
  closeDatabaseConnection,
  createDatabaseConnection,
  createStage1RepositoryBundle,
  type Stage1Database
} from "@as-comms/db";
import {
  classifyEmailAddress,
  createStage1NormalizationService,
  createStage1PersistenceService,
  isAdventureScientistsDomainEmail,
  isAsTeamAddressRole,
  type Stage1RepositoryBundle
} from "@as-comms/domain";

import { buildEventFromStoredData } from "./_reconcile-from-stored-evidence.js";
import { parseCliFlags } from "./helpers.js";

const LOG_PREFIX = "[close-staff-identity-cases]";
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const DEFAULT_RECENT_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const CLOSE_EXPLANATION =
  "Closed under D-067: a staff address is not identity evidence.";
const RELEASE_EXPLANATION =
  "Closed under D-067: a staff address is not identity evidence; held message released from stored evidence.";

export type StaffCaseGroup =
  | "multi_candidate_staff_only"
  | "anchor_mismatch_staff_contact"
  | "multi_candidate_mixed"
  | "missing_anchor_staff_evidence";

export type StaffCaseAction =
  | "close"
  | "release_and_close"
  | "leave_open_still_ambiguous"
  | "leave_open_old_would_flip_new"
  | "leave_open_replay_needs_review"
  | "leave_open_cannot_replay"
  | "leave_open_out_of_scope"
  | "error";

export type HeldRowEffect =
  | "creates_row_new"
  | "creates_row_opened"
  | "flips_to_new"
  | "no_bucket_change"
  | null;

export interface StaffCaseItem {
  readonly sourceEvidenceId: string;
  readonly reasonCode: IdentityResolutionCase["reasonCode"];
  readonly group: StaffCaseGroup;
  readonly fanOut: boolean;
  readonly held: boolean;
  readonly hasStaffEvidence: boolean;
  readonly anchoredContactIsStaff: boolean;
  readonly occurredAt: string | null;
  readonly recent: boolean | null;
  readonly action: StaffCaseAction;
  readonly rowEffect: HeldRowEffect;
  readonly createsContact: boolean;
}

export interface StaffCaseError {
  readonly sourceEvidenceId: string;
  readonly reasonCode: IdentityResolutionCase["reasonCode"];
  readonly errorName: string;
  readonly pgCode: string | null;
  readonly message: string;
}

export interface CloseStaffIdentityCasesReport {
  readonly mode: "dry-run" | "apply";
  readonly generatedAt: string;
  readonly recentDays: number;
  readonly openCasesScanned: number;
  readonly groups: Readonly<
    Record<StaffCaseGroup, { readonly total: number; readonly held: number }>
  >;
  readonly anchorMismatchStaffContact: {
    readonly withStaffEvidence: number;
    readonly withoutStaffEvidence: number;
  };
  readonly multiCandidateStaffOnly: {
    readonly fanOut: number;
    readonly primaryResolution: number;
  };
  readonly actions: Readonly<Record<StaffCaseAction, number>>;
  readonly casesClosed: number;
  readonly heldMessages: {
    readonly total: number;
    readonly released: number;
    readonly recent: number;
    readonly rowEffects: Readonly<
      Record<Exclude<HeldRowEffect, null>, number>
    >;
    readonly createsContact: number;
    readonly keptHeldOldWouldFlipNew: number;
    readonly keptHeldNeedsReview: number;
    readonly keptHeldCannotReplay: number;
  };
  readonly overlay: {
    readonly rowsLosingUnresolved: number;
    readonly staffRowsLosingUnresolved: number;
    readonly rowsKeepingUnresolved: number;
  };
  readonly items: readonly StaffCaseItem[];
  readonly errors: readonly StaffCaseError[];
}

interface Logger {
  log(...args: readonly unknown[]): void;
  error(...args: readonly unknown[]): void;
}

class DryRunRollback extends Error {
  constructor() {
    super("dry-run-rollback");
  }
}

class KeepHeldRollback extends Error {
  constructor() {
    super("keep-held-rollback");
  }
}

function uniqueStrings(values: readonly (string | null)[]): string[] {
  return Array.from(
    new Set(values.filter((value): value is string => value !== null))
  ).sort((left, right) => left.localeCompare(right));
}

function isFanOutCase(caseRecord: IdentityResolutionCase): boolean {
  return (
    caseRecord.id !==
    `identity-review:${caseRecord.sourceEvidenceId}:${caseRecord.reasonCode}`
  );
}

/**
 * Error text without the SQL parameters: Drizzle embeds query params (which
 * can hold addresses and bodies) in `error.message`.
 */
function describeError(error: unknown): {
  readonly errorName: string;
  readonly pgCode: string | null;
  readonly message: string;
} {
  const resolved = error instanceof Error ? error : new Error(String(error));
  const readCode = (value: unknown): string | null => {
    if (typeof value !== "object" || value === null || !("code" in value)) {
      return null;
    }

    const { code } = value as { readonly code: unknown };
    return typeof code === "string" ? code : null;
  };
  const pgCode = readCode(resolved) ?? readCode(resolved.cause);
  const firstLine = resolved.message.split("\n")[0] ?? "";
  const withoutParams = firstLine.split("params:")[0] ?? "";
  const message = withoutParams.startsWith("Failed query:")
    ? "Failed query (SQL and params omitted)"
    : withoutParams.slice(0, 200);

  return { errorName: resolved.name, pgCode, message };
}

async function loadProjectAddresses(
  db: Stage1Database,
  repositories: Stage1RepositoryBundle
): Promise<ReadonlySet<string>> {
  const aliases =
    await repositories.projectDimensions.listAllProjectAliases();
  const mailboxRows = await db.execute<{ readonly address: string | null }>(
    sql`
      select distinct lower(captured_mailbox) as address
      from gmail_message_details
      where captured_mailbox is not null
      union
      select distinct lower(project_inbox_alias) as address
      from gmail_message_details
      where project_inbox_alias is not null
    `
  );
  const rows = (
    Array.isArray(mailboxRows)
      ? mailboxRows
      : (mailboxRows as { rows: readonly { address: string | null }[] }).rows
  ) as readonly { readonly address: string | null }[];

  return new Set(
    [...aliases, ...rows.map((row) => row.address)]
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 0)
  );
}

function createStaffClassifier(projectAddresses: ReadonlySet<string>) {
  return (email: string): boolean =>
    EMAIL_PATTERN.test(email) &&
    isAdventureScientistsDomainEmail(email) &&
    isAsTeamAddressRole(classifyEmailAddress(email, projectAddresses));
}

async function loadOpenCases(
  repositories: Stage1RepositoryBundle
): Promise<readonly IdentityResolutionCase[]> {
  const [multi, mismatch, missing] = await Promise.all([
    repositories.identityResolutionQueue.listOpenByReasonCode(
      "identity_multi_candidate"
    ),
    repositories.identityResolutionQueue.listOpenByReasonCode(
      "identity_anchor_mismatch"
    ),
    repositories.identityResolutionQueue.listOpenByReasonCode(
      "identity_missing_anchor"
    )
  ]);

  return Array.from(
    new Map(
      [...multi, ...mismatch, ...missing].map(
        (caseRecord) => [caseRecord.id, caseRecord] as const
      )
    ).values()
  ).sort((left, right) => left.id.localeCompare(right.id));
}

function createStaffContactLookup(
  repositories: Stage1RepositoryBundle,
  isStaffEmail: (email: string) => boolean
) {
  const cache = new Map<string, Promise<boolean>>();

  return (contactId: string | null): Promise<boolean> => {
    if (contactId === null) {
      return Promise.resolve(false);
    }

    const cached = cache.get(contactId);

    if (cached !== undefined) {
      return cached;
    }

    const lookup = (async () => {
      const contact = await repositories.contacts.findById(contactId);

      if (
        contact?.primaryEmail !== null &&
        contact?.primaryEmail !== undefined &&
        isStaffEmail(contact.primaryEmail.toLowerCase())
      ) {
        return true;
      }

      const identities =
        await repositories.contactIdentities.listByContactId(contactId);

      return identities.some(
        (identity) =>
          identity.kind === "email" && isStaffEmail(identity.normalizedValue)
      );
    })();

    cache.set(contactId, lookup);
    return lookup;
  };
}

interface ClassifiedCase {
  readonly caseRecord: IdentityResolutionCase;
  readonly group: StaffCaseGroup;
  readonly hasStaffEvidence: boolean;
  readonly nonStaffEmails: readonly string[];
  readonly hasOtherNonStaffEvidence: boolean;
  readonly anchoredContactIsStaff: boolean;
}

async function classifyCase(input: {
  readonly caseRecord: IdentityResolutionCase;
  readonly isStaffEmail: (email: string) => boolean;
  readonly isStaffContact: (contactId: string | null) => Promise<boolean>;
}): Promise<ClassifiedCase | null> {
  const { caseRecord } = input;
  const values = uniqueStrings(
    caseRecord.normalizedIdentityValues.map((value) => value.toLowerCase())
  );
  const staffEmails = values.filter((value) => input.isStaffEmail(value));
  const nonStaffEmails = values.filter(
    (value) => EMAIL_PATTERN.test(value) && !input.isStaffEmail(value)
  );
  const hasOtherNonStaffEvidence = values.some(
    (value) =>
      !EMAIL_PATTERN.test(value) &&
      // A Salesforce Contact id in the values is the anchor, not evidence.
      value !== caseRecord.anchoredContactId
  );
  const hasStaffEvidence = staffEmails.length > 0;
  const anchoredContactIsStaff =
    caseRecord.reasonCode === "identity_anchor_mismatch"
      ? await input.isStaffContact(caseRecord.anchoredContactId)
      : false;
  const base = {
    caseRecord,
    hasStaffEvidence,
    nonStaffEmails,
    hasOtherNonStaffEvidence,
    anchoredContactIsStaff
  };

  switch (caseRecord.reasonCode) {
    case "identity_multi_candidate":
      if (!hasStaffEvidence) {
        return null;
      }

      return {
        ...base,
        group:
          nonStaffEmails.length === 0 && !hasOtherNonStaffEvidence
            ? "multi_candidate_staff_only"
            : "multi_candidate_mixed"
      };
    case "identity_anchor_mismatch":
      return anchoredContactIsStaff
        ? { ...base, group: "anchor_mismatch_staff_contact" }
        : null;
    case "identity_missing_anchor":
      return hasStaffEvidence
        ? { ...base, group: "missing_anchor_staff_evidence" }
        : null;
    default:
      return null;
  }
}

async function countDistinctContactsForEmails(
  repositories: Stage1RepositoryBundle,
  emails: readonly string[]
): Promise<number> {
  const contactIds = new Set<string>();

  for (const email of emails) {
    const identities =
      await repositories.contactIdentities.listByNormalizedValue({
        kind: "email",
        normalizedValue: email
      });

    for (const identity of identities) {
      contactIds.add(identity.contactId);
    }
  }

  return contactIds.size;
}

function resolveRowEffect(input: {
  readonly before: InboxProjectionRow | null;
  readonly after: InboxProjectionRow | null;
}): Exclude<HeldRowEffect, null> {
  if (input.before === null) {
    return input.after?.bucket === "New"
      ? "creates_row_new"
      : "creates_row_opened";
  }

  return input.before.bucket !== "New" && input.after?.bucket === "New"
    ? "flips_to_new"
    : "no_bucket_change";
}

interface ReplayOutcome {
  readonly action: StaffCaseAction;
  readonly rowEffect: HeldRowEffect;
  readonly createsContact: boolean;
  readonly occurredAt: string | null;
  readonly recent: boolean | null;
  readonly resolvedContactId: string | null;
}

async function replayHeldCase(input: {
  readonly db: Stage1Database;
  readonly outerRepositories: Stage1RepositoryBundle;
  readonly caseRecord: IdentityResolutionCase;
  readonly apply: boolean;
  readonly now: Date;
  readonly recentDays: number;
}): Promise<ReplayOutcome> {
  const sourceEvidence = (
    await input.outerRepositories.sourceEvidence.listByIds([
      input.caseRecord.sourceEvidenceId
    ])
  )[0];

  if (sourceEvidence === undefined) {
    return {
      action: "leave_open_cannot_replay",
      rowEffect: null,
      createsContact: false,
      occurredAt: null,
      recent: null,
      resolvedContactId: null
    };
  }

  const occurredAt = sourceEvidence.occurredAt;
  const recent =
    input.now.getTime() - Date.parse(occurredAt) <= input.recentDays * DAY_MS;
  let outcome: ReplayOutcome | null = null;

  const run = async (tx: Stage1Database) => {
    // Never wait long on a row a live capture holds.
    await tx.execute(sql`set local lock_timeout = '2s'`);
    const repositories = createStage1RepositoryBundle(tx);
    const persistence = createStage1PersistenceService(repositories);
    const normalization = createStage1NormalizationService(persistence);
    const currentCase = await repositories.identityResolutionQueue.findById(
      input.caseRecord.id
    );

    if (currentCase?.status !== "open") {
      outcome = {
        action: "leave_open_out_of_scope",
        rowEffect: null,
        createsContact: false,
        occurredAt,
        recent,
        resolvedContactId: null
      };
      throw new KeepHeldRollback();
    }

    const intake = await buildEventFromStoredData({
      repositories,
      sourceEvidence,
      caseRecord: currentCase
    });

    if ("outcome" in intake) {
      outcome = {
        action: "leave_open_cannot_replay",
        rowEffect: null,
        createsContact: false,
        occurredAt,
        recent,
        resolvedContactId: null
      };
      throw new KeepHeldRollback();
    }

    // Snapshot every contact the evidence could resolve to, before the
    // replay, inside this transaction (a second connection would wait on it).
    const beforeByContactId = new Map<string, InboxProjectionRow | null>();

    for (const value of currentCase.normalizedIdentityValues) {
      if (!EMAIL_PATTERN.test(value)) {
        continue;
      }

      const identities =
        await repositories.contactIdentities.listByNormalizedValue({
          kind: "email",
          normalizedValue: value.toLowerCase()
        });

      for (const identity of identities) {
        if (!beforeByContactId.has(identity.contactId)) {
          beforeByContactId.set(
            identity.contactId,
            await repositories.inboxProjection.findByContactId(
              identity.contactId
            )
          );
        }
      }
    }

    const result = await normalization.applyNormalizedCanonicalEvent(intake);

    if (result.outcome !== "applied" && result.outcome !== "duplicate") {
      outcome = {
        action: "leave_open_replay_needs_review",
        rowEffect: null,
        createsContact: false,
        occurredAt,
        recent,
        resolvedContactId: null
      };
      throw new KeepHeldRollback();
    }

    const contactId = result.canonicalEvent.contactId;
    const createsContact = !beforeByContactId.has(contactId);
    const before = beforeByContactId.get(contactId) ?? null;
    const after = await repositories.inboxProjection.findByContactId(contactId);
    const rowEffect = resolveRowEffect({ before, after });
    const wouldPutRowInNew =
      rowEffect === "creates_row_new" || rowEffect === "flips_to_new";

    if (wouldPutRowInNew && !recent) {
      outcome = {
        action: "leave_open_old_would_flip_new",
        rowEffect,
        createsContact,
        occurredAt,
        recent,
        resolvedContactId: contactId
      };
      throw new KeepHeldRollback();
    }

    await repositories.identityResolutionQueue.upsert({
      ...currentCase,
      status: "resolved",
      resolvedAt: input.now.toISOString(),
      explanation: `${currentCase.explanation} ${RELEASE_EXPLANATION}`
    });
    outcome = {
      action: "release_and_close",
      rowEffect,
      createsContact,
      occurredAt,
      recent,
      resolvedContactId: contactId
    };

    if (!input.apply) {
      throw new DryRunRollback();
    }
  };

  try {
    await input.db.transaction(run);
  } catch (error) {
    if (
      !(error instanceof DryRunRollback) &&
      !(error instanceof KeepHeldRollback)
    ) {
      throw error;
    }
  }

  // Assigned inside the transaction callback; TS cannot see that.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (outcome === null) {
    throw new Error("Replay finished without an outcome.");
  }

  return outcome;
}

async function hasCanonicalEvent(
  db: Stage1Database,
  sourceEvidenceId: string
): Promise<boolean> {
  const rows = await db
    .select({ id: canonicalEventLedger.id })
    .from(canonicalEventLedger)
    .where(eq(canonicalEventLedger.sourceEvidenceId, sourceEvidenceId))
    .limit(1);

  return rows.length > 0;
}

async function closeCase(input: {
  readonly repositories: Stage1RepositoryBundle;
  readonly caseRecord: IdentityResolutionCase;
  readonly resolvedAt: string;
}): Promise<boolean> {
  const current = await input.repositories.identityResolutionQueue.findById(
    input.caseRecord.id
  );

  if (current?.status !== "open") {
    return false;
  }

  await input.repositories.identityResolutionQueue.upsert({
    ...current,
    status: "resolved",
    resolvedAt: input.resolvedAt,
    explanation: `${current.explanation} ${CLOSE_EXPLANATION}`
  });

  return true;
}

function emptyActionCounts(): Record<StaffCaseAction, number> {
  return {
    close: 0,
    release_and_close: 0,
    leave_open_still_ambiguous: 0,
    leave_open_old_would_flip_new: 0,
    leave_open_replay_needs_review: 0,
    leave_open_cannot_replay: 0,
    leave_open_out_of_scope: 0,
    error: 0
  };
}

export async function closeStaffIdentityCases(input: {
  readonly db: Stage1Database;
  readonly apply: boolean;
  readonly now?: Date;
  readonly recentDays?: number;
  readonly logger?: Logger;
  readonly onProgress?: (progress: {
    readonly processed: number;
    readonly total: number;
  }) => Promise<void>;
}): Promise<CloseStaffIdentityCasesReport> {
  const now = input.now ?? new Date();
  const recentDays = input.recentDays ?? DEFAULT_RECENT_DAYS;
  const logger = input.logger ?? console;
  const repositories = createStage1RepositoryBundle(input.db);
  const persistence = createStage1PersistenceService(repositories);
  const normalization = createStage1NormalizationService(persistence);
  const projectAddresses = await loadProjectAddresses(input.db, repositories);
  const isStaffEmail = createStaffClassifier(projectAddresses);
  const isStaffContact = createStaffContactLookup(repositories, isStaffEmail);
  const openCases = await loadOpenCases(repositories);
  const classified: ClassifiedCase[] = [];

  for (const caseRecord of openCases) {
    const entry = await classifyCase({
      caseRecord,
      isStaffEmail,
      isStaffContact
    });

    if (entry !== null) {
      classified.push(entry);
    }
  }

  logger.log(
    `${LOG_PREFIX} mode=${input.apply ? "apply" : "dry-run"} open=${String(openCases.length)} staff-related=${String(classified.length)}`
  );

  const items: StaffCaseItem[] = [];
  const errors: StaffCaseError[] = [];
  const closedCaseIds = new Set<string>();
  const affectedContactIds = new Set<string>();
  const resolvedAt = now.toISOString();
  let processed = 0;

  for (const entry of classified) {
    const { caseRecord } = entry;
    const fanOut = isFanOutCase(caseRecord);
    let held = false;
    let action: StaffCaseAction = "leave_open_out_of_scope";
    let rowEffect: HeldRowEffect = null;
    let createsContact = false;
    let occurredAt: string | null = null;
    let recent: boolean | null = null;

    try {
      // Only a primary-resolution multi-candidate case holds its message
      // back (no canonical event). Fan-out and anchor-mismatch cases sit on
      // messages that were written.
      held =
        (entry.group === "multi_candidate_staff_only" ||
          entry.group === "multi_candidate_mixed") &&
        !fanOut &&
        !(await hasCanonicalEvent(input.db, caseRecord.sourceEvidenceId));

      if (entry.group === "missing_anchor_staff_evidence") {
        action = "leave_open_out_of_scope";
      } else if (held) {
        const replay = await replayHeldCase({
          db: input.db,
          outerRepositories: repositories,
          caseRecord,
          apply: input.apply,
          now,
          recentDays
        });
        action = replay.action;
        rowEffect = replay.rowEffect;
        createsContact = replay.createsContact;
        occurredAt = replay.occurredAt;
        recent = replay.recent;

        if (replay.resolvedContactId !== null && action === "release_and_close") {
          affectedContactIds.add(replay.resolvedContactId);
        }
      } else if (
        entry.group === "multi_candidate_mixed" &&
        (entry.hasOtherNonStaffEvidence ||
          (await countDistinctContactsForEmails(
            repositories,
            entry.nonStaffEmails
          )) > 1)
      ) {
        action = "leave_open_still_ambiguous";
      } else {
        action = "close";

        if (input.apply) {
          const closed = await closeCase({
            repositories,
            caseRecord,
            resolvedAt
          });

          if (!closed) {
            action = "leave_open_out_of_scope";
          }
        }
      }

      if (action === "close" || action === "release_and_close") {
        closedCaseIds.add(caseRecord.id);

        for (const contactId of [
          caseRecord.anchoredContactId,
          ...caseRecord.candidateContactIds
        ]) {
          if (contactId !== null) {
            affectedContactIds.add(contactId);
          }
        }
      }
    } catch (error) {
      action = "error";
      errors.push({
        sourceEvidenceId: caseRecord.sourceEvidenceId,
        reasonCode: caseRecord.reasonCode,
        ...describeError(error)
      });
    }

    items.push({
      sourceEvidenceId: caseRecord.sourceEvidenceId,
      reasonCode: caseRecord.reasonCode,
      group: entry.group,
      fanOut,
      held,
      hasStaffEvidence: entry.hasStaffEvidence,
      anchoredContactIsStaff: entry.anchoredContactIsStaff,
      occurredAt,
      recent,
      action,
      rowEffect,
      createsContact
    });
    processed += 1;

    if (input.onProgress !== undefined && processed % 10 === 0) {
      await input.onProgress({ processed, total: classified.length });
    }
  }

  const overlay = await refreshOverlays({
    repositories,
    normalization,
    affectedContactIds,
    closedCaseIds,
    apply: input.apply,
    isStaffContact
  });

  return buildReport({
    mode: input.apply ? "apply" : "dry-run",
    generatedAt: now.toISOString(),
    recentDays,
    openCasesScanned: openCases.length,
    classified,
    items,
    errors,
    overlay
  });
}

async function refreshOverlays(input: {
  readonly repositories: Stage1RepositoryBundle;
  readonly normalization: ReturnType<typeof createStage1NormalizationService>;
  readonly affectedContactIds: ReadonlySet<string>;
  readonly closedCaseIds: ReadonlySet<string>;
  readonly apply: boolean;
  readonly isStaffContact: (contactId: string | null) => Promise<boolean>;
}): Promise<CloseStaffIdentityCasesReport["overlay"]> {
  let rowsLosingUnresolved = 0;
  let staffRowsLosingUnresolved = 0;
  let rowsKeepingUnresolved = 0;
  const openCasesAfter = input.apply
    ? null
    : (await loadAllOpenIdentityCases(input.repositories)).filter(
        (caseRecord) => !input.closedCaseIds.has(caseRecord.id)
      );

  for (const contactId of [...input.affectedContactIds].sort()) {
    const before =
      await input.repositories.inboxProjection.findByContactId(contactId);

    if (before?.hasUnresolved !== true) {
      continue;
    }

    let stillUnresolved: boolean;

    if (openCasesAfter === null) {
      const after = await input.normalization.refreshInboxReviewOverlay({
        contactId
      });
      stillUnresolved = after?.hasUnresolved ?? false;
    } else {
      const routingCases =
        await input.repositories.routingReviewQueue.listOpenByContactId(
          contactId
        );
      stillUnresolved =
        routingCases.length > 0 ||
        openCasesAfter.some(
          (caseRecord) => caseRecord.anchoredContactId === contactId
        );
    }

    if (stillUnresolved) {
      rowsKeepingUnresolved += 1;
      continue;
    }

    rowsLosingUnresolved += 1;

    if (await input.isStaffContact(contactId)) {
      staffRowsLosingUnresolved += 1;
    }
  }

  return {
    rowsLosingUnresolved,
    staffRowsLosingUnresolved,
    rowsKeepingUnresolved
  };
}

async function loadAllOpenIdentityCases(
  repositories: Stage1RepositoryBundle
): Promise<readonly IdentityResolutionCase[]> {
  const [cases, conflicts] = await Promise.all([
    loadOpenCases(repositories),
    repositories.identityResolutionQueue.listOpenByReasonCode(
      "identity_conflict"
    )
  ]);

  return [...cases, ...conflicts];
}

function buildReport(input: {
  readonly mode: "dry-run" | "apply";
  readonly generatedAt: string;
  readonly recentDays: number;
  readonly openCasesScanned: number;
  readonly classified: readonly ClassifiedCase[];
  readonly items: readonly StaffCaseItem[];
  readonly errors: readonly StaffCaseError[];
  readonly overlay: CloseStaffIdentityCasesReport["overlay"];
}): CloseStaffIdentityCasesReport {
  const groups: Record<StaffCaseGroup, { total: number; held: number }> = {
    multi_candidate_staff_only: { total: 0, held: 0 },
    anchor_mismatch_staff_contact: { total: 0, held: 0 },
    multi_candidate_mixed: { total: 0, held: 0 },
    missing_anchor_staff_evidence: { total: 0, held: 0 }
  };
  const actions = emptyActionCounts();
  const rowEffects: Record<Exclude<HeldRowEffect, null>, number> = {
    creates_row_new: 0,
    creates_row_opened: 0,
    flips_to_new: 0,
    no_bucket_change: 0
  };
  let held = 0;
  let released = 0;
  let recent = 0;
  let createsContact = 0;

  for (const item of input.items) {
    groups[item.group].total += 1;
    actions[item.action] += 1;

    if (item.held) {
      groups[item.group].held += 1;

      if (item.group !== "missing_anchor_staff_evidence") {
        held += 1;
      }

      if (item.recent === true) {
        recent += 1;
      }
    }

    if (item.action === "release_and_close") {
      released += 1;

      if (item.rowEffect !== null) {
        rowEffects[item.rowEffect] += 1;
      }

      if (item.createsContact) {
        createsContact += 1;
      }
    }
  }

  const staffOnly = input.items.filter(
    (item) => item.group === "multi_candidate_staff_only"
  );
  const mismatch = input.items.filter(
    (item) => item.group === "anchor_mismatch_staff_contact"
  );

  return {
    mode: input.mode,
    generatedAt: input.generatedAt,
    recentDays: input.recentDays,
    openCasesScanned: input.openCasesScanned,
    groups,
    anchorMismatchStaffContact: {
      withStaffEvidence: mismatch.filter((item) => item.hasStaffEvidence)
        .length,
      withoutStaffEvidence: mismatch.filter((item) => !item.hasStaffEvidence)
        .length
    },
    multiCandidateStaffOnly: {
      fanOut: staffOnly.filter((item) => item.fanOut).length,
      primaryResolution: staffOnly.filter((item) => !item.fanOut).length
    },
    actions,
    casesClosed: actions.close + actions.release_and_close,
    heldMessages: {
      total: held,
      released,
      recent,
      rowEffects,
      createsContact,
      keptHeldOldWouldFlipNew: actions.leave_open_old_would_flip_new,
      keptHeldNeedsReview: actions.leave_open_replay_needs_review,
      keptHeldCannotReplay: actions.leave_open_cannot_replay
    },
    overlay: input.overlay,
    items: input.items,
    errors: input.errors
  };
}

export function summarizeReport(
  report: CloseStaffIdentityCasesReport
): Omit<CloseStaffIdentityCasesReport, "items"> {
  return {
    mode: report.mode,
    generatedAt: report.generatedAt,
    recentDays: report.recentDays,
    openCasesScanned: report.openCasesScanned,
    groups: report.groups,
    anchorMismatchStaffContact: report.anchorMismatchStaffContact,
    multiCandidateStaffOnly: report.multiCandidateStaffOnly,
    actions: report.actions,
    casesClosed: report.casesClosed,
    heldMessages: report.heldMessages,
    overlay: report.overlay,
    errors: report.errors
  };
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

async function writeStatus(
  path: string | null,
  status: Record<string, unknown>
): Promise<void> {
  if (path === null) {
    return;
  }

  await writeFile(
    path,
    `${JSON.stringify({ ...status, at: new Date().toISOString() }, null, 2)}\n`,
    "utf8"
  );
}

export async function runCloseStaffIdentityCasesCommand(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = console
): Promise<CloseStaffIdentityCasesReport> {
  const flags = parseCliFlags(argv);
  const apply = flags.apply === true;
  const reportFile =
    typeof flags["report-file"] === "string" ? flags["report-file"] : null;
  const statusFile =
    typeof flags["status-file"] === "string" ? flags["status-file"] : null;
  const recentDaysFlag = flags["recent-days"];
  const recentDays =
    typeof recentDaysFlag === "string"
      ? Number.parseInt(recentDaysFlag, 10)
      : DEFAULT_RECENT_DAYS;

  if (!Number.isFinite(recentDays) || recentDays < 0) {
    throw new Error("--recent-days must be a non-negative integer.");
  }

  if (apply && flags["confirm-b2-deployed"] !== true) {
    // PRD #807 risk "Order": case ids are deterministic. If the live worker
    // still runs pre-B2 code, re-capture of the same evidence reopens them.
    throw new Error(
      "--apply needs --confirm-b2-deployed: check that the worker and capture services run D-067 B2 (PR #810) first."
    );
  }

  const connection = createDatabaseConnection({
    connectionString: readConnectionString(env)
  });

  try {
    await writeStatus(statusFile, {
      state: "running",
      mode: apply ? "apply" : "dry-run"
    });
    const report = await closeStaffIdentityCases({
      db: connection.db,
      apply,
      recentDays,
      logger,
      onProgress: (progress) =>
        writeStatus(statusFile, {
          state: "running",
          mode: apply ? "apply" : "dry-run",
          ...progress
        })
    });

    if (reportFile !== null) {
      await writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    logger.log(JSON.stringify(summarizeReport(report), null, 2));
    await writeStatus(statusFile, {
      state: "done",
      mode: report.mode,
      casesClosed: report.casesClosed,
      errors: report.errors.length
    });

    return report;
  } catch (error) {
    await writeStatus(statusFile, {
      state: "failed",
      ...describeError(error)
    });
    throw error;
  } finally {
    await closeDatabaseConnection(connection);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void runCloseStaffIdentityCasesCommand().catch((error: unknown) => {
    const described = describeError(error);
    console.error(`${LOG_PREFIX}:fatal ${described.errorName} ${described.message}`);
    process.exitCode = 1;
  });
}

