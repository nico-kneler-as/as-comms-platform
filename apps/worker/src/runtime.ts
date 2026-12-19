import { run, type Runner, type TaskList } from "graphile-worker";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  campaignResendJobMaxAttempts,
  campaignResendJobName,
  campaignResendPayloadSchema,
  campaignSendJobMaxAttempts,
  campaignSendJobName,
  campaignSendPayloadSchema,
  salesforceSubscriptionFormsUsernamesDefault,
} from "@as-comms/contracts";
import {
  closeDatabaseConnection,
  createMailchimpCampaignTailStateRepository,
  createSalesforceSubscriptionOutboxRepository,
  createSalesforceSubscriptionReadbackRepository,
  createSubscriptionBoxAudienceSource,
  createDatabaseConnection,
  createStage1RepositoryBundleFromConnection,
  getOrgSenderByEmail,
  createStage5RepositoryBundleFromConnection,
  createStage2RepositoryBundleFromConnection,
  listBroadcastUploadedRecipientsForRun,
  listSendableNewsletterSubscribers,
  type DatabaseConnection,
  type Stage1Database,
} from "@as-comms/db";
import {
  createAudienceResolver,
  createCampaignSendOrchestrator,
  createExclusionFilter,
  createMergeRenderer,
  createStage1NormalizationService,
  createStage1PersistenceService,
  createSubscriptionBoxAudienceResolver,
  resolveAudienceListForRun,
  resolveUploadedAudienceForRun,
  readEnduranceListLinkConfig,
} from "@as-comms/domain";
import {
  capturePortHttpConfigSchema,
  createAnthropicClient,
  createGmailCapturePort,
  createMailchimpCapturePort,
  createPostmarkClient,
  createSalesforceApiClient,
  createSalesforceWriteClient,
  InlineTextFetcher,
  invokeModel,
  NotionPageFetcher,
  createSalesforceCapturePort,
  createSimpleTextingCapturePort,
  createTwilioProvider,
  ProviderCaptureConfigError,
  type FetchImplementation,
  type SalesforceCaptureServiceConfig,
  type TwilioProvider,
  WebPageFetcher,
} from "@as-comms/integrations";

import { createStage1IngestService } from "./ingest/index.js";
import {
  Stage1WorkerConfigError,
  readProjectInboxAliasesFromDb,
  readStage1LaunchScopeConfig,
  stage1LaunchScopeConfigSchema,
  type Stage1SafeRuntimeConfigSummary,
} from "./ops/config.js";
import { readNotionKnowledgeSyncConfig } from "./jobs/notion-knowledge-sync/index.js";
import { type CampaignSendTaskDependencies } from "./jobs/campaign-send/index.js";
import { type CampaignResendTaskDependencies } from "./jobs/campaign-resend/index.js";
import {
  createAutomatedEmailSendTaskDependencies,
  type AutomatedEmailSendTaskDependencies,
} from "./jobs/send-automated-email/index.js";
import { type SalesforceExpeditionMemberWithdrawTaskDependencies } from "./jobs/salesforce-expedition-member-withdraw.js";
import { type SmsBroadcastSendTaskDependencies } from "./jobs/sms-broadcast-send/index.js";
import { campaignEventsTailFinalizeJobName } from "./jobs/campaign-events-tail-finalize/index.js";
import { readPollPostmarkSenderStatusConfig } from "./jobs/poll-postmark-sender-status/index.js";
import { dailyOpsDigestJobName } from "./jobs/daily-ops-digest/index.js";
import { dedupHistoricalLedgerJobName } from "./jobs/dedup-historical-ledger.js";
import { pollInboxReadStateJobName } from "./jobs/poll-inbox-read-state.js";
import { reconcileCaptureGapsJobName } from "./jobs/reconcile-capture-gaps.js";
import { reconcileRoutingReviewQueueJobName } from "./jobs/reconcile-routing-review-queue.js";
import {
  reconcileSalesforceStateJobName,
  type ReconcileSalesforceStateTaskDependencies,
} from "./jobs/reconcile-salesforce-state.js";
import { reconcileStrandedCampaignRunsJobName } from "./jobs/reconcile-stranded-campaign-runs.js";
import { type SynthesizeProjectKnowledgeDependencies } from "./jobs/synthesize-project-knowledge/index.js";
import {
  createStage1SyncStateService,
  createStage1WorkerOrchestrationService,
  mailchimpTransitionSchedulerJobName,
  type MailchimpCapturePort,
  pollAiKnowledgeAutoSyncJobName,
  pollGmailLiveJobName,
  pollIntegrationHealthJobName,
  pollSalesforceLiveJobName,
  type SimpleTextingCapturePort,
  type Stage1WorkerOrchestrationService,
} from "./orchestration/index.js";
import { createTaskList } from "./tasks.js";
import { reconcileIdentityQueueJobName } from "./jobs/reconcile-identity-queue.js";
import { reconcileExternalSendContactsJobName } from "./jobs/reconcile-external-send-contacts.js";
import { reconcileStaleRunningJobName } from "./jobs/reconcile-stale-running.js";
import {
  reconcileSupersededProjectionsJobName,
  type ReconcileSupersededProjectionsTaskDependencies,
} from "./jobs/reconcile-superseded-projections.js";
import { sweepPendingOutboundsJobName } from "./jobs/sweep-pending-outbounds.js";
import { pollPostmarkSenderStatusJobName } from "./jobs/poll-postmark-sender-status/index.js";
import { salesforceAudienceListsSyncJobName } from "./jobs/salesforce-audience-lists-sync.js";
import { salesforceContactStatesSyncJobName } from "./jobs/salesforce-contact-states-sync.js";
import { salesforceProjectBoxesSyncJobName } from "./jobs/salesforce-project-boxes-sync.js";
import { salesforceSubscriptionPushJobName } from "./jobs/salesforce-subscription-push.js";
import { salesforceSubscriptionReadbackJobName } from "./jobs/salesforce-subscription-readback.js";
import { createOpsAlertSender } from "./ops-alert/sender.js";

const defaultSyncStateLeaseThresholdMs = 5 * 60 * 1000;
export const defaultCampaignSendPacedThreshold = 5_000;
export const defaultCampaignSendPacedBatchesPerExecution = 3;
export const defaultCampaignSendPacedIntervalSeconds = 300;
const mailchimpTransitionDiscoverySeedLookbackDays = 35;
const defaultSynthesisRootPageId = "3278a912921180598688fce711ab0509";
let hasLoggedAutomatedEmailWithdrawLinkDisabled = false;
type ReconcileSalesforceStateMode =
  ReconcileSalesforceStateTaskDependencies["mode"];

function parseBooleanEnv(value: unknown): boolean {
  // Pass booleans through unchanged. The schema this preprocess feeds is
  // composed inside an outer schema (workerConfigSchema), so when the outer
  // schema re-parses an already-parsed inner value, the preprocess fires a
  // second time on a boolean — which would otherwise fall through to the
  // non-string branch and incorrectly return false. Observed 2026-05-04 in
  // production after MAILCHIMP_TRANSITION_ENABLED=true was set.
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value !== "string") {
    return false;
  }

  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

const workerCaptureConfigSchema = z.object({
  gmail: capturePortHttpConfigSchema,
  salesforce: capturePortHttpConfigSchema,
  simpleTexting: capturePortHttpConfigSchema.optional(),
  mailchimp: capturePortHttpConfigSchema.optional(),
});

const workerMailchimpTransitionConfigSchema = z.object({
  enabled: z.preprocess(parseBooleanEnv, z.boolean()).default(false),
  discoverySeed: z.string().datetime(),
});

const workerSmsServiceConfigSchema = z.object({
  accountSid: z.string().min(1),
  authToken: z.string().min(1),
  messagingServiceSidOrFromNumber: z.string().min(1),
});

