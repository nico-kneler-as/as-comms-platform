import { toInboxSnippetText } from "./inbox-snippet-text.js";
import {
  canonicalEventTypeValues,
  canonicalEventSchema,
  canonicalEventAudienceSchema,
  contactIdentitySchema,
  contactMembershipSchema,
  contactSchema,
  expeditionDimensionSchema,
  gmailMessageDetailSchema,
  identityAmbiguityInputSchema,
  identityResolutionReasonCodeValues,
  inboxProjectionApplyInputSchema,
  inboxReviewOverlayRefreshInputSchema,
  normalizedCanonicalEventIntakeSchema,
  normalizedContactGraphUpsertInputSchema,
  normalizedSourceEvidenceIntakeSchema,
  projectDimensionSchema,
  resolveCanonicalChannel,
  routingAmbiguityInputSchema,
  routingReviewReasonCodeValues,
  mailchimpCampaignActivityDetailSchema,
  manualNoteDetailSchema,
  salesforceCommunicationDetailSchema,
  salesforceEventContextSchema,
  simpleTextingMessageDetailSchema,
  syncStateUpdateInputSchema,
  timelineProjectionApplyInputSchema,
  type AuditEvidenceRecord,
  type CanonicalEventRecord,
  type CanonicalEventAudienceRecord,
  type ContactIdentityKind,
  type ContactIdentityRecord,
  type ContactMembershipRecord,
  type ContactRecord,
  type ExpeditionDimensionRecord,
  type GmailMessageDetailRecord,
  type IdentityAmbiguityInput,
  type IdentityResolutionCase,
  type InboxProjectionApplyInput,
  type InboxProjectionRow,
  type InboxReviewOverlayRefreshInput,
  type NormalizedCanonicalEventIntake,
  type NormalizedContactGraphUpsertInput,
  type NormalizedIdentityEvidence,
  type ProjectDimensionRecord,
  type NormalizedSourceEvidenceIntake,
  type Provider,
  type ProvenanceWinnerReason,
  type QuarantineReasonCode,
  type RoutingAmbiguityInput,
  type RoutingReviewCase,
  type SalesforceCommunicationDetailRecord,
  type SimpleTextingMessageDetailRecord,
  type SourceEvidenceRecord,
  type SupportingSourceReference,
  type SyncStateRecord,
  type SyncStateUpdateInput,
  type TimelineProjectionApplyInput,
  type TimelineProjectionRow,
} from "@as-comms/contracts";

import {
  resolveCanonicalEventAudience,
  type CanonicalEventParticipantRole,
} from "./canonical-event-audience.js";
import { qualifiesForInboxProjection } from "./inbox-driving.js";
import {
  buildIncomingContentFingerprintSource,
  buildIncomingOutboundEmailFingerprintSource,
  buildOutboundEmailDuplicateFingerprint,
  computeContentFingerprint,
  computeSalesforceSnippetClusterFingerprint,
  isWithinContentFingerprintWindow,
  buildPersistedOutboundEmailFingerprintSource,
  isWithinOutboundEmailFingerprintWindow,
  resolveOutboundEmailMergedWinnerDecision,
  salesforceSnippetClusterWindowMs,
  selectOutboundEmailDuplicateWinner,
  selectSalesforceSelfDuplicateWinner,
} from "./outbound-email-dedup.js";
import type { Stage1PersistenceService } from "./persistence.js";
import {
  classifyEmailAddress,
  isAdventureScientistsDomainEmail,
  isAsTeamAddressRole,
} from "./staff-address.js";

type ContactLookupMap = ReadonlyMap<string, ContactRecord>;

/**
 * D-067: what identity resolution needs to tell staff addresses apart from
 * project addresses (aliases, monitored mailbox). Project addresses are
 * loaded lazily: most messages carry no AS-domain address at all.
 */
interface StaffIdentityContext {
  loadProjectAddresses(): Promise<ReadonlySet<string>>;
  readonly gmailMessageDetail:
    | NormalizedCanonicalEventIntake["gmailMessageDetail"]
    | undefined;
}

function createStaffIdentityContext(
  persistence: Stage1PersistenceService,
  gmailMessageDetail: NormalizedCanonicalEventIntake["gmailMessageDetail"],
): StaffIdentityContext {
  let projectAddresses: Promise<ReadonlySet<string>> | null = null;

  return {
    gmailMessageDetail,
    loadProjectAddresses() {
      projectAddresses ??= (async () => {
        const aliases =
          await persistence.repositories.projectDimensions.listAllProjectAliases();
        return new Set(
          [
            ...aliases,
            gmailMessageDetail?.capturedMailbox ?? null,
            gmailMessageDetail?.projectInboxAlias ?? null,
          ]
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim().toLowerCase())
            .filter((value) => value.length > 0),
        );
      })();

      return projectAddresses;
    },
  };
}

async function isStaffAddressForIdentity(
  staffContext: StaffIdentityContext,
  email: string,
): Promise<boolean> {
  if (!isAdventureScientistsDomainEmail(email)) {
    return false;
  }

  // Coordinators' role addresses are not identity evidence either (D-070).
  return isAsTeamAddressRole(
    classifyEmailAddress(email, await staffContext.loadProjectAddresses()),
  );
}

async function splitStaffEmails(
  staffContext: StaffIdentityContext,
  emails: readonly string[],
): Promise<{
  readonly staffEmails: readonly string[];
  readonly nonStaffEmails: readonly string[];
}> {
  const staffEmails: string[] = [];
  const nonStaffEmails: string[] = [];

  for (const email of emails) {
    if (await isStaffAddressForIdentity(staffContext, email)) {
      staffEmails.push(email);
    } else {
      nonStaffEmails.push(email);
    }
  }

  return { staffEmails, nonStaffEmails };
}

async function isStaffContactRecord(
  persistence: Stage1PersistenceService,
  staffContext: StaffIdentityContext,
  contact: ContactRecord,
): Promise<boolean> {
  if (
    contact.primaryEmail !== null &&
    (await isStaffAddressForIdentity(staffContext, contact.primaryEmail))
  ) {
    return true;
  }

  const identities =
    await persistence.repositories.contactIdentities.listByContactId(
      contact.id,
    );

  for (const identity of identities) {
    if (
      identity.kind === "email" &&
      (await isStaffAddressForIdentity(staffContext, identity.normalizedValue))
    ) {
      return true;
    }
  }

  return false;
}

const HEADER_EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;

function orderedHeaderEmails(
  header: string | null | undefined,
  fallback: readonly string[],
): string[] {
  const values =
    typeof header === "string" && header.trim().length > 0
      ? Array.from(header.matchAll(HEADER_EMAIL_PATTERN), (match) => match[0])
      : fallback;

  return uniqueInOrder(
    values
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 0),
  );
}

