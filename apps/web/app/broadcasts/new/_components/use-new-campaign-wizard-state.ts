import { useEffect, useMemo, useRef, useState, useTransition } from "react";

import type {
  AudienceCriteria,
  CampaignKind,
  ExpeditionMemberStatus,
  LaunchType,
} from "@as-comms/contracts";

import type {
  AudienceBuilderBootstrap,
  AudienceNewsletterSubscriberSearchRow,
  AudiencePreviewRow,
  AudienceStatusCounts,
  AudienceVolunteerSearchRow,
  CampaignProjectOption,
  CampaignSenderOption,
  CampaignSenderType,
  CampaignWizardDraftData,
  CsvUploadSummary,
  ComposePreviewData,
  SmsCsvAudienceSummary,
} from "../../_lib/audience-data-source";
import {
  loadComposePreviewAction,
  loadAudienceStateCountsAction,
  loadMemberStatusCountsForProjects,
  loadSelectedAliasSignatureAction,
  loadCsvNewsletterLeaversAction,
  loadSmsCsvAudienceSummaryAction,
  previewAudienceAction,
  resolveAudienceCountAction,
  searchNewsletterSubscribersAction,
  searchProjectVolunteersAction,
} from "../../_lib/audience-data-source";
import { previewSmsBroadcast } from "../../actions";
import type {
  AudienceInitialFilter,
  CampaignAudienceCriteria,
} from "./audience-builder-step";
import type { AudienceStateCounts } from "./audience-filter-panel";

type AutosavePersistDraft = (successMessage: string) => Promise<boolean>;
type ProjectSelectionMode = "multi" | "single";

interface SmsPreviewData {
  readonly selected: number;
  readonly reachable: number;
  readonly deduplicatedByPhone: number;
  readonly frozen: number;
  readonly unreachable: Readonly<Record<string, number>>;
  readonly totalSegments: number;
  readonly estCostUsd: number;
  readonly sampleBody: string | null;
}

function normalizeProjectIds(projectIds: readonly string[]): string[] {
  return projectIds.filter(
    (projectId, index, values) =>
      projectId.trim().length > 0 && values.indexOf(projectId) === index,
  );
}

function readProjectIds(criteria: CampaignAudienceCriteria): string[] {
  return normalizeProjectIds([
    ...(criteria.projectId == null ? [] : [criteria.projectId]),
    ...criteria.projectIds,
  ]);
}

function defaultAudienceModeForSenderType(
  senderType: CampaignSenderType | null,
): AudienceInitialFilter {
  return senderType === "org" ? "specific" : "project_status";
}

export function readAllowedAudienceModesForSenderType(
  senderType: CampaignSenderType | null,
  launchType: LaunchType,
): readonly Exclude<
  AudienceInitialFilter,
  "audience_list" | "salesforce_lists"
>[] {
  if (launchType === "sms") {
    return ["project_status", "specific", "csv_upload"];
  }

  return senderType === "org"
    ? ["specific", "all_available", "csv_upload"]
    : [
        "project_status",
        "project_subscribed",
        "specific",
        "csv_upload",
      ];
}

function hasAppliedAudienceFilters(
  criteria: CampaignAudienceCriteria,
): boolean {
  if (criteria.initialFilter === undefined) {
    return false;
  }

  switch (criteria.initialFilter) {
    case "all_approved":
    case "all_available":
    case "csv_upload":
    case "audience_list":
    case "salesforce_lists":
    case "project_status":
    case "project_subscribed":
    case "specific":
      return true;
  }
}

function deriveInitialFilter(
  draft: CampaignWizardDraftData,
): AudienceInitialFilter | undefined {
  if (draft.audienceCriteria.initialFilter !== undefined) {
    return draft.audienceCriteria.initialFilter;
  }

  if (
    (draft.audienceCriteria.contactIds?.length ?? 0) > 0 ||
    (draft.audienceCriteria.newsletterSubscriberIds?.length ?? 0) > 0
  ) {
    return "specific";
  }

  if (draft.kind === "newsletter") {
    return "all_available";
  }

  if (
    draft.audienceCriteria.projectId !== null ||
    draft.audienceCriteria.projectIds.length > 0 ||
    draft.audienceCriteria.statuses.length > 0
  ) {
    return "project_status";
  }

  return undefined;
}

function kindForSenderType(
  senderType: CampaignSenderType | null,
  fallback: CampaignKind,
): CampaignKind {
  if (senderType === "org") {
    return "newsletter";
  }

  if (senderType === "project") {
    return "project";
  }

  return fallback;
}

function flattenProjectGroups(
  groups: readonly {
    readonly host: CampaignProjectOption;
    readonly connectedSubs: readonly CampaignProjectOption[];
  }[],
): readonly CampaignProjectOption[] {
  return groups.flatMap((group) => [group.host, ...group.connectedSubs]);
}

/**
 * The server fills empty exclusion defaults and returns keys in schema order,
 * so the saved criteria never matched the on-screen copy byte for byte and the
 * wizard stayed on "Unsaved changes". Both sides go through this before
 * comparing.
 */
export function normalizeCriteriaForFingerprint(
  criteria: CampaignAudienceCriteria,
): unknown {
  return sortKeysDeep({
    ...criteria,
    states: criteria.states ?? [],
    salesforceListIds: criteria.salesforceListIds ?? [],
    includeNewsletterLeavers: criteria.includeNewsletterLeavers ?? false,
    exclusions: {
      salesforceListIds: criteria.exclusions?.salesforceListIds ?? [],
      useUploadedExclusions: criteria.exclusions?.useUploadedExclusions ?? false,
      previousRuns: criteria.exclusions?.previousRuns ?? [],
    },
  });
}

/** Postgres jsonb reorders the editor's keys, so compare designs key-sorted. */
export function designJsonFingerprint(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value ?? null));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortKeysDeep(entry)]),
  );
}