const workerSmsConfigSchema = z.object({
  enabled: z.preprocess(parseBooleanEnv, z.boolean()).default(false),
  service: workerSmsServiceConfigSchema.nullable(),
});

const workerWebConfigSchema = z.object({
  revalidateBaseUrl: z.string().url(),
  revalidateToken: z.string().min(1),
});

const workerConfigSchema = z.object({
  connectionString: z.string().min(1),
  concurrency: z.number().int().positive().default(1),
  launchScope: stage1LaunchScopeConfigSchema,
  capture: workerCaptureConfigSchema,
  mailchimpTransition: workerMailchimpTransitionConfigSchema,
  sms: workerSmsConfigSchema,
  web: workerWebConfigSchema.optional(),
});

export type WorkerConfig = z.infer<typeof workerConfigSchema>;

export interface Stage1WorkerRuntimeServices {
  readonly connection: DatabaseConnection;
  readonly orchestration: Stage1WorkerOrchestrationService;
  readonly taskList: TaskList;
  dispose(): Promise<void>;
}

function toCronMinuteInterval(providerLabel: string, seconds: number): number {
  if (seconds % 60 !== 0) {
    throw new Stage1WorkerConfigError(
      `${providerLabel} poll interval must be a whole-number multiple of 60 seconds for Graphile Worker crontab scheduling.`,
    );
  }

  return seconds / 60;
}

export function buildWorkerCrontab(
  config: WorkerConfig,
  input?: {
    readonly reconcileSalesforceStateRegistered?: boolean;
    readonly salesforceSubscriptionPushRegistered?: boolean;
    readonly salesforceSubscriptionReadbackRegistered?: boolean;
  },
): string {
  const gmailMinutes = toCronMinuteInterval(
    "Gmail live",
    config.launchScope.gmail.livePollIntervalSeconds,
  );
  const salesforceMinutes = toCronMinuteInterval(
    "Salesforce Task",
    config.launchScope.salesforce.taskPollIntervalSeconds,
  );

  return [
    `*/${String(gmailMinutes)} * * * * ${pollGmailLiveJobName} ?id=gmail-live-poll&max=1`,
    `*/${String(salesforceMinutes)} * * * * ${pollSalesforceLiveJobName} ?id=salesforce-live-poll&max=1`,
    `0 * * * * ${mailchimpTransitionSchedulerJobName} ?id=mailchimp-transition-scheduler&max=1`,
    `0 * * * * ${pollAiKnowledgeAutoSyncJobName} ?id=ai-knowledge-auto-sync-poll&max=1`,
    `*/5 * * * * ${pollIntegrationHealthJobName} ?id=integration-health-poll&max=1`,
    `*/5 * * * * ${pollPostmarkSenderStatusJobName} ?id=postmark-sender-status-poll&max=1`,
    `0 3 * * * ${campaignEventsTailFinalizeJobName} ?id=campaign-events-tail-finalize&max=1`,
    `*/5 * * * * ${sweepPendingOutboundsJobName} ?id=composer-orphan-sweep&max=1`,
    `* * * * * ${reconcileStaleRunningJobName} ?id=stale-running-sweep&max=1`,
    `*/5 * * * * ${reconcileStrandedCampaignRunsJobName} ?id=stranded-campaign-run-reconcile&max=1`,
    `*/15 * * * * ${reconcileIdentityQueueJobName} ?id=identity-queue-reconcile&max=1`,
    `*/15 * * * * ${reconcileExternalSendContactsJobName} ?id=external-send-contacts-reconcile&max=1`,
    `*/10 * * * * ${pollInboxReadStateJobName} ?id=inbox-read-state-poll&max=1`,
    `0 10 * * * ${dedupHistoricalLedgerJobName} ?id=dedup-historical-ledger&max=1`,
    `30 10 * * * ${reconcileCaptureGapsJobName} ?id=capture-gap-reconcile&max=1`,
    `*/15 * * * * ${reconcileRoutingReviewQueueJobName} ?id=routing-review-queue-reconcile&max=1`,
    `*/30 * * * * ${salesforceAudienceListsSyncJobName} ?id=salesforce-audience-lists-sync&max=1`,
    `20 */6 * * * ${salesforceContactStatesSyncJobName} ?id=salesforce-contact-states-sync&max=1`,
    `35 * * * * ${salesforceProjectBoxesSyncJobName} ?id=salesforce-project-boxes-sync&max=1`,
    ...(input?.salesforceSubscriptionPushRegistered === true
      ? [
          `* * * * * ${salesforceSubscriptionPushJobName} ?id=salesforce-subscription-push&max=1`,
        ]
      : []),
    ...(input?.salesforceSubscriptionReadbackRegistered === true
      ? [`*/5 * * * * ${salesforceSubscriptionReadbackJobName} ?id=salesforce-subscription-readback&max=1`]
      : []),
    ...(input?.reconcileSalesforceStateRegistered === false
      ? []
      : [
          `0 6 * * 0 ${reconcileSalesforceStateJobName} ?id=sf-state-reconcile&max=1`,
        ]),
    `0 11 * * 0 ${reconcileSupersededProjectionsJobName} ?id=superseded-projections-reconcile&max=1`,
    `0 13 * * * ${dailyOpsDigestJobName} ?id=daily-ops-digest&max=1`,
  ].join("\n");
}

function readSyncStateLeaseThresholdMs(env: NodeJS.ProcessEnv): number {
  const parsed = Number(
    env.SYNC_STATE_LEASE_THRESHOLD_MS ??
      String(defaultSyncStateLeaseThresholdMs),
  );

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultSyncStateLeaseThresholdMs;
  }

  return parsed;
}

function buildDefaultMailchimpTransitionDiscoverySeed(
  now = new Date(),
): string {
  return new Date(
    now.getTime() -
      mailchimpTransitionDiscoverySeedLookbackDays * 24 * 60 * 60 * 1000,
  ).toISOString();
}

function readOptionalTrimmedEnv(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function readRequiredEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];

  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${key} is required.`);
  }

  return value.trim();
}

function readOptionalStringEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: string,
): string {
  return readOptionalTrimmedEnv(env[key]) ?? defaultValue;
}

function readOptionalNullableStringEnv(
  env: NodeJS.ProcessEnv,
  key: string,
): string | null {
  return readOptionalTrimmedEnv(env[key]);
}

function readOptionalPositiveIntegerEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number,
): number {
  const rawValue = readOptionalTrimmedEnv(env[key]);

  if (rawValue === null) {
    return defaultValue;
  }

  const parsed = Number.parseInt(rawValue, 10);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${key} must be a positive integer when provided.`);
  }

  return parsed;
}

function readOptionalPositiveIntegerEnvOrDefault(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number,
  logger: Pick<Console, "warn">,
): number {
  const rawValue = readOptionalTrimmedEnv(env[key]);

  if (rawValue === null) {
    return defaultValue;
  }

  const parsed = Number(rawValue);
  if (
    !/^\d+$/u.test(rawValue) ||
    !Number.isSafeInteger(parsed) ||
    parsed <= 0
  ) {
    logger.warn(
      `Invalid ${key}=${JSON.stringify(rawValue)}; using default ${String(defaultValue)}.`,
    );
    return defaultValue;
  }

  return parsed;
}

export function readCampaignSendPacingConfig(
  env: NodeJS.ProcessEnv,
  logger: Pick<Console, "warn"> = console,
): {
  readonly thresholdRecipients: number;
  readonly batchesPerExecution: number;
  readonly intervalMs: number;
} {
  return {
    thresholdRecipients: readOptionalPositiveIntegerEnvOrDefault(
      env,
      "CAMPAIGN_SEND_PACED_THRESHOLD",
      defaultCampaignSendPacedThreshold,
      logger,
    ),
    batchesPerExecution: readOptionalPositiveIntegerEnvOrDefault(
      env,
      "CAMPAIGN_SEND_PACED_BATCHES_PER_EXECUTION",
      defaultCampaignSendPacedBatchesPerExecution,
      logger,
    ),
    intervalMs:
      readOptionalPositiveIntegerEnvOrDefault(
        env,
        "CAMPAIGN_SEND_PACED_INTERVAL_SECONDS",
        defaultCampaignSendPacedIntervalSeconds,
        logger,
      ) * 1000,
  };
}