function uniqueInOrder(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

/**
 * D-067 decision 1: a staff-sent message with several volunteers on it is
 * anchored on the first To recipient (header order), else the first Cc.
 * Returns null when the message is not staff-sent.
 */
async function resolveStaffSentAnchorOrder(
  staffContext: StaffIdentityContext,
): Promise<readonly string[] | null> {
  const detail = staffContext.gmailMessageDetail;

  if (detail === undefined) {
    return null;
  }

  let staffSent = false;

  for (const email of detail.fromEmails ?? []) {
    if (await isStaffAddressForIdentity(staffContext, email)) {
      staffSent = true;
      break;
    }
  }

  if (!staffSent) {
    return null;
  }

  return uniqueInOrder([
    ...orderedHeaderEmails(detail.toHeader, detail.toEmails ?? []),
    ...orderedHeaderEmails(detail.ccHeader, detail.ccEmails ?? []),
  ]);
}

/**
 * Deterministic pick among several contacts that share one address: latest
 * inbound, then latest activity, then contact id. Shared by the timeline
 * fan-out (D-048) and staff-only identity resolution (D-067).
 */
async function pickDeterministicContactWinner(
  persistence: Stage1PersistenceService,
  contacts: readonly ContactRecord[],
): Promise<ContactRecord | undefined> {
  const projections = await Promise.all(
    contacts.map(async (candidateContact) => ({
      contact: candidateContact,
      projection:
        await persistence.repositories.inboxProjection.findByContactId(
          candidateContact.id,
        ),
    })),
  );
  const [winner] = projections.sort((left, right) => {
    const inboundComparison = compareNullableIsoDesc(
      left.projection?.lastInboundAt ?? null,
      right.projection?.lastInboundAt ?? null,
    );

    if (inboundComparison !== 0) {
      return inboundComparison;
    }

    const activityComparison = compareNullableIsoDesc(
      left.projection?.lastActivityAt ?? null,
      right.projection?.lastActivityAt ?? null,
    );

    if (activityComparison !== 0) {
      return activityComparison;
    }

    return left.contact.id.localeCompare(right.contact.id);
  });

  return winner?.contact;
}

const [
  ,
  ,
  ,
  ,
  ,
  ,
  lifecycleSignedUpEventType,
  lifecycleReceivedTrainingEventType,
  lifecycleCompletedTrainingEventType,
  lifecycleSubmittedFirstDataEventType,
] = canonicalEventTypeValues;

const lifecycleTimelineOrdinalByEventType: Partial<
  Record<CanonicalEventRecord["eventType"], string>
> = {
  [lifecycleSignedUpEventType]: "01",
  [lifecycleReceivedTrainingEventType]: "02",
  [lifecycleCompletedTrainingEventType]: "03",
  [lifecycleSubmittedFirstDataEventType]: "04",
};

interface IdentityResolutionContext {
  readonly persistence: Stage1PersistenceService;
  loadContactsForIdentityKind(
    kind: ContactIdentityKind,
    values: readonly string[],
  ): Promise<ContactLookupMap>;
  findAnchoredContact(
    salesforceContactId: string,
  ): Promise<ContactRecord | null>;
  clear(): void;
}

interface WinnerDecision {
  readonly winnerReason: ProvenanceWinnerReason;
  readonly notes: string | null;
}

export class CanonicalContactAmbiguityError extends Error {
  readonly normalizedEmail: string;
  readonly candidateContactIds: readonly string[];

  constructor(input: {
    readonly normalizedEmail: string;
    readonly candidateContactIds: readonly string[];
  }) {
    super(
      `Normalized email ${input.normalizedEmail} maps to multiple contacts.`,
    );
    this.name = "CanonicalContactAmbiguityError";
    this.normalizedEmail = input.normalizedEmail;
    this.candidateContactIds = input.candidateContactIds;
  }
}

interface ProviderDetailMaps {
  readonly gmailMessageDetailBySourceEvidenceId: ReadonlyMap<
    string,
    GmailMessageDetailRecord
  >;
  readonly salesforceCommunicationDetailBySourceEvidenceId: ReadonlyMap<
    string,
    SalesforceCommunicationDetailRecord
  >;
  readonly simpleTextingMessageDetailBySourceEvidenceId: ReadonlyMap<
    string,
    SimpleTextingMessageDetailRecord
  >;
}

interface OutboundEmailDuplicateMatch {
  readonly existingEvent: CanonicalEventRecord;
  readonly existingTimelineProjection: TimelineProjectionRow | null;
  readonly winner: WinnerDecision & {
    readonly keepIncomingAsPrimary: boolean;
  };
}

type DuplicateCollapseDecision =
  | {
      readonly outcome: "accepted";
      readonly winner: WinnerDecision;
    }
  | {
      readonly outcome: "quarantined";
      readonly reasonCode: "duplicate_collapse_conflict";
      readonly explanation: string;
    };

type IdentityResolutionDecision =
  | {
      readonly outcome: "resolved";
      readonly contact: ContactRecord;
      readonly reviewInput: IdentityAmbiguityInput | null;
    }
  | {
      readonly outcome: "create_new_contact";
      readonly normalizedEmail: string | null;
      readonly normalizedPhone: string | null;
    }
  | {
      readonly outcome: "needs_identity_review";
      readonly reviewInput: IdentityAmbiguityInput;
    };

type RoutingResolutionDecision =
  | {
      readonly outcome: "clear";
      readonly reviewInput: null;
    }
  | {
      readonly outcome: "needs_routing_review";
      readonly reviewInput: RoutingAmbiguityInput;
    };

export type NormalizedSourceEvidenceResult =
  | {
      readonly outcome: "inserted" | "duplicate" | "superseded";
      readonly record: SourceEvidenceRecord;
      readonly auditEvidence: null;
    }
  | {
      readonly outcome: "quarantined";
      readonly incoming: SourceEvidenceRecord;
      readonly conflictingRecords: readonly SourceEvidenceRecord[];
      readonly reasonCode: "replay_checksum_mismatch";
      readonly auditEvidence: AuditEvidenceRecord;
    };

export interface NormalizedContactGraphResult {
  readonly contact: ContactRecord;
  readonly identities: readonly ContactIdentityRecord[];
  readonly memberships: readonly ContactMembershipRecord[];
}

export interface ReviewCaseSaveResult<TCase> {
  readonly caseRecord: TCase;
  readonly inboxProjection: InboxProjectionRow | null;
}

export type NormalizedCanonicalEventResult =
  | {
      readonly outcome: "applied" | "duplicate";
      readonly sourceEvidence: SourceEvidenceRecord;
      readonly canonicalEvent: CanonicalEventRecord;
      readonly timelineProjection: TimelineProjectionRow;
      readonly inboxProjection: InboxProjectionRow | null;
      readonly identityCase: IdentityResolutionCase | null;
      readonly routingCase: RoutingReviewCase | null;
      readonly auditEvidence: AuditEvidenceRecord | null;
    }
  | {
      readonly outcome: "needs_identity_review";
      readonly sourceEvidence: SourceEvidenceRecord;
      readonly identityCase: IdentityResolutionCase;
      readonly auditEvidence: null;
    }
  | {
      readonly outcome: "skipped";
      readonly sourceEvidence: SourceEvidenceRecord;
      readonly reasonCode:
        | "skipped_non_volunteer_task"
        | "skipped_zero_identity_signals";
      readonly explanation: string;
      readonly auditEvidence: AuditEvidenceRecord;
    }
  | {
      readonly outcome: "quarantined";
      readonly sourceEvidence: SourceEvidenceRecord;
      readonly reasonCode: QuarantineReasonCode;
      readonly explanation: string;
      readonly existingCanonicalEvent: CanonicalEventRecord | null;
      readonly auditEvidence: AuditEvidenceRecord;
    };

export interface Stage1NormalizationService {
  readonly persistence: Stage1PersistenceService;
  recordNormalizedSourceEvidence(
    input: NormalizedSourceEvidenceIntake,
  ): Promise<NormalizedSourceEvidenceResult>;
  ensureCanonicalContactForEmail(input: {
    readonly emailAddress: string;
    readonly createdAt?: string;
    readonly source?: ContactIdentityRecord["source"];
    readonly observedDisplayName?: string | null;
  }): Promise<ContactRecord>;
  upsertNormalizedContactGraph(
    input: NormalizedContactGraphUpsertInput,
  ): Promise<NormalizedContactGraphResult>;
  saveIdentityAmbiguityCase(
    input: IdentityAmbiguityInput,
  ): Promise<ReviewCaseSaveResult<IdentityResolutionCase>>;
  saveRoutingAmbiguityCase(
    input: RoutingAmbiguityInput,
  ): Promise<ReviewCaseSaveResult<RoutingReviewCase>>;
  applyTimelineProjection(
    input: TimelineProjectionApplyInput,
  ): Promise<TimelineProjectionRow>;
  applyInboxProjection(
    input: InboxProjectionApplyInput,
  ): Promise<InboxProjectionRow | null>;
  refreshInboxReviewOverlay(
    input: InboxReviewOverlayRefreshInput,
  ): Promise<InboxProjectionRow | null>;
  updateSyncState(input: SyncStateUpdateInput): Promise<SyncStateRecord>;
  applyNormalizedCanonicalEvent(
    input: NormalizedCanonicalEventIntake,
    options?: {
      readonly overwriteDuplicateGmailMessageDetail?: boolean;
    },
  ): Promise<NormalizedCanonicalEventResult>;
}

export interface CanonicalEventAudienceApplyDeps {
  readonly persistence: Stage1PersistenceService;
  readonly service: Pick<
    Stage1NormalizationService,
    "ensureCanonicalContactForEmail" | "refreshInboxReviewOverlay"
  >;
}

export async function applyCanonicalEventAudience(
  deps: CanonicalEventAudienceApplyDeps,
  input: {
    readonly canonicalEvent: CanonicalEventRecord;
    readonly gmailMessageDetail: NormalizedCanonicalEventIntake["gmailMessageDetail"];
    readonly openedAt: string;
  },
): Promise<number> {
  if (input.gmailMessageDetail === undefined) {
    return 0;
  }

  const audience = resolveCanonicalEventAudience({
    fromEmails: input.gmailMessageDetail.fromEmails ?? [],
    toEmails: input.gmailMessageDetail.toEmails ?? [],
    ccEmails: input.gmailMessageDetail.ccEmails ?? [],
    bccEmails: input.gmailMessageDetail.bccEmails ?? [],
  });

  if (audience.participants.length === 0) {
    return 0;
  }

  const rowsByContactId = new Map<string, CanonicalEventAudienceRecord>();
  const staffContext = createStaffIdentityContext(
    deps.persistence,
    input.gmailMessageDetail,
  );

  for (const participant of audience.participants) {
    const normalizedEmail = normalizeEmailAddress(participant.email);
    const observedDisplayName = parseHeaderDisplayNameForEmail(
      resolveHeaderValueForParticipantRole(
        input.gmailMessageDetail,
        participant.role,
      ),
      participant.email,
    );

    if (normalizedEmail === null) {
      continue;
    }

    const identities =
      await deps.persistence.repositories.contactIdentities.listByNormalizedValue(
        {
          kind: "email",
          normalizedValue: normalizedEmail,
        },
      );
    const candidateContactIds = uniqueStrings(
      identities.map((identity) => identity.contactId),
    );

    let contact: ContactRecord;

    if (candidateContactIds.length <= 1) {
      contact = await deps.service.ensureCanonicalContactForEmail({
        emailAddress: normalizedEmail,
        createdAt: input.openedAt,
        source: "gmail",
        observedDisplayName,
      });
    } else {
      const contacts =
        await deps.persistence.repositories.contacts.listByIds(
          candidateContactIds,
        );
      const winner = await pickDeterministicContactWinner(
        deps.persistence,
        contacts,
      );

      if (winner === undefined) {
        throw new Error(
          "Audience email candidates did not resolve to canonical contacts.",
        );
      }

      contact = winner;

      // D-067: a staff address on several contact records is not a "which
      // volunteer is this?" question. Keep the deterministic winner and open
      // no identity case.
      if (!(await isStaffAddressForIdentity(staffContext, normalizedEmail))) {
        await deps.persistence.saveIdentityResolutionCase({
          id: buildAudienceIdentityCaseId(
            input.canonicalEvent.sourceEvidenceId,
            normalizedEmail,
            "identity_multi_candidate",
          ),
          sourceEvidenceId: input.canonicalEvent.sourceEvidenceId,
          candidateContactIds: candidateContactIds.filter(
            (contactId) => contactId !== contact.id,
          ),
          reasonCode: "identity_multi_candidate",
          status: "open",
          openedAt: input.openedAt,
          resolvedAt: null,
          normalizedIdentityValues: [normalizedEmail],
          anchoredContactId: contact.id,
          explanation: buildIdentityConflictExplanation(
            "identity_multi_candidate",
          ),
        });
        await deps.service.refreshInboxReviewOverlay({
          contactId: contact.id,
        });
      }
    }

    const nextRecord = canonicalEventAudienceSchema.parse({
      canonicalEventId: input.canonicalEvent.id,
      contactId: contact.id,
      participantRole: participant.role,
      normalizedEmail,
    });
    const existingRecord = rowsByContactId.get(contact.id);
    rowsByContactId.set(
      contact.id,
      existingRecord === undefined
        ? nextRecord
        : preferAudienceRecord(existingRecord, nextRecord),
    );
  }

  const rows = [...rowsByContactId.values()].sort((left, right) =>
    left.contactId.localeCompare(right.contactId),
  );

  for (const row of rows) {
    await deps.persistence.saveCanonicalEventAudience(row);
  }

  return rows.length;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort((left, right) =>
    left.localeCompare(right),
  );
}

function uniqueById<T extends { readonly id: string }>(
  values: readonly T[],
): T[] {
  const deduped = new Map<string, T>();

  for (const value of values) {
    deduped.set(value.id, value);
  }

  return Array.from(deduped.values()).sort((left, right) =>
    left.id.localeCompare(right.id),
  );
}

function uniqueByKey<T>(
  values: readonly T[],
  getKey: (value: T) => string,
): T[] {
  const deduped = new Map<string, T>();

  for (const value of values) {
    deduped.set(getKey(value), value);
  }

  return Array.from(deduped.values());
}

function requireValue<T>(value: T | undefined, message: string): T {
  if (value === undefined) {
    throw new Error(message);
  }

  return value;
}

function assertVolunteerScopedSalesforceContactGraph(
  input: NormalizedContactGraphUpsertInput,
): void {
  const memberships = input.memberships ?? [];

  if (input.contact.salesforceContactId !== null && memberships.length === 0) {
    throw new Error(
      `Salesforce contact ${input.contact.salesforceContactId} is missing expedition memberships and cannot be upserted into the Stage 1 volunteer contact graph.`,
    );
  }
}

function isInboundEvent(eventType: CanonicalEventRecord["eventType"]): boolean {
  return (
    eventType === "communication.email.inbound" ||
    eventType === "communication.sms.inbound"
  );
}

/**
 * Inbound that a person wrote. Automatic replies (out-of-office and similar,
 * provenance `messageKind = "auto"`) stay on the timeline but, like automated
 * sends under D-063, never move `lastInboundAt` or flip a row to `New` (D-068).
 * A missing legacy message kind remains human.
 */
function isHumanInboundProjectionEvent(event: CanonicalEventRecord): boolean {
  return (
    isInboundEvent(event.eventType) && event.provenance.messageKind !== "auto"
  );
}

function isHumanOutboundProjectionEvent(event: CanonicalEventRecord): boolean {
  return (
    (event.eventType === "communication.email.outbound" ||
      event.eventType === "communication.sms.outbound") &&
    event.provenance.messageKind !== "auto"
  );
}

function tierRankForEventType(
  eventType: CanonicalEventRecord["eventType"],
): 1 | 2 | 3 {
  switch (eventType) {
    case "communication.email.inbound":
    case "communication.email.outbound":
    case "communication.sms.inbound":
    case "communication.sms.outbound":
    case "note.internal.created":
      return 1;
    case "lifecycle.signed_up":
    case "lifecycle.received_training":
    case "lifecycle.completed_training":
    case "lifecycle.submitted_first_data":
    case "lifecycle.withdrew_from_project":
    case "communication.sms.opt_in":
    case "communication.sms.opt_out":
    case "campaign.email.unsubscribed":
      return 2;
    case "campaign.email.sent":
    case "campaign.email.delivered":
    case "campaign.email.opened":
    case "campaign.email.clicked":
    case "campaign.email.bounced":
    case "campaign.email.complained":
    case "automated.email.sent":
      return 3;
  }
}

function ingestSnippetFallbackForEventType(
  eventType: CanonicalEventRecord["eventType"],
): string {
  switch (eventType) {
    case "lifecycle.signed_up":
      return "Signed up";
    case "lifecycle.received_training":
      return "Received training";
    case "lifecycle.completed_training":
      return "Completed training";
    case "lifecycle.submitted_first_data":
      return "Submitted first data";
    case "lifecycle.withdrew_from_project":
      return "Withdrew from project";
    case "communication.sms.opt_in":
      return "SMS opted in";
    case "communication.sms.opt_out":
      return "SMS opted out";
    case "campaign.email.sent":
      return "Campaign email sent";
    case "automated.email.sent":
      return "Automated email sent";
    case "campaign.email.delivered":
      return "Campaign email delivered";
    case "campaign.email.opened":
      return "Campaign email opened";
    case "campaign.email.clicked":
      return "Campaign email clicked";
    case "campaign.email.bounced":
      return "Campaign email bounced";
    case "campaign.email.complained":
      return "Campaign email complained";
    case "campaign.email.unsubscribed":
      return "Campaign email unsubscribed";
    case "note.internal.created":
      return "Internal note added";
    default:
      return "";
  }
}

function pickIngestSnippet(input: {
  readonly incomingEventType: CanonicalEventRecord["eventType"];
  readonly incomingSnippet: string;
  readonly existingSnippet: string | null | undefined;
}): string {
  const incomingTier = tierRankForEventType(input.incomingEventType);
  const existingSnippet = input.existingSnippet ?? "";
  const incomingSnippet = input.incomingSnippet.trim();

  if (incomingTier === 1) {
    return incomingSnippet.length > 0 ? incomingSnippet : existingSnippet;
  }

  if (existingSnippet.length > 0) {
    return existingSnippet;
  }

  return incomingSnippet.length > 0
    ? incomingSnippet
    : ingestSnippetFallbackForEventType(input.incomingEventType);
}

function compareCanonicalEventRecency(
  left: Pick<CanonicalEventRecord, "id" | "occurredAt">,
  right: Pick<CanonicalEventRecord, "id" | "occurredAt">,
): number {
  if (left.occurredAt !== right.occurredAt) {
    return left.occurredAt.localeCompare(right.occurredAt);
  }

  return left.id.localeCompare(right.id);
}

function latestTimestampWins(
  incoming: Pick<CanonicalEventRecord, "id" | "occurredAt">,
  existing: Pick<
    InboxProjectionRow,
    "lastActivityAt" | "lastCanonicalEventId"
  > | null,
): boolean {
  if (existing === null) {
    return true;
  }

  const existingEventId = existing.lastCanonicalEventId;

  if (incoming.occurredAt !== existing.lastActivityAt) {
    return incoming.occurredAt > existing.lastActivityAt;
  }

  return incoming.id.localeCompare(existingEventId) >= 0;
}

/**
 * Applies one qualifying canonical event to an inbox projection without I/O.
 *
 * Live ingest saves the result immediately. Projection rebuilds fold a contact's
 * ordered events in memory and save only the final result, keeping both paths on
 * the same merge rules.
 */
export function reduceInboxProjection(input: {
  readonly existing: InboxProjectionRow | null;
  readonly canonicalEvent: CanonicalEventRecord;
  readonly snippet: string;
  readonly hasUnresolved: boolean;
}): InboxProjectionRow | null {
  if (!qualifiesForInboxProjection(input.canonicalEvent)) {
    return input.existing;
  }

  const existing = input.existing;
  const incomingIsInbound = isHumanInboundProjectionEvent(input.canonicalEvent);
  const incomingIsHumanOutbound = isHumanOutboundProjectionEvent(
    input.canonicalEvent,
  );
  const lastInboundAt = incomingIsInbound
    ? newestTimestamp(
        existing?.lastInboundAt ?? null,
        input.canonicalEvent.occurredAt,
      )
    : (existing?.lastInboundAt ?? null);
  const lastOutboundAt = incomingIsHumanOutbound
    ? newestTimestamp(
        existing?.lastOutboundAt ?? null,
        input.canonicalEvent.occurredAt,
      )
    : (existing?.lastOutboundAt ?? null);
  const lastActivityAt = newestTimestamp(
    existing?.lastActivityAt ?? null,
    input.canonicalEvent.occurredAt,
  );

  if (lastActivityAt === null) {
    return null;
  }

  const incomingIsLatestKnown = latestTimestampWins(
    input.canonicalEvent,
    existing,
  );
  const bucket =
    existing === null
      ? incomingIsInbound
        ? "New"
        : "Opened"
      : incomingIsInbound &&
          (existing.lastInboundAt === null ||
            input.canonicalEvent.occurredAt > existing.lastInboundAt)
        ? "New"
        : existing.bucket;

  return {
    contactId: input.canonicalEvent.contactId,
    bucket,
    needsFollowUp: existing?.needsFollowUp ?? false,
    hasUnresolved: input.hasUnresolved,
    lastInboundAt,
    lastOutboundAt,
    lastActivityAt,
    snippet: incomingIsLatestKnown
      ? pickIngestSnippet({
          incomingEventType: input.canonicalEvent.eventType,
          incomingSnippet: toInboxSnippetText(input.snippet),
          existingSnippet: existing?.snippet,
        })
      : (existing?.snippet ?? toInboxSnippetText(input.snippet)),
    archivedAt: existing?.archivedAt ?? null,
    lastCanonicalEventId: incomingIsLatestKnown
      ? input.canonicalEvent.id
      : (existing?.lastCanonicalEventId ?? input.canonicalEvent.id),
    lastEventType: incomingIsLatestKnown
      ? input.canonicalEvent.eventType
      : (existing?.lastEventType ?? input.canonicalEvent.eventType),
  };
}

function buildTimelineProjectionId(canonicalEventId: string): string {
  return `timeline:${canonicalEventId}`;
}

function resolveTimelineSortOrdinal(
  eventType: CanonicalEventRecord["eventType"],
): string {
  return lifecycleTimelineOrdinalByEventType[eventType] ?? "00";
}

function resolveTimelineSortOccurredAt(
  occurredAt: string,
  eventType: CanonicalEventRecord["eventType"],
): string {
  if (lifecycleTimelineOrdinalByEventType[eventType] === undefined) {
    return occurredAt;
  }

  return `${occurredAt.slice(0, 10)}T00:00:00.000Z`;
}

export function buildTimelineSortKey(
  canonicalEventId: string,
  occurredAt: string,
  eventType: CanonicalEventRecord["eventType"],
): string {
  return `${resolveTimelineSortOccurredAt(occurredAt, eventType)}::${resolveTimelineSortOrdinal(eventType)}::${canonicalEventId}`;
}

function buildIdentityCaseId(
  sourceEvidenceId: string,
  reasonCode: IdentityResolutionCase["reasonCode"],
): string {
  return `identity-review:${sourceEvidenceId}:${reasonCode}`;
}

function buildRoutingCaseId(
  sourceEvidenceId: string,
  contactId: string,
  reasonCode: RoutingReviewCase["reasonCode"],
): string {
  return `routing-review:${sourceEvidenceId}:${contactId}:${reasonCode}`;
}

function buildQuarantineAuditId(
  entityType: string,
  entityId: string,
  reasonCode: QuarantineReasonCode,
): string {
  return `audit:${entityType}:${entityId}:${reasonCode}`;
}

function buildSkipAuditId(
  entityType: string,
  entityId: string,
  action: "skipped_non_volunteer_task" | "skipped_zero_identity_signals",
): string {
  return `audit:${entityType}:${entityId}:${action}`;
}

function buildEmailOnlyAutoMergeAuditId(
  emailOnlyContactId: string,
  anchoredContactId: string,
): string {
  return `audit:contact_merge:${emailOnlyContactId}:${anchoredContactId}:auto_merge_email_only_contact`;
}

function buildSyntheticContactId(input: {
  readonly normalizedEmail: string | null;
  readonly normalizedPhone: string | null;
}): string {
  if (input.normalizedEmail !== null) {
    return `contact:email:${input.normalizedEmail}`;
  }

  if (input.normalizedPhone !== null) {
    return `contact:phone:${input.normalizedPhone}`;
  }

  throw new Error(
    "Cannot build a synthetic contact id without an email or phone.",
  );
}

function buildSyntheticContactGraphInput(input: {
  readonly normalizedEmail: string | null;
  readonly normalizedPhone: string | null;
  readonly createdAt: string;
  readonly source: ContactIdentityRecord["source"];
  readonly observedDisplayName?: string | null;
}): NormalizedContactGraphUpsertInput {
  const contactId = buildSyntheticContactId({
    normalizedEmail: input.normalizedEmail,
    normalizedPhone: input.normalizedPhone,
  });

  const identities: ContactIdentityRecord[] = [];

  if (input.normalizedEmail !== null) {
    identities.push(
      contactIdentitySchema.parse({
        id: `contact-identity:${contactId}:email:${input.normalizedEmail}`,
        contactId,
        kind: "email",
        normalizedValue: input.normalizedEmail,
        isPrimary: true,
        source: input.source,
        verifiedAt: input.createdAt,
      }),
    );
  }

  if (input.normalizedPhone !== null) {
    identities.push(
      contactIdentitySchema.parse({
        id: `contact-identity:${contactId}:phone:${input.normalizedPhone}`,
        contactId,
        kind: "phone",
        normalizedValue: input.normalizedPhone,
        isPrimary: true,
        source: input.source,
        verifiedAt: input.createdAt,
      }),
    );
  }

  return {
    contact: contactSchema.parse({
      id: contactId,
      salesforceContactId: null,
      displayName:
        normalizeContactDisplayName(input.observedDisplayName) ??
        input.normalizedEmail ??
        input.normalizedPhone ??
        "(unknown)",
      primaryEmail: input.normalizedEmail,
      primaryPhone: input.normalizedPhone,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    }),
    identities,
    memberships: [],
  };
}

export function normalizeEmailAddress(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return normalized.length === 0 ? null : normalized;
}

function splitHeaderEntries(value: string): string[] {
  return value
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/gu)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseHeaderEntry(value: string): {
  readonly email: string | null;
  readonly displayName: string | null;
} {
  const bracketMatch = /^(.*?)(?:<([^>]+)>)$/u.exec(value);

  if (bracketMatch !== null) {
    const [, rawDisplayName = "", rawEmail = ""] = bracketMatch;
    return {
      email: normalizeEmailAddress(rawEmail),
      displayName:
        rawDisplayName.trim().length > 0 ? rawDisplayName.trim() : null,
    };
  }

  const emailMatch = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu.exec(value);

  if (emailMatch === null) {
    return {
      email: null,
      displayName: null,
    };
  }

  const rawEmail = emailMatch[0];
  const displayName = value.replace(rawEmail, "").trim();

  return {
    email: normalizeEmailAddress(rawEmail),
    displayName: displayName.length > 0 ? displayName : null,
  };
}

function parseHeaderDisplayNameForEmail(
  header: string | null | undefined,
  targetEmail: string,
): string | null {
  const normalizedTargetEmail = normalizeEmailAddress(targetEmail);

  if (
    typeof header !== "string" ||
    header.trim().length === 0 ||
    normalizedTargetEmail === null
  ) {
    return null;
  }

  for (const entry of splitHeaderEntries(header)) {
    const parsed = parseHeaderEntry(entry);

    if (parsed.email !== normalizedTargetEmail || parsed.displayName === null) {
      continue;
    }

    const normalizedDisplayName = parsed.displayName
      .trim()
      .replace(/^"(.*)"$/u, "$1")
      .trim();

    if (normalizedDisplayName.length === 0) {
      return null;
    }

    const normalizedLocalPart =
      normalizedTargetEmail.split("@", 1)[0] ?? normalizedTargetEmail;
    const loweredDisplayName = normalizedDisplayName.toLowerCase();

    if (
      loweredDisplayName === normalizedTargetEmail ||
      loweredDisplayName === normalizedLocalPart
    ) {
      return null;
    }

    return normalizedDisplayName;
  }

  return null;
}

function normalizeContactDisplayName(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function shouldReplaceObservedDisplayName(input: {
  readonly contact: ContactRecord;
  readonly observedDisplayName: string | null | undefined;
}): boolean {
  const normalizedObservedDisplayName = normalizeContactDisplayName(
    input.observedDisplayName,
  );

  if (normalizedObservedDisplayName === null) {
    return false;
  }

  const existingDisplayName = normalizeContactDisplayName(
    input.contact.displayName,
  );
  const normalizedPrimaryEmail = normalizeEmailAddress(
    input.contact.primaryEmail ?? "",
  );

  if (existingDisplayName === null) {
    return true;
  }

  if (normalizedPrimaryEmail === null) {
    return false;
  }

  return existingDisplayName.toLowerCase() === normalizedPrimaryEmail;
}

function resolveHeaderValueForParticipantRole(
  detail: {
    readonly fromHeader?: string | null | undefined;
    readonly toHeader?: string | null | undefined;
    readonly ccHeader?: string | null | undefined;
  },
  role: CanonicalEventParticipantRole,
): string | null {
  switch (role) {
    case "sender":
      return detail.fromHeader ?? null;
    case "direct_recipient":
      return detail.toHeader ?? null;
    case "cc":
      return detail.ccHeader ?? null;
    case "bcc":
      return null;
  }
}

function compareNullableIsoDesc(
  left: string | null,
  right: string | null,
): number {
  if (left === right) {
    return 0;
  }

  if (left === null) {
    return 1;
  }

  if (right === null) {
    return -1;
  }

  return right.localeCompare(left);
}

const canonicalEventAudienceRoleRank: Readonly<
  Record<CanonicalEventParticipantRole, number>
> = {
  sender: 0,
  direct_recipient: 1,
  cc: 2,
  bcc: 3,
};

function buildAudienceIdentityCaseId(
  sourceEvidenceId: string,
  normalizedEmail: string,
  reasonCode: IdentityResolutionCase["reasonCode"],
): string {
  return `identity-review:${sourceEvidenceId}:${normalizedEmail}:${reasonCode}`;
}

function preferAudienceRecord(
  left: CanonicalEventAudienceRecord,
  right: CanonicalEventAudienceRecord,
): CanonicalEventAudienceRecord {
  const rankDifference =
    canonicalEventAudienceRoleRank[left.participantRole] -
    canonicalEventAudienceRoleRank[right.participantRole];

  if (rankDifference !== 0) {
    return rankDifference < 0 ? left : right;
  }

  return left.normalizedEmail.localeCompare(right.normalizedEmail) <= 0
    ? left
    : right;
}

function logStructuredEvent(input: {
  readonly event: string;
  readonly metadata: Record<string, unknown>;
}): void {
  console.log(
    JSON.stringify({
      event: input.event,
      ...input.metadata,
    }),
  );
}

async function reconcilePendingComposerOutbound(
  persistence: Stage1PersistenceService,
  input: {
    readonly sourceEvidence: SourceEvidenceRecord;
    readonly canonicalEvent: CanonicalEventRecord;
  },
): Promise<void> {
  if (
    input.sourceEvidence.provider !== "gmail" ||
    input.canonicalEvent.eventType !== "communication.email.outbound"
  ) {
    return;
  }

  const [gmailDetails] =
    await persistence.repositories.gmailMessageDetails.listBySourceEvidenceIds([
      input.sourceEvidence.id,
    ]);
  const rfc822MessageId = gmailDetails?.rfc822MessageId ?? null;

  if (rfc822MessageId !== null) {
    const pending =
      await persistence.repositories.pendingOutbounds.findBySentRfc822MessageId(
        rfc822MessageId,
      );

    if (
      pending !== null &&
      (pending.status === "pending" ||
        pending.status === "orphaned" ||
        (pending.status === "confirmed" && pending.reconciledEventId === null))
    ) {
      await persistence.repositories.pendingOutbounds.markConfirmed(
        pending.id,
        {
          reconciledEventId: input.canonicalEvent.id,
        },
      );
      logStructuredEvent({
        event: "composer.reconciliation.matched",
        metadata: {
          pendingOutboundId: pending.id,
          rfc822MessageId,
          canonicalEventId: input.canonicalEvent.id,
          sourceEvidenceId: input.sourceEvidence.id,
          providerRecordId: input.sourceEvidence.providerRecordId,
          via: "rfc822",
        },
      });
      return;
    }
  }

  const fingerprint = input.canonicalEvent.contentFingerprint;

  if (fingerprint === null) {
    logStructuredEvent({
      event: "composer.reconciliation.unmatched",
      metadata: {
        reason: "missing_fingerprint",
        rfc822MessageId,
        canonicalEventId: input.canonicalEvent.id,
        sourceEvidenceId: input.sourceEvidence.id,
        providerRecordId: input.sourceEvidence.providerRecordId,
      },
    });
    return;
  }

  const pending =
    await persistence.repositories.pendingOutbounds.findByFingerprint(
      fingerprint,
    );

  if (
    pending !== null &&
    (pending.status === "pending" ||
      (pending.status === "confirmed" && pending.reconciledEventId === null))
  ) {
    const via = pending.status === "pending" ? "fingerprint" : "event_link";
    await persistence.repositories.pendingOutbounds.markConfirmed(pending.id, {
      reconciledEventId: input.canonicalEvent.id,
    });
    logStructuredEvent({
      event: "composer.reconciliation.matched",
      metadata: {
        pendingOutboundId: pending.id,
        fingerprint,
        canonicalEventId: input.canonicalEvent.id,
        sourceEvidenceId: input.sourceEvidence.id,
        providerRecordId: input.sourceEvidence.providerRecordId,
        via,
      },
    });
    return;
  }

  logStructuredEvent({
    event: "composer.reconciliation.unmatched",
    metadata: {
      fingerprint,
      rfc822MessageId,
      canonicalEventId: input.canonicalEvent.id,
      sourceEvidenceId: input.sourceEvidence.id,
      providerRecordId: input.sourceEvidence.providerRecordId,
      pendingOutboundId: pending?.id ?? null,
      pendingStatus: pending?.status ?? null,
    },
  });
}

function newestTimestamp(
  left: string | null,
  right: string | null,
): string | null {
  if (left === null) {
    return right;
  }

  if (right === null) {
    return left;
  }

  return left > right ? left : right;
}

const FORWARDED_SUBJECT_PATTERN = /^\s*fwd?:/i;
const FORWARDED_BODY_PATTERNS = [
  /(?:\n|^)\s*-{2,}\s*forwarded message\s*-{2,}\s*(?:\n|$)/i,
  /(?:\n|^)\s*forwarded message:/i,
  /(?:\n|^)\s*begin forwarded message:/i,
];

function detectInboxProjectionExclusionReason(
  input: Pick<
    NormalizedCanonicalEventIntake,
    "canonicalEvent" | "gmailMessageDetail" | "sourceEvidence"
  >,
): "forwarded_chain" | null {
  if (
    input.sourceEvidence.provider !== "gmail" ||
    (input.canonicalEvent.eventType !== "communication.email.inbound" &&
      input.canonicalEvent.eventType !== "communication.email.outbound")
  ) {
    return null;
  }

  const gmailMessageDetail = input.gmailMessageDetail;

  if (gmailMessageDetail === undefined) {
    return null;
  }

  if (
    gmailMessageDetail.subject !== null &&
    FORWARDED_SUBJECT_PATTERN.test(gmailMessageDetail.subject)
  ) {
    return "forwarded_chain";
  }

  const previewCandidates = [
    gmailMessageDetail.bodyTextPreview,
    gmailMessageDetail.snippetClean,
  ];

  for (const preview of previewCandidates) {
    for (const pattern of FORWARDED_BODY_PATTERNS) {
      if (pattern.test(preview)) {
        return "forwarded_chain";
      }
    }
  }

  return null;
}

function buildNormalizedIdentityValues(
  identity: NormalizedIdentityEvidence,
): string[] {
  return uniqueStrings([
    ...(identity.salesforceContactId === null
      ? []
      : [identity.salesforceContactId]),
    ...identity.volunteerIdPlainValues,
    ...identity.normalizedEmails,
    ...identity.normalizedPhones,
  ]);
}

function pickCanonicalReviewState(input: {
  readonly hasIdentityReview: boolean;
  readonly hasRoutingReview: boolean;
}): CanonicalEventRecord["reviewState"] {
  if (input.hasIdentityReview) {
    return "needs_identity_review";
  }

  if (input.hasRoutingReview) {
    return "needs_routing_review";
  }

  return "clear";
}

function mergeCanonicalReviewState(
  left: CanonicalEventRecord["reviewState"],
  right: CanonicalEventRecord["reviewState"],
): CanonicalEventRecord["reviewState"] {
  if (left === "quarantined" || right === "quarantined") {
    return "quarantined";
  }

  if (left === "needs_identity_review" || right === "needs_identity_review") {
    return "needs_identity_review";
  }

  if (left === "needs_routing_review" || right === "needs_routing_review") {
    return "needs_routing_review";
  }

  return "clear";
}

function mapBySourceEvidenceId<
  TValue extends { readonly sourceEvidenceId: string },
>(values: readonly TValue[]): ReadonlyMap<string, TValue> {
  return new Map(values.map((value) => [value.sourceEvidenceId, value]));
}

async function loadProviderDetailMaps(
  persistence: Stage1PersistenceService,
  sourceEvidenceIds: readonly string[],
): Promise<ProviderDetailMaps> {
  const uniqueSourceEvidenceIds = uniqueStrings(sourceEvidenceIds);
  const [
    gmailMessageDetails,
    salesforceCommunicationDetails,
    simpleTextingMessageDetails,
  ] = await Promise.all([
    persistence.repositories.gmailMessageDetails.listBySourceEvidenceIds(
      uniqueSourceEvidenceIds,
    ),
    persistence.repositories.salesforceCommunicationDetails.listBySourceEvidenceIds(
      uniqueSourceEvidenceIds,
    ),
    persistence.repositories.simpleTextingMessageDetails.listBySourceEvidenceIds(
      uniqueSourceEvidenceIds,
    ),
  ]);

  return {
    gmailMessageDetailBySourceEvidenceId:
      mapBySourceEvidenceId(gmailMessageDetails),
    salesforceCommunicationDetailBySourceEvidenceId: mapBySourceEvidenceId(
      salesforceCommunicationDetails,
    ),
    simpleTextingMessageDetailBySourceEvidenceId: mapBySourceEvidenceId(
      simpleTextingMessageDetails,
    ),
  };
}

function findCanonicalEventForSourceEvidence(
  events: readonly CanonicalEventRecord[],
  sourceEvidenceId: string,
): CanonicalEventRecord | null {
  return (
    events.find(
      (event) =>
        event.sourceEvidenceId === sourceEvidenceId ||
        event.provenance.supportingSourceEvidenceIds.includes(sourceEvidenceId),
    ) ?? null
  );
}

/**
 * A re-captured message whose source evidence already owns a canonical event,
 * but whose canonical idempotency key came out different this time. The key
 * embeds the cross-provider collapse key (`rfc822:<Message-ID>`), so it moves
 * when capture starts reading a header it used to miss (2026-12-19: Gmail's
 * `Message-Id` casing), or after any other mapper change. Without this check
 * the re-capture would insert a second event for the same message. The
 * existing event is kept; it is never replaced or deleted.
 */
async function findEventWithDriftedIdempotencyKey(
  persistence: Stage1PersistenceService,
  input: {
    readonly sourceEvidenceId: string;
    readonly eventType: CanonicalEventRecord["eventType"];
    readonly idempotencyKey: string;
  },
): Promise<CanonicalEventRecord | null> {
  const existing =
    await persistence.repositories.canonicalEvents.findBySourceEvidenceId(
      input.sourceEvidenceId,
      input.eventType,
    );

  return existing !== null && existing.idempotencyKey !== input.idempotencyKey
    ? existing
    : null;
}

function compareDuplicateCandidateEvents(
  left: CanonicalEventRecord,
  right: CanonicalEventRecord,
): number {
  if (left.provenance.primaryProvider !== right.provenance.primaryProvider) {
    return left.provenance.primaryProvider === "gmail" ? -1 : 1;
  }

  if (left.occurredAt !== right.occurredAt) {
    return left.occurredAt.localeCompare(right.occurredAt);
  }

  return left.id.localeCompare(right.id);
}

async function findOutboundEmailDuplicateMatch(
  persistence: Stage1PersistenceService,
  input: {
    readonly existingEvents: readonly CanonicalEventRecord[];
    readonly contactId: string;
    readonly incoming: Pick<
      NormalizedCanonicalEventIntake,
      | "canonicalEvent"
      | "communicationClassification"
      | "sourceEvidence"
      | "gmailMessageDetail"
      | "salesforceCommunicationDetail"
    >;
  },
): Promise<OutboundEmailDuplicateMatch | null> {
  if (
    input.incoming.canonicalEvent.eventType !== "communication.email.outbound"
  ) {
    return null;
  }

  const incomingSource = buildIncomingOutboundEmailFingerprintSource(
    input.incoming,
  );

  if (incomingSource === null) {
    return null;
  }

  const incomingFingerprint = buildOutboundEmailDuplicateFingerprint({
    subject: incomingSource.subject,
    body: incomingSource.body,
  });

  if (incomingFingerprint === null) {
    return null;
  }

  const candidateEvents = input.existingEvents
    .filter(
      (event) =>
        event.eventType === "communication.email.outbound" &&
        (event.provenance.primaryProvider === "gmail" ||
          event.provenance.primaryProvider === "salesforce") &&
        isWithinOutboundEmailFingerprintWindow({
          leftOccurredAt: event.occurredAt,
          rightOccurredAt: input.incoming.canonicalEvent.occurredAt,
        }),
    )
    .sort(compareDuplicateCandidateEvents);

  if (candidateEvents.length === 0) {
    return null;
  }

  const detailMaps = await loadProviderDetailMaps(
    persistence,
    candidateEvents.map((event) => event.sourceEvidenceId),
  );

  for (const existingEvent of candidateEvents) {
    const existingSource = buildPersistedOutboundEmailFingerprintSource({
      event: existingEvent,
      gmailMessageDetailBySourceEvidenceId:
        detailMaps.gmailMessageDetailBySourceEvidenceId,
      salesforceCommunicationDetailBySourceEvidenceId:
        detailMaps.salesforceCommunicationDetailBySourceEvidenceId,
    });

    if (existingSource === null) {
      continue;
    }

    const existingFingerprint = buildOutboundEmailDuplicateFingerprint({
      subject: existingSource.subject,
      body: existingSource.body,
    });

    if (
      existingFingerprint === null ||
      existingFingerprint !== incomingFingerprint
    ) {
      continue;
    }

    const winnerSelection = selectOutboundEmailDuplicateWinner({
      incoming: {
        provider: input.incoming.sourceEvidence.provider,
        occurredAt: input.incoming.canonicalEvent.occurredAt,
      },
      existing: {
        provider: existingEvent.provenance.primaryProvider,
        occurredAt: existingEvent.occurredAt,
      },
    });

    if (winnerSelection === null) {
      continue;
    }

    return {
      existingEvent,
      existingTimelineProjection:
        await persistence.repositories.timelineProjection.findByCanonicalEventId(
          existingEvent.id,
        ),
      winner: {
        winnerReason: winnerSelection.winnerReason,
        notes: winnerSelection.notes,
        keepIncomingAsPrimary: winnerSelection.winner === "incoming",
      },
    };
  }

  const incomingContentFingerprintSource =
    buildIncomingContentFingerprintSource(input.incoming);
  const incomingContentFingerprint =
    incomingContentFingerprintSource === null
      ? null
      : computeContentFingerprint({
          ...incomingContentFingerprintSource,
          contactId: input.contactId,
        });

  if (incomingContentFingerprint !== null) {
    const fingerprintCandidates =
      await persistence.repositories.canonicalEvents.listByContentFingerprintWindow(
        {
          contactId: input.contactId,
          channel: "email",
          contentFingerprint: incomingContentFingerprint,
          occurredAt: input.incoming.canonicalEvent.occurredAt,
          windowMinutes: 5,
        },
      );

    for (const existingEvent of [...fingerprintCandidates].sort(
      compareDuplicateCandidateEvents,
    )) {
      const winnerSelection = selectOutboundEmailDuplicateWinner({
        incoming: {
          provider: input.incoming.sourceEvidence.provider,
          occurredAt: input.incoming.canonicalEvent.occurredAt,
        },
        existing: {
          provider: existingEvent.provenance.primaryProvider,
          occurredAt: existingEvent.occurredAt,
        },
      });

      if (winnerSelection === null) {
        continue;
      }

      return {
        existingEvent,
        existingTimelineProjection:
          await persistence.repositories.timelineProjection.findByCanonicalEventId(
            existingEvent.id,
          ),
        winner: {
          winnerReason: winnerSelection.winnerReason,
          notes: winnerSelection.notes,
          keepIncomingAsPrimary: winnerSelection.winner === "incoming",
        },
      };
    }
  }

  if (input.incoming.sourceEvidence.provider !== "salesforce") {
    return null;
  }

  const salesforceSnippetClusterFingerprint =
    computeSalesforceSnippetClusterFingerprint({
      subject: input.incoming.salesforceCommunicationDetail?.subject ?? null,
      snippet:
        input.incoming.salesforceCommunicationDetail?.snippet ??
        input.incoming.canonicalEvent.snippet ??
        "",
      contactId: input.contactId,
      channel: "email",
      direction: input.incoming.communicationClassification?.direction ?? null,
    });

  if (salesforceSnippetClusterFingerprint === null) {
    return null;
  }

  const salesforceCandidateEvents = input.existingEvents
    .filter(
      (event) =>
        event.eventType === "communication.email.outbound" &&
        event.provenance.primaryProvider === "salesforce" &&
        isWithinContentFingerprintWindow({
          leftOccurredAt: event.occurredAt,
          rightOccurredAt: input.incoming.canonicalEvent.occurredAt,
          windowMs: salesforceSnippetClusterWindowMs,
        }),
    )
    .sort(compareDuplicateCandidateEvents);

  if (salesforceCandidateEvents.length === 0) {
    return null;
  }

  const salesforceDetailMaps = await loadProviderDetailMaps(
    persistence,
    salesforceCandidateEvents.map((event) => event.sourceEvidenceId),
  );

  for (const existingEvent of salesforceCandidateEvents) {
    const existingDetail =
      salesforceDetailMaps.salesforceCommunicationDetailBySourceEvidenceId.get(
        existingEvent.sourceEvidenceId,
      );

    if (existingDetail === undefined) {
      continue;
    }

    const existingSalesforceSnippetClusterFingerprint =
      computeSalesforceSnippetClusterFingerprint({
        subject: existingDetail.subject,
        snippet: existingDetail.snippet,
        contactId: input.contactId,
        channel: existingEvent.channel,
        direction: existingEvent.provenance.direction,
      });

    if (
      existingSalesforceSnippetClusterFingerprint === null ||
      existingSalesforceSnippetClusterFingerprint !==
        salesforceSnippetClusterFingerprint
    ) {
      continue;
    }

    const keepIncomingAsPrimary =
      selectSalesforceSelfDuplicateWinner({
        incomingOccurredAt: input.incoming.canonicalEvent.occurredAt,
        existingOccurredAt: existingEvent.occurredAt,
      }) === "incoming";

    return {
      existingEvent,
      existingTimelineProjection:
        await persistence.repositories.timelineProjection.findByCanonicalEventId(
          existingEvent.id,
        ),
      winner: {
        winnerReason: "salesforce_only_best_evidence",
        notes:
          "The earliest Salesforce Task remained canonical for the same subject and snippet within the 10 minute Flow double-fire window.",
        keepIncomingAsPrimary,
      },
    };
  }

  return null;
}

/**
 * Twilio SMS bodies live in `sms_messages`, keyed by the message SID that
 * the canonical event carries as its source record id. Without this the
 * rebuilt row showed the "Inbound SMS received" placeholder.
 */
async function loadTwilioSmsSnippet(
  persistence: Stage1PersistenceService,
  event: CanonicalEventRecord,
): Promise<string | null> {
  if (
    event.provenance.primaryProvider !== "twilio" ||
    !event.eventType.startsWith("communication.sms.")
  ) {
    return null;
  }

  const sid = event.provenance.sourceRecordId;

  if (sid === null || sid.trim().length === 0) {
    return null;
  }

  const message = await persistence.repositories.smsMessages.findByTwilioSid(sid);
  const body = message?.body.trim() ?? "";

  return body.length > 0 ? body : null;
}

function resolveInboxSnippet(
  event: CanonicalEventRecord,
  detailMaps: ProviderDetailMaps,
): string {
  if (event.provenance.primaryProvider === "gmail") {
    const detail = detailMaps.gmailMessageDetailBySourceEvidenceId.get(
      event.sourceEvidenceId,
    );

    if (detail === undefined) {
      return "";
    }

    const snippet =
      detail.snippetClean.length > 0
        ? detail.snippetClean
        : detail.bodyTextPreview;

    if (snippet.length > 0) {
      return snippet;
    }
  }

  if (event.provenance.primaryProvider === "salesforce") {
    const snippet =
      detailMaps.salesforceCommunicationDetailBySourceEvidenceId.get(
        event.sourceEvidenceId,
      )?.snippet ?? "";

    if (snippet.length > 0) {
      return snippet;
    }
  }

  if (event.provenance.primaryProvider === "simpletexting") {
    const snippet =
      detailMaps.simpleTextingMessageDetailBySourceEvidenceId.get(
        event.sourceEvidenceId,
      )?.messageTextPreview ?? "";

    if (snippet.length > 0) {
      return snippet;
    }
  }

  switch (event.eventType) {
    case "lifecycle.signed_up":
      return "Signed up";
    case "lifecycle.received_training":
      return "Received training";
    case "lifecycle.completed_training":
      return "Completed training";
    case "lifecycle.submitted_first_data":
      return "Submitted first data";
    case "lifecycle.withdrew_from_project":
      return "Withdrew from project";
    case "communication.sms.opt_in":
      return "SMS opted in";
    case "communication.sms.opt_out":
      return "SMS opted out";
    case "campaign.email.sent":
      return "Campaign email sent";
    case "automated.email.sent":
      return "Automated email sent";
    case "campaign.email.delivered":
      return "Campaign email delivered";
    case "campaign.email.opened":
      return "Campaign email opened";
    case "campaign.email.clicked":
      return "Campaign email clicked";
    case "campaign.email.bounced":
      return "Campaign email bounced";
    case "campaign.email.complained":
      return "Campaign email complained";
    case "campaign.email.unsubscribed":
      return "Campaign email unsubscribed";
    case "note.internal.created":
      return "Internal note added";
    default:
      return "";
  }
}

function latestOutboundMatchesEarlierInboundThread(input: {
  readonly latestEvent: CanonicalEventRecord;
  readonly qualifyingEvents: readonly CanonicalEventRecord[];
  readonly detailMaps: ProviderDetailMaps;
}): boolean {
  if (!isHumanOutboundProjectionEvent(input.latestEvent)) {
    return false;
  }

  const latestThreadId =
    input.detailMaps.gmailMessageDetailBySourceEvidenceId.get(
      input.latestEvent.sourceEvidenceId,
    )?.gmailThreadId ?? null;

  if (latestThreadId === null) {
    return false;
  }

  return input.qualifyingEvents.some(
    (event) =>
      event.id !== input.latestEvent.id &&
      isInboundEvent(event.eventType) &&
      compareCanonicalEventRecency(event, input.latestEvent) < 0 &&
      input.detailMaps.gmailMessageDetailBySourceEvidenceId.get(
        event.sourceEvidenceId,
      )?.gmailThreadId === latestThreadId,
  );
}

async function latestOutboundMatchesPendingReplySignal(input: {
  readonly persistence: Stage1PersistenceService;
  readonly contactId: string;
  readonly latestEvent: CanonicalEventRecord;
  readonly detailMaps: ProviderDetailMaps;
}): Promise<boolean> {
  if (!isHumanOutboundProjectionEvent(input.latestEvent)) {
    return false;
  }

  const pendingOutbounds =
    await input.persistence.repositories.pendingOutbounds.findForContact(
      input.contactId,
      {
        limit: Number.MAX_SAFE_INTEGER,
      },
    );
  const latestRfc822MessageId =
    input.detailMaps.gmailMessageDetailBySourceEvidenceId.get(
      input.latestEvent.sourceEvidenceId,
    )?.rfc822MessageId ?? null;
  const matchingPendingOutbound =
    pendingOutbounds.find(
      (pendingOutbound) =>
        pendingOutbound.reconciledEventId === input.latestEvent.id,
    ) ??
    (latestRfc822MessageId === null
      ? null
      : (pendingOutbounds.find(
          (pendingOutbound) =>
            pendingOutbound.reconciledEventId === null &&
            pendingOutbound.sentRfc822MessageId === latestRfc822MessageId,
        ) ?? null));

  return (matchingPendingOutbound?.inReplyToRfc822 ?? null) !== null;
}

export async function rebuildInboxProjectionForContact(
  persistence: Stage1PersistenceService,
  contactId: string,
): Promise<InboxProjectionRow | null> {
  const existing =
    await persistence.repositories.inboxProjection.findByContactId(contactId);
  // CanonicalEventRepository.listByContactId also returns audience rows for
  // timeline reads. Inbox state is anchored to the ledger owner, just like
  // live ingest, so audience-only events must never drive this projection.
  const events = (
    await persistence.repositories.canonicalEvents.listByContactId(contactId)
  ).filter((event) => event.contactId === contactId);
  const qualifyingEvents = events.filter((event) =>
    qualifiesForInboxProjection(event),
  );

  if (qualifyingEvents.some((event) => event.contactId !== contactId)) {
    throw new Error(
      "Inbox projection rebuild events must all belong to the requested contact.",
    );
  }

  if (qualifyingEvents.length === 0) {
    // Projection rows are FK-restricted by lastCanonicalEventId and must not
    // disappear from the inbox during a rebuild. The worker only upserts, so
    // returning null leaves an existing row untouched.
    return null;
  }

  const detailMaps = await loadProviderDetailMaps(
    persistence,
    qualifyingEvents.map((event) => event.sourceEvidenceId),
  );
  const latestEvent = qualifyingEvents.reduce<CanonicalEventRecord | null>(
    (latest, event) =>
      latest === null || compareCanonicalEventRecency(event, latest) > 0
        ? event
        : latest,
    null,
  );
  const snippetEvent = qualifyingEvents.reduce<CanonicalEventRecord | null>(
    (currentSnippetEvent, event) => {
      if (currentSnippetEvent === null) {
        return event;
      }

      const currentTierRank = tierRankForEventType(
        currentSnippetEvent.eventType,
      );
      const nextTierRank = tierRankForEventType(event.eventType);

      if (nextTierRank < currentTierRank) {
        return event;
      }

      if (nextTierRank > currentTierRank) {
        return currentSnippetEvent;
      }

      return compareCanonicalEventRecency(event, currentSnippetEvent) > 0
        ? event
        : currentSnippetEvent;
    },
    null,
  );

  if (latestEvent === null) {
    throw new Error(
      "Expected a qualifying event when rebuilding inbox projection.",
    );
  }
  if (snippetEvent === null) {
    throw new Error(
      "Expected a snippet event when rebuilding inbox projection.",
    );
  }
  let lastInboundAt: string | null = null;
  let lastOutboundAt: string | null = null;
  let lastActivityAt: string | null = null;

  for (const event of qualifyingEvents) {
    if (isHumanInboundProjectionEvent(event)) {
      lastInboundAt = newestTimestamp(lastInboundAt, event.occurredAt);
    }

    if (isHumanOutboundProjectionEvent(event)) {
      lastOutboundAt = newestTimestamp(lastOutboundAt, event.occurredAt);
    }

    lastActivityAt = newestTimestamp(lastActivityAt, event.occurredAt);
  }

  if (lastActivityAt === null) {
    return null;
  }

  const hasNewerInbound =
    lastInboundAt !== null &&
    existing !== null &&
    // A null stored lastInboundAt means this projection predates inbound
    // tracking. Backfilled history must not reopen it; only inbound newer
    // than the projection's known activity horizon may flip it to New.
    (existing.lastInboundAt !== null
      ? lastInboundAt > existing.lastInboundAt
      : lastInboundAt > existing.lastActivityAt);
  const latestOutboundIsInThreadReply =
    latestOutboundMatchesEarlierInboundThread({
      latestEvent,
      qualifyingEvents,
      detailMaps,
    }) ||
    (await latestOutboundMatchesPendingReplySignal({
      persistence,
      contactId,
      latestEvent,
      detailMaps,
    }));

  return persistence.saveInboxProjection({
    contactId,
    bucket: hasNewerInbound
      ? "New"
      : latestOutboundIsInThreadReply && existing?.bucket === "New"
        ? "Opened"
        : (existing?.bucket ??
          (isHumanInboundProjectionEvent(latestEvent) ? "New" : "Opened")),
    needsFollowUp: existing?.needsFollowUp ?? false,
    hasUnresolved: await contactHasUnresolved(persistence, contactId),
    lastInboundAt,
    lastOutboundAt,
    lastActivityAt,
    snippet: toInboxSnippetText(
      (await loadTwilioSmsSnippet(persistence, snippetEvent)) ??
        resolveInboxSnippet(snippetEvent, detailMaps),
    ),
    archivedAt: existing?.archivedAt ?? null,
    lastCanonicalEventId: latestEvent.id,
    lastEventType: latestEvent.eventType,
  });
}

function buildIdentityMissingAnchorExplanation(
  identity: NormalizedIdentityEvidence,
): string {
  if (identity.salesforceContactId !== null) {
    return `Salesforce Contact ID ${identity.salesforceContactId} did not resolve to an existing canonical contact.`;
  }

  return "No single safe contact match was available from the normalized email or phone evidence.";
}

function buildIdentityConflictExplanation(
  reasonCode: IdentityResolutionCase["reasonCode"],
): string {
  switch (reasonCode) {
    case "identity_multi_candidate":
      return "More than one canonical contact matched the normalized identity evidence.";
    case "identity_conflict":
      return "Normalized email and phone evidence resolved to different canonical contacts.";
    case "identity_anchor_mismatch":
      return "Salesforce Contact ID resolved safely, but weaker identity evidence points at a different canonical contact.";
    case "identity_missing_anchor":
      return "No safe canonical contact could be selected from the available identity evidence.";
    default:
      return "Identity evidence could not be safely resolved.";
  }
}

function buildRoutingExplanation(
  reasonCode: RoutingReviewCase["reasonCode"],
): string {
  switch (reasonCode) {
    case "routing_missing_membership":
      return "The contact is known, but no canonical membership context is available for routing.";
    case "routing_multiple_memberships":
      return "More than one canonical membership is plausible for this activity.";
    case "routing_context_conflict":
      return "Provider-supplied routing context conflicts with canonical membership state.";
    default:
      return "Routing could not be safely resolved.";
  }
}

function isSalesforceTaskCommunicationIntake(
  input: Pick<NormalizedCanonicalEventIntake, "sourceEvidence">,
): boolean {
  return (
    input.sourceEvidence.provider === "salesforce" &&
    input.sourceEvidence.providerRecordType === "task_communication"
  );
}

function buildSkippedNonVolunteerTaskExplanation(): string {
  return "Salesforce task communications for non-volunteer contacts are skipped in Stage 1.";
}

function buildSkippedZeroIdentitySignalsExplanation(): string {
  return "Message carries no identity signals (e.g. a self-addressed mailbox message); recorded as source evidence only, with no canonical event.";
}

function decideDuplicateCollapse(
  input: NormalizedCanonicalEventIntake,
): DuplicateCollapseDecision {
  const supportingProviders = new Set(
    (
      (input.supportingSources ?? []) as readonly SupportingSourceReference[]
    ).map((entry) => entry.provider),
  );
  const primaryProvider = input.sourceEvidence.provider;
  const { eventType } = input.canonicalEvent;

  if (eventType === "communication.email.outbound") {
    if (primaryProvider === "gmail" && supportingProviders.has("salesforce")) {
      return {
        outcome: "accepted",
        winner: {
          winnerReason: "gmail_wins_duplicate_collapse",
          notes:
            "Gmail remained the primary provenance winner over Salesforce for the same outbound one-to-one email.",
        },
      };
    }

    if (primaryProvider === "salesforce" && supportingProviders.has("gmail")) {
      return {
        outcome: "quarantined",
        reasonCode: "duplicate_collapse_conflict",
        explanation:
          "Gmail must win duplicate collapse when Gmail and Salesforce describe the same outbound one-to-one email.",
      };
    }
  }

  if (eventType === "communication.sms.outbound") {
    if (
      primaryProvider === "simpletexting" &&
      supportingProviders.has("salesforce")
    ) {
      return {
        outcome: "accepted",
        winner: {
          winnerReason: "simpletexting_wins_duplicate_collapse",
          notes:
            "SimpleTexting remained the primary provenance winner over Salesforce for the same outbound SMS.",
        },
      };
    }

    if (
      primaryProvider === "salesforce" &&
      supportingProviders.has("simpletexting")
    ) {
      return {
        outcome: "quarantined",
        reasonCode: "duplicate_collapse_conflict",
        explanation:
          "SimpleTexting must remain the primary transport winner when Salesforce also describes the same outbound SMS.",
      };
    }
  }

  if (
    primaryProvider === "salesforce" &&
    supportingProviders.size === 0 &&
    (eventType === "communication.email.outbound" ||
      eventType === "communication.sms.outbound")
  ) {
    return {
      outcome: "accepted",
      winner: {
        winnerReason: "salesforce_only_best_evidence",
        notes:
          "Salesforce was retained because no stronger transport evidence was attached.",
      },
    };
  }

  return {
    outcome: "accepted",
    winner: {
      winnerReason: "single_source",
      notes: null,
    },
  };
}

function createIdentityResolutionContext(
  persistence: Stage1PersistenceService,
): IdentityResolutionContext {
  const contactByIdCache = new Map<string, Promise<ContactRecord | null>>();
  const contactsByIdentityValueCache = new Map<
    string,
    Promise<readonly ContactRecord[]>
  >();
  const anchoredContactCache = new Map<string, Promise<ContactRecord | null>>();

  const loadContactById = (
    contactId: string,
  ): Promise<ContactRecord | null> => {
    const cached = contactByIdCache.get(contactId);

    if (cached !== undefined) {
      return cached;
    }

    const lookup = persistence.repositories.contacts.findById(contactId);
    contactByIdCache.set(contactId, lookup);
    return lookup;
  };

  return {
    persistence,

    async loadContactsForIdentityKind(kind, values) {
      const contactGroups = await Promise.all(
        uniqueStrings(values).map(async (normalizedValue) => {
          const cacheKey = `${kind}:${normalizedValue}`;
          const cached = contactsByIdentityValueCache.get(cacheKey);

          if (cached !== undefined) {
            return cached;
          }

          const lookup = (async () => {
            const identities =
              await persistence.repositories.contactIdentities.listByNormalizedValue(
                {
                  kind,
                  normalizedValue,
                },
              );
            const contacts = await Promise.all(
              uniqueStrings(
                identities.map((identity) => identity.contactId),
              ).map(loadContactById),
            );

            return uniqueById(
              contacts.filter(
                (contact: ContactRecord | null): contact is ContactRecord =>
                  contact !== null,
              ),
            );
          })();

          contactsByIdentityValueCache.set(cacheKey, lookup);
          return lookup;
        }),
      );

      return new Map(
        uniqueById(contactGroups.flat()).map(
          (contact) => [contact.id, contact] as const,
        ),
      );
    },

    findAnchoredContact(salesforceContactId) {
      const cached = anchoredContactCache.get(salesforceContactId);

      if (cached !== undefined) {
        return cached;
      }

      const lookup =
        persistence.repositories.contacts.findBySalesforceContactId(
          salesforceContactId,
        );
      anchoredContactCache.set(salesforceContactId, lookup);
      return lookup;
    },

    clear() {
      contactByIdCache.clear();
      contactsByIdentityValueCache.clear();
      anchoredContactCache.clear();
    },
  };
}

function isPureEmailOnlyConflict(input: {
  readonly contact: ContactRecord;
  readonly emailMatches: ContactLookupMap;
  readonly phoneMatches: ContactLookupMap;
  readonly volunteerMatches: ContactLookupMap;
}): boolean {
  return (
    input.contact.id.startsWith("contact:email:") &&
    input.contact.salesforceContactId === null &&
    input.emailMatches.has(input.contact.id) &&
    !input.phoneMatches.has(input.contact.id) &&
    !input.volunteerMatches.has(input.contact.id)
  );
}

async function autoMergeEmailOnlyConflictsIntoAnchored(
  context: IdentityResolutionContext,
  input: {
    readonly sourceEvidenceId: string;
    readonly openedAt: string;
    readonly normalizedIdentityValues: ReturnType<
      typeof buildNormalizedIdentityValues
    >;
    readonly anchoredContactId: string;
    readonly conflictingContacts: readonly ContactRecord[];
  },
): Promise<void> {
  for (const conflictingContact of input.conflictingContacts) {
    const mergeResult =
      await context.persistence.mergeEmailOnlyContactIntoAnchored({
        emailOnlyContactId: conflictingContact.id,
        anchoredContactId: input.anchoredContactId,
      });

    await recordEmailOnlyAutoMergeAuditOnce(context.persistence, {
      sourceEvidenceId: input.sourceEvidenceId,
      occurredAt: input.openedAt,
      normalizedIdentityValues: input.normalizedIdentityValues,
      emailOnlyContactId: conflictingContact.id,
      anchoredContactId: input.anchoredContactId,
      mergeResult,
    });
  }

  context.clear();
  await rebuildInboxProjectionForContact(
    context.persistence,
    input.anchoredContactId,
  );
}

async function resolveIdentityDecision(
  context: IdentityResolutionContext,
  sourceEvidenceId: string,
  openedAt: string,
  rawIdentity: NormalizedIdentityEvidence,
  provider: Provider,
  staffContext: StaffIdentityContext,
): Promise<IdentityResolutionDecision> {
  // D-067: a staff address is never evidence for which volunteer a message
  // belongs to. Split staff addresses off before matching.
  const { staffEmails, nonStaffEmails } = await splitStaffEmails(
    staffContext,
    rawIdentity.normalizedEmails,
  );
  const isSalesforceAnchored =
    rawIdentity.salesforceContactId !== null && provider === "salesforce";

  if (
    !isSalesforceAnchored &&
    staffEmails.length > 0 &&
    nonStaffEmails.length === 0 &&
    rawIdentity.normalizedPhones.length === 0 &&
    rawIdentity.volunteerIdPlainValues.length === 0
  ) {
    // Internal mail: a staff address is the only evidence. Resolve to the
    // staff contact (deterministic winner when the address sits on several
    // records) and open no case, so the message is written, not held.
    const staffMatches = uniqueById(
      Array.from(
        (
          await context.loadContactsForIdentityKind("email", staffEmails)
        ).values(),
      ),
    );

    if (staffMatches.length === 0) {
      return {
        outcome: "create_new_contact",
        normalizedEmail: requireValue(
          staffEmails[0],
          "Expected a staff email for staff-only identity evidence.",
        ),
        normalizedPhone: null,
      };
    }

    return {
      outcome: "resolved",
      contact: requireValue(
        await pickDeterministicContactWinner(context.persistence, staffMatches),
        "Expected a staff contact winner.",
      ),
      reviewInput: null,
    };
  }

  const identity: NormalizedIdentityEvidence =
    staffEmails.length === 0
      ? rawIdentity
      : { ...rawIdentity, normalizedEmails: [...nonStaffEmails] };
  const emailMatches = await context.loadContactsForIdentityKind(
    "email",
    identity.normalizedEmails,
  );
  const phoneMatches = await context.loadContactsForIdentityKind(
    "phone",
    identity.normalizedPhones,
  );
  const volunteerMatches = await context.loadContactsForIdentityKind(
    "volunteer_id_plain",
    identity.volunteerIdPlainValues,
  );
  const normalizedIdentityValues = buildNormalizedIdentityValues(identity);

  if (identity.salesforceContactId !== null && provider === "salesforce") {
    const anchored = await context.findAnchoredContact(
      identity.salesforceContactId,
    );

    if (anchored === null) {
      return {
        outcome: "needs_identity_review",
        reviewInput: identityAmbiguityInputSchema.parse({
          sourceEvidenceId,
          candidateContactIds: uniqueStrings([
            ...emailMatches.keys(),
            ...phoneMatches.keys(),
            ...volunteerMatches.keys(),
          ]),
          reasonCode: "identity_missing_anchor",
          openedAt,
          normalizedIdentityValues,
          anchoredContactId: null,
          explanation: buildIdentityMissingAnchorExplanation(identity),
        }),
      };
    }

    const conflictingContactIds = uniqueStrings(
      [
        ...emailMatches.keys(),
        ...phoneMatches.keys(),
        ...volunteerMatches.keys(),
      ].filter((contactId) => contactId !== anchored.id),
    );

    if (conflictingContactIds.length > 0) {
      const conflictingContacts = conflictingContactIds
        .map(
          (contactId) =>
            emailMatches.get(contactId) ??
            phoneMatches.get(contactId) ??
            volunteerMatches.get(contactId) ??
            null,
        )
        .filter((contact): contact is ContactRecord => contact !== null);
      const allConflictsArePureEmailOnly =
        conflictingContacts.length === conflictingContactIds.length &&
        conflictingContacts.every((contact) =>
          isPureEmailOnlyConflict({
            contact,
            emailMatches,
            phoneMatches,
            volunteerMatches,
          }),
        );

      // D-067: staff contacts open no identity cases.
      if (
        await isStaffContactRecord(
          context.persistence,
          staffContext,
          anchored,
        )
      ) {
        return {
          outcome: "resolved",
          contact: anchored,
          reviewInput: null,
        };
      }

      if (allConflictsArePureEmailOnly) {
        await autoMergeEmailOnlyConflictsIntoAnchored(context, {
          sourceEvidenceId,
          openedAt,
          normalizedIdentityValues,
          anchoredContactId: anchored.id,
          conflictingContacts,
        });

        return {
          outcome: "resolved",
          contact: anchored,
          reviewInput: null,
        };
      }

      return {
        outcome: "resolved",
        contact: anchored,
        reviewInput: identityAmbiguityInputSchema.parse({
          sourceEvidenceId,
          candidateContactIds: conflictingContactIds,
          reasonCode: "identity_anchor_mismatch",
          openedAt,
          normalizedIdentityValues,
          anchoredContactId: anchored.id,
          explanation: buildIdentityConflictExplanation(
            "identity_anchor_mismatch",
          ),
        }),
      };
    }

    return {
      outcome: "resolved",
      contact: anchored,
      reviewInput: null,
    };
  }

  const emailMatchesList = uniqueById(Array.from(emailMatches.values()));
  const phoneMatchesList = uniqueById(Array.from(phoneMatches.values()));

  if (emailMatchesList.length > 1) {
    const staffSentAnchor = await resolveStaffSentSingleAnchor(context, {
      staffContext,
      candidateEmails: identity.normalizedEmails,
    });

    if (staffSentAnchor !== null) {
      return {
        outcome: "resolved",
        contact: staffSentAnchor,
        reviewInput: null,
      };
    }

    return {
      outcome: "needs_identity_review",
      reviewInput: identityAmbiguityInputSchema.parse({
        sourceEvidenceId,
        candidateContactIds: emailMatchesList.map((contact) => contact.id),
        reasonCode: "identity_multi_candidate",
        openedAt,
        normalizedIdentityValues,
        anchoredContactId: null,
        explanation: buildIdentityConflictExplanation(
          "identity_multi_candidate",
        ),
      }),
    };
  }

  if (emailMatchesList.length === 1) {
    const emailContact = requireValue(
      emailMatchesList[0],
      "Expected a single email-matched contact.",
    );

    if (
      phoneMatchesList.length === 0 ||
      (phoneMatchesList.length === 1 &&
        requireValue(
          phoneMatchesList[0],
          "Expected a single phone-matched contact.",
        ).id === emailContact.id)
    ) {
      return {
        outcome: "resolved",
        contact: emailContact,
        reviewInput: null,
      };
    }

    const candidateContactIds = uniqueStrings([
      emailContact.id,
      ...phoneMatchesList.map((contact) => contact.id),
    ]);

    return {
      outcome: "needs_identity_review",
      reviewInput: identityAmbiguityInputSchema.parse({
        sourceEvidenceId,
        candidateContactIds,
        reasonCode:
          phoneMatchesList.length === 1
            ? "identity_conflict"
            : "identity_multi_candidate",
        openedAt,
        normalizedIdentityValues,
        anchoredContactId: null,
        explanation: buildIdentityConflictExplanation(
          phoneMatchesList.length === 1
            ? "identity_conflict"
            : "identity_multi_candidate",
        ),
      }),
    };
  }

  if (phoneMatchesList.length > 1) {
    return {
      outcome: "needs_identity_review",
      reviewInput: identityAmbiguityInputSchema.parse({
        sourceEvidenceId,
        candidateContactIds: phoneMatchesList.map((contact) => contact.id),
        reasonCode: "identity_multi_candidate",
        openedAt,
        normalizedIdentityValues,
        anchoredContactId: null,
        explanation: buildIdentityConflictExplanation(
          "identity_multi_candidate",
        ),
      }),
    };
  }

  if (phoneMatchesList.length === 1) {
    const phoneContact = requireValue(
      phoneMatchesList[0],
      "Expected a single phone-matched contact.",
    );

    return {
      outcome: "resolved",
      contact: phoneContact,
      reviewInput: null,
    };
  }

  if (identity.normalizedEmails.length > 1) {
    return {
      outcome: "needs_identity_review",
      reviewInput: identityAmbiguityInputSchema.parse({
        sourceEvidenceId,
        candidateContactIds: [],
        reasonCode: "identity_multi_candidate",
        openedAt,
        normalizedIdentityValues,
        anchoredContactId: null,
        explanation:
          "More than one external email participant was present and no safe canonical contact could be selected.",
      }),
    };
  }

  const fallbackNormalizedEmail = identity.normalizedEmails[0] ?? null;
  const fallbackNormalizedPhone = identity.normalizedPhones[0] ?? null;

  if (fallbackNormalizedEmail !== null || fallbackNormalizedPhone !== null) {
    return {
      outcome: "create_new_contact",
      normalizedEmail: fallbackNormalizedEmail,
      normalizedPhone: fallbackNormalizedPhone,
    };
  }

  return {
    outcome: "needs_identity_review",
    reviewInput: identityAmbiguityInputSchema.parse({
      sourceEvidenceId,
      candidateContactIds: uniqueStrings(Array.from(volunteerMatches.keys())),
      reasonCode: "identity_missing_anchor",
      openedAt,
      normalizedIdentityValues,
      anchoredContactId: null,
      explanation: buildIdentityMissingAnchorExplanation(identity),
    }),
  };
}

/**
 * D-067 decision 1: a staff-sent message with several volunteers on it is
 * written to the first To recipient (else Cc) whose address matches exactly
 * one contact. Returns null when the message is not staff-sent or that
 * recipient's own address is ambiguous (a genuine volunteer question).
 */
async function resolveStaffSentSingleAnchor(
  context: IdentityResolutionContext,
  input: {
    readonly staffContext: StaffIdentityContext;
    readonly candidateEmails: readonly string[];
  },
): Promise<ContactRecord | null> {
  const anchorOrder = await resolveStaffSentAnchorOrder(input.staffContext);

  if (anchorOrder === null) {
    return null;
  }

  const candidates = new Set(input.candidateEmails);

  for (const email of anchorOrder) {
    if (!candidates.has(email)) {
      continue;
    }

    const matches = uniqueById(
      Array.from(
        (await context.loadContactsForIdentityKind("email", [email])).values(),
      ),
    );

    if (matches.length === 0) {
      continue;
    }

    return matches.length === 1 ? (matches[0] ?? null) : null;
  }

  return null;
}

async function resolveRoutingDecision(
  persistence: Stage1PersistenceService,
  input: {
    readonly contactId: string;
    readonly sourceEvidenceId: string;
    readonly openedAt: string;
    readonly routing:
      | NonNullable<NormalizedCanonicalEventIntake["routing"]>
      | undefined;
  },
): Promise<RoutingResolutionDecision> {
  if (!input.routing?.required) {
    return {
      outcome: "clear",
      reviewInput: null,
    };
  }

  const memberships =
    await persistence.repositories.contactMemberships.listByContactId(
      input.contactId,
    );

  if (memberships.length === 0) {
    return {
      outcome: "needs_routing_review",
      reviewInput: routingAmbiguityInputSchema.parse({
        contactId: input.contactId,
        sourceEvidenceId: input.sourceEvidenceId,
        reasonCode: "routing_missing_membership",
        openedAt: input.openedAt,
        candidateMembershipIds: [],
        explanation: buildRoutingExplanation("routing_missing_membership"),
      }),
    };
  }

  const { projectId, expeditionId } = input.routing;
  const hasExplicitContext = projectId !== null || expeditionId !== null;

  if (hasExplicitContext) {
    const matchingMemberships = memberships.filter((membership) => {
      if (projectId !== null && membership.projectId !== projectId) {
        return false;
      }

      if (expeditionId !== null && membership.expeditionId !== expeditionId) {
        return false;
      }

      return true;
    });

    if (matchingMemberships.length === 1) {
      return {
        outcome: "clear",
        reviewInput: null,
      };
    }

    if (matchingMemberships.length > 1) {
      return {
        outcome: "needs_routing_review",
        reviewInput: routingAmbiguityInputSchema.parse({
          contactId: input.contactId,
          sourceEvidenceId: input.sourceEvidenceId,
          reasonCode: "routing_multiple_memberships",
          openedAt: input.openedAt,
          candidateMembershipIds: matchingMemberships.map(
            (membership) => membership.id,
          ),
          explanation: buildRoutingExplanation("routing_multiple_memberships"),
        }),
      };
    }

    return {
      outcome: "needs_routing_review",
      reviewInput: routingAmbiguityInputSchema.parse({
        contactId: input.contactId,
        sourceEvidenceId: input.sourceEvidenceId,
        reasonCode: "routing_context_conflict",
        openedAt: input.openedAt,
        candidateMembershipIds: memberships.map((membership) => membership.id),
        explanation: buildRoutingExplanation("routing_context_conflict"),
      }),
    };
  }

  if (memberships.length === 1) {
    return {
      outcome: "clear",
      reviewInput: null,
    };
  }

  return {
    outcome: "needs_routing_review",
    reviewInput: routingAmbiguityInputSchema.parse({
      contactId: input.contactId,
      sourceEvidenceId: input.sourceEvidenceId,
      reasonCode: "routing_multiple_memberships",
      openedAt: input.openedAt,
      candidateMembershipIds: memberships.map((membership) => membership.id),
      explanation: buildRoutingExplanation("routing_multiple_memberships"),
    }),
  };
}

async function resolveNonVolunteerSalesforceTaskSkip(
  persistence: Stage1PersistenceService,
  context: IdentityResolutionContext,
  input: Pick<
    NormalizedCanonicalEventIntake,
    "identity" | "salesforceEventContext" | "sourceEvidence"
  >,
): Promise<
  | {
      readonly outcome: "continue";
    }
  | {
      readonly outcome: "skipped";
      readonly whoId: string;
    }
> {
  if (!isSalesforceTaskCommunicationIntake(input)) {
    return {
      outcome: "continue",
    };
  }

  const whoId =
    input.identity.salesforceContactId ??
    input.salesforceEventContext?.salesforceContactId ??
    null;

  if (whoId === null) {
    return {
      outcome: "continue",
    };
  }

  const anchoredContact = await context.findAnchoredContact(whoId);

  if (anchoredContact === null) {
    return {
      outcome: "skipped",
      whoId,
    };
  }

  const memberships =
    await persistence.repositories.contactMemberships.listByContactId(
      anchoredContact.id,
    );

  if (memberships.length > 0) {
    return {
      outcome: "continue",
    };
  }

  return {
    outcome: "skipped",
    whoId,
  };
}

async function listOpenIdentityCasesForContact(
  persistence: Stage1PersistenceService,
  contactId: string,
): Promise<readonly IdentityResolutionCase[]> {
  const casesByReason = await Promise.all(
    identityResolutionReasonCodeValues.map((reasonCode) =>
      persistence.repositories.identityResolutionQueue.listOpenByReasonCode(
        reasonCode,
      ),
    ),
  );

  return uniqueById(
    casesByReason
      .flat()
      .filter((record) => record.anchoredContactId === contactId),
  );
}

async function listOpenRoutingCasesForContact(
  persistence: Stage1PersistenceService,
  contactId: string,
): Promise<readonly RoutingReviewCase[]> {
  const casesByReason = await Promise.all(
    routingReviewReasonCodeValues.map((reasonCode) =>
      persistence.repositories.routingReviewQueue.listOpenByReasonCode(
        reasonCode,
      ),
    ),
  );

  return uniqueById(
    casesByReason.flat().filter((record) => record.contactId === contactId),
  );
}

async function contactHasUnresolved(
  persistence: Stage1PersistenceService,
  contactId: string,
): Promise<boolean> {
  const [identityCases, routingCases] = await Promise.all([
    listOpenIdentityCasesForContact(persistence, contactId),
    listOpenRoutingCasesForContact(persistence, contactId),
  ]);

  return identityCases.length > 0 || routingCases.length > 0;
}

async function recordQuarantineAuditOnce(
  persistence: Stage1PersistenceService,
  input: {
    readonly entityType: string;
    readonly entityId: string;
    readonly occurredAt: string;
    readonly reasonCode: QuarantineReasonCode;
    readonly action: string;
    readonly metadataJson: Record<string, unknown>;
  },
): Promise<AuditEvidenceRecord> {
  const policyCode = `stage1.quarantine.${input.reasonCode}`;
  const existingRecords =
    await persistence.repositories.auditEvidence.listByEntity({
      entityType: input.entityType,
      entityId: input.entityId,
    });
  const existingRecord = existingRecords.find(
    (record) => record.policyCode === policyCode,
  );

  if (existingRecord !== undefined) {
    return existingRecord;
  }

  return persistence.recordAuditEvidence({
    id: buildQuarantineAuditId(
      input.entityType,
      input.entityId,
      input.reasonCode,
    ),
    actorType: "system",
    actorId: "stage1-normalization",
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    occurredAt: input.occurredAt,
    result: "recorded",
    policyCode,
    metadataJson: input.metadataJson,
  });
}

async function recordEmailOnlyAutoMergeAuditOnce(
  persistence: Stage1PersistenceService,
  input: {
    readonly sourceEvidenceId: string;
    readonly occurredAt: string;
    readonly normalizedIdentityValues: ReturnType<
      typeof buildNormalizedIdentityValues
    >;
    readonly emailOnlyContactId: string;
    readonly anchoredContactId: string;
    readonly mergeResult: {
      readonly canonicalEventsRepointed: number;
      readonly timelineRowsRepointed: number;
      readonly notesRepointed: number;
      readonly routingRowsRepointed: number;
      readonly identityCasesRepointed: number;
      readonly audienceRowsRepointed: number;
    };
  },
): Promise<AuditEvidenceRecord> {
  const entityType = "contact_merge";
  const entityId = `${input.emailOnlyContactId}->${input.anchoredContactId}`;
  const policyCode =
    "stage1.identity.auto_merge_email_only_into_salesforce_anchored";
  const existingRecords =
    await persistence.repositories.auditEvidence.listByEntity({
      entityType,
      entityId,
    });
  const existingRecord = existingRecords.find(
    (record) => record.policyCode === policyCode,
  );

  if (existingRecord !== undefined) {
    return existingRecord;
  }

  return persistence.recordAuditEvidence({
    id: buildEmailOnlyAutoMergeAuditId(
      input.emailOnlyContactId,
      input.anchoredContactId,
    ),
    actorType: "system",
    actorId: "stage1-normalization",
    action: "auto_merge_email_only_contact",
    entityType,
    entityId,
    occurredAt: input.occurredAt,
    result: "recorded",
    policyCode,
    metadataJson: {
      sourceEvidenceId: input.sourceEvidenceId,
      emailOnlyContactId: input.emailOnlyContactId,
      anchoredContactId: input.anchoredContactId,
      normalizedIdentityValues: input.normalizedIdentityValues,
      canonicalEventsRepointed: input.mergeResult.canonicalEventsRepointed,
      timelineRowsRepointed: input.mergeResult.timelineRowsRepointed,
      notesRepointed: input.mergeResult.notesRepointed,
      routingRowsRepointed: input.mergeResult.routingRowsRepointed,
      identityCasesRepointed: input.mergeResult.identityCasesRepointed,
      audienceRowsRepointed: input.mergeResult.audienceRowsRepointed,
    },
  });
}

async function recordSkipAuditOnce(
  persistence: Stage1PersistenceService,
  input: {
    readonly entityType: string;
    readonly entityId: string;
    readonly occurredAt: string;
    readonly action:
      | "skipped_non_volunteer_task"
      | "skipped_zero_identity_signals";
    readonly metadataJson: Record<string, unknown>;
  },
): Promise<AuditEvidenceRecord> {
  const policyCode = `stage1.skip.${input.action}`;
  const existingRecords =
    await persistence.repositories.auditEvidence.listByEntity({
      entityType: input.entityType,
      entityId: input.entityId,
    });
  const existingRecord = existingRecords.find(
    (record) => record.policyCode === policyCode,
  );

  if (existingRecord !== undefined) {
    return existingRecord;
  }

  return persistence.recordAuditEvidence({
    id: buildSkipAuditId(input.entityType, input.entityId, input.action),
    actorType: "system",
    actorId: "stage1-normalization",
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    occurredAt: input.occurredAt,
    result: "recorded",
    policyCode,
    metadataJson: input.metadataJson,
  });
}

async function upsertProjectAndExpeditionDimensions(
  persistence: Stage1PersistenceService,
  input: {
    readonly projectDimensions: readonly ProjectDimensionRecord[];
    readonly expeditionDimensions: readonly ExpeditionDimensionRecord[];
  },
): Promise<void> {
  for (const projectDimension of uniqueByKey(
    input.projectDimensions,
    (record) => record.projectId,
  )) {
    await persistence.upsertProjectDimension(
      projectDimensionSchema.parse(projectDimension),
    );
  }

  for (const expeditionDimension of uniqueByKey(
    input.expeditionDimensions,
    (record) => record.expeditionId,
  )) {
    await persistence.upsertExpeditionDimension(
      expeditionDimensionSchema.parse(expeditionDimension),
    );
  }
}

async function upsertProviderPresentationDetails(
  persistence: Stage1PersistenceService,
  input: Pick<
    NormalizedCanonicalEventIntake,
    | "gmailMessageDetail"
    | "salesforceCommunicationDetail"
    | "simpleTextingMessageDetail"
    | "mailchimpCampaignActivityDetail"
    | "manualNoteDetail"
    | "salesforceEventContext"
    | "projectDimensions"
    | "expeditionDimensions"
  >,
  options?: {
    readonly allowDuplicateGmailMessageDetailOverwrite?: boolean;
  },
): Promise<void> {
  await upsertProjectAndExpeditionDimensions(persistence, {
    projectDimensions: input.projectDimensions ?? [],
    expeditionDimensions: input.expeditionDimensions ?? [],
  });

  if (
    input.gmailMessageDetail !== undefined &&
    (options?.allowDuplicateGmailMessageDetailOverwrite ?? true)
  ) {
    await persistence.upsertGmailMessageDetail(
      gmailMessageDetailSchema.parse(input.gmailMessageDetail),
    );
  }

  if (input.salesforceCommunicationDetail !== undefined) {
    await persistence.upsertSalesforceCommunicationDetail(
      salesforceCommunicationDetailSchema.parse(
        input.salesforceCommunicationDetail,
      ),
    );
  }

  if (input.simpleTextingMessageDetail !== undefined) {
    await persistence.upsertSimpleTextingMessageDetail(
      simpleTextingMessageDetailSchema.parse(input.simpleTextingMessageDetail),
    );
  }

  if (input.mailchimpCampaignActivityDetail !== undefined) {
    await persistence.upsertMailchimpCampaignActivityDetail(
      mailchimpCampaignActivityDetailSchema.parse(
        input.mailchimpCampaignActivityDetail,
      ),
    );
  }

  if (input.manualNoteDetail !== undefined) {
    await persistence.upsertManualNoteDetail(
      manualNoteDetailSchema.parse(input.manualNoteDetail),
    );
  }

  if (input.salesforceEventContext !== undefined) {
    await persistence.upsertSalesforceEventContext(
      salesforceEventContextSchema.parse(input.salesforceEventContext),
    );
  }
}

async function upsertMissingDuplicateGmailMessageDetail(
  persistence: Stage1PersistenceService,
  gmailMessageDetail: NormalizedCanonicalEventIntake["gmailMessageDetail"],
): Promise<void> {
  if (gmailMessageDetail === undefined) {
    return;
  }

  const existingDetails =
    await persistence.repositories.gmailMessageDetails.listBySourceEvidenceIds([
      gmailMessageDetail.sourceEvidenceId,
    ]);

  if (existingDetails.length > 0) {
    return;
  }

  await persistence.upsertGmailMessageDetail(
    gmailMessageDetailSchema.parse(gmailMessageDetail),
  );
}

export function createStage1NormalizationService(
  persistence: Stage1PersistenceService,
): Stage1NormalizationService {
  const identityResolutionContext =
    createIdentityResolutionContext(persistence);
  const service: Stage1NormalizationService = {
    persistence,

    async recordNormalizedSourceEvidence(input) {
      const parsed = normalizedSourceEvidenceIntakeSchema.parse(input);
      const result = await persistence.recordSourceEvidence(
        parsed.sourceEvidence,
      );

      if (result.outcome === "conflict") {
        const auditEvidence = await recordQuarantineAuditOnce(persistence, {
          entityType: "source_evidence",
          entityId: `${parsed.sourceEvidence.provider}:${parsed.sourceEvidence.providerRecordType}:${parsed.sourceEvidence.providerRecordId}`,
          occurredAt: parsed.sourceEvidence.receivedAt,
          reasonCode: "replay_checksum_mismatch",
          action: "quarantine_source_evidence",
          metadataJson: {
            incomingId: parsed.sourceEvidence.id,
            incomingIdempotencyKey: parsed.sourceEvidence.idempotencyKey,
            conflictingRecordIds: result.conflictingRecords.map(
              (record) => record.id,
            ),
            conflictReason: result.reason,
          },
        });

        return {
          outcome: "quarantined",
          incoming: parsed.sourceEvidence,
          conflictingRecords: result.conflictingRecords,
          reasonCode: "replay_checksum_mismatch",
          auditEvidence,
        };
      }

      return {
        outcome: result.outcome,
        record: result.record,
        auditEvidence: null,
      };
    },

    async upsertNormalizedContactGraph(input) {
      const parsed = normalizedContactGraphUpsertInputSchema.parse(input);
      assertVolunteerScopedSalesforceContactGraph(parsed);
      const contact = await persistence.upsertCanonicalContact(
        contactSchema.parse(parsed.contact),
      );
      const shouldFilterSalesforceAliasEmails = parsed.identities.some(
        (identity) =>
          identity.source === "salesforce" && identity.kind === "email",
      );
      const internalProjectAliasSet = !shouldFilterSalesforceAliasEmails
        ? null
        : new Set(
            await persistence.repositories.projectDimensions.listAllProjectAliases(),
          );

      const identities: ContactIdentityRecord[] = [];
      for (const identity of parsed.identities) {
        const parsedIdentity = contactIdentitySchema.parse(identity);

        if (parsedIdentity.contactId !== parsed.contact.id) {
          throw new Error(
            `Contact identity ${parsedIdentity.id} does not belong to contact ${parsed.contact.id}.`,
          );
        }

        // Brief 2026-06-03: skip Salesforce-owned internal project aliases so
        // contact_identities cannot hijack outbound actor labels.
        if (
          parsedIdentity.source === "salesforce" &&
          parsedIdentity.kind === "email" &&
          internalProjectAliasSet?.has(parsedIdentity.normalizedValue)
        ) {
          continue;
        }

        identities.push(
          await persistence.upsertContactIdentity({
            ...parsedIdentity,
            contactId: contact.id,
          }),
        );
      }

      await upsertProjectAndExpeditionDimensions(persistence, {
        projectDimensions: parsed.projectDimensions,
        expeditionDimensions: parsed.expeditionDimensions,
      });

      const memberships: ContactMembershipRecord[] = [];
      for (const membership of parsed.memberships) {
        const parsedMembership = contactMembershipSchema.parse(membership);

        if (parsedMembership.contactId !== parsed.contact.id) {
          throw new Error(
            `Contact membership ${parsedMembership.id} does not belong to contact ${parsed.contact.id}.`,
          );
        }

        memberships.push(
          await persistence.upsertContactMembership({
            ...parsedMembership,
            contactId: contact.id,
          }),
        );
      }
      identityResolutionContext.clear();

      return {
        contact,
        identities,
        memberships,
      };
    },

    async ensureCanonicalContactForEmail(input) {
      const normalizedEmail = normalizeEmailAddress(input.emailAddress);
      const observedDisplayName = normalizeContactDisplayName(
        input.observedDisplayName,
      );

      if (normalizedEmail === null) {
        throw new Error("Cannot ensure a canonical contact without an email.");
      }

      const identities =
        await persistence.repositories.contactIdentities.listByNormalizedValue({
          kind: "email",
          normalizedValue: normalizedEmail,
        });
      const existingContacts = uniqueById(
        (
          await Promise.all(
            uniqueStrings(identities.map((identity) => identity.contactId)).map(
              (contactId) =>
                persistence.repositories.contacts.findById(contactId),
            ),
          )
        ).filter(
          (contact: ContactRecord | null): contact is ContactRecord =>
            contact !== null,
        ),
      );

      if (existingContacts.length > 0) {
        const [existingContact] = existingContacts;

        if (existingContact === undefined) {
          throw new Error(
            "Expected an existing contact when normalized email matches.",
          );
        }

        if (existingContacts.length > 1) {
          throw new CanonicalContactAmbiguityError({
            normalizedEmail,
            candidateContactIds: existingContacts.map((contact) => contact.id),
          });
        }

        if (
          shouldReplaceObservedDisplayName({
            contact: existingContact,
            observedDisplayName,
          })
        ) {
          return persistence.repositories.contacts.upsert({
            ...existingContact,
            displayName: observedDisplayName ?? existingContact.displayName,
            updatedAt: input.createdAt ?? new Date().toISOString(),
          });
        }

        return existingContact;
      }

      return (
        await service.upsertNormalizedContactGraph(
          buildSyntheticContactGraphInput({
            normalizedEmail,
            normalizedPhone: null,
            createdAt: input.createdAt ?? new Date().toISOString(),
            source: input.source ?? "manual",
            observedDisplayName,
          }),
        )
      ).contact;
    },

    async saveIdentityAmbiguityCase(input) {
      const parsed = identityAmbiguityInputSchema.parse(input);
      const caseRecord = await persistence.saveIdentityResolutionCase({
        id: buildIdentityCaseId(parsed.sourceEvidenceId, parsed.reasonCode),
        ...parsed,
      });
      const inboxProjection =
        parsed.anchoredContactId === null
          ? null
          : await service.refreshInboxReviewOverlay({
              contactId: parsed.anchoredContactId,
            });

      return {
        caseRecord,
        inboxProjection,
      };
    },

    async saveRoutingAmbiguityCase(input) {
      const parsed = routingAmbiguityInputSchema.parse(input);
      const caseRecord = await persistence.saveRoutingReviewCase({
        id: buildRoutingCaseId(
          parsed.sourceEvidenceId,
          parsed.contactId,
          parsed.reasonCode,
        ),
        ...parsed,
      });
      const inboxProjection = await service.refreshInboxReviewOverlay({
        contactId: parsed.contactId,
      });

      return {
        caseRecord,
        inboxProjection,
      };
    },

    async applyTimelineProjection(input) {
      const parsed = timelineProjectionApplyInputSchema.parse(input);

      return persistence.saveTimelineProjection({
        id: buildTimelineProjectionId(parsed.canonicalEvent.id),
        contactId: parsed.canonicalEvent.contactId,
        canonicalEventId: parsed.canonicalEvent.id,
        occurredAt: parsed.canonicalEvent.occurredAt,
        sortKey: buildTimelineSortKey(
          parsed.canonicalEvent.id,
          parsed.canonicalEvent.occurredAt,
          parsed.canonicalEvent.eventType,
        ),
        eventType: parsed.canonicalEvent.eventType,
        summary: parsed.summary,
        channel: parsed.canonicalEvent.channel,
        primaryProvider: parsed.canonicalEvent.provenance.primaryProvider,
        reviewState: parsed.canonicalEvent.reviewState,
      });
    },

    async applyInboxProjection(input) {
      const parsed = inboxProjectionApplyInputSchema.parse(input);

      if (!qualifiesForInboxProjection(parsed.canonicalEvent)) {
        return persistence.repositories.inboxProjection.findByContactId(
          parsed.canonicalEvent.contactId,
        );
      }

      const existing =
        await persistence.repositories.inboxProjection.findByContactId(
          parsed.canonicalEvent.contactId,
        );
      const hasUnresolved = await contactHasUnresolved(
        persistence,
        parsed.canonicalEvent.contactId,
      );
      const projection = reduceInboxProjection({
        existing,
        canonicalEvent: parsed.canonicalEvent,
        snippet: parsed.snippet,
        hasUnresolved,
      });

      return projection === null
        ? null
        : persistence.saveInboxProjection(projection);
    },

    async refreshInboxReviewOverlay(input) {
      const parsed = inboxReviewOverlayRefreshInputSchema.parse(input);
      const existing =
        await persistence.repositories.inboxProjection.findByContactId(
          parsed.contactId,
        );

      if (existing === null) {
        return null;
      }

      const hasUnresolved = await contactHasUnresolved(
        persistence,
        parsed.contactId,
      );

      if (existing.hasUnresolved === hasUnresolved) {
        return existing;
      }

      return persistence.saveInboxProjection({
        ...existing,
        hasUnresolved,
      });
    },

    updateSyncState(input) {
      const parsed = syncStateUpdateInputSchema.parse(input);

      return persistence.saveSyncState(parsed.syncState);
    },

    async applyNormalizedCanonicalEvent(input, options) {
      const parsed = normalizedCanonicalEventIntakeSchema.parse(input);
      const sourceEvidenceResult = await service.recordNormalizedSourceEvidence(
        {
          sourceEvidence: parsed.sourceEvidence,
        },
      );

      if (sourceEvidenceResult.outcome === "quarantined") {
        return {
          outcome: "quarantined",
          sourceEvidence: parsed.sourceEvidence,
          reasonCode: sourceEvidenceResult.reasonCode,
          explanation:
            "The incoming source evidence replay conflicted with previously recorded evidence.",
          existingCanonicalEvent: null,
          auditEvidence: sourceEvidenceResult.auditEvidence,
        };
      }

      if (
        sourceEvidenceResult.outcome === "duplicate" &&
        options?.overwriteDuplicateGmailMessageDetail === false
      ) {
        await upsertMissingDuplicateGmailMessageDetail(
          persistence,
          parsed.gmailMessageDetail,
        );

        const existingCanonicalEvent =
          await persistence.findCanonicalEventByIdempotencyKey(
            parsed.canonicalEvent.idempotencyKey,
          );

        if (
          existingCanonicalEvent !== null &&
          findCanonicalEventForSourceEvidence(
            [existingCanonicalEvent],
            sourceEvidenceResult.record.id,
          ) !== null
        ) {
          const existingTimelineProjection =
            await persistence.repositories.timelineProjection.findByCanonicalEventId(
              existingCanonicalEvent.id,
            );
          const timelineProjection =
            existingTimelineProjection ??
            (await service.applyTimelineProjection({
              canonicalEvent: existingCanonicalEvent,
              summary: parsed.canonicalEvent.summary,
            }));
          const inboxProjection = qualifiesForInboxProjection(
            existingCanonicalEvent,
          )
            ? await persistence.repositories.inboxProjection.findByContactId(
                existingCanonicalEvent.contactId,
              )
            : await service.refreshInboxReviewOverlay({
                contactId: existingCanonicalEvent.contactId,
              });

          return {
            outcome: "duplicate",
            sourceEvidence: sourceEvidenceResult.record,
            canonicalEvent: existingCanonicalEvent,
            timelineProjection,
            inboxProjection,
            identityCase: null,
            routingCase: null,
            auditEvidence: null,
          };
        }
      }

      const nonVolunteerTaskDecision =
        await resolveNonVolunteerSalesforceTaskSkip(
          persistence,
          identityResolutionContext,
          parsed,
        );

      if (nonVolunteerTaskDecision.outcome === "skipped") {
        const auditEvidence = await recordSkipAuditOnce(persistence, {
          entityType: "source_evidence",
          entityId: sourceEvidenceResult.record.id,
          occurredAt: parsed.sourceEvidence.receivedAt,
          action: "skipped_non_volunteer_task",
          metadataJson: {
            salesforceTaskId: parsed.sourceEvidence.providerRecordId,
            whoId: nonVolunteerTaskDecision.whoId,
          },
        });

        return {
          outcome: "skipped",
          sourceEvidence: sourceEvidenceResult.record,
          reasonCode: "skipped_non_volunteer_task",
          explanation: buildSkippedNonVolunteerTaskExplanation(),
          auditEvidence,
        };
      }

      // Zero identity signals — e.g. a self-addressed mailbox message where the
      // From header and the sole recipient both resolve to the monitored mailbox
      // (#461). Such a record has no external participant to anchor on. Rather
      // than throw and silently drop it, record source evidence + a skip-audit
      // row and defer: no canonical event, no identity-review case, no inbox
      // projection. Applies to every provider.
      if (
        parsed.identity.normalizedEmails.length === 0 &&
        parsed.identity.normalizedPhones.length === 0 &&
        parsed.identity.volunteerIdPlainValues.length === 0 &&
        parsed.identity.salesforceContactId === null
      ) {
        const auditEvidence = await recordSkipAuditOnce(persistence, {
          entityType: "source_evidence",
          entityId: sourceEvidenceResult.record.id,
          occurredAt: parsed.sourceEvidence.receivedAt,
          action: "skipped_zero_identity_signals",
          metadataJson: {
            provider: parsed.sourceEvidence.provider,
            providerRecordType: parsed.sourceEvidence.providerRecordType,
            providerRecordId: parsed.sourceEvidence.providerRecordId,
          },
        });

        console.info(
          JSON.stringify({
            event: "stage1.normalize.deferred",
            reason: "zero_identity_signals",
            provider: parsed.sourceEvidence.provider,
            providerRecordType: parsed.sourceEvidence.providerRecordType,
            providerRecordId: parsed.sourceEvidence.providerRecordId,
          }),
        );

        return {
          outcome: "skipped",
          sourceEvidence: sourceEvidenceResult.record,
          reasonCode: "skipped_zero_identity_signals",
          explanation: buildSkippedZeroIdentitySignalsExplanation(),
          auditEvidence,
        };
      }

      await upsertProviderPresentationDetails(
        persistence,
        {
          gmailMessageDetail: parsed.gmailMessageDetail,
          salesforceCommunicationDetail: parsed.salesforceCommunicationDetail,
          simpleTextingMessageDetail: parsed.simpleTextingMessageDetail,
          mailchimpCampaignActivityDetail:
            parsed.mailchimpCampaignActivityDetail,
          manualNoteDetail: parsed.manualNoteDetail,
          salesforceEventContext: parsed.salesforceEventContext,
          projectDimensions: parsed.projectDimensions,
          expeditionDimensions: parsed.expeditionDimensions,
        },
        {
          allowDuplicateGmailMessageDetailOverwrite:
            sourceEvidenceResult.outcome !== "duplicate" ||
            (options?.overwriteDuplicateGmailMessageDetail ?? true),
        },
      );

      const duplicateCollapseDecision = decideDuplicateCollapse(parsed);

      if (duplicateCollapseDecision.outcome === "quarantined") {
        const auditEvidence = await recordQuarantineAuditOnce(persistence, {
          entityType: "canonical_event",
          entityId: parsed.canonicalEvent.idempotencyKey,
          occurredAt: parsed.sourceEvidence.receivedAt,
          reasonCode: duplicateCollapseDecision.reasonCode,
          action: "quarantine_duplicate_collapse",
          metadataJson: {
            canonicalEventId: parsed.canonicalEvent.id,
            eventType: parsed.canonicalEvent.eventType,
            primaryProvider: parsed.sourceEvidence.provider,
            supportingProviders: (
              parsed.supportingSources as readonly SupportingSourceReference[]
            ).map((entry) => entry.provider),
          },
        });

        return {
          outcome: "quarantined",
          sourceEvidence: sourceEvidenceResult.record,
          reasonCode: duplicateCollapseDecision.reasonCode,
          explanation: duplicateCollapseDecision.explanation,
          existingCanonicalEvent: null,
          auditEvidence,
        };
      }

      const identityDecision = await resolveIdentityDecision(
        identityResolutionContext,
        sourceEvidenceResult.record.id,
        parsed.sourceEvidence.receivedAt,
        parsed.identity,
        parsed.sourceEvidence.provider,
        createStaffIdentityContext(persistence, parsed.gmailMessageDetail),
      );

      if (identityDecision.outcome === "needs_identity_review") {
        const { caseRecord } = await service.saveIdentityAmbiguityCase(
          identityDecision.reviewInput,
        );

        return {
          outcome: "needs_identity_review",
          sourceEvidence: sourceEvidenceResult.record,
          identityCase: caseRecord,
          auditEvidence: null,
        };
      }

      const resolvedContact =
        identityDecision.outcome === "create_new_contact"
          ? (
              await service.upsertNormalizedContactGraph(
                buildSyntheticContactGraphInput({
                  normalizedEmail: identityDecision.normalizedEmail,
                  normalizedPhone: identityDecision.normalizedPhone,
                  createdAt: parsed.sourceEvidence.receivedAt,
                  source: parsed.sourceEvidence.provider,
                }),
              )
            ).contact
          : identityDecision.contact;
      const identityReviewInput =
        identityDecision.outcome === "resolved"
          ? identityDecision.reviewInput
          : null;

      const routingDecision = await resolveRoutingDecision(persistence, {
        contactId: resolvedContact.id,
        sourceEvidenceId: sourceEvidenceResult.record.id,
        openedAt: parsed.sourceEvidence.receivedAt,
        routing: parsed.routing,
      });
      const reviewState = pickCanonicalReviewState({
        hasIdentityReview: identityReviewInput !== null,
        hasRoutingReview: routingDecision.reviewInput !== null,
      });
      const supportingSourceEvidenceIds = uniqueStrings(
        (parsed.supportingSources as readonly SupportingSourceReference[]).map(
          (entry) => entry.sourceEvidenceId,
        ),
      );
      const communicationClassification =
        parsed.communicationClassification ?? null;
      const inboxProjectionExclusionReason =
        detectInboxProjectionExclusionReason(parsed);
      const contentFingerprintSource =
        buildIncomingContentFingerprintSource(parsed);
      const contentFingerprint =
        contentFingerprintSource === null
          ? null
          : computeContentFingerprint({
              ...contentFingerprintSource,
              contactId: resolvedContact.id,
            });
      const canonicalEvent = canonicalEventSchema.parse({
        id: parsed.canonicalEvent.id,
        contactId: resolvedContact.id,
        eventType: parsed.canonicalEvent.eventType,
        channel: resolveCanonicalChannel(parsed.canonicalEvent.eventType),
        occurredAt: parsed.canonicalEvent.occurredAt,
        contentFingerprint,
        sourceEvidenceId: sourceEvidenceResult.record.id,
        idempotencyKey: parsed.canonicalEvent.idempotencyKey,
        provenance: {
          primaryProvider: parsed.sourceEvidence.provider,
          primarySourceEvidenceId: sourceEvidenceResult.record.id,
          supportingSourceEvidenceIds,
          winnerReason: duplicateCollapseDecision.winner.winnerReason,
          sourceRecordType:
            communicationClassification?.sourceRecordType ??
            parsed.sourceEvidence.providerRecordType,
          sourceRecordId:
            communicationClassification?.sourceRecordId ??
            parsed.sourceEvidence.providerRecordId,
          messageKind: communicationClassification?.messageKind ?? null,
          campaignRef: communicationClassification?.campaignRef ?? null,
          threadRef: communicationClassification?.threadRef ?? null,
          direction: communicationClassification?.direction ?? null,
          ...(inboxProjectionExclusionReason === null
            ? {}
            : { inboxProjectionExclusionReason }),
          notes: duplicateCollapseDecision.winner.notes,
        },
        reviewState,
      });
      let contactEvents: readonly CanonicalEventRecord[] | null = null;
      const getContactEvents = async (): Promise<
        readonly CanonicalEventRecord[]
      > => {
        if (contactEvents !== null) {
          return contactEvents;
        }

        contactEvents =
          await persistence.repositories.canonicalEvents.listByContactId(
            resolvedContact.id,
          );
        return contactEvents;
      };
      const alreadyMergedEvent =
        (sourceEvidenceResult.outcome === "duplicate"
          ? findCanonicalEventForSourceEvidence(
              await getContactEvents(),
              sourceEvidenceResult.record.id,
            )
          : null) ??
        (sourceEvidenceResult.outcome === "inserted"
          ? null
          : await findEventWithDriftedIdempotencyKey(persistence, {
              sourceEvidenceId: sourceEvidenceResult.record.id,
              eventType: parsed.canonicalEvent.eventType,
              idempotencyKey: parsed.canonicalEvent.idempotencyKey,
            }));

      if (alreadyMergedEvent !== null) {
        const persistedEvent =
          alreadyMergedEvent.reviewState === reviewState
            ? alreadyMergedEvent
            : await persistence.repositories.canonicalEvents.upsert({
                ...alreadyMergedEvent,
                reviewState: mergeCanonicalReviewState(
                  alreadyMergedEvent.reviewState,
                  reviewState,
                ),
              });
        const identityCase =
          identityReviewInput === null
            ? null
            : (await service.saveIdentityAmbiguityCase(identityReviewInput))
                .caseRecord;
        const routingCase =
          routingDecision.reviewInput === null
            ? null
            : (
                await service.saveRoutingAmbiguityCase(
                  routingDecision.reviewInput,
                )
              ).caseRecord;
        const existingTimelineProjection =
          await persistence.repositories.timelineProjection.findByCanonicalEventId(
            persistedEvent.id,
          );
        const timelineProjection =
          existingTimelineProjection === null
            ? await service.applyTimelineProjection({
                canonicalEvent: persistedEvent,
                summary: parsed.canonicalEvent.summary,
              })
            : persistedEvent.reviewState === alreadyMergedEvent.reviewState
              ? existingTimelineProjection
              : await service.applyTimelineProjection({
                  canonicalEvent: persistedEvent,
                  summary: existingTimelineProjection.summary,
                });
        await applyCanonicalEventAudience(
          {
            persistence,
            service,
          },
          {
            canonicalEvent: persistedEvent,
            gmailMessageDetail: parsed.gmailMessageDetail,
            openedAt: parsed.sourceEvidence.receivedAt,
          },
        );
        const inboxProjection = qualifiesForInboxProjection(persistedEvent)
          ? await rebuildInboxProjectionForContact(
              persistence,
              persistedEvent.contactId,
            )
          : await service.refreshInboxReviewOverlay({
              contactId: persistedEvent.contactId,
            });
        await reconcilePendingComposerOutbound(persistence, {
          sourceEvidence: sourceEvidenceResult.record,
          canonicalEvent: persistedEvent,
        });

        return {
          outcome: "duplicate",
          sourceEvidence: sourceEvidenceResult.record,
          canonicalEvent: persistedEvent,
          timelineProjection,
          inboxProjection,
          identityCase,
          routingCase,
          auditEvidence: null,
        };
      }

      const duplicateMatch =
        parsed.canonicalEvent.eventType === "communication.email.outbound"
          ? await findOutboundEmailDuplicateMatch(persistence, {
              existingEvents: await getContactEvents(),
              contactId: resolvedContact.id,
              incoming: {
                canonicalEvent: {
                  ...parsed.canonicalEvent,
                  contentFingerprint,
                },
                communicationClassification:
                  communicationClassification ?? undefined,
                sourceEvidence: sourceEvidenceResult.record,
                gmailMessageDetail: parsed.gmailMessageDetail,
                salesforceCommunicationDetail:
                  parsed.salesforceCommunicationDetail,
              },
            })
          : null;

      if (duplicateMatch !== null) {
        const mergedSupportingSourceEvidenceIds = uniqueStrings([
          ...duplicateMatch.existingEvent.provenance
            .supportingSourceEvidenceIds,
          ...supportingSourceEvidenceIds,
          duplicateMatch.existingEvent.sourceEvidenceId,
          sourceEvidenceResult.record.id,
        ]).filter(
          (sourceEvidenceId) =>
            sourceEvidenceId !==
            (duplicateMatch.winner.keepIncomingAsPrimary
              ? sourceEvidenceResult.record.id
              : duplicateMatch.existingEvent.sourceEvidenceId),
        );
        const supportingProviders = new Set<
          CanonicalEventRecord["provenance"]["primaryProvider"]
        >([
          ...(
            parsed.supportingSources as readonly SupportingSourceReference[]
          ).map((entry) => entry.provider),
          duplicateMatch.winner.keepIncomingAsPrimary
            ? duplicateMatch.existingEvent.provenance.primaryProvider
            : parsed.sourceEvidence.provider,
        ]);

        if (
          duplicateMatch.existingEvent.provenance.winnerReason ===
          "gmail_wins_duplicate_collapse"
        ) {
          supportingProviders.add("salesforce");
        }

        if (
          duplicateMatch.existingEvent.provenance.winnerReason ===
          "earliest_gmail_wins_duplicate_collapse"
        ) {
          supportingProviders.add("gmail");
        }

        const mergedWinner = resolveOutboundEmailMergedWinnerDecision({
          primaryProvider: duplicateMatch.winner.keepIncomingAsPrimary
            ? canonicalEvent.provenance.primaryProvider
            : duplicateMatch.existingEvent.provenance.primaryProvider,
          supportingProviders: [...supportingProviders],
          fallback: duplicateMatch.winner,
        });
        const persistedEvent =
          await persistence.repositories.canonicalEvents.upsert(
            canonicalEventSchema.parse({
              id: duplicateMatch.existingEvent.id,
              contactId: resolvedContact.id,
              eventType: canonicalEvent.eventType,
              channel: canonicalEvent.channel,
              occurredAt: duplicateMatch.winner.keepIncomingAsPrimary
                ? canonicalEvent.occurredAt
                : duplicateMatch.existingEvent.occurredAt,
              contentFingerprint: duplicateMatch.winner.keepIncomingAsPrimary
                ? canonicalEvent.contentFingerprint
                : duplicateMatch.existingEvent.contentFingerprint,
              sourceEvidenceId: duplicateMatch.winner.keepIncomingAsPrimary
                ? sourceEvidenceResult.record.id
                : duplicateMatch.existingEvent.sourceEvidenceId,
              idempotencyKey: duplicateMatch.winner.keepIncomingAsPrimary
                ? canonicalEvent.idempotencyKey
                : duplicateMatch.existingEvent.idempotencyKey,
              provenance: {
                primaryProvider: duplicateMatch.winner.keepIncomingAsPrimary
                  ? canonicalEvent.provenance.primaryProvider
                  : duplicateMatch.existingEvent.provenance.primaryProvider,
                primarySourceEvidenceId: duplicateMatch.winner
                  .keepIncomingAsPrimary
                  ? sourceEvidenceResult.record.id
                  : duplicateMatch.existingEvent.sourceEvidenceId,
                supportingSourceEvidenceIds: mergedSupportingSourceEvidenceIds,
                winnerReason: mergedWinner.winnerReason,
                sourceRecordType: duplicateMatch.winner.keepIncomingAsPrimary
                  ? canonicalEvent.provenance.sourceRecordType
                  : duplicateMatch.existingEvent.provenance.sourceRecordType,
                sourceRecordId: duplicateMatch.winner.keepIncomingAsPrimary
                  ? canonicalEvent.provenance.sourceRecordId
                  : duplicateMatch.existingEvent.provenance.sourceRecordId,
                messageKind: duplicateMatch.winner.keepIncomingAsPrimary
                  ? canonicalEvent.provenance.messageKind
                  : duplicateMatch.existingEvent.provenance.messageKind,
                campaignRef: duplicateMatch.winner.keepIncomingAsPrimary
                  ? canonicalEvent.provenance.campaignRef
                  : duplicateMatch.existingEvent.provenance.campaignRef,
                threadRef: duplicateMatch.winner.keepIncomingAsPrimary
                  ? canonicalEvent.provenance.threadRef
                  : duplicateMatch.existingEvent.provenance.threadRef,
                direction: duplicateMatch.winner.keepIncomingAsPrimary
                  ? canonicalEvent.provenance.direction
                  : duplicateMatch.existingEvent.provenance.direction,
                ...((duplicateMatch.winner.keepIncomingAsPrimary
                  ? canonicalEvent.provenance.inboxProjectionExclusionReason
                  : duplicateMatch.existingEvent.provenance
                      .inboxProjectionExclusionReason) === undefined
                  ? {}
                  : {
                      inboxProjectionExclusionReason: duplicateMatch.winner
                        .keepIncomingAsPrimary
                        ? canonicalEvent.provenance
                            .inboxProjectionExclusionReason
                        : duplicateMatch.existingEvent.provenance
                            .inboxProjectionExclusionReason,
                    }),
                notes: mergedWinner.notes,
              },
              reviewState: mergeCanonicalReviewState(
                duplicateMatch.existingEvent.reviewState,
                canonicalEvent.reviewState,
              ),
            }),
          );
        const identityCase =
          identityReviewInput === null
            ? null
            : (await service.saveIdentityAmbiguityCase(identityReviewInput))
                .caseRecord;
        const routingCase =
          routingDecision.reviewInput === null
            ? null
            : (
                await service.saveRoutingAmbiguityCase(
                  routingDecision.reviewInput,
                )
              ).caseRecord;
        const timelineProjection = await service.applyTimelineProjection({
          canonicalEvent: persistedEvent,
          summary: duplicateMatch.winner.keepIncomingAsPrimary
            ? parsed.canonicalEvent.summary
            : (duplicateMatch.existingTimelineProjection?.summary ??
              parsed.canonicalEvent.summary),
        });
        await applyCanonicalEventAudience(
          {
            persistence,
            service,
          },
          {
            canonicalEvent: persistedEvent,
            gmailMessageDetail: parsed.gmailMessageDetail,
            openedAt: parsed.sourceEvidence.receivedAt,
          },
        );
        const inboxProjection = await rebuildInboxProjectionForContact(
          persistence,
          persistedEvent.contactId,
        );
        await reconcilePendingComposerOutbound(persistence, {
          sourceEvidence: sourceEvidenceResult.record,
          canonicalEvent: persistedEvent,
        });

        return {
          outcome: "applied",
          sourceEvidence: sourceEvidenceResult.record,
          canonicalEvent: persistedEvent,
          timelineProjection,
          inboxProjection,
          identityCase,
          routingCase,
          auditEvidence: null,
        };
      }

      const eventWriteResult =
        await persistence.persistCanonicalEvent(canonicalEvent);

      if (eventWriteResult.outcome === "conflict") {
        const auditEvidence = await recordQuarantineAuditOnce(persistence, {
          entityType: "canonical_event",
          entityId: parsed.canonicalEvent.idempotencyKey,
          occurredAt: parsed.sourceEvidence.receivedAt,
          reasonCode: "duplicate_collapse_conflict",
          action: "quarantine_canonical_event",
          metadataJson: {
            incomingCanonicalEventId: parsed.canonicalEvent.id,
            existingCanonicalEventId: eventWriteResult.existing.id,
            reason: eventWriteResult.reason,
          },
        });

        return {
          outcome: "quarantined",
          sourceEvidence: sourceEvidenceResult.record,
          reasonCode: "duplicate_collapse_conflict",
          explanation:
            "The canonical event idempotency key already exists with a different canonical interpretation.",
          existingCanonicalEvent: eventWriteResult.existing,
          auditEvidence,
        };
      }

      const persistedEvent = eventWriteResult.record;
      const identityCase =
        identityReviewInput === null
          ? null
          : (await service.saveIdentityAmbiguityCase(identityReviewInput))
              .caseRecord;
      const routingCase =
        routingDecision.reviewInput === null
          ? null
          : (
              await service.saveRoutingAmbiguityCase(
                routingDecision.reviewInput,
              )
            ).caseRecord;
      const timelineProjection = await service.applyTimelineProjection({
        canonicalEvent: persistedEvent,
        summary: parsed.canonicalEvent.summary,
      });
      await applyCanonicalEventAudience(
        {
          persistence,
          service,
        },
        {
          canonicalEvent: persistedEvent,
          gmailMessageDetail: parsed.gmailMessageDetail,
          openedAt: parsed.sourceEvidence.receivedAt,
        },
      );
      const inboxProjection = qualifiesForInboxProjection(persistedEvent)
        ? await service.applyInboxProjection({
            canonicalEvent: persistedEvent,
            snippet: parsed.canonicalEvent.snippet,
          })
        : await service.refreshInboxReviewOverlay({
            contactId: persistedEvent.contactId,
          });
      await reconcilePendingComposerOutbound(persistence, {
        sourceEvidence: sourceEvidenceResult.record,
        canonicalEvent: persistedEvent,
      });

      return {
        outcome:
          eventWriteResult.outcome === "inserted" ? "applied" : "duplicate",
        sourceEvidence: sourceEvidenceResult.record,
        canonicalEvent: persistedEvent,
        timelineProjection,
        inboxProjection,
        identityCase,
        routingCase,
        auditEvidence: null,
      };
    },
  };

  return service;
}