function buildDraftFingerprint(input: {
  readonly launchType: LaunchType;
  readonly kind: CampaignKind;
  readonly name: string | null;
  readonly fromEmail: string | null;
  readonly replyToEmail: string | null;
  readonly subject: string;
  readonly subjectB: string;
  readonly abTestEnabled: boolean;
  readonly preheader: string;
  readonly bodyPlaintext: string;
  readonly bodyHtml: string;
  readonly bodyDesignJsonFingerprint: string;
  readonly criteria: CampaignAudienceCriteria;
  readonly audienceSize: number | null;
}): string {
  const isSmsLaunch = input.launchType === "sms";

  return JSON.stringify({
    launchType: input.launchType,
    kind: isSmsLaunch ? "project" : input.kind,
    name: input.name,
    fromEmail: isSmsLaunch ? null : input.fromEmail,
    replyToEmail: isSmsLaunch ? null : input.replyToEmail,
    subject: isSmsLaunch ? "" : input.subject,
    subjectB: isSmsLaunch ? "" : input.subjectB,
    abTestEnabled: isSmsLaunch ? false : input.abTestEnabled,
    preheader: isSmsLaunch ? "" : input.preheader,
    bodyPlaintext: input.bodyPlaintext,
    bodyHtml: isSmsLaunch ? "" : input.bodyHtml,
    bodyDesignJson: isSmsLaunch
      ? JSON.stringify(null)
      : input.bodyDesignJsonFingerprint,
    criteria: normalizeCriteriaForFingerprint(input.criteria),
    audienceSize: input.audienceSize,
  });
}

function buildSavedDraftFingerprint(input: {
  readonly draft: CampaignWizardDraftData;
  readonly senderOptions: readonly CampaignSenderOption[];
  readonly initialAudienceMode: AudienceInitialFilter | undefined;
}): string {
  const initialSenderType =
    input.senderOptions.find(
      (option) => option.email === input.draft.fromEmail,
    )?.senderType ?? null;
  const initialCriteriaForDraft = buildInitialCriteria(
    input.draft,
    input.initialAudienceMode,
  );

  return buildDraftFingerprint({
    launchType: input.draft.launchType,
    kind:
      input.draft.launchType === "sms"
        ? "project"
        : kindForSenderType(initialSenderType, input.draft.kind),
    name: input.draft.name,
    fromEmail: input.draft.fromEmail,
    replyToEmail: input.draft.replyToEmail,
    subject: input.draft.subjectTemplate ?? "",
    subjectB: input.draft.subjectTemplateB ?? "",
    abTestEnabled: input.draft.abTestEnabled ?? false,
    preheader: input.draft.preheader ?? "",
    bodyPlaintext: input.draft.bodyTextTemplate ?? "",
    bodyHtml: input.draft.bodyHtmlTemplate ?? "",
    bodyDesignJsonFingerprint: designJsonFingerprint(input.draft.bodyDesignJson),
    criteria: initialCriteriaForDraft,
    audienceSize: input.draft.audienceSize,
  });
}

function readTimeZoneParts(
  date: Date,
  timeZone: string,
): Record<"year" | "month" | "day" | "hour" | "minute", string> {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  return formatter.formatToParts(date).reduce(
    (parts, part) => {
      if (
        part.type === "year" ||
        part.type === "month" ||
        part.type === "day" ||
        part.type === "hour" ||
        part.type === "minute"
      ) {
        parts[part.type] = part.value;
      }

      return parts;
    },
    {
      year: "0000",
      month: "00",
      day: "00",
      hour: "00",
      minute: "00",
    },
  );
}