function buildCampaignSendDependencies(input: {
  readonly connection: DatabaseConnection;
  readonly env: NodeJS.ProcessEnv;
  readonly campaigns: ReturnType<
    typeof createStage5RepositoryBundleFromConnection
  >;
  readonly repositories: ReturnType<
    typeof createStage1RepositoryBundleFromConnection
  >;
  readonly settings: ReturnType<
    typeof createStage2RepositoryBundleFromConnection
  >;
}): CampaignSendTaskDependencies | undefined {
  const serverToken = readOptionalTrimmedEnv(input.env.POSTMARK_SERVER_TOKEN);
  const baseUrl =
    readOptionalTrimmedEnv(input.env.POSTMARK_BASE_URL) ??
    "https://api.postmarkapp.com";

  if (serverToken === null) {
    console.warn(
      "Skipping campaign-send wiring because POSTMARK_SERVER_TOKEN is missing.",
    );
    return undefined;
  }

  const appUrl =
    readOptionalTrimmedEnv(input.env.NEXT_PUBLIC_APP_URL) ??
    readOptionalTrimmedEnv(input.env.WEB_BASE_URL);

  if (appUrl === null) {
    console.warn(
      "Skipping campaign-send wiring because NEXT_PUBLIC_APP_URL (or WEB_BASE_URL) is missing — required for unsubscribe links.",
    );
    return undefined;
  }

  const membershipAudienceResolver = createAudienceResolver({
    repositories: {
      contacts: input.repositories.contacts,
      contactMemberships: input.repositories.contactMemberships,
      canonicalEvents: input.repositories.canonicalEvents,
      projectDimensions: input.repositories.projectDimensions,
      settingsProjects: input.settings.projects,
    },
  });
  const audienceResolver = createSubscriptionBoxAudienceResolver({
    repositories: {
      contacts: input.repositories.contacts,
      contactMemberships: input.repositories.contactMemberships,
      canonicalEvents: input.repositories.canonicalEvents,
      projectDimensions: input.repositories.projectDimensions,
      settingsProjects: input.settings.projects,
    },
    source: createSubscriptionBoxAudienceSource(input.connection.db),
    membershipResolver: membershipAudienceResolver,
  });
  const exclusionFilter = createExclusionFilter({
    repositories: {
      campaignRuns: input.campaigns.campaignRuns,
      contactConsent: input.campaigns.contactConsent,
      suppressionList: input.campaigns.suppressionList,
      newsletterSuppressions: input.campaigns.newsletterSuppressions,
      salesforceEmailOptOuts: input.campaigns.salesforceContactStates,
      emailOptOuts: input.campaigns.emailOptOuts,
      repeatedBounces: input.campaigns.repeatedBounces,
    },
  });
  const mergeRenderer = createMergeRenderer();
  const postmarkClient = createPostmarkClient({
    serverToken,
    accountToken: readOptionalTrimmedEnv(input.env.POSTMARK_ACCOUNT_TOKEN),
    webhookSigningSecret:
      readOptionalTrimmedEnv(input.env.POSTMARK_WEBHOOK_SIGNING_SECRET) ??
      "unused",
    baseUrl,
  });
  const broadcastMessageStream =
    readOptionalTrimmedEnv(input.env.POSTMARK_BROADCAST_STREAM_ID) ??
    "broadcast";
  const listMessageStream =
    readOptionalTrimmedEnv(input.env.POSTMARK_LISTS_STREAM_ID) ?? "lists";
  const pacing = readCampaignSendPacingConfig(input.env);

  return {
    orchestrator: createCampaignSendOrchestrator({
      repositories: {
        campaignRuns: input.campaigns.campaignRuns,
        audienceSnapshots: input.campaigns.audienceSnapshots,
        settingsProjects: input.settings.projects,
        settingsAliases: input.settings.aliases,
        orgSettings: input.campaigns.orgSettings,
        orgSenders: {
          findDisplayNameByEmail: async (email) =>
            (
              await getOrgSenderByEmail(
                input.connection.db,
                email.trim().toLowerCase(),
              )
            )?.displayName ?? null,
        },
        audienceLists: input.campaigns.audienceLists,
        broadcastWebVersions: {
          ensure: (runId) => input.campaigns.broadcastWebVersions.ensure(runId),
          async storeRendered(runId, rendered) {
            await input.campaigns.broadcastWebVersions.storeRendered(
              runId,
              rendered,
            );
          },
        },
        auditEvidence: input.repositories.auditEvidence,
      },
      audienceResolver,
      resolveUploadedAudience: (run, at) => {
        void at;
        return resolveUploadedAudienceForRun(
          {
            uploadedRecipients: {
              listForRun: (runId) =>
                listBroadcastUploadedRecipientsForRun(
                  input.connection.db,
                  runId,
                ),
            },
            contacts: input.repositories.contacts,
            settingsProjects: input.settings.projects,
            settingsAliases: input.settings.aliases,
          },
          {
            runId: run.id,
            fromEmail: run.fromEmail,
            projectId: run.projectId,
          },
        );
      },
      resolveAudienceList: (run, at) => {
        void at;
        if (run.audienceListId == null) {
          throw new Error(
            `Campaign run ${run.id} is missing its audience list id.`,
          );
        }
        return resolveAudienceListForRun(
          {
            audienceLists: input.campaigns.audienceLists,
            contacts: input.repositories.contacts,
          },
          {
            listId: run.audienceListId,
            fromEmail: run.fromEmail,
          },
        );
      },
      resolveNewsletterAudience: async () =>
        (await listSendableNewsletterSubscribers(input.connection.db)).map((subscriber) => ({
          contactId: null,
          newsletterSubscriberId: subscriber.id,
          frozenEmail: subscriber.email,
          frozenFirstName: subscriber.firstName ?? null,
          frozenProjectName: null,
          frozenProjectId: null,
          frozenAliasEmail: null,
        })),
      resolveStandingListAudience: async (listIds) => {
        const members =
          (await input.campaigns.salesforceAudienceLists.resolveStandingListAudience?.(
            listIds,
          )) ?? null;
        return members;
      },
      loadAudienceSets: (run) => input.campaigns.audienceComposition.loadSets(run),
      residenceStates: input.campaigns.salesforceContactStates,
      exclusionFilter,
      mergeRenderer,
      listLinkConfig: readEnduranceListLinkConfig(input.env),
      postmarkClient,
      appUrl,
      broadcastMessageStream,
      listMessageStream,
      pacing,
      async scheduleContinuation(runId, runAt) {
        const payload = campaignSendPayloadSchema.parse({ runId });
        await input.connection.db.execute(sql`
          select graphile_worker.add_job(
            identifier => ${campaignSendJobName},
            payload => ${JSON.stringify(payload)}::json,
            run_at => ${runAt.toISOString()}::timestamptz,
            job_key => ${`campaign-send:${runId}`},
            job_key_mode => 'replace',
            max_attempts => ${campaignSendJobMaxAttempts}
          )
        `);
      },
      async scheduleResend(childRunId, runAt) {
        const payload = campaignResendPayloadSchema.parse({ childRunId });
        await input.connection.db.execute(sql`
          select graphile_worker.add_job(
            identifier => ${campaignResendJobName},
            payload => ${JSON.stringify(payload)}::json,
            run_at => ${runAt.toISOString()}::timestamptz,
            job_key => ${`campaign-resend:${childRunId}`},
            job_key_mode => 'replace',
            max_attempts => ${campaignResendJobMaxAttempts}
          )
        `);
      },
      newsletterSubscribeUrl:
        readOptionalTrimmedEnv(input.env.NEWSLETTER_SUBSCRIBE_PAGE_URL) ??
        undefined,
    }),
  };
}

