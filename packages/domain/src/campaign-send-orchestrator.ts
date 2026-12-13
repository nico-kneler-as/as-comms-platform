import { randomUUID } from "node:crypto";
import {
  buildEnduranceListLinkUrl,
  type EnduranceListLinkConfig,
} from "./endurance-list-link.js";

import type {
  AuditEvidenceRecord,
  AudienceSnapshotRecord,
  CampaignRunRecord,
  NewAudienceSnapshot,
  OrgSettingsRecord,
  RunState,
} from "@as-comms/contracts";

import type {
  AudienceMember,
  MergeContext,
} from "./campaign-types.js";
import {
  toStandingListAudienceMembers,
  type StandingListAudienceMember,
} from "./standing-list-audience.js";
import {
  buildBroadcastUnsubscribeUrls,
  formatOrgAddress,
  normalizeAliasEmail,
  renderBroadcastEmail,
} from "./broadcast-email-render.js";
import {
  buildBroadcastWebVersionUrl,
  isBroadcastWebVersionEligible,
  renderBroadcastWebVersion,
} from "./broadcast-web-version-render.js";
import type { AudienceResolver } from "./audience-resolver.js";
import { composeAudience, type AudienceCompositionExclusion } from "./compose-audience.js";
import type { ExclusionFilter } from "./exclusion-filter.js";
import type { MergeRenderer } from "./merge-renderer.js";
import {
  applyResidenceStateCriteria,
  readEffectiveResidenceStates,
  type ResidenceStateSource,
} from "./residence-state-filter.js";
import type {
  ProjectAliasesRepository,
  SettingsProjectsRepository,
} from "./settings/repositories.js";

export interface CampaignSendOrchestrator {
  freeze(
    runId: string,
    at: Date,
  ): Promise<{ audienceSize: number; excludedCount: number; excludedByReason: Readonly<Record<string, number>> }>;
  freezeWithAudience(
    runId: string,
    members: readonly AudienceMember[],
    at: Date,
  ): Promise<{ audienceSize: number; excludedCount: number; excludedByReason: Readonly<Record<string, number>> }>;
  preview(
    runId: string,
    at: Date,
  ): Promise<{ total: number; excludedByReason: Readonly<Record<string, number>>; consentExcluded: number }>;
  processSendRequest(runId: string): Promise<void>;
  cancel(runId: string, reason: string): Promise<void>;
}

export interface CampaignSendPacingConfig {
  readonly thresholdRecipients: number;
  readonly batchesPerExecution: number;
  readonly intervalMs: number;
}

interface CampaignSendPacingDependencies {
  readonly config: CampaignSendPacingConfig;
  readonly scheduleContinuation: (runId: string, runAt: Date) => Promise<void>;
}

interface CampaignResendSchedulingDependencies {
  readonly scheduleResend: (childRunId: string, runAt: Date) => Promise<void>;
}

interface PostmarkBatchSendResult {
  readonly ErrorCode: number;
  readonly Message: string;
  readonly MessageID: string;
  readonly SubmittedAt: string;
  readonly To: string;
}

interface PostmarkClientLike {
  sendBatch(req: {
    readonly messages: readonly {
      readonly From: string;
      readonly To: string;
      readonly ReplyTo?: string;
      readonly Subject: string;
      readonly HtmlBody?: string;
      readonly TextBody?: string;
      readonly MessageStream?: string;
      readonly TrackOpens?: boolean;
      readonly TrackLinks?: "None" | "HtmlAndText" | "HtmlOnly" | "TextOnly";
      readonly Metadata?: Record<string, string>;
      readonly Headers?: readonly {
        readonly Name: string;
        readonly Value: string;
      }[];
    }[];
  }): Promise<{ readonly results: readonly PostmarkBatchSendResult[] }>;
}

interface CampaignSendRepositories {
  readonly campaignRuns: {
    findById(id: string): Promise<CampaignRunRecord | null>;
    findResendByParentRunId?(parentRunId: string): Promise<CampaignRunRecord | null>;
    transitionState(
      id: string,
      from: RunState,
      to: RunState,
      fields?: Partial<CampaignRunRecord>,
    ): Promise<CampaignRunRecord>;
    update(
      id: string,
      fields: Partial<CampaignRunRecord>,
    ): Promise<CampaignRunRecord>;
  };
  readonly audienceSnapshots: {
    bulkInsert(
      runId: string,
      members: readonly NewAudienceSnapshot[],
    ): Promise<void>;
    listForRun(runId: string): Promise<readonly AudienceSnapshotRecord[]>;
    update(
      id: string,
      fields: Partial<AudienceSnapshotRecord>,
    ): Promise<AudienceSnapshotRecord>;
  };
  readonly settingsProjects: Pick<SettingsProjectsRepository, "findById">;
  readonly settingsAliases: Pick<ProjectAliasesRepository, "findByAlias">;
  readonly orgSettings: {
    read(): Promise<OrgSettingsRecord>;
  };
  /**
   * Cross-org senders: their display name becomes the From name, their
   * signature closes plain emails, and a minimal footer drops everything but
   * the "Unsubscribe" link.
   */
  readonly orgSenders?: {
    findByEmail(email: string): Promise<{
      readonly displayName: string;
      readonly signature: string;
      readonly minimalFooter: boolean;
    } | null>;
  };
  readonly audienceLists?: {
    findById(id: string): Promise<{ readonly name: string } | null>;
  };
  readonly broadcastWebVersions: {
    ensure(
      runId: string,
    ): Promise<{ readonly publicToken: string; readonly renderedHtml: string | null }>;
    storeRendered(
      runId: string,
      input: { readonly html: string; readonly title: string },
    ): Promise<void>;
  };
  readonly auditEvidence?: {
    append(record: AuditEvidenceRecord): Promise<AuditEvidenceRecord>;
  };
}