function buildDenverInputDefaults(now: Date): {
  readonly date: string;
  readonly time: string;
} {
  const rounded = new Date(now);
  rounded.setMinutes(rounded.getMinutes() + 60);
  rounded.setSeconds(0, 0);

  const parts = readTimeZoneParts(rounded, "America/Denver");
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

function deriveSuggestedSenderEmail(input: {
  readonly kind: CampaignKind;
  readonly criteria: CampaignAudienceCriteria;
  readonly bootstrap: AudienceBuilderBootstrap;
}): string | null {
  if (input.kind !== "project") {
    return null;
  }

  const projectId = readProjectIds(input.criteria)[0] ?? null;
  if (projectId === null) {
    return null;
  }

  return (
    input.bootstrap.senderOptions.find(
      (option) =>
        option.projectId === projectId && option.status === "verified",
    )?.email ?? null
  );
}

function readAliasProjectsForSender(
  bootstrap: AudienceBuilderBootstrap,
  senderOption: CampaignSenderOption | null,
): readonly CampaignProjectOption[] {
  if (
    senderOption === null ||
    senderOption.senderType === "org" ||
    senderOption.projectId === null
  ) {
    return [];
  }

  const hostProjectId =
    senderOption.connectedToProjectId ?? senderOption.projectId;
  const group =
    bootstrap.projects.find(
      (candidate) => candidate.host.id === hostProjectId,
    ) ?? null;
  if (group === null) {
    return [];
  }

  return [group.host, ...group.connectedSubs];
}

function buildCriteriaForMode(input: {
  readonly current: CampaignAudienceCriteria;
  readonly mode: AudienceInitialFilter;
  readonly projectOptions: readonly CampaignProjectOption[];
  readonly projectSelectionMode: ProjectSelectionMode;
}): CampaignAudienceCriteria {
  const availableProjectIds = normalizeProjectIds(
    input.projectOptions.map((project) => project.id),
  );
  const projectSelection =
    input.projectSelectionMode === "single"
      ? (() => {
          const selectedProjectId =
            readProjectIds(input.current).find((projectId) =>
              availableProjectIds.includes(projectId),
            ) ?? null;

          return {
            projectId: selectedProjectId,
            projectIds:
              selectedProjectId === null ? [] : [selectedProjectId],
          };
        })()
      : {
          projectId: availableProjectIds[0] ?? null,
          projectIds: availableProjectIds,
        };

  if (input.mode === "all_approved") {
    return {
      ...input.current,
      states: [],
      initialFilter: "all_approved",
      projectId: null,
      projectIds: [],
      statuses: [],
      contactIds: [],
      newsletterSubscriberIds: [],
    };
  }

  if (input.mode === "all_available") {
    return {
      ...input.current,
      states: [],
      initialFilter: "all_available",
      projectId: null,
      projectIds: [],
      statuses: [],
      contactIds: [],
      newsletterSubscriberIds: [],
    };
  }

  if (input.mode === "specific") {
    return {
      ...input.current,
      states: [],
      initialFilter: "specific",
      ...projectSelection,
      statuses: [],
      contactIds: [],
      newsletterSubscriberIds: [],
    };
  }

  if (input.mode === "project_subscribed") {
    return {
      ...input.current,
      states: [],
      initialFilter: "project_subscribed",
      ...projectSelection,
      statuses: [],
      contactIds: [],
      newsletterSubscriberIds: [],
    };
  }

  if (input.mode === "csv_upload") {
    return {
      ...input.current,
      states: [],
      initialFilter: "csv_upload",
      projectId: null,
      projectIds: [],
      statuses: [],
      contactIds: [],
      newsletterSubscriberIds: [],
    };
  }

  return {
    ...input.current,
    states: [],
    initialFilter: "project_status",
    ...projectSelection,
    statuses: [],
    contactIds: [],
    newsletterSubscriberIds: [],
    audienceListId: undefined,
  };
}

function clearAudienceCriteria(
  criteria: CampaignAudienceCriteria,
): CampaignAudienceCriteria {
  return {
    ...criteria,
    initialFilter: undefined,
    projectId: null,
    projectIds: [],
    statuses: [],
    states: [],
    contactIds: [],
    newsletterSubscriberIds: [],
    audienceListId: undefined,
  };
}

function toActionCriteria(
  criteria: CampaignAudienceCriteria,
): AudienceCriteria {
  if (criteria.initialFilter === undefined) {
    const rest = { ...criteria };
    delete rest.initialFilter;
    return rest as Omit<CampaignAudienceCriteria, "initialFilter">;
  }

  return {
    ...criteria,
    initialFilter: criteria.initialFilter,
  };
}

function buildInitialCriteria(
  draft: CampaignWizardDraftData,
  initialFilter: AudienceInitialFilter | undefined,
): CampaignAudienceCriteria {
  return {
    ...draft.audienceCriteria,
    projectId:
      draft.audienceCriteria.projectId ??
      draft.audienceCriteria.projectIds[0] ??
      null,
    contactIds: draft.audienceCriteria.contactIds ?? [],
    newsletterSubscriberIds: draft.audienceCriteria.newsletterSubscriberIds ?? [],
    states: draft.audienceCriteria.states ?? [],
    initialFilter,
  };
}

function hasDraftBodyContent(draft: CampaignWizardDraftData): boolean {
  return (
    (draft.bodyTextTemplate?.trim().length ?? 0) > 0 ||
    (draft.bodyHtmlTemplate?.trim().length ?? 0) > 0 ||
    draft.bodyDesignJson !== null
  );
}

function hasMeaningfulDraftProgress(
  draft: CampaignWizardDraftData,
  criteria: CampaignAudienceCriteria,
): boolean {
  return (
    draft.launchType !== "normal_email" ||
    (draft.name?.trim().length ?? 0) > 0 ||
    (draft.fromEmail?.trim().length ?? 0) > 0 ||
    (draft.replyToEmail?.trim().length ?? 0) > 0 ||
    (draft.subjectTemplate?.trim().length ?? 0) > 0 ||
    (draft.subjectTemplateB?.trim().length ?? 0) > 0 ||
    (draft.abTestEnabled ?? false) ||
    (draft.preheader?.trim().length ?? 0) > 0 ||
    hasDraftBodyContent(draft) ||
    criteria.initialFilter !== undefined ||
    draft.audienceSize !== null
  );
}

function hasCompletedSetupStep(input: {
  readonly bootstrap: AudienceBuilderBootstrap;
  readonly draft: CampaignWizardDraftData;
}): boolean {
  if ((input.draft.name?.trim().length ?? 0) === 0) {
    return false;
  }

  if (input.draft.launchType === "sms") {
    return input.bootstrap.activeSmsSender !== null;
  }

  return (input.draft.fromEmail?.trim().length ?? 0) > 0;
}

function hasCompletedAudienceStep(
  draft: CampaignWizardDraftData,
  criteria: CampaignAudienceCriteria,
): boolean {
  if (criteria.initialFilter === undefined || (draft.audienceSize ?? 0) <= 0) {
    return false;
  }

  const selectedProjectIds = readProjectIds(criteria);
  if (draft.launchType === "sms" && selectedProjectIds.length === 0) {
    return false;
  }

  switch (criteria.initialFilter) {
    case "project_status":
      return selectedProjectIds.length > 0 && criteria.statuses.length > 0;
    case "project_subscribed":
      return selectedProjectIds.length > 0;
    case "specific":
      return (
        (criteria.contactIds?.length ?? 0) > 0 ||
        (criteria.newsletterSubscriberIds?.length ?? 0) > 0
      );
    case "all_approved":
    case "all_available":
    case "csv_upload":
    case "audience_list":
    case "salesforce_lists":
      return true;
  }
}

function hasCompletedComposeStep(draft: CampaignWizardDraftData): boolean {
  const hasBodyText = (draft.bodyTextTemplate?.trim().length ?? 0) > 0;
  if (draft.launchType === "sms") {
    return hasBodyText;
  }

  if ((draft.subjectTemplate?.trim().length ?? 0) === 0) {
    return false;
  }
  if (
    (draft.abTestEnabled ?? false) &&
    (draft.subjectTemplateB?.trim().length ?? 0) === 0
  ) {
    return false;
  }

  return draft.launchType === "html_email"
    ? (draft.bodyHtmlTemplate?.trim().length ?? 0) > 0 || hasBodyText
    : hasBodyText;
}

function deriveInitialCurrentStep(input: {
  readonly bootstrap: AudienceBuilderBootstrap;
  readonly draft: CampaignWizardDraftData;
  readonly criteria: CampaignAudienceCriteria;
}): number {
  if (input.draft.state !== "draft") {
    return 5;
  }

  if (!hasMeaningfulDraftProgress(input.draft, input.criteria)) {
    return 0;
  }

  if (!hasCompletedSetupStep(input)) {
    return 1;
  }

  if (!hasCompletedAudienceStep(input.draft, input.criteria)) {
    return 2;
  }

  if (!hasCompletedComposeStep(input.draft)) {
    return 3;
  }

  return 4;
}

export function useNewCampaignWizardState({
  bootstrap,
  draft,
}: {
  readonly bootstrap: AudienceBuilderBootstrap;
  readonly draft: CampaignWizardDraftData;
}) {
  const initialSchedule = buildDenverInputDefaults(new Date());
  const initialAudienceMode = deriveInitialFilter(draft);
  const initialCriteria = buildInitialCriteria(draft, initialAudienceMode);
  const initialSavedFingerprint = buildSavedDraftFingerprint({
    draft,
    senderOptions: bootstrap.senderOptions,
    initialAudienceMode,
  });
  const [currentStep, setCurrentStep] = useState(
    (() => {
      const step = deriveInitialCurrentStep({
      bootstrap,
      draft,
      criteria: initialCriteria,
      });
      return draft.launchType === "sms" || step < 3 ? step : step + 1;
    })(),
  );
  const [launchType, setLaunchType] = useState<LaunchType>(draft.launchType);
  const [name, setName] = useState(draft.name ?? "");
  const [fromEmail, setFromEmail] = useState(draft.fromEmail);
  const [replyToEmail, setReplyToEmailState] = useState(draft.replyToEmail);
  const [subject, setSubject] = useState(draft.subjectTemplate ?? "");
  const [subjectB, setSubjectB] = useState(draft.subjectTemplateB ?? "");
  const [abTestEnabled, setAbTestEnabled] = useState(
    draft.abTestEnabled ?? false,
  );
  const [preheader, setPreheader] = useState(draft.preheader ?? "");
  const [bodyPlaintext, setBodyPlaintext] = useState(
    draft.bodyTextTemplate ?? "",
  );
  const [bodyHtml, setBodyHtml] = useState(draft.bodyHtmlTemplate ?? "");
  const [bodyDesignJson, setBodyDesignJson] = useState<unknown>(
    draft.bodyDesignJson ?? null,
  );
  const [selectedAliasSignature, setSelectedAliasSignature] = useState("");
  const [criteria, setCriteria] = useState(initialCriteria);
  const [hasPickedAudienceMode, setHasPickedAudienceMode] = useState(
    initialAudienceMode !== undefined,
  );
  const [countState, setCountState] = useState({
    count: draft.audienceSize ?? 0,
    hasAppliedFilters: hasAppliedAudienceFilters(initialCriteria),
  });
  const [previewRows, setPreviewRows] = useState<readonly AudiencePreviewRow[]>(
    [],
  );
  const [previewErrorMessage, setPreviewErrorMessage] = useState<string | null>(
    null,
  );
  const [csvUploadSummary, setCsvUploadSummary] =
    useState<CsvUploadSummary | null>(null);
  const [csvUploadErrorMessage, setCsvUploadErrorMessage] = useState<
    string | null
  >(null);
  const [csvNewsletterLeavers, setCsvNewsletterLeavers] = useState<
    number | null
  >(null);
  const [csvNewsletterLeaversErrorMessage, setCsvNewsletterLeaversErrorMessage] =
    useState<string | null>(null);
  const [smsCsvAudienceSummary, setSmsCsvAudienceSummary] =
    useState<SmsCsvAudienceSummary | null>(null);
  const [smsCsvAudienceSummaryLoading, setSmsCsvAudienceSummaryLoading] =
    useState(false);
  const [smsCsvAudienceSummaryErrorMessage, setSmsCsvAudienceSummaryErrorMessage] =
    useState<string | null>(null);
  const [csvUploadVersion, setCsvUploadVersion] = useState(0);
  const [statusCounts, setStatusCounts] = useState<AudienceStatusCounts>({});
  const [statusCountsLoading, setStatusCountsLoading] = useState(false);
  const [statusCountsErrorMessage, setStatusCountsErrorMessage] = useState<
    string | null
  >(null);
  const [stateCounts, setStateCounts] = useState<AudienceStateCounts>({
    byState: [],
    noStateOnFile: 0,
    total: 0,
    lastSyncedAt: null,
  });
  const [stateCountsLoading, setStateCountsLoading] = useState(false);
  const [stateCountsErrorMessage, setStateCountsErrorMessage] = useState<
    string | null
  >(null);
  const [volunteerSearchQuery, setVolunteerSearchQuery] = useState("");
  const [volunteerSearchRows, setVolunteerSearchRows] = useState<
    readonly (
      | AudienceVolunteerSearchRow
      | AudienceNewsletterSubscriberSearchRow
    )[]
  >([]);
  const [volunteerSearchErrorMessage, setVolunteerSearchErrorMessage] =
    useState<string | null>(null);
  const [composePreview, setComposePreview] =
    useState<ComposePreviewData | null>(null);
  const [smsPreview, setSmsPreview] = useState<SmsPreviewData | null>(null);
  const [sampleIndex, setSampleIndex] = useState(0);
  const [saveState, setSaveState] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [warningDismissFingerprint, setWarningDismissFingerprint] = useState<
    string | null
  >(null);
  const [testSendOpen, setTestSendOpen] = useState(false);
  const [testRecipientEmail, setTestRecipientEmail] = useState(
    draft.operatorEmail,
  );
  const [testPhoneE164, setTestPhoneE164] = useState("");
  const [affectedContactsOpen, setAffectedContactsOpen] = useState(false);
  const [sendMode, setSendMode] = useState<"now" | "later">("now");
  const [scheduleDate, setScheduleDate] = useState(initialSchedule.date);
  const [scheduleTime, setScheduleTime] = useState(initialSchedule.time);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [runState, setRunState] = useState(draft.state);
  const [scheduledAt, setScheduledAt] = useState(draft.scheduledAt);
  const [toast, setToast] = useState<{
    readonly tone: "success" | "error";
    readonly message: string;
  } | null>(null);
  const [countLoading, setCountLoading] = useState(false);
  const [audiencePreviewLoading, setAudiencePreviewLoading] = useState(false);
  const [, startCountTransition] = useTransition();
  const [composePreviewPending, startComposePreviewTransition] =
    useTransition();
  const [smsPreviewPending, startSmsPreviewTransition] = useTransition();
  const [, startStatusCountsTransition] = useTransition();
  const [, startStateCountsTransition] = useTransition();
  const [volunteerSearchPending, startVolunteerSearchTransition] =
    useTransition();
  const [csvUploadPending, startCsvUploadTransition] = useTransition();
  const [savePending, startSaveTransition] = useTransition();
  const [submitPending, startSubmitTransition] = useTransition();
  const [testSendPending, startTestSendTransition] = useTransition();
  const countRequestRef = useRef(0);
  const statusCountsRequestRef = useRef(0);
  const stateCountsRequestRef = useRef(0);
  const audiencePreviewRequestRef = useRef(0);
  const volunteerSearchRequestRef = useRef(0);
  const composePreviewRequestRef = useRef(0);
  const signatureRequestRef = useRef(0);
  const csvNewsletterLeaversRequestRef = useRef(0);
  const smsCsvAudienceSummaryRequestRef = useRef(0);
  const savedFingerprintRef = useRef(initialSavedFingerprint);
  const savedUpdatedAtRef = useRef(draft.updatedAt);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previousLaunchTypeRef = useRef(draft.launchType);
  const previousFromEmailRef = useRef(draft.fromEmail);
  const previousReplySenderRef = useRef(draft.fromEmail);
  const replyToEditedRef = useRef(false);
  const autosavePersistDraftRef = useRef<AutosavePersistDraft | null>(null);

  const frozen = runState !== "draft";
  const previewFingerprint = useMemo(
    () =>
      JSON.stringify({
        subject,
        subjectB,
        abTestEnabled,
        bodyPlaintext,
        bodyHtml,
      }),
    [abTestEnabled, bodyHtml, bodyPlaintext, subject, subjectB],
  );
  const bodyDesignJsonFingerprint = useMemo(
    () => designJsonFingerprint(bodyDesignJson),
    [bodyDesignJson],
  );
  const selectedSenderOption = useMemo<CampaignSenderOption | null>(() => {
    if (fromEmail === null) {
      return null;
    }

    return (
      bootstrap.senderOptions.find(
        (option) => option.email === fromEmail && option.status === "verified",
      ) ??
      bootstrap.senderOptions.find((option) => option.email === fromEmail) ??
      null
    );
  }, [bootstrap.senderOptions, fromEmail]);
  const aliasProjects = useMemo(
    () => readAliasProjectsForSender(bootstrap, selectedSenderOption),
    [bootstrap, selectedSenderOption],
  );
  const allProjectOptions = useMemo(
    () => flattenProjectGroups(bootstrap.projects),
    [bootstrap.projects],
  );
  const selectedSenderType =
    launchType === "sms"
      ? "project"
      : (selectedSenderOption?.senderType ?? null);
  const projectSelectionMode: ProjectSelectionMode =
    launchType === "sms" ? "single" : "multi";
  const effectiveProjectOptions =
    launchType === "sms" ? allProjectOptions : aliasProjects;
  const aliasProjectIds = useMemo(
    () =>
      normalizeProjectIds(effectiveProjectOptions.map((project) => project.id)),
    [effectiveProjectOptions],
  );
  const availableAudienceModes = useMemo(
    () =>
      readAllowedAudienceModesForSenderType(
        selectedSenderType,
        launchType,
      ),
    [launchType, selectedSenderType],
  );
  const kind =
    launchType === "sms"
      ? "project"
      : kindForSenderType(selectedSenderType, draft.kind);
  const fingerprint = useMemo(
    () =>
      buildDraftFingerprint({
        launchType,
        kind,
        name: name.trim() || null,
        fromEmail,
        replyToEmail,
        subject,
        subjectB,
        abTestEnabled,
        preheader,
        bodyPlaintext,
        bodyHtml,
        bodyDesignJsonFingerprint,
        criteria,
        audienceSize: countState.hasAppliedFilters ? countState.count : null,
      }),
    [
      bodyHtml,
      bodyDesignJsonFingerprint,
      bodyPlaintext,
      countState.count,
      countState.hasAppliedFilters,
      criteria,
      fromEmail,
      kind,
      launchType,
      name,
      abTestEnabled,
      preheader,
      replyToEmail,
      subject,
      subjectB,
    ],
  );
  const dirty = fingerprint !== savedFingerprintRef.current;
  const selectedSenderVerified = frozen
    ? true
    : launchType === "sms"
      ? bootstrap.activeSmsSender !== null
      : selectedSenderOption?.status === "verified";
  const suggestedSenderEmail = useMemo(
    () => deriveSuggestedSenderEmail({ kind, criteria, bootstrap }),
    [bootstrap, criteria, kind],
  );
  const selectedProjectIds = readProjectIds(criteria);
  const selectedProjectIdsKey = selectedProjectIds.join(",");
  const selectedStatusesKey = criteria.statuses.join(",");
  const warningDismissed =
    warningDismissFingerprint !== null &&
    warningDismissFingerprint === previewFingerprint;

  useEffect(() => {
    if (
      launchType !== "sms" &&
      fromEmail === null &&
      suggestedSenderEmail !== null
    ) {
      setFromEmail(suggestedSenderEmail);
      setReplyToEmailState(suggestedSenderEmail);
    }
  }, [fromEmail, launchType, suggestedSenderEmail]);

  useEffect(() => {
    const currentMode =
      criteria.initialFilter === "salesforce_lists" ||
      criteria.initialFilter === "audience_list"
        ? "all_available"
        : criteria.initialFilter;
    if (
      !hasPickedAudienceMode ||
      currentMode === undefined ||
      currentMode === "csv_upload" ||
      selectedSenderType !== "project" ||
      effectiveProjectOptions.length === 0
    ) {
      return;
    }

    const availableProjectIds = new Set(
      effectiveProjectOptions.map((project) => project.id),
    );
    const currentProjectIds = readProjectIds(criteria).filter((projectId) =>
      availableProjectIds.has(projectId),
    );
    const hasRequiredProjectSelection =
      projectSelectionMode === "single"
        ? currentProjectIds.length <= 1 &&
          currentProjectIds.length === readProjectIds(criteria).length
        : currentProjectIds.length > 0;
    if (hasRequiredProjectSelection) {
      return;
    }

    setCriteria((current) =>
      buildCriteriaForMode({
        current,
        mode: currentMode,
        projectOptions: effectiveProjectOptions,
        projectSelectionMode,
      }),
    );
  }, [
    criteria,
    criteria.initialFilter,
    effectiveProjectOptions,
    hasPickedAudienceMode,
    projectSelectionMode,
    selectedSenderType,
  ]);

  useEffect(() => {
    if (previousLaunchTypeRef.current === launchType) {
      return;
    }

    previousLaunchTypeRef.current = launchType;
    if (launchType === "sms") {
      // SMS starts from a blank body — the email default template (Unlayer
      // design / newsletter boilerplate) must not carry into the SMS body.
      setBodyPlaintext("");
      setBodyHtml("");
      setBodyDesignJson(null);
      setAbTestEnabled(false);
      setCriteria((current) => {
        if (current.initialFilter === "specific") {
          return {
            ...current,
            states: [],
            newsletterSubscriberIds: [],
          };
        }

        if (
          current.initialFilter === "project_status" ||
          current.initialFilter === "csv_upload"
        ) {
          return { ...current, states: [] };
        }

        return clearAudienceCriteria(current);
      });
      if (
        criteria.initialFilter !== "specific" &&
        criteria.initialFilter !== "project_status" &&
        criteria.initialFilter !== "csv_upload"
      ) {
        setHasPickedAudienceMode(false);
      }
    }
    setVolunteerSearchQuery("");
    setVolunteerSearchRows([]);
    setVolunteerSearchErrorMessage(null);
    setCsvUploadErrorMessage(null);
  }, [criteria.initialFilter, launchType]);

  useEffect(() => {
    if (previousFromEmailRef.current === fromEmail) {
      return;
    }

    previousFromEmailRef.current = fromEmail;
    setCriteria((current) => {
      if (!hasPickedAudienceMode || current.initialFilter === undefined) {
        return clearAudienceCriteria(current);
      }

      const nextMode: AudienceInitialFilter =
        current.initialFilter !== "salesforce_lists" &&
        current.initialFilter !== "audience_list" &&
        availableAudienceModes.includes(current.initialFilter)
        ? current.initialFilter
        : defaultAudienceModeForSenderType(selectedSenderType);

      return buildCriteriaForMode({
        current: {
          ...current,
          salesforceListIds: [],
          audienceListId: undefined,
        },
        mode: nextMode,
        projectOptions: effectiveProjectOptions,
        projectSelectionMode,
      });
    });
    setVolunteerSearchQuery("");
    setVolunteerSearchRows([]);
    setVolunteerSearchErrorMessage(null);
    setCsvUploadErrorMessage(null);
  }, [
    availableAudienceModes,
    effectiveProjectOptions,
    fromEmail,
    hasPickedAudienceMode,
    projectSelectionMode,
    selectedSenderType,
  ]);

  useEffect(() => {
    const previousSender = previousReplySenderRef.current;
    previousReplySenderRef.current = fromEmail;
    if (
      !replyToEditedRef.current &&
      (replyToEmail === previousSender || replyToEmail === null)
    ) {
      setReplyToEmailState(fromEmail);
    }
  }, [fromEmail]);

  function setReplyToEmail(value: string | null) {
    replyToEditedRef.current = true;
    setReplyToEmailState(value);
  }

  useEffect(() => {
    const requestId = ++signatureRequestRef.current;

    void (async () => {
      const result = await loadSelectedAliasSignatureAction({
        aliasEmail: fromEmail,
      });
      if (requestId !== signatureRequestRef.current) {
        return;
      }

      setSelectedAliasSignature(result.ok ? result.data : "");
    })();
  }, [fromEmail]);

  useEffect(() => {
    if (!hasPickedAudienceMode || criteria.initialFilter !== "project_status") {
      setStatusCounts({});
      setStatusCountsLoading(false);
      setStatusCountsErrorMessage(null);
      return;
    }

    if (selectedProjectIds.length === 0) {
      setStatusCounts({});
      setStatusCountsLoading(false);
      setStatusCountsErrorMessage(null);
      return;
    }

    const requestId = ++statusCountsRequestRef.current;
    setStatusCountsLoading(true);
    setStatusCountsErrorMessage(null);
    startStatusCountsTransition(async () => {
      const result = await loadMemberStatusCountsForProjects(
        selectedProjectIds,
        launchType === "sms" ? "sms" : "email",
      );
      if (requestId !== statusCountsRequestRef.current) {
        return;
      }

      if (!result.ok) {
        setStatusCounts({});
        setStatusCountsLoading(false);
        setStatusCountsErrorMessage(result.message);
        return;
      }

      setStatusCounts(result.data);
      setStatusCountsLoading(false);
      setStatusCountsErrorMessage(null);
      setCriteria((current) => {
        const availableStatuses = bootstrap.statuses.filter(
          (status) => (result.data[status] ?? 0) > 0,
        );
        const selectedStatuses = current.statuses.filter(
          (status: ExpeditionMemberStatus) =>
            availableStatuses.includes(status),
        );

        return selectedStatuses.length === current.statuses.length
          ? current
          : {
              ...current,
              statuses: selectedStatuses,
            };
      });
    });
  }, [
    bootstrap.statuses,
    criteria.initialFilter,
    hasPickedAudienceMode,
    launchType,
    selectedProjectIdsKey,
  ]);

  useEffect(() => {
    const mode = criteria.initialFilter;
    const supportsStateCounts =
      mode === "project_status" ||
      mode === "project_subscribed" ||
      mode === "all_approved" ||
      mode === "all_available" ||
      mode === "salesforce_lists";
    const needsProject =
      mode === "project_status" || mode === "project_subscribed";

    if (
      !hasPickedAudienceMode ||
      launchType === "sms" ||
      !supportsStateCounts ||
      (needsProject && selectedProjectIds.length === 0)
    ) {
      stateCountsRequestRef.current += 1;
      setStateCounts({
        byState: [],
        noStateOnFile: 0,
        total: 0,
        lastSyncedAt: null,
      });
      setStateCountsLoading(false);
      setStateCountsErrorMessage(null);
      return;
    }

    const requestId = ++stateCountsRequestRef.current;
    setStateCountsLoading(true);
    setStateCountsErrorMessage(null);
    startStateCountsTransition(async () => {
      const result = await loadAudienceStateCountsAction({
        runId: draft.runId,
        kind,
        criteria: toActionCriteria({ ...criteria, states: [] }),
        launchType,
      });
      if (requestId !== stateCountsRequestRef.current) {
        return;
      }

      setStateCountsLoading(false);
      if (!result.ok) {
        setStateCounts({
          byState: [],
          noStateOnFile: 0,
          total: 0,
          lastSyncedAt: null,
        });
        setStateCountsErrorMessage(result.message);
        return;
      }

      setStateCounts(result.data);
      setStateCountsErrorMessage(null);
    });
  }, [
    criteria.initialFilter,
    draft.runId,
    hasPickedAudienceMode,
    kind,
    launchType,
    selectedProjectIdsKey,
    selectedStatusesKey,
  ]);

  useEffect(() => {
    if (frozen) {
      setCountLoading(false);
      return;
    }

    if (!hasPickedAudienceMode || criteria.initialFilter === undefined) {
      countRequestRef.current += 1;
      setCountLoading(false);
      setCountState({ count: 0, hasAppliedFilters: false });
      return;
    }

    const audienceMode = criteria.initialFilter;
    if (audienceMode === "project_status" && criteria.statuses.length === 0) {
      countRequestRef.current += 1;
      setCountLoading(false);
      setCountState({ count: 0, hasAppliedFilters: true });
      return;
    }

    const requestId = ++countRequestRef.current;
    setCountLoading(true);
    startCountTransition(async () => {
      const result = await resolveAudienceCountAction({
        runId: draft.runId,
        kind,
        criteria: toActionCriteria(criteria),
        launchType,
      });
      if (requestId !== countRequestRef.current) {
        return;
      }

      setCountLoading(false);
      if (!result.ok) {
        setSaveMessage(result.message);
        return;
      }

      setCountState(result.data);
    });
  }, [criteria, csvUploadVersion, draft.runId, frozen, hasPickedAudienceMode, kind]);

  useEffect(() => {
    if (currentStep !== 2 || !hasPickedAudienceMode) {
      setAudiencePreviewLoading(false);
      setPreviewRows([]);
      setPreviewErrorMessage(null);
      return;
    }

    const requestId = ++audiencePreviewRequestRef.current;
    setAudiencePreviewLoading(true);
    setPreviewErrorMessage(null);
    void (async () => {
      const result = await previewAudienceAction({
        runId: draft.runId,
        kind,
        criteria: toActionCriteria(criteria),
        launchType,
      });
      if (requestId !== audiencePreviewRequestRef.current) {
        return;
      }

      setAudiencePreviewLoading(false);
      if (!result.ok) {
        setPreviewErrorMessage(result.message);
        return;
      }

      setPreviewRows(result.data);
      setPreviewErrorMessage(null);
    })();
  }, [criteria, csvUploadVersion, currentStep, draft.runId, hasPickedAudienceMode, kind]);

  useEffect(() => {
    if (
      currentStep !== 2 ||
      !hasPickedAudienceMode ||
      launchType !== "sms" ||
      criteria.initialFilter !== "csv_upload"
    ) {
      smsCsvAudienceSummaryRequestRef.current += 1;
      setSmsCsvAudienceSummary(null);
      setSmsCsvAudienceSummaryLoading(false);
      setSmsCsvAudienceSummaryErrorMessage(null);
      return;
    }

    const requestId = ++smsCsvAudienceSummaryRequestRef.current;
    setSmsCsvAudienceSummaryLoading(true);
    setSmsCsvAudienceSummaryErrorMessage(null);
    void (async () => {
      const result = await loadSmsCsvAudienceSummaryAction({
        runId: draft.runId,
      });
      if (requestId !== smsCsvAudienceSummaryRequestRef.current) {
        return;
      }

      setSmsCsvAudienceSummaryLoading(false);
      if (!result.ok) {
        setSmsCsvAudienceSummary(null);
        setSmsCsvAudienceSummaryErrorMessage(result.message);
        return;
      }

      setSmsCsvAudienceSummary(result.data);
      setSmsCsvAudienceSummaryErrorMessage(null);
    })();
  }, [
    criteria.initialFilter,
    csvUploadVersion,
    currentStep,
    draft.runId,
    hasPickedAudienceMode,
    launchType,
  ]);

  useEffect(() => {
    const requestId = ++csvNewsletterLeaversRequestRef.current;
    setCsvNewsletterLeavers(null);
    setCsvNewsletterLeaversErrorMessage(null);
    if (
      currentStep !== 2 ||
      launchType === "sms" ||
      !hasPickedAudienceMode ||
      criteria.initialFilter !== "csv_upload"
    ) {
      return;
    }

    void (async () => {
      const result = await loadCsvNewsletterLeaversAction({
        runId: draft.runId,
        kind,
      });
      if (requestId !== csvNewsletterLeaversRequestRef.current) {
        return;
      }
      if (result.ok) {
        setCsvNewsletterLeavers(result.data.count);
      } else {
        setCsvNewsletterLeaversErrorMessage(result.message);
      }
    })();
  }, [
    criteria.initialFilter,
    csvUploadVersion,
    currentStep,
    draft.runId,
    hasPickedAudienceMode,
    kind,
    launchType,
  ]);

  useEffect(() => {
    if (
      currentStep !== 2 ||
      !hasPickedAudienceMode ||
      criteria.initialFilter !== "specific"
    ) {
      setVolunteerSearchRows([]);
      setVolunteerSearchErrorMessage(null);
      return;
    }

    if (volunteerSearchQuery.trim().length < 2) {
      setVolunteerSearchRows([]);
      setVolunteerSearchErrorMessage(null);
      return;
    }

    if (launchType === "sms" && selectedProjectIds.length === 0) {
      setVolunteerSearchRows([]);
      setVolunteerSearchErrorMessage(null);
      return;
    }

    const requestId = ++volunteerSearchRequestRef.current;
    const timer = setTimeout(() => {
      startVolunteerSearchTransition(async () => {
        const result =
          selectedSenderType === "org"
            ? await searchNewsletterSubscribersAction({
                query: volunteerSearchQuery,
              })
            : await searchProjectVolunteersAction({
                aliasProjectIds:
                  launchType === "sms" ? selectedProjectIds : aliasProjectIds,
                query: volunteerSearchQuery,
              });
        if (requestId !== volunteerSearchRequestRef.current) {
          return;
        }

        if (!result.ok) {
          setVolunteerSearchErrorMessage(result.message);
          return;
        }

        setVolunteerSearchRows(result.data);
        setVolunteerSearchErrorMessage(null);
      });
    }, 250);

    return () => {
      clearTimeout(timer);
    };
  }, [
    aliasProjectIds,
    criteria.initialFilter,
    currentStep,
    hasPickedAudienceMode,
    launchType,
    selectedSenderType,
    selectedProjectIdsKey,
    volunteerSearchQuery,
  ]);

  useEffect(() => {
    if (launchType === "sms") {
      if (currentStep < 4) {
        setSmsPreview(null);
        return;
      }

      const requestId = ++composePreviewRequestRef.current;
      const timer = setTimeout(() => {
        startSmsPreviewTransition(async () => {
          const result = await previewSmsBroadcast({
            runId: draft.runId,
          });
          if (requestId !== composePreviewRequestRef.current) {
            return;
          }

          if (!result.ok) {
            setSmsPreview(null);
            setToast({
              tone: "error",
              message: result.message,
            });
            return;
          }

          setSmsPreview(result.data);
        });
      }, 150);

      return () => {
        clearTimeout(timer);
      };
    }

    if (currentStep < 3) {
      return;
    }

    const requestId = ++composePreviewRequestRef.current;
    const timer = setTimeout(() => {
      startComposePreviewTransition(async () => {
        const result = await loadComposePreviewAction({
          runId: draft.runId,
          launchType,
          kind,
          criteria: toActionCriteria(criteria),
          fromEmail,
          subjectTemplate: subject,
          subjectTemplateB: subjectB,
          abTestEnabled,
          preheader,
          bodyHtmlTemplate: bodyHtml,
          bodyTextTemplate: bodyPlaintext,
          sampleIndex,
        });
        if (requestId !== composePreviewRequestRef.current) {
          return;
        }

        if (!result.ok) {
          setToast({
            tone: "error",
            message: result.message,
          });
          return;
        }

        setComposePreview(result.data);
        setSampleIndex(result.data.sampleIndex);
      });
    }, 150);

    return () => {
      clearTimeout(timer);
    };
  }, [
    bodyHtml,
    bodyPlaintext,
    csvUploadVersion,
    criteria,
    currentStep,
    draft.runId,
    fromEmail,
    launchType,
    kind,
    preheader,
    sampleIndex,
    subject,
    subjectB,
    abTestEnabled,
  ]);

  useEffect(() => {
    setSampleIndex(0);
    setWarningDismissFingerprint(null);
  }, [abTestEnabled, bodyHtml, bodyPlaintext, subject, subjectB]);

  useEffect(() => {
    if (!dirty || frozen) {
      return;
    }

    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      Reflect.set(event, "returnValue", "");
    };

    window.addEventListener("beforeunload", handler);
    return () => {
      window.removeEventListener("beforeunload", handler);
    };
  }, [dirty, frozen]);

  useEffect(() => {
    if (!dirty || frozen) {
      return;
    }

    const interval = setInterval(() => {
      void autosavePersistDraftRef.current?.("Autosaved");
    }, 30_000);

    return () => {
      clearInterval(interval);
    };
  }, [dirty, fingerprint, frozen]);

  useEffect(() => {
    if (toast === null) {
      return;
    }

    const timer = setTimeout(() => {
      setToast(null);
    }, 3000);

    return () => {
      clearTimeout(timer);
    };
  }, [toast]);

  const statusLabel =
    saveState === "saving" || savePending
      ? "Saving draft…"
      : saveState === "saved"
        ? (saveMessage ?? "Saved")
        : saveState === "error"
          ? (saveMessage ?? "Save failed")
          : dirty
            ? "Unsaved changes"
            : "All changes saved";

  return {
    currentStep,
    setCurrentStep,
    launchType,
    setLaunchType,
    name,
    setName,
    fromEmail,
    setFromEmail,
    replyToEmail,
    setReplyToEmail,
    subject,
    setSubject,
    subjectB,
    setSubjectB,
    abTestEnabled,
    setAbTestEnabled,
    preheader,
    setPreheader,
    bodyPlaintext,
    setBodyPlaintext,
    bodyHtml,
    setBodyHtml,
    bodyDesignJson,
    setBodyDesignJson,
    selectedAliasSignature,
    criteria,
    setCriteria,
    hasPickedAudienceMode,
    setHasPickedAudienceMode,
    countState,
    setCountState,
    previewRows,
    setPreviewRows,
    previewErrorMessage,
    csvUploadSummary,
    setCsvUploadSummary,
    csvUploadErrorMessage,
    setCsvUploadErrorMessage,
    csvNewsletterLeavers,
    csvNewsletterLeaversErrorMessage,
    smsCsvAudienceSummary,
    smsCsvAudienceSummaryLoading,
    smsCsvAudienceSummaryErrorMessage,
    csvUploadPending,
    startCsvUploadTransition,
    setCsvUploadVersion,
    statusCounts,
    statusCountsLoading,
    statusCountsErrorMessage,
    stateCounts,
    stateCountsLoading,
    stateCountsErrorMessage,
    volunteerSearchQuery,
    setVolunteerSearchQuery,
    volunteerSearchRows,
    setVolunteerSearchRows,
    volunteerSearchPending,
    volunteerSearchErrorMessage,
    setVolunteerSearchErrorMessage,
    composePreview,
    smsPreview,
    composePreviewPending,
    smsPreviewPending,
    setSampleIndex,
    setSaveState,
    setSaveMessage,
    setWarningDismissFingerprint,
    testSendOpen,
    setTestSendOpen,
    testRecipientEmail,
    setTestRecipientEmail,
    testPhoneE164,
    setTestPhoneE164,
    affectedContactsOpen,
    setAffectedContactsOpen,
    sendMode,
    setSendMode,
    scheduleDate,
    setScheduleDate,
    scheduleTime,
    setScheduleTime,
    confirmOpen,
    setConfirmOpen,
    runState,
    setRunState,
    scheduledAt,
    setScheduledAt,
    toast,
    setToast,
    countLoading,
    audiencePreviewLoading,
    savePending,
    startSaveTransition,
    submitPending,
    startSubmitTransition,
    testSendPending,
    startTestSendTransition,
    savedFingerprintRef,
    savedUpdatedAtRef,
    saveTimeoutRef,
    autosavePersistDraftRef,
    frozen,
    kind,
    availableAudienceModes,
    dirty,
    selectedSenderVerified,
    selectedSenderType,
    aliasProjects,
    effectiveProjectOptions,
    projectSelectionMode,
    previewFingerprint,
    warningDismissed,
    statusLabel,
  };
}