function buildAutomatedEmailSendDependencies(input: {
  readonly connection: DatabaseConnection;
  readonly env: NodeJS.ProcessEnv;
  readonly repositories: ReturnType<
    typeof createStage1RepositoryBundleFromConnection
  >;
  readonly settings: ReturnType<
    typeof createStage2RepositoryBundleFromConnection
  >;
  readonly suppressionList: AutomatedEmailSendTaskDependencies["suppressionList"];
}): AutomatedEmailSendTaskDependencies {
  const salesforceConfigKeys = [
    "SALESFORCE_LOGIN_URL",
    "SALESFORCE_CLIENT_ID",
    "SALESFORCE_USERNAME",
    "SALESFORCE_JWT_PRIVATE_KEY",
  ];
  const salesforceClient = salesforceConfigKeys.some(
    (key) => !input.env[key]?.trim(),
  )
    ? null
    : createSalesforceApiClient(readAutomatedEmailSalesforceConfig(input.env));
  const postmarkServerToken = readOptionalTrimmedEnv(
    input.env.POSTMARK_SERVER_TOKEN,
  );
  const postmarkBaseUrl = readOptionalTrimmedEnv(input.env.POSTMARK_BASE_URL);
  const postmarkClient =
    postmarkServerToken === null
      ? null
      : createPostmarkClient({
          serverToken: postmarkServerToken,
          accountToken: readOptionalTrimmedEnv(
            input.env.POSTMARK_ACCOUNT_TOKEN,
          ),
          webhookSigningSecret:
            readOptionalTrimmedEnv(input.env.POSTMARK_WEBHOOK_SIGNING_SECRET) ??
            "unused",
          ...(postmarkBaseUrl === null ? {} : { baseUrl: postmarkBaseUrl }),
        });
  const withdrawLinkSettings = readAutomatedEmailWithdrawLinkSettings(input.env);
  const withdrawLink = withdrawLinkSettings.enabled
    ? { secret: withdrawLinkSettings.secret, baseUrl: withdrawLinkSettings.baseUrl }
    : null;
  if (!withdrawLinkSettings.enabled && !hasLoggedAutomatedEmailWithdrawLinkDisabled) {
    hasLoggedAutomatedEmailWithdrawLinkDisabled = true;
    console.info(JSON.stringify({
      event: "automated_email.withdraw_link.disabled",
      reason: withdrawLinkSettings.reason,
    }));
  }

  return createAutomatedEmailSendTaskDependencies({
    db: input.connection.db,
    persistence: createStage1PersistenceService(input.repositories),
    contacts: input.repositories.contacts,
    projects: input.settings.projects,
    salesforceClient,
    postmarkClient,
    suppressionList: input.suppressionList,
    withdrawLink,
    opsAlert: createOpsAlertSender({
      env: input.env,
      stateRepository: input.settings.opsAlertState,
    }),
  });
}

function readAutomatedEmailSalesforceConfig(
  env: NodeJS.ProcessEnv,
): SalesforceCaptureServiceConfig {
  return {
    // This field guards the Salesforce capture HTTP service, not direct SOQL
    // calls. The API client does not use it, but its shared config type requires
    // a non-empty value.
    bearerToken: "direct-salesforce-api-client",
    loginUrl: readRequiredEnv(env, "SALESFORCE_LOGIN_URL"),
    clientId: readRequiredEnv(env, "SALESFORCE_CLIENT_ID"),
    username: readRequiredEnv(env, "SALESFORCE_USERNAME"),
    jwtPrivateKey: readRequiredEnv(env, "SALESFORCE_JWT_PRIVATE_KEY"),
    jwtExpirationSeconds: readOptionalPositiveIntegerEnv(
      env,
      "SALESFORCE_JWT_EXPIRATION_SECONDS",
      180,
    ),
    apiVersion: readOptionalStringEnv(env, "SALESFORCE_API_VERSION", "61.0"),
    contactCaptureMode: "delta_polling",
    membershipCaptureMode: "delta_polling",
  };
}

function readWorkerSmsConfig(
  env: NodeJS.ProcessEnv,
): z.infer<typeof workerSmsConfigSchema> {
  const accountSid = readOptionalTrimmedEnv(env.TWILIO_ACCOUNT_SID);
  const authToken = readOptionalTrimmedEnv(env.TWILIO_AUTH_TOKEN);
  const messagingServiceSidOrFromNumber = readOptionalTrimmedEnv(
    env.TWILIO_MESSAGING_SERVICE_SID_OR_FROM_NUMBER,
  );
  const providedCount = [
    accountSid,
    authToken,
    messagingServiceSidOrFromNumber,
  ].filter((value) => value !== null).length;

  if (providedCount > 0 && providedCount < 3) {
    throw new Stage1WorkerConfigError(
      "TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_MESSAGING_SERVICE_SID_OR_FROM_NUMBER must all be set together.",
    );
  }

  const enabled = parseBooleanEnv(env.SMS_ENABLED);
  const service =
    accountSid === null ||
    authToken === null ||
    messagingServiceSidOrFromNumber === null
      ? null
      : workerSmsServiceConfigSchema.parse({
          accountSid,
          authToken,
          messagingServiceSidOrFromNumber,
        });

  if (enabled && service === null) {
    throw new Stage1WorkerConfigError(
      "TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_MESSAGING_SERVICE_SID_OR_FROM_NUMBER are required when SMS_ENABLED is true.",
    );
  }

  return workerSmsConfigSchema.parse({
    enabled,
    service,
  });
}

function buildSmsBroadcastSendDependencies(input: {
  readonly sms: WorkerConfig["sms"];
  readonly campaigns: ReturnType<
    typeof createStage5RepositoryBundleFromConnection
  >;
  readonly repositories: ReturnType<
    typeof createStage1RepositoryBundleFromConnection
  >;
}): SmsBroadcastSendTaskDependencies {
  const provider: Pick<TwilioProvider, "sendSms"> | null =
    input.sms.service === null ? null : createTwilioProvider(input.sms.service);

  return {
    campaignRuns: input.campaigns.campaignRuns,
    repositories: {
      smsMessages: input.repositories.smsMessages,
      consentRecords: input.repositories.consentRecords,
    },
    provider,
    smsEnabled: input.sms.enabled,
  };
}

function buildSalesforceSubscriptionPushDependencies(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly connection: DatabaseConnection;
  readonly repositories: ReturnType<
    typeof createStage1RepositoryBundleFromConnection
  >;
  readonly settings: ReturnType<
    typeof createStage2RepositoryBundleFromConnection
  >;
}) {
  const requiredKeys = [
    "SALESFORCE_LOGIN_URL",
    "SALESFORCE_CLIENT_ID",
    "SALESFORCE_USERNAME",
    "SALESFORCE_JWT_PRIVATE_KEY",
  ] as const;
  const enabled = input.env.SALESFORCE_SUBSCRIPTION_PUSH_ENABLED === "true";
  const complete = requiredKeys.every((key) => Boolean(input.env[key]?.trim()));
  if (!enabled || !complete) {
    console.info(JSON.stringify({
      event: "salesforce.subscription_push.disabled",
    }));
    return undefined;
  }

  return {
    outbox: createSalesforceSubscriptionOutboxRepository(input.connection.db),
    projectDimensions: input.repositories.projectDimensions,
    writeClient: createSalesforceWriteClient({
      loginUrl: readRequiredEnv(input.env, "SALESFORCE_LOGIN_URL"),
      clientId: readRequiredEnv(input.env, "SALESFORCE_CLIENT_ID"),
      username: readRequiredEnv(input.env, "SALESFORCE_USERNAME"),
      jwtPrivateKey: readRequiredEnv(input.env, "SALESFORCE_JWT_PRIVATE_KEY"),
      jwtExpirationSeconds: readOptionalPositiveIntegerEnv(
        input.env,
        "SALESFORCE_JWT_EXPIRATION_SECONDS",
        180,
      ),
      apiVersion: readOptionalStringEnv(
        input.env,
        "SALESFORCE_API_VERSION",
        "61.0",
      ),
    }),
    opsAlertSender: createOpsAlertSender({
      env: input.env,
      stateRepository: input.settings.opsAlertState,
    }),
  };
}