type SubjectVariant = NonNullable<AudienceSnapshotRecord["subjectVariant"]>;

function normalizeReason(reason: string): string | null {
  const trimmed = reason.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function toMergeContext(
  member: AudienceMember,
  viewInBrowserUrl: string | null = null,
  listLinkConfig: EnduranceListLinkConfig | null = null,
): MergeContext {
  return {
    firstName: member.frozenFirstName,
    projectName: member.frozenProjectName,
    aliasEmail: member.frozenAliasEmail,
    viewInBrowserUrl,
    summerListUrl: buildEnduranceListLinkUrl({
      list: "wbp-summer",
      email: member.frozenEmail,
      config: listLinkConfig,
    }),
  };
}

function toAudienceMember(snapshot: AudienceSnapshotRecord): AudienceMember {
  return {
    contactId: snapshot.contactId,
    newsletterSubscriberId: snapshot.newsletterSubscriberId,
    frozenEmail: snapshot.frozenEmail,
    frozenFirstName: snapshot.frozenFirstName,
    frozenProjectName: snapshot.frozenProjectName,
    frozenProjectId: snapshot.frozenProjectId,
    frozenAliasEmail: snapshot.frozenAliasEmail,
  };
}

async function resolveSenderFields(
  repositories: CampaignSendRepositories,
  run: CampaignRunRecord,
): Promise<Pick<CampaignRunRecord, "fromEmail" | "fromName" | "replyToEmail">> {
  if (run.projectId === null) {
    // A name typed on the run (Donors) wins; else the org sender's name.
    const typedName = run.fromName?.trim() ?? "";
    const orgSenderName =
      typedName.length > 0 || run.fromEmail === null
        ? null
        : ((await repositories.orgSenders?.findByEmail(run.fromEmail))
            ?.displayName ?? null);
    const senderName =
      typedName.length > 0
        ? typedName
        : (orgSenderName ?? "Adventure Scientists");
    return {
      fromEmail: run.fromEmail,
      fromName: senderName,
      replyToEmail: run.replyToEmail ?? run.fromEmail,
    };
  }

  const project = await repositories.settingsProjects.findById(run.projectId);
  const primary =
    project?.emails.find((email) => email.isPrimary) ?? project?.emails[0];
  const primaryAddress = primary?.address.trim().toLowerCase() ?? null;

  return {
    fromEmail: primaryAddress ?? run.fromEmail,
    fromName: run.fromName ?? "Adventure Scientists",
    replyToEmail: primaryAddress ?? run.replyToEmail,
  };
}

function buildFreezeSnapshot(
  member: AudienceMember,
  subjectVariant: SubjectVariant | null,
): NewAudienceSnapshot {
  return {
    id: randomUUID(),
    contactId: member.contactId,
    newsletterSubscriberId: member.newsletterSubscriberId,
    frozenEmail: member.frozenEmail,
    frozenFirstName: member.frozenFirstName,
    frozenProjectName: member.frozenProjectName,
    frozenProjectId: member.frozenProjectId,
    frozenAliasEmail: member.frozenAliasEmail,
    unsubscribeToken: randomUUID(),
    subjectVariant,
    deliveryStatus: "pending",
    providerMessageId: null,
    sentAt: null,
    deliveredAt: null,
    bouncedAt: null,
    openedAt: null,
    clickedAt: null,
    complainedAt: null,
    unsubscribedAt: null,
    lastEventAt: null,
  };
}

function buildDeterministicShuffle(length: number): readonly number[] {
  const indices = Array.from({ length }, (_, index) => index);
  let seed = (length * 0x9e3779b1) >>> 0;

  for (let index = indices.length - 1; index > 0; index -= 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const swapIndex = seed % (index + 1);
    const current = indices[index];
    indices[index] = indices[swapIndex] ?? index;
    indices[swapIndex] = current ?? swapIndex;
  }

  return indices;
}

function buildFreezeSnapshots(
  members: readonly AudienceMember[],
  abTestEnabled: boolean,
): readonly NewAudienceSnapshot[] {
  if (!abTestEnabled) {
    return members.map((member) => buildFreezeSnapshot(member, null));
  }

  const subjectVariants: (SubjectVariant | null)[] = Array.from(
    { length: members.length },
    () => null,
  );
  const shuffledIndices = buildDeterministicShuffle(members.length);
  const variantACount = Math.ceil(members.length / 2);

  for (let orderIndex = 0; orderIndex < shuffledIndices.length; orderIndex += 1) {
    const memberIndex = shuffledIndices[orderIndex];
    if (memberIndex === undefined) {
      continue;
    }

    subjectVariants[memberIndex] = orderIndex < variantACount ? "a" : "b";
  }

  return members.map((member, index) =>
    buildFreezeSnapshot(member, subjectVariants[index] ?? null),
  );
}

function filterAudienceMembersBySelectedContacts(
  rows: readonly AudienceMember[],
  run: CampaignRunRecord,
): readonly AudienceMember[] {
  if ((run.audienceCriteria.contactIds?.length ?? 0) === 0) {
    // "specific" with nobody picked means nobody, never the whole project.
    return run.audienceCriteria.initialFilter === "specific" ? [] : rows;
  }

  const selectedContactIds = new Set(run.audienceCriteria.contactIds ?? []);
  return rows.filter(
    (row) => row.contactId !== null && selectedContactIds.has(row.contactId),
  );
}

function readAudienceRecipientKey(input: {
  readonly contactId: string | null;
  readonly newsletterSubscriberId: string | null;
  readonly frozenEmail: string;
}): string {
  return input.contactId ?? input.newsletterSubscriberId ?? input.frozenEmail;
}

/**
 * The Postmark client throws an error with `outcome: "unknown"` when a send
 * got no readable answer (timeout, network error, 5xx). Checked by shape so
 * the domain package does not depend on the integrations package.
 */
function isSendOutcomeUnknown(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "outcome" in error &&
    error.outcome === "unknown"
  );
}