export type AutomatedEmailWithdrawLinkSettings =
  | {
      readonly enabled: false;
      readonly reason: "missing_secret" | "invalid_secret" | "missing_web_base_url";
    }
  | { readonly enabled: true; readonly secret: string; readonly baseUrl: string };

/** Pure: whether automated emails can carry a signed withdraw link. */
export function readAutomatedEmailWithdrawLinkSettings(
  env: NodeJS.ProcessEnv,
): AutomatedEmailWithdrawLinkSettings {
  const secret = readOptionalTrimmedEnv(env.EXPEDITION_WITHDRAW_LINK_SECRET);
  const baseUrl = readOptionalTrimmedEnv(env.WEB_BASE_URL);
  if (secret === null) return { enabled: false, reason: "missing_secret" };
  if (secret.length < 32) return { enabled: false, reason: "invalid_secret" };
  if (baseUrl === null) return { enabled: false, reason: "missing_web_base_url" };
  return { enabled: true, secret, baseUrl };
}

export type SalesforceExpeditionWithdrawSettings =
  | { readonly enabled: false; readonly reason: "disabled" | "missing_salesforce_jwt_config" }
  | { readonly enabled: true };

/** Pure: whether the Salesforce withdraw job may be registered. */
export function readSalesforceExpeditionWithdrawSettings(
  env: NodeJS.ProcessEnv,
): SalesforceExpeditionWithdrawSettings {
  const requiredKeys = [
    "SALESFORCE_LOGIN_URL",
    "SALESFORCE_CLIENT_ID",
    "SALESFORCE_USERNAME",
    "SALESFORCE_JWT_PRIVATE_KEY",
  ] as const;
  if (env.SALESFORCE_EXPEDITION_WITHDRAW_ENABLED?.trim() !== "true") {
    return { enabled: false, reason: "disabled" };
  }
  if (!requiredKeys.every((key) => Boolean(env[key]?.trim()))) {
    return { enabled: false, reason: "missing_salesforce_jwt_config" };
  }
  return { enabled: true };
}

function buildSalesforceExpeditionMemberWithdrawDependencies(input: {
  readonly env: NodeJS.ProcessEnv;
}): SalesforceExpeditionMemberWithdrawTaskDependencies | undefined {
  const settings = readSalesforceExpeditionWithdrawSettings(input.env);
  if (!settings.enabled) {
    console.info(JSON.stringify({
      event: "salesforce.expedition_withdraw.disabled",
      reason: settings.reason,
    }));
    return undefined;
  }
  const config = readAutomatedEmailSalesforceConfig(input.env);
  return {
    salesforceClient: createSalesforceApiClient(config),
    writeClient: createSalesforceWriteClient({
      loginUrl: config.loginUrl,
      clientId: config.clientId,
      username: config.username,
      jwtPrivateKey: config.jwtPrivateKey,
      jwtExpirationSeconds: config.jwtExpirationSeconds,
      apiVersion: config.apiVersion,
    }),
  };
}

export type SalesforceSubscriptionReadbackSettings =
  | {
      readonly enabled: false;
      readonly reason:
        | "mode_off"
        | "invalid_mode"
        | "missing_salesforce_username";
    }
  | {
      readonly enabled: true;
      readonly mode: "dry_run" | "apply";
      readonly integrationUsername: string;
      readonly formsUsernames: readonly string[];
    };

/**
 * Pure env parsing for the Salesforce subscription readback job. Off unless
 * SALESFORCE_SUBSCRIPTION_READBACK_MODE is exactly dry_run or apply. A blank
 * SALESFORCE_SUBSCRIPTION_FORMS_USERNAMES falls back to the default list: an
 * empty list would turn website-form unticks into opt-outs.
 */
export function readSalesforceSubscriptionReadbackSettings(
  env: NodeJS.ProcessEnv,
): SalesforceSubscriptionReadbackSettings {
  const mode = (env.SALESFORCE_SUBSCRIPTION_READBACK_MODE ?? "off")
    .trim()
    .toLowerCase();
  if (mode === "" || mode === "off") {
    return { enabled: false, reason: "mode_off" };
  }
  if (mode !== "dry_run" && mode !== "apply") {
    return { enabled: false, reason: "invalid_mode" };
  }
  const integrationUsername = readOptionalTrimmedEnv(env.SALESFORCE_USERNAME);
  if (integrationUsername === null) {
    return { enabled: false, reason: "missing_salesforce_username" };
  }
  const configuredForms = (env.SALESFORCE_SUBSCRIPTION_FORMS_USERNAMES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return {
    enabled: true,
    mode,
    integrationUsername,
    formsUsernames:
      configuredForms.length === 0
        ? salesforceSubscriptionFormsUsernamesDefault
        : configuredForms,
  };
}

function buildSalesforceSubscriptionReadbackDependencies(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly connection: DatabaseConnection;
  readonly capture: ReturnType<typeof createSalesforceCapturePort>;
}) {
  const settings = readSalesforceSubscriptionReadbackSettings(input.env);
  if (!settings.enabled) {
    if (settings.reason === "invalid_mode") {
      console.error(
        JSON.stringify({ event: "salesforce.subscription_readback.invalid_mode" }),
      );
    }
    console.info(
      JSON.stringify({
        event: "salesforce.subscription_readback.disabled",
        reason: settings.reason,
      }),
    );
    return undefined;
  }
  return {
    mode: settings.mode,
    integrationUsername: settings.integrationUsername,
    formsUsernames: settings.formsUsernames,
    capture: input.capture,
    repository: createSalesforceSubscriptionReadbackRepository(
      input.connection.db,
    ),
  } as const;
}

function buildReconcileSalesforceStateDependencies(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly db: Stage1Database;
  readonly repositories: ReturnType<
    typeof createStage1RepositoryBundleFromConnection
  >;
}): ReconcileSalesforceStateTaskDependencies | undefined {
  const requiredEnvs = [
    "SALESFORCE_CAPTURE_TOKEN",
    "SALESFORCE_LOGIN_URL",
    "SALESFORCE_CLIENT_ID",
    "SALESFORCE_USERNAME",
    "SALESFORCE_JWT_PRIVATE_KEY",
  ];

  const missingEnvKeys = requiredEnvs.filter((key) => !input.env[key]?.trim());

  if (missingEnvKeys.length > 0) {
    console.warn(
      `Skipping reconcile-salesforce-state wiring — SF env config incomplete: ${missingEnvKeys.join(", ")}.`,
    );
    return undefined;
  }

  const salesforceConfig = readSalesforceCaptureConfig(input.env);
  const apiClient = createSalesforceApiClient(salesforceConfig);
  const mode = parseReconcileMode(input.env.RECONCILE_SF_STATE_MODE);

  return {
    db: input.db,
    repositories: input.repositories,
    apiClient,
    mode,
    salesforceConfig,
  };
}