export class CampaignBatchOutcomeUnknownError extends Error {
  readonly outcome = "unknown" as const;

  constructor(runId: string, batchSize: number, cause: string) {
    super(
      `Campaign run ${runId}: Postmark gave no readable answer for a batch of ${String(batchSize)}; those recipients were marked failed and will not be resent. ${cause}`,
    );
    this.name = "CampaignBatchOutcomeUnknownError";
  }
}

async function appendCampaignAudit(
  repositories: CampaignSendRepositories,
  input: {
    readonly runId: string;
    readonly action: string;
    readonly occurredAt: string;
    readonly detail: string;
    readonly metadataJson?: Record<string, unknown>;
  },
): Promise<void> {
  if (repositories.auditEvidence === undefined) {
    return;
  }

  await repositories.auditEvidence.append({
    id: randomUUID(),
    actorType: "system",
    actorId: "campaign-send",
    action: input.action,
    entityType: "campaign_run",
    entityId: input.runId,
    occurredAt: input.occurredAt,
    result: "recorded",
    policyCode: `stage5a.${input.action}`,
    metadataJson: {
      detail: input.detail,
      ...(input.metadataJson ?? {}),
    },
  });
}

async function readFrozenResult(
  repositories: CampaignSendRepositories,
  runId: string,
  audienceSize: number | null,
): Promise<{ audienceSize: number; excludedCount: number; excludedByReason: Readonly<Record<string, number>> }> {
  const snapshots = await repositories.audienceSnapshots.listForRun(runId);
  return {
    audienceSize: audienceSize ?? snapshots.length,
    excludedCount: 0,
    excludedByReason: {},
  };
}

/**
 * A run narrowed to Salesforce lists, or carrying exclusions, must never be
 * frozen without the sets that narrow it: falling back to "no sets" would send
 * to the whole newsletter list. Same for the newsletter base itself.
 */
function assertAudienceDependencies(
  run: CampaignRunRecord,
  deps: {
    readonly hasLoadAudienceSets: boolean;
    readonly hasResolveNewsletterAudience: boolean;
    readonly hasResolveAudienceList: boolean;
    readonly hasResidenceStates: boolean;
  },
): void {
  const criteria = run.audienceCriteria;
  if (readEffectiveResidenceStates(criteria).length > 0 && !deps.hasResidenceStates) {
    throw new Error(
      `Campaign run ${run.id} is filtered by state but no state lookup is configured.`,
    );
  }
  if (criteria.initialFilter === "salesforce_lists") {
    if ((criteria.salesforceListIds ?? []).length === 0) {
      throw new Error(
        `Campaign run ${run.id} targets Salesforce campaigns but none are selected.`,
      );
    }
  }
  if (
    criteria.initialFilter === "audience_list" &&
    !deps.hasResolveAudienceList
  ) {
    throw new Error(
      `Campaign run ${run.id} needs an audience list resolver but none is configured.`,
    );
  }
  const exclusions = criteria.exclusions;
  const hasExclusions =
    exclusions !== undefined &&
    (exclusions.salesforceListIds.length > 0 ||
      exclusions.useUploadedExclusions ||
      exclusions.previousRuns.length > 0);
  if (
    (criteria.initialFilter === "salesforce_lists" || hasExclusions) &&
    !deps.hasLoadAudienceSets
  ) {
    throw new Error(
      `Campaign run ${run.id} needs audience sets but no loader is configured.`,
    );
  }
  if (
    run.kind === "newsletter" &&
    (criteria.initialFilter === "all_available" ||
      criteria.initialFilter === "salesforce_lists") &&
    !deps.hasResolveNewsletterAudience
  ) {
    throw new Error(
      `Campaign run ${run.id} needs the newsletter audience but no resolver is configured.`,
    );
  }
}