function buildSynthesizeProjectKnowledgeDependencies(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImplementation: FetchImplementation;
  readonly repositories: ReturnType<
    typeof createStage1RepositoryBundleFromConnection
  >;
  readonly settings: ReturnType<
    typeof createStage2RepositoryBundleFromConnection
  >;
  readonly db: Stage1Database;
}): SynthesizeProjectKnowledgeDependencies | undefined {
  const notionApiKey = readOptionalTrimmedEnv(input.env.NOTION_API_KEY);
  const anthropicApiKey = readOptionalTrimmedEnv(input.env.ANTHROPIC_API_KEY);

  if (notionApiKey === null || anthropicApiKey === null) {
    console.warn(
      "Skipping synthesize-project-knowledge wiring because NOTION_API_KEY or ANTHROPIC_API_KEY is missing.",
    );
    return undefined;
  }

  const anthropicClient = createAnthropicClient({
    ANTHROPIC_API_KEY: anthropicApiKey,
  });
  const model =
    readOptionalTrimmedEnv(input.env.ANTHROPIC_MODEL) ?? "claude-sonnet-4-6";

  return {
    repositories: {
      projectDimensions: input.repositories.projectDimensions,
      projectKnowledge: input.repositories.projectKnowledge,
      settingsProjects: input.settings.projects,
    },
    fetchers: {
      notion: new NotionPageFetcher({ apiKey: notionApiKey }),
      web_page: new WebPageFetcher({
        fetchImplementation: input.fetchImplementation,
      }),
      inline_text: new InlineTextFetcher(),
    },
    notion: {
      apiKey: notionApiKey,
      rootPageId:
        readOptionalTrimmedEnv(input.env.AI_ASSISTANT_TRAINING_ROOT_PAGE_ID) ??
        defaultSynthesisRootPageId,
    },
    model,
    invokeModel: (payload) => invokeModel(anthropicClient, payload),
    db: input.db,
  };
}

function readSalesforceCaptureConfig(
  env: NodeJS.ProcessEnv,
): SalesforceCaptureServiceConfig {
  return {
    bearerToken: readRequiredEnv(env, "SALESFORCE_CAPTURE_TOKEN"),
    loginUrl: readRequiredEnv(env, "SALESFORCE_LOGIN_URL"),
    clientId: readRequiredEnv(env, "SALESFORCE_CLIENT_ID"),
    username: readRequiredEnv(env, "SALESFORCE_USERNAME"),
    jwtPrivateKey: readRequiredEnv(env, "SALESFORCE_JWT_PRIVATE_KEY"),
    jwtExpirationSeconds: readOptionalPositiveIntegerEnv(
      env,
      "SALESFORCE_JWT_EXPIRATION_SECONDS",
      180,
    ),
    apiVersion: readOptionalStringEnv(env, "SALESFORCE_API_VERSION", "61.0"),
    contactCaptureMode: readOptionalStringEnv(
      env,
      "SALESFORCE_CONTACT_CAPTURE_MODE",
      "delta_polling",
    ) as "delta_polling" | "cdc_compatible",
    membershipCaptureMode: readOptionalStringEnv(
      env,
      "SALESFORCE_MEMBERSHIP_CAPTURE_MODE",
      "delta_polling",
    ) as "delta_polling" | "cdc_compatible",
    membershipObjectName: readOptionalStringEnv(
      env,
      "SALESFORCE_EXPEDITION_MEMBER_OBJECT",
      "Expedition_Members__c",
    ),
    membershipContactField: readOptionalStringEnv(
      env,
      "SALESFORCE_EXPEDITION_MEMBER_CONTACT_FIELD",
      "Contact__c",
    ),
    membershipProjectField: readOptionalStringEnv(
      env,
      "SALESFORCE_EXPEDITION_MEMBER_PROJECT_FIELD",
      "Project__c",
    ),
    membershipProjectNameField: readOptionalStringEnv(
      env,
      "SALESFORCE_EXPEDITION_MEMBER_PROJECT_NAME_FIELD",
      "Project__r.Name",
    ),
    membershipExpeditionField: readOptionalStringEnv(
      env,
      "SALESFORCE_EXPEDITION_MEMBER_EXPEDITION_FIELD",
      "Expedition__c",
    ),
    membershipExpeditionNameField: readOptionalStringEnv(
      env,
      "SALESFORCE_EXPEDITION_MEMBER_EXPEDITION_NAME_FIELD",
      "Expedition__r.Name",
    ),
    membershipRoleField: readOptionalNullableStringEnv(
      env,
      "SALESFORCE_EXPEDITION_MEMBER_ROLE_FIELD",
    ),
    membershipStatusField: readOptionalStringEnv(
      env,
      "SALESFORCE_EXPEDITION_MEMBER_STATUS_FIELD",
      "Status__c",
    ),
    taskContactField: readOptionalStringEnv(
      env,
      "SALESFORCE_TASK_CONTACT_FIELD",
      "WhoId",
    ),
    taskChannelField: readOptionalStringEnv(
      env,
      "SALESFORCE_TASK_CHANNEL_FIELD",
      "TaskSubtype",
    ),
    taskEmailChannelValues: ["Email"],
    taskSmsChannelValues: ["SMS", "Text"],
    taskSnippetField: readOptionalStringEnv(
      env,
      "SALESFORCE_TASK_SNIPPET_FIELD",
      "Description",
    ),
    taskOccurredAtField: readOptionalStringEnv(
      env,
      "SALESFORCE_TASK_OCCURRED_AT_FIELD",
      "CreatedDate",
    ),
    taskCrossProviderKeyField: readOptionalNullableStringEnv(
      env,
      "SALESFORCE_TASK_CROSS_PROVIDER_KEY_FIELD",
    ),
    timeoutMs: readOptionalPositiveIntegerEnv(
      env,
      "SALESFORCE_CAPTURE_TIMEOUT_MS",
      15_000,
    ),
  };
}

function parseReconcileMode(
  value: string | undefined,
): ReconcileSalesforceStateMode {
  const trimmed = value?.trim();

  // Default is "enforce"; opt out only with RECONCILE_SF_STATE_MODE=dry_run.
  if (trimmed === undefined || trimmed === "") {
    return "enforce";
  }

  if (trimmed === "dry_run") {
    return "dry_run";
  }

  if (trimmed === "enforce") {
    return "enforce";
  }

  throw new Error(
    `Invalid RECONCILE_SF_STATE_MODE value: "${trimmed}". Must be "dry_run" or "enforce".`,
  );
}

function readMailchimpTransitionConfig(
  env: NodeJS.ProcessEnv,
  now = new Date(),
): z.infer<typeof workerMailchimpTransitionConfigSchema> {
  const rawEnabled = env.MAILCHIMP_TRANSITION_ENABLED;
  const preProcessOutput = parseBooleanEnv(rawEnabled);
  const parsed = workerMailchimpTransitionConfigSchema.parse({
    enabled: rawEnabled,
    discoverySeed:
      env.MAILCHIMP_TRANSITION_DISCOVERY_SEED ??
      buildDefaultMailchimpTransitionDiscoverySeed(now),
  });
  console.info(
    `[mailchimp.config.diag] rawEnabled=${JSON.stringify(rawEnabled ?? null)} parseBooleanEnv=${String(preProcessOutput)} parsed.enabled=${String(parsed.enabled)}`,
  );
  return parsed;
}

function readOptionalCaptureConfig(
  env: NodeJS.ProcessEnv,
  input: {
    readonly baseUrlKey: string;
    readonly tokenKey: string;
    readonly timeoutMsKey?: string;
    readonly defaultTimeoutMs?: number;
  },
):
  | {
      readonly baseUrl?: string;
      readonly bearerToken?: string;
      readonly timeoutMs?: number;
    }
  | undefined {
  const baseUrl = env[input.baseUrlKey];
  const bearerToken = env[input.tokenKey];

  if (baseUrl === undefined && bearerToken === undefined) {
    return undefined;
  }

  const timeoutFromEnv =
    input.timeoutMsKey === undefined
      ? undefined
      : Number.parseInt(env[input.timeoutMsKey] ?? "", 10);
  const timeoutMs =
    timeoutFromEnv !== undefined && Number.isFinite(timeoutFromEnv)
      ? timeoutFromEnv
      : input.defaultTimeoutMs;

  return {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(bearerToken === undefined ? {} : { bearerToken }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function buildDeferredLaunchScopeMessage(providerLabel: string): string {
  return `${providerLabel} capture is deferred for the narrowed Gmail + Salesforce Stage 1 launch scope. Configure this capture port only when resuming non-launch providers.`;
}

function readOptionalWebConfig(env: NodeJS.ProcessEnv):
  | {
      readonly revalidateBaseUrl?: string;
      readonly revalidateToken?: string;
    }
  | undefined {
  const revalidateBaseUrl = env.INBOX_REVALIDATE_BASE_URL;
  const revalidateToken = env.INBOX_REVALIDATE_TOKEN;

  if (revalidateBaseUrl === undefined && revalidateToken === undefined) {
    return undefined;
  }

  return {
    ...(revalidateBaseUrl === undefined ? {} : { revalidateBaseUrl }),
    ...(revalidateToken === undefined ? {} : { revalidateToken }),
  };
}

function rejectDeferredLaunchScopeProvider(
  providerLabel: string,
): Promise<never> {
  return Promise.reject(
    new ProviderCaptureConfigError(
      buildDeferredLaunchScopeMessage(providerLabel),
    ),
  );
}

function createDeferredSimpleTextingCapturePort(): SimpleTextingCapturePort {
  return {
    captureHistoricalBatch: () =>
      rejectDeferredLaunchScopeProvider("SimpleTexting"),
    captureLiveBatch: () => rejectDeferredLaunchScopeProvider("SimpleTexting"),
  };
}

function createDeferredMailchimpCapturePort(): MailchimpCapturePort {
  return {
    captureHistoricalBatch: () =>
      rejectDeferredLaunchScopeProvider("Mailchimp"),
    captureTransitionBatch: () =>
      rejectDeferredLaunchScopeProvider("Mailchimp"),
  };
}

export function readWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig | null {
  if (env.WORKER_BOOT_MODE !== "run") {
    return null;
  }

  return workerConfigSchema.parse({
    connectionString: env.WORKER_DATABASE_URL ?? env.DATABASE_URL,
    concurrency:
      env.WORKER_CONCURRENCY === undefined
        ? 1
        : Number.parseInt(env.WORKER_CONCURRENCY, 10),
    launchScope: readStage1LaunchScopeConfig(env),
    capture: {
      gmail: {
        baseUrl: env.GMAIL_CAPTURE_BASE_URL,
        bearerToken: env.GMAIL_CAPTURE_TOKEN,
      },
      salesforce: {
        baseUrl: env.SALESFORCE_CAPTURE_BASE_URL,
        bearerToken: env.SALESFORCE_CAPTURE_TOKEN,
      },
      simpleTexting: readOptionalCaptureConfig(env, {
        baseUrlKey: "SIMPLETEXTING_CAPTURE_BASE_URL",
        tokenKey: "SIMPLETEXTING_CAPTURE_TOKEN",
      }),
      mailchimp: readOptionalCaptureConfig(env, {
        baseUrlKey: "MAILCHIMP_CAPTURE_BASE_URL",
        tokenKey: "MAILCHIMP_CAPTURE_TOKEN",
        timeoutMsKey: "MAILCHIMP_CAPTURE_TIMEOUT_MS",
        // Mailchimp's Marketing API can be slow on /reports/email-activity
        // for large campaigns. Observed 2026-05-04: P95 17s+ for legitimate
        // responses. Default 60s; override via MAILCHIMP_CAPTURE_TIMEOUT_MS.
        defaultTimeoutMs: 60_000,
      }),
    },
    mailchimpTransition: readMailchimpTransitionConfig(env),
    sms: readWorkerSmsConfig(env),
    web: readOptionalWebConfig(env),
  });
}

export function buildSafeRuntimeConfigSummary(
  config: WorkerConfig,
): Stage1SafeRuntimeConfigSummary {
  return {
    concurrency: config.concurrency,
    gmail: {
      historicalBackfillMode: config.launchScope.gmail.historicalBackfillMode,
      liveAccount: config.launchScope.gmail.liveAccount,
      projectInboxAliases: config.launchScope.gmail.projectInboxAliases,
      livePollIntervalSeconds: config.launchScope.gmail.livePollIntervalSeconds,
      captureBaseUrl: config.capture.gmail.baseUrl,
    },
    salesforce: {
      contactCaptureMode: config.launchScope.salesforce.contactCaptureMode,
      membershipCaptureMode:
        config.launchScope.salesforce.membershipCaptureMode,
      taskPollIntervalSeconds:
        config.launchScope.salesforce.taskPollIntervalSeconds,
      captureBaseUrl: config.capture.salesforce.baseUrl,
    },
    deferredProviders: {
      simpleTextingConfigured: config.capture.simpleTexting !== undefined,
      mailchimpConfigured: config.capture.mailchimp !== undefined,
    },
  };
}

export async function createStage1WorkerRuntimeServices(
  config: WorkerConfig,
  input?: {
    readonly fetchImplementation?: FetchImplementation;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<Stage1WorkerRuntimeServices> {
  const connection = createDatabaseConnection({
    connectionString: config.connectionString,
  });

  // Prefer aliases from the DB; fall back to the env-var-derived config if the
  // project_aliases table is empty (bootstrap path — env var remains required).
  const dbAliases = await readProjectInboxAliasesFromDb(connection);
  const projectInboxAliases =
    dbAliases !== null && dbAliases.length > 0
      ? dbAliases
      : [...config.launchScope.gmail.projectInboxAliases];

  const repositories = createStage1RepositoryBundleFromConnection(connection);
  const campaigns = createStage5RepositoryBundleFromConnection(connection);
  const mailchimpTailState = createMailchimpCampaignTailStateRepository(
    connection.db,
  );
  const settings = createStage2RepositoryBundleFromConnection(connection);
  const notionKnowledgeSync = readNotionKnowledgeSyncConfig(
    input?.env ?? process.env,
  );
  const postmarkSenderStatus = readPollPostmarkSenderStatusConfig(
    input?.env ?? process.env,
  );
  const reconcileSalesforceState = buildReconcileSalesforceStateDependencies({
    env: input?.env ?? process.env,
    db: connection.db,
    repositories,
  });
  const campaignSend = buildCampaignSendDependencies({
    connection,
    env: input?.env ?? process.env,
    campaigns,
    repositories,
    settings,
  });
  const campaignResend: CampaignResendTaskDependencies | undefined =
    campaignSend === undefined
      ? undefined
      : {
          campaignRuns: campaigns.campaignRuns,
          audienceSnapshots: campaigns.audienceSnapshots,
          audienceComposition: campaigns.audienceComposition,
          orchestrator: campaignSend.orchestrator,
          auditEvidence: repositories.auditEvidence,
        };
  const automatedEmailSend = buildAutomatedEmailSendDependencies({
    connection,
    env: input?.env ?? process.env,
    repositories,
    settings,
    suppressionList: campaigns.suppressionList,
  });
  const smsBroadcastSend = buildSmsBroadcastSendDependencies({
    sms: config.sms,
    campaigns,
    repositories,
  });
  const salesforceSubscriptionPush =
    buildSalesforceSubscriptionPushDependencies({
      env: input?.env ?? process.env,
      connection,
      repositories,
      settings,
    });
  const salesforceExpeditionMemberWithdraw =
    buildSalesforceExpeditionMemberWithdrawDependencies({
      env: input?.env ?? process.env,
    });
  const persistence = createStage1PersistenceService(repositories);
  const normalization = createStage1NormalizationService(persistence);
  const ingest = createStage1IngestService(normalization);
  const syncState = createStage1SyncStateService(persistence);
  const fetchOptions =
    input?.fetchImplementation === undefined
      ? undefined
      : {
          fetchImplementation: input.fetchImplementation,
        };
  const fetchImplementation = input?.fetchImplementation ?? fetch;
  const leaseThresholdMs = readSyncStateLeaseThresholdMs(
    input?.env ?? process.env,
  );
  const synthesizeProjectKnowledge =
    buildSynthesizeProjectKnowledgeDependencies({
      env: input?.env ?? process.env,
      fetchImplementation,
      repositories,
      settings,
      db: connection.db,
    });
  const capture = {
    gmail: createGmailCapturePort(config.capture.gmail, fetchOptions),
    salesforce: createSalesforceCapturePort(
      config.capture.salesforce,
      fetchOptions,
    ),
    simpleTexting:
      config.capture.simpleTexting === undefined
        ? createDeferredSimpleTextingCapturePort()
        : createSimpleTextingCapturePort(
            config.capture.simpleTexting,
            fetchOptions,
          ),
    mailchimp:
      config.capture.mailchimp === undefined
        ? createDeferredMailchimpCapturePort()
        : createMailchimpCapturePort(config.capture.mailchimp, fetchOptions),
  };
  const salesforceSubscriptionReadback = buildSalesforceSubscriptionReadbackDependencies({
    env: input?.env ?? process.env,
    connection,
    capture: capture.salesforce,
  });
  const revalidateInboxViews = createWebInboxInvalidationPort(
    config.web,
    fetchImplementation,
  );
  const orchestration = createStage1WorkerOrchestrationService({
    capture,
    ingest,
    normalization,
    persistence,
    livePolling: {
      gmailPollIntervalSeconds:
        config.launchScope.gmail.livePollIntervalSeconds,
      salesforcePollIntervalSeconds:
        config.launchScope.salesforce.taskPollIntervalSeconds,
    },
    revalidateInboxViews,
    gmailHistoricalReplay: {
      liveAccount: config.launchScope.gmail.liveAccount,
      projectInboxAliases,
    },
    mailchimpTransition: {
      enabled: config.mailchimpTransition.enabled,
      discoverySeed: config.mailchimpTransition.discoverySeed,
      tailState: mailchimpTailState,
    },
  });

  return {
    connection,
    orchestration,
    taskList: createTaskList(orchestration, {
      integrationHealth: {
        integrationHealth: settings.integrationHealth,
        opsAlertState: settings.opsAlertState,
        persistence,
        captureBaseUrls: {
          gmail: config.capture.gmail.baseUrl,
          salesforce: config.capture.salesforce.baseUrl,
          mailchimp: config.capture.mailchimp?.baseUrl ?? null,
        },
        fetchImplementation,
      },
      integrationBackfill: {
        persistence,
      },
      notionKnowledgeSync: {
        db: connection.db,
        integrationHealth: settings.integrationHealth,
        notion: notionKnowledgeSync,
      },
      pollPostmarkSenderStatus: {
        projects: settings.projects,
        integrationHealth: settings.integrationHealth,
        config: postmarkSenderStatus,
      },
      ...(campaignSend === undefined
        ? {}
        : {
            campaignSend,
          }),
      ...(campaignResend === undefined
        ? {}
        : {
            campaignResend,
          }),
      automatedEmailSend,
      ...(salesforceExpeditionMemberWithdraw === undefined
        ? {}
        : { salesforceExpeditionMemberWithdraw }),
      smsBroadcastSend,
      salesforceAudienceListsSync: {
        capture: capture.salesforce,
        repository: campaigns.salesforceAudienceLists,
      },
      salesforceContactStatesSync: {
        capture: capture.salesforce,
        repository: campaigns.salesforceContactStates,
      },
      salesforceProjectBoxesSync: {
        capture: capture.salesforce,
        repository: repositories.projectDimensions,
      },
      ...(salesforceSubscriptionPush === undefined
        ? {}
        : { salesforceSubscriptionPush }),
      ...(salesforceSubscriptionReadback === undefined
        ? {}
        : { salesforceSubscriptionReadback }),
      campaignEventsTailFinalize: {
        db: connection.db,
        campaigns,
        auditEvidence: repositories.auditEvidence,
      },
      aiKnowledgeAutoSync: {
        projectDimensions: repositories.projectDimensions,
      },
      ...(synthesizeProjectKnowledge === undefined
        ? {}
        : {
            synthesizeProjectKnowledge,
          }),
      pendingOutboundSweep: {
        pendingOutbounds: repositories.pendingOutbounds,
      },
      dailyOpsDigest: {
        db: connection.db,
        opsAlertState: settings.opsAlertState,
        opsDigestWatermark: settings.opsDigestWatermark,
        fetchImplementation,
        syncStates: [
          {
            provider: "gmail",
            label: "gmail live ingest",
            pollIntervalSeconds:
              config.launchScope.gmail.livePollIntervalSeconds,
          },
          {
            provider: "salesforce",
            label: "salesforce live ingest",
            pollIntervalSeconds:
              config.launchScope.salesforce.taskPollIntervalSeconds,
          },
        ],
      },
      pollInboxReadState: {
        db: connection.db,
        persistence,
      },
      dedupHistoricalLedger: {
        db: connection.db,
        repositories,
      },
      reconcileIdentityQueue: {
        db: connection.db,
        repositories,
        capture,
        gmailHistoricalReplay: {
          liveAccount: config.launchScope.gmail.liveAccount,
          projectInboxAliases,
        },
      },
      reconcileRoutingReviewQueue: {
        db: connection.db,
        repositories,
      },
      reconcileCaptureGaps: {
        db: connection.db,
        repositories,
      },
      reconcileStaleRunning: {
        db: connection.db,
        repositories,
        syncState,
        leaseThresholdMs,
      },
      ...(reconcileSalesforceState === undefined
        ? {}
        : {
            reconcileSalesforceState,
          }),
      reconcileSupersededProjections: {
        db: connection.db,
        sql: connection.sql as unknown as ReconcileSupersededProjectionsTaskDependencies["sql"],
        connectionString: config.connectionString,
      },
      reconcileStrandedCampaignRuns: {
        db: connection.db,
        repositories,
      },
      reconcileExternalSendContacts: {
        db: connection.db,
        persistence,
        normalization,
      },
    }),
    dispose() {
      return closeDatabaseConnection(connection);
    },
  };
}

function createWebInboxInvalidationPort(
  config: WorkerConfig["web"],
  fetchImplementation: FetchImplementation,
): (input: { readonly contactIds: readonly string[] }) => Promise<void> {
  if (config === undefined) {
    return () => Promise.resolve();
  }

  return async (input) => {
    if (input.contactIds.length === 0) {
      return;
    }

    const response = await fetchImplementation(
      new URL("/api/internal/revalidate", config.revalidateBaseUrl),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.revalidateToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          contactIds: input.contactIds,
        }),
      },
    );

    if (!response.ok) {
      throw new Error(
        `Inbox revalidation failed with status ${response.status.toString()}.`,
      );
    }
  };
}

export async function startWorker(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Runner | null> {
  const config = readWorkerConfig(env);

  if (!config) {
    console.info(
      "Stage 1 worker runtime is idle. Set WORKER_BOOT_MODE=run, provide a database URL, configure the Gmail live and Salesforce capture ports, and use the worker .mbox import command for historical Gmail backfill.",
    );
    return null;
  }

  const runtime = await createStage1WorkerRuntimeServices(config, { env });

  try {
    const runner = await run({
      connectionString: config.connectionString,
      concurrency: config.concurrency,
      crontab: buildWorkerCrontab(config, {
        reconcileSalesforceStateRegistered:
          reconcileSalesforceStateJobName in runtime.taskList,
        salesforceSubscriptionPushRegistered:
          salesforceSubscriptionPushJobName in runtime.taskList,
        salesforceSubscriptionReadbackRegistered:
          salesforceSubscriptionReadbackJobName in runtime.taskList,
      }),
      noHandleSignals: true,
      pollInterval: 2000,
      taskList: runtime.taskList,
    });

    void runner.promise
      .finally(() => runtime.dispose())
      .catch((error: unknown) => {
        console.error("Stage 1 worker runtime cleanup failed.");
        console.error(error instanceof Error ? error.message : String(error));
      });

    return runner;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