function readPacingDependencies(input: {
  readonly pacing?: CampaignSendPacingConfig;
  readonly scheduleContinuation?: (runId: string, runAt: Date) => Promise<void>;
}): CampaignSendPacingDependencies | undefined {
  if (input.pacing === undefined) {
    return undefined;
  }
  if (input.scheduleContinuation === undefined) {
    throw new Error(
      "createCampaignSendOrchestrator requires scheduleContinuation when pacing is configured.",
    );
  }

  return {
    config: input.pacing,
    scheduleContinuation: input.scheduleContinuation,
  };
}

function readResendSchedulingDependencies(input: {
  readonly scheduleResend?: (childRunId: string, runAt: Date) => Promise<void>;
}): CampaignResendSchedulingDependencies | undefined {
  return input.scheduleResend === undefined
    ? undefined
    : { scheduleResend: input.scheduleResend };
}

export function createCampaignSendOrchestrator(deps: {
  repositories: CampaignSendRepositories;
  audienceResolver: AudienceResolver;
  resolveUploadedAudience?: (
    run: CampaignRunRecord,
    at: Date,
  ) => Promise<readonly AudienceMember[]>;
  resolveAudienceList?: (
    run: CampaignRunRecord,
    at: Date,
  ) => Promise<readonly AudienceMember[]>;
  resolveNewsletterAudience?: () => Promise<readonly AudienceMember[]>;
  /** Returns a base only for standing lists; campaign lists return null. */
  resolveStandingListAudience?: (
    listIds: readonly string[],
  ) => Promise<readonly StandingListAudienceMember[] | null>;
  loadAudienceSets?: (
    run: CampaignRunRecord,
    at: Date,
  ) => Promise<{
    readonly includeEmails: ReadonlySet<string> | null;
    readonly exclusions: readonly AudienceCompositionExclusion[];
  }>;
  /** State snapshot for runs filtered by state (criteria.states). */
  residenceStates?: ResidenceStateSource;
  exclusionFilter: ExclusionFilter;
  mergeRenderer: MergeRenderer;
  /** Signs {{summerListLink}} per recipient (Endurance D-074); null or unset renders it empty. */
  listLinkConfig?: EnduranceListLinkConfig | null;
  postmarkClient: PostmarkClientLike;
  appUrl: string;
  broadcastMessageStream?: string;
  listMessageStream?: string;
  newsletterSubscribeUrl?: string | undefined;
  batchSize?: number;
  pacing?: CampaignSendPacingConfig;
  scheduleContinuation?: (runId: string, runAt: Date) => Promise<void>;
  scheduleResend?: (childRunId: string, runAt: Date) => Promise<void>;
  logger?: Pick<Console, "error" | "info" | "warn">;
  now?: () => Date;
}): CampaignSendOrchestrator {
  const batchSize = deps.batchSize ?? 500;
  const logger = deps.logger ?? console;
  const now = deps.now ?? (() => new Date());
  const appUrl = deps.appUrl.trim();
  const trimmedBroadcastMessageStream = deps.broadcastMessageStream?.trim();
  const broadcastMessageStream =
    trimmedBroadcastMessageStream === undefined ||
    trimmedBroadcastMessageStream.length === 0
      ? "broadcast"
      : trimmedBroadcastMessageStream;
  const trimmedListMessageStream = deps.listMessageStream?.trim();
  const listMessageStream =
    trimmedListMessageStream === undefined ||
    trimmedListMessageStream.length === 0
      ? "lists"
      : trimmedListMessageStream;
  const trimmedNewsletterSubscribeUrl = deps.newsletterSubscribeUrl?.trim();
  const newsletterSubscribeUrl =
    trimmedNewsletterSubscribeUrl === undefined ||
    trimmedNewsletterSubscribeUrl.length === 0
      ? "https://www.adventurescientists.org"
      : trimmedNewsletterSubscribeUrl;
  if (appUrl.length === 0) {
    throw new Error(
      "createCampaignSendOrchestrator requires a non-empty appUrl for unsubscribe links.",
    );
  }
  const pacingDependencies = readPacingDependencies(deps);
  const resendScheduling = readResendSchedulingDependencies(deps);

  /**
   * The audience before composition and consent. It must match what the
   * wizard counted (resolveStoredCampaignAudience in the web app): the same
   * selection rule and the same state filter.
   */
  async function resolveBaseAudience(
    run: CampaignRunRecord,
    at: Date,
  ): Promise<readonly AudienceMember[]> {
    assertAudienceDependencies(run, {
      hasLoadAudienceSets: deps.loadAudienceSets !== undefined,
      hasResolveNewsletterAudience: deps.resolveNewsletterAudience !== undefined,
      hasResolveAudienceList: deps.resolveAudienceList !== undefined,
      hasResidenceStates: deps.residenceStates !== undefined,
    });
    const criteria = run.audienceCriteria;
    if (criteria.initialFilter === "csv_upload") {
      return await deps.resolveUploadedAudience?.(run, at) ?? [];
    }
    if (criteria.initialFilter === "audience_list") {
      return await deps.resolveAudienceList?.(run, at) ?? [];
    }
    const standingListMembers =
      criteria.initialFilter === "salesforce_lists"
        ? (await deps.resolveStandingListAudience?.(
            criteria.salesforceListIds ?? [],
          )) ?? null
        : null;
    const members =
      standingListMembers === null
        ? run.kind === "newsletter" &&
            (criteria.initialFilter === "all_available" ||
              criteria.initialFilter === "salesforce_lists")
          ? await deps.resolveNewsletterAudience?.() ?? []
          : filterAudienceMembersBySelectedContacts(
              await deps.audienceResolver.resolveAudience(criteria, at),
              run,
            )
        : toStandingListAudienceMembers(standingListMembers);
    return (
      await applyResidenceStateCriteria({
        members,
        criteria,
        source: deps.residenceStates,
      })
    ).members;
  }

  return {
    async freeze(runId, at) {
      const run = await deps.repositories.campaignRuns.findById(runId);
      if (run === null) {
        throw new Error(`Campaign run ${runId} was not found.`);
      }
      // A resend copies the parent's audience criteria; freezing it here would
      // reach the whole original audience. Only the resend job freezes it,
      // with the non-openers it selected (freezeWithAudience).
      if (run.resendOfRunId != null) {
        throw new Error(
          `Campaign run ${runId} is an automatic resend and is frozen only by the resend job.`,
        );
      }

      if (run.state === "sending") {
        return readFrozenResult(deps.repositories, runId, run.audienceSize);
      }
      if (run.state === "scheduled") {
        const snapshots = await deps.repositories.audienceSnapshots.listForRun(runId);
        if (snapshots.length > 0) {
          return {
            audienceSize: run.audienceSize ?? snapshots.length,
            excludedCount: 0,
            excludedByReason: {},
          };
        }
      }
      if (run.state !== "draft" && run.state !== "scheduled") {
        throw new Error(`Campaign run ${runId} cannot be frozen from ${run.state}.`);
      }

      const members = await resolveBaseAudience(run, at);
      const sets = await deps.loadAudienceSets?.(run, at) ?? {
        includeEmails: null,
        exclusions: [],
      };
      const composed = composeAudience({
        base: members,
        includeEmails: sets.includeEmails,
        exclusions: sets.exclusions,
      });
      const exclusions = await deps.exclusionFilter.applyExclusions(
        composed.members,
        runId,
        at,
      );
      const freezeSnapshots = buildFreezeSnapshots(
        exclusions.eligible,
        run.abTestEnabled,
      );

      await deps.repositories.audienceSnapshots.bulkInsert(
        runId,
        freezeSnapshots,
      );

      const senderFields = await resolveSenderFields(deps.repositories, run);

      if (run.state === "draft") {
        await deps.repositories.campaignRuns.transitionState(runId, "draft", "scheduled", {
          audienceSize: exclusions.eligible.length,
          scheduledAt: run.scheduledAt ?? at.toISOString(),
          ...senderFields,
        });
      } else {
        await deps.repositories.campaignRuns.update(runId, {
          audienceSize: exclusions.eligible.length,
          ...senderFields,
        });
      }

      await appendCampaignAudit(deps.repositories, {
        runId,
        action: "campaign_run.audience_frozen",
        occurredAt: at.toISOString(),
        detail: "Audience resolved, composed, and checked against consent.",
        metadataJson: {
          excludedByReason: composed.excludedByReason,
          consentExcluded: exclusions.excluded.length,
        },
      });

      return {
        audienceSize: exclusions.eligible.length,
        excludedCount: Object.values(composed.excludedByReason).reduce((total, count) => total + count, 0) + exclusions.excluded.length,
        excludedByReason: composed.excludedByReason,
      };
    },

    async freezeWithAudience(runId, members, at) {
      const run = await deps.repositories.campaignRuns.findById(runId);
      if (run === null) {
        throw new Error(`Campaign run ${runId} was not found.`);
      }
      if (run.state !== "draft" && run.state !== "scheduled") {
        throw new Error(`Campaign run ${runId} cannot be frozen from ${run.state}.`);
      }

      const exclusions = await deps.exclusionFilter.applyExclusions(members, runId, at);
      await deps.repositories.audienceSnapshots.bulkInsert(
        runId,
        buildFreezeSnapshots(exclusions.eligible, false),
      );
      const senderFields = await resolveSenderFields(deps.repositories, run);
      if (run.state === "draft") {
        await deps.repositories.campaignRuns.transitionState(runId, "draft", "scheduled", {
          audienceSize: exclusions.eligible.length,
          scheduledAt: run.scheduledAt ?? at.toISOString(),
          ...senderFields,
        });
      } else {
        await deps.repositories.campaignRuns.update(runId, {
          audienceSize: exclusions.eligible.length,
          ...senderFields,
        });
      }
      await appendCampaignAudit(deps.repositories, {
        runId,
        action: "campaign_run.audience_frozen",
        occurredAt: at.toISOString(),
        detail: "Resend audience checked against current consent.",
        metadataJson: { consentExcluded: exclusions.excluded.length },
      });
      return {
        audienceSize: exclusions.eligible.length,
        excludedCount: exclusions.excluded.length,
        excludedByReason: {},
      };
    },

    async preview(runId, at) {
      const run = await deps.repositories.campaignRuns.findById(runId);
      if (run === null) throw new Error(`Campaign run ${runId} was not found.`);
      const base = await resolveBaseAudience(run, at);
      const sets = await deps.loadAudienceSets?.(run, at) ?? { includeEmails: null, exclusions: [] };
      const composed = composeAudience({ base, includeEmails: sets.includeEmails, exclusions: sets.exclusions });
      const consent = await deps.exclusionFilter.applyExclusions(composed.members, runId, at);
      return { total: consent.eligible.length, excludedByReason: composed.excludedByReason, consentExcluded: consent.excluded.length };
    },

    async processSendRequest(runId) {
      let run = await deps.repositories.campaignRuns.findById(runId);
      if (run === null) {
        throw new Error(`Campaign run ${runId} was not found.`);
      }
      if (run.state === "cancelled" || run.state === "complete") {
        return;
      }

      const startedAt = now();
      const existingSnapshots = await deps.repositories.audienceSnapshots.listForRun(runId);
      if (
        existingSnapshots.length === 0 &&
        (run.state === "draft" ||
          (run.state === "scheduled" && run.audienceSize === null))
      ) {
        await this.freeze(runId, startedAt);
        run = await deps.repositories.campaignRuns.findById(runId);
        if (run === null) {
          throw new Error(`Campaign run ${runId} disappeared after freeze.`);
        }
      }

      if (run.state === "scheduled") {
        run = await deps.repositories.campaignRuns.transitionState(
          runId,
          "scheduled",
          "sending",
          {
            startedAt: run.startedAt ?? startedAt.toISOString(),
          },
        );
        await appendCampaignAudit(deps.repositories, {
          runId,
          action: "campaign_run.send_started",
          occurredAt: run.startedAt ?? startedAt.toISOString(),
          detail: "Worker entered the sending state.",
        });
      }

      if (run.state === "draft") {
        throw new Error(`Campaign run ${runId} must be frozen before sending.`);
      }

      const orgSettings = await deps.repositories.orgSettings.read();
      const footerAddress = formatOrgAddress(orgSettings);
      const project =
        run.projectId === null
          ? null
          : await deps.repositories.settingsProjects.findById(run.projectId);
      const projectAlias = project?.projectAlias ?? null;
      // Only a cross-org sender (gtreinish@, info@, donate@) shows its own
      // name; a project alias keeps "Adventure Scientists – {alias}". The
      // freeze stored the name on the run (typed name first, then the
      // sender's display name).
      const orgSender =
        run.fromEmail === null
          ? null
          : ((await deps.repositories.orgSenders?.findByEmail(run.fromEmail)) ??
            null);
      const senderDisplayName = orgSender === null ? null : run.fromName;
      const minimalFooter = orgSender?.minimalFooter === true;
      const listName =
        run.audienceListId == null
          ? null
          : (await deps.repositories.audienceLists?.findById(
              run.audienceListId,
            ))?.name ?? null;
      if (run.audienceListId != null && listName === null) {
        throw new Error(
          `Campaign run ${run.id} references audience list ${run.audienceListId}, but the list was not found.`,
        );
      }

      const allSnapshots = await deps.repositories.audienceSnapshots.listForRun(runId);
      const snapshots = allSnapshots.filter(
        (snapshot) => snapshot.deliveryStatus === "pending",
      );
      const pacing = pacingDependencies;
      const isPaced =
        pacing !== undefined &&
        (run.audienceSize ?? allSnapshots.length) > pacing.config.thresholdRecipients;
      const executionRecipientLimit = isPaced
        ? Math.min(snapshots.length, batchSize * pacing.config.batchesPerExecution)
        : snapshots.length;
      const senderAliasEmail = normalizeAliasEmail(
        run.fromEmail ?? snapshots[0]?.frozenAliasEmail ?? null,
      );
      const aliasSignature =
        senderAliasEmail === null
          ? null
          : (
              await deps.repositories.settingsAliases.findByAlias(
                senderAliasEmail,
              )
            )?.signature ?? null;
      const orgSenderSignature = orgSender?.signature.trim() ?? "";
      const signature =
        aliasSignature ??
        (orgSenderSignature.length > 0 ? orgSenderSignature : null);
      // Plain typed emails get no public page and no browser link at all, and
      // neither does a sender with a minimal footer.
      let pageUrl: string | null = null;
      if (isBroadcastWebVersionEligible(run) && !minimalFooter) {
        const webVersion = await deps.repositories.broadcastWebVersions.ensure(
          runId,
        );
        pageUrl = buildBroadcastWebVersionUrl({
          appUrl,
          token: webVersion.publicToken,
        });

        if (webVersion.renderedHtml === null) {
          const renderedWebVersion = renderBroadcastWebVersion({
            launchType: run.launchType,
            kind: run.kind,
            subject: run.subjectTemplate ?? "",
            bodyHtmlTemplate: run.bodyHtmlTemplate ?? "",
            projectName: project?.projectName ?? null,
            projectAlias,
            senderEmail: run.fromEmail ?? snapshots[0]?.frozenAliasEmail ?? "",
            signature,
            footerAddress,
            pageUrl,
            subscribeUrl: newsletterSubscribeUrl,
          });
          await deps.repositories.broadcastWebVersions.storeRendered(runId, {
            html: renderedWebVersion.html,
            title: renderedWebVersion.title,
          });
        }
      }

      for (let index = 0; index < executionRecipientLimit; index += batchSize) {
        const stateCheck = await deps.repositories.campaignRuns.findById(runId);
        if (stateCheck?.state === "cancelled") {
          return;
        }

        const batch = snapshots.slice(index, index + batchSize);
        const messages: {
          readonly snapshot: AudienceSnapshotRecord;
          readonly payload: {
            readonly From: string;
            readonly To: string;
            readonly ReplyTo?: string;
            readonly Subject: string;
            readonly HtmlBody: string;
            readonly TextBody: string;
            readonly MessageStream: string;
            readonly TrackOpens: boolean;
            readonly TrackLinks: "None" | "HtmlAndText" | "HtmlOnly" | "TextOnly";
            readonly Metadata: Record<string, string>;
            readonly Headers: readonly {
              readonly Name: string;
              readonly Value: string;
            }[];
          };
        }[] = [];

        for (const snapshot of batch) {
          const member = toAudienceMember(snapshot);
          const finalCheck = await deps.exclusionFilter.applyExclusions(
            [member],
            runId,
            now(),
          );

          if (finalCheck.excluded.length > 0) {
            await deps.repositories.audienceSnapshots.update(snapshot.id, {
              deliveryStatus: "suppressed_at_send",
            });
            continue;
          }

          const sender = run.fromEmail ?? snapshot.frozenAliasEmail;
          if (sender === null) {
            await deps.repositories.audienceSnapshots.update(snapshot.id, {
              deliveryStatus: "failed",
            });
            logger.error(
              `Campaign run ${runId} snapshot ${snapshot.id} has no sender alias.`,
            );
            continue;
          }

          const unsubscribeUrls = buildBroadcastUnsubscribeUrls({
            appUrl,
            unsubscribeToken: snapshot.unsubscribeToken,
          });
          const composed = renderBroadcastEmail({
            launchType: run.launchType,
            kind: run.kind,
            projectName: snapshot.frozenProjectName,
            projectAlias,
            footerAddress,
            preheader: run.preheader,
            bodyHtmlTemplate: run.bodyHtmlTemplate ?? "",
            bodyTextTemplate: run.bodyTextTemplate ?? "",
            signature,
            scopedUnsubscribeHref: unsubscribeUrls.scopedHref,
            allUnsubscribeHref: unsubscribeUrls.allHref,
            senderEmail: sender,
            senderDisplayName,
            minimalFooter,
            ...(listName === null ? {} : { listName }),
            ...(pageUrl === null ? {} : { webVersionHref: pageUrl }),
          });

          const rendered = deps.mergeRenderer.render(
            {
              subject:
                snapshot.subjectVariant === "b"
                  ? run.subjectTemplateB ?? run.subjectTemplate ?? ""
                  : run.subjectTemplate ?? "",
              bodyHtml: composed.bodyHtml,
              bodyText: composed.bodyText,
            },
            toMergeContext(member, pageUrl, deps.listLinkConfig ?? null),
          );

          messages.push({
            snapshot,
            payload: {
              From: composed.fromHeader,
              To: snapshot.frozenEmail,
              ...(run.replyToEmail === null ? {} : { ReplyTo: run.replyToEmail }),
              Subject: rendered.subject,
              HtmlBody: rendered.html,
              TextBody: rendered.text,
              MessageStream:
                run.audienceListId == null
                  ? broadcastMessageStream
                  : listMessageStream,
              // Request open + link tracking so Postmark emits Open/Click
              // webhook events; without these the broadcast detail metrics
              // (and the link click map) can never populate.
              TrackOpens: true,
              TrackLinks: "HtmlAndText",
              Metadata: {
                campaignRunId: runId,
                audienceSnapshotId: snapshot.id,
                ...(snapshot.contactId === null
                  ? {}
                  : { contactId: snapshot.contactId }),
                ...(snapshot.newsletterSubscriberId === null
                  ? {}
                  : {
                      // Postmark rejects the message (ErrorCode 300) when a
                      // metadata field name is over 20 characters.
                      newsletterSubId: snapshot.newsletterSubscriberId,
                    }),
              },
              Headers: [
                {
                  Name: "List-Unsubscribe",
                  Value: composed.listUnsubscribeHeaderValue,
                },
                {
                  Name: "List-Unsubscribe-Post",
                  Value: "List-Unsubscribe=One-Click",
                },
              ],
            },
          });
        }

        if (messages.length === 0) {
          continue;
        }

        let response: { readonly results: readonly PostmarkBatchSendResult[] };
        try {
          response = await deps.postmarkClient.sendBatch({
            messages: messages.map((message) => message.payload),
          });
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          logger.error(
            `Campaign batch send failed for run ${runId}: ${errorMessage}`,
          );
          if (isSendOutcomeUnknown(error)) {
            // Postmark may have accepted this batch. Close these recipients
            // out so a job retry (or the next paced chunk) cannot send them
            // the same email again, then throw so the job retries the
            // recipients that were never submitted.
            for (const message of messages) {
              await deps.repositories.audienceSnapshots.update(
                message.snapshot.id,
                { deliveryStatus: "failed" },
              );
            }
            await appendCampaignAudit(deps.repositories, {
              runId,
              action: "campaign_run.batch_outcome_unknown",
              occurredAt: now().toISOString(),
              detail: `Postmark gave no readable answer for ${String(messages.length)} recipients. They may have received the email, so they were marked failed and will not be resent.`,
              metadataJson: {
                batchSize: messages.length,
                audienceSnapshotIds: messages.map(
                  (message) => message.snapshot.id,
                ),
              },
            });
            throw new CampaignBatchOutcomeUnknownError(
              runId,
              messages.length,
              errorMessage,
            );
          }
          throw error;
        }

        for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
          const message = messages[messageIndex];
          if (message === undefined) {
            continue;
          }
          const result = response.results[messageIndex];
          if (result === undefined) {
            // The answer did not cover this recipient, so whether it went out
            // is unknown. Leaving it pending would send it again later.
            await deps.repositories.audienceSnapshots.update(message.snapshot.id, {
              deliveryStatus: "failed",
            });
            logger.error(
              `Campaign run ${runId} recipient ${readAudienceRecipientKey(message.snapshot)} had no Postmark result; marked failed and not resent.`,
            );
            continue;
          }

          if (result.ErrorCode === 0) {
            await deps.repositories.audienceSnapshots.update(message.snapshot.id, {
              providerMessageId: result.MessageID,
              deliveryStatus: "sent",
              sentAt: result.SubmittedAt,
              lastEventAt: result.SubmittedAt,
            });
            continue;
          }

          await deps.repositories.audienceSnapshots.update(message.snapshot.id, {
            providerMessageId: result.MessageID,
            deliveryStatus: "failed",
          });
          logger.warn(
            `Campaign run ${runId} recipient ${readAudienceRecipientKey(message.snapshot)} failed with Postmark error ${String(result.ErrorCode)}: ${result.Message}`,
          );
        }
        await appendCampaignAudit(deps.repositories, {
          runId,
          action: "campaign_run.batch_sent",
          occurredAt: now().toISOString(),
          detail: `${String(messages.length)} recipients submitted to Postmark.`,
          metadataJson: {
            batchSize: messages.length,
          },
        });
      }

      const latestRun = await deps.repositories.campaignRuns.findById(runId);
      if (latestRun?.state === "cancelled") {
        return;
      }

      const remaining = (await deps.repositories.audienceSnapshots.listForRun(runId)).filter(
        (snapshot) => snapshot.deliveryStatus === "pending",
      );
      if (remaining.length > 0) {
        if (isPaced) {
          const nextRunAt = new Date(
            now().getTime() + pacing.config.intervalMs,
          );
          await pacing.scheduleContinuation(runId, nextRunAt);
          await appendCampaignAudit(deps.repositories, {
            runId,
            action: "campaign_run.chunk_scheduled",
            occurredAt: now().toISOString(),
            detail: "Scheduled the next paced send chunk.",
            metadataJson: {
              remainingCount: remaining.length,
              nextRunAt: nextRunAt.toISOString(),
            },
          });
        }
        return;
      }

      const completedRun = await deps.repositories.campaignRuns.transitionState(
        runId,
        "sending",
        "complete",
        {
          completedAt: now().toISOString(),
        },
      );
      await appendCampaignAudit(deps.repositories, {
        runId,
        action: "campaign_run.completed",
        occurredAt: now().toISOString(),
        detail: "All queued recipients reached a terminal state.",
      });
      const child = await deps.repositories.campaignRuns.findResendByParentRunId?.(runId);
      if (
        resendScheduling !== undefined &&
        child?.state === "draft" &&
        child.resendDelayDays != null &&
        completedRun.completedAt !== null
      ) {
        const runAt = new Date(
          new Date(completedRun.completedAt).getTime() + child.resendDelayDays * 86_400_000,
        );
        await resendScheduling.scheduleResend(child.id, runAt);
        await appendCampaignAudit(deps.repositories, {
          runId: child.id,
          action: "campaign_run.resend_scheduled",
          occurredAt: now().toISOString(),
          detail: "Resend to non-openers scheduled after parent completion.",
          metadataJson: { parentRunId: runId, scheduledFor: runAt.toISOString() },
        });
      }
    },

    async cancel(runId, reason) {
      const run = await deps.repositories.campaignRuns.findById(runId);
      if (run === null) {
        throw new Error(`Campaign run ${runId} was not found.`);
      }
      if (run.state === "cancelled") {
        return;
      }
      if (run.state === "complete" || run.state === "finalized") {
        throw new Error(`Campaign run ${runId} can no longer be cancelled.`);
      }

      await deps.repositories.campaignRuns.transitionState(
        runId,
        run.state,
        "cancelled",
        {
          cancelledAt: now().toISOString(),
          cancelledReason: normalizeReason(reason),
        },
      );

      const child = await deps.repositories.campaignRuns.findResendByParentRunId?.(runId);
      if (child?.state === "draft") {
        await deps.repositories.campaignRuns.transitionState(
          child.id,
          "draft",
          "cancelled",
          {
            cancelledAt: now().toISOString(),
            cancelledReason: "Parent broadcast was cancelled.",
          },
        );
      }
    },
  };
}
