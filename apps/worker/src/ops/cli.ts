import { readFile } from "node:fs/promises";
import process from "node:process";

import { quickAddJob } from "graphile-worker";
import {
  campaignSendJobName,
  campaignSendJobMaxAttempts,
  campaignSendPayloadSchema,
} from "@as-comms/contracts";
import {
  closeDatabaseConnection,
  createDatabaseConnection,
  createStage1RepositoryBundleFromConnection,
  createStage5RepositoryBundleFromConnection,
} from "@as-comms/db";
import {
  createStage1NormalizationService,
  createStage1PersistenceService,
} from "@as-comms/domain";
import {
  createGmailCapturePort,
  createMailchimpCapturePort,
  createSalesforceCapturePort,
  createSimpleTextingCapturePort,
} from "@as-comms/integrations";

import { buildSafeRuntimeConfigSummary, readWorkerConfig } from "../runtime.js";
import { createStage1IngestService } from "../ingest/index.js";
import { createStage1SyncStateService } from "../orchestration/index.js";
import { enqueueIntegrationBackfillGmailJob } from "../orchestration/integration-backfill.js";
import { buildStage1EnqueueRequest, enqueueStage1Job } from "./enqueue.js";
import { createStage1GmailMboxImportService } from "./gmail-mbox.js";
import {
  inspectAuditEvidence,
  inspectLatestSyncState,
  inspectSourceEvidenceForProviderRecord,
  inspectStage1Contact,
} from "./inspect.js";
import { runBackfillSalesforceCommunicationDetailsCommand } from "./backfill-salesforce-communication-details.js";
import { runBackfillMembershipSfIdsCommand } from "./backfill-membership-sf-ids.js";
import { runBackfillGmailMboxBodiesCommand } from "./backfill-gmail-mbox-bodies.js";
import { runBackfillDriveAttachmentsCommand } from "./backfill-drive-attachments.js";
import { runBackfillContentFingerprintCommand } from "./backfill-content-fingerprint.js";
import { runBackfillGarbledMessageBodiesCommand } from "./backfill-garbled-message-bodies.js";
import { runReExtractSignedEnvelopeBodiesCommand } from "./re-extract-signed-envelope-bodies.js";
import { runBackfillMailchimpCampaignBodyCommand } from "./backfill-mailchimp-campaign-body.js";
import { runMailchimpHistoricalCaptureCommand } from "./mailchimp-capture-historical.js";
import { runCleanupGmailDraftEventsCommand } from "./cleanup-gmail-draft-events.js";
import { runCleanupSalesforceOwnerScopeCommand } from "./cleanup-salesforce-owner-scope.js";
import { runDetectMboxDirectionMisclassificationCommand } from "./detect-mbox-direction-misclassification.js";
import { runApplyMboxDirectionBackfillCommand } from "./apply-mbox-direction-backfill.js";
import { main as runMergeEmailOnlyIntoSfAnchoredCommand } from "./merge-email-only-into-sf-anchored.js";
import { runMergeSfContactPairCommand } from "./merge-sf-contact-pair.js";
import { runBackfillBroadcastTimelineCommand } from "./backfill-broadcast-timeline.js";
import { runReportBroadcastTimelineLinksCommand } from "./report-broadcast-timeline-links.js";
import { runBackfillEnduranceEmailsCommand } from "./backfill-endurance-emails.js";
import { runRecoverGmailDateWindowCommand } from "./recover-gmail-date-window.js";
import { runRecoverGmailSpamWindowCommand } from "./recover-gmail-spam-window.js";
import { runRecomputeAttachmentDecorationCommand } from "./recompute-attachment-decoration.js";
import { runBackfillCanonicalEventAudienceCommand } from "./backfill-canonical-event-audience.js";
import { runRecoverOrphanGmailDetailsCommand } from "./recover-orphan-gmail-details.js";
import { runRebuildInboxProjectionStuckOnNewCommand } from "./rebuild-inbox-projection-stuck-on-new.js";
import { runRebuildInboxProjectionSnippetBiasCommand } from "./rebuild-inbox-projection-snippet-bias.js";
import { reconcileIdentityQueue } from "./reconcile-identity-queue.js";
import { reconcileRoutingReviewQueue } from "./reconcile-routing-review-queue.js";
import { runReconcileStaleCanonicalCommand } from "./reconcile-stale-canonical.js";
import { runReconcileSupersededProjectionsCommand } from "./reconcile-superseded-projections.js";
import { runDedupHistoricalLedgerCommand } from "./dedup-historical-ledger.js";
import { runReclassifySfDirectionCommand } from "./reclassify-sf-direction.js";
import { runInspectSfExpeditionMemberStatusesCommand } from "./inspect-sf-expedition-member-statuses.js";
import {
  buildOperationId,
  parseCliFlags,
  readOptionalBooleanFlag,
  readOptionalIntegerFlag,
  readOptionalStringFlag,
  readRequiredFlag,
} from "./helpers.js";
import { readStage1LaunchScopeGmailConfig } from "./config.js";

function readConnectionString(env: NodeJS.ProcessEnv): string {
  const connectionString = env.WORKER_DATABASE_URL ?? env.DATABASE_URL;

  if (connectionString === undefined || connectionString.trim().length === 0) {
    throw new Error(
      "DATABASE_URL or WORKER_DATABASE_URL is required for Stage 1 ops commands.",
    );
  }

  return connectionString;
}

function rejectUnconfiguredProvider(providerLabel: string): Promise<never> {
  return Promise.reject(
    new Error(
      `${providerLabel} capture is not configured for this worker runtime.`,
    ),
  );
}

function readOptionalLimitArg(args: readonly string[]): number | undefined {
  const inlineLimit = args.find((arg) => arg.startsWith("--limit="));

  if (inlineLimit !== undefined) {
    const parsed = Number.parseInt(inlineLimit.split("=")[1] ?? "", 10);

    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error("Flag --limit must be a positive integer.");
    }

    return parsed;
  }

  const flags = parseCliFlags(args);
  const parsed = readOptionalIntegerFlag(flags, "limit", 0);
  return parsed === 0 ? undefined : parsed;
}

function runCheckConfig(): void {
  const config = readWorkerConfig({
    ...process.env,
    WORKER_BOOT_MODE: "run",
  });

  if (config === null) {
    throw new Error("Expected a validated worker config.");
  }

  console.info(JSON.stringify(buildSafeRuntimeConfigSummary(config), null, 2));
}

async function runEnqueue(args: readonly string[]): Promise<void> {
  const job = args[0];

  if (
    job !== "gmail-historical" &&
    job !== "gmail-live" &&
    job !== "salesforce-historical" &&
    job !== "salesforce-live" &&
    job !== "replay" &&
    job !== "projection-rebuild" &&
    job !== "parity-check" &&
    job !== "cutover-checkpoint"
  ) {
    throw new Error(
      "Unknown enqueue job. Use one of: gmail-historical, gmail-live, salesforce-historical, salesforce-live, replay, projection-rebuild, parity-check, cutover-checkpoint.",
    );
  }

  const flags = parseCliFlags(args.slice(1));
  const request = buildStage1EnqueueRequest(job, flags);
  const result = await enqueueStage1Job({
    connectionString: readConnectionString(process.env),
    request,
  });

  console.info(JSON.stringify(result, null, 2));
}

async function runEnqueueIntegrationBackfillGmail(
  args: readonly string[],
): Promise<void> {
  const flags = parseCliFlags(args);
  const triggeredBy = readOptionalStringFlag(flags, "triggered-by") ?? "manual";

  if (
    triggeredBy !== "manual" &&
    triggeredBy !== "integration_health_transition"
  ) {
    throw new Error(
      "--triggered-by must be one of: manual, integration_health_transition.",
    );
  }

  const connection = createDatabaseConnection({
    connectionString: readConnectionString(process.env),
  });

  try {
    const repositories = createStage1RepositoryBundleFromConnection(connection);
    const persistence = createStage1PersistenceService(repositories);
    const result = await enqueueIntegrationBackfillGmailJob({
      persistence,
      addJob: (identifier, payload, spec) =>
        quickAddJob(
          {
            connectionString: readConnectionString(process.env),
          },
          identifier,
          payload,
          spec,
        ),
      service: "gmail",
      idempotencyKey: readRequiredFlag(flags, "idempotency-key"),
      triggeredBy,
      windowStart: readRequiredFlag(flags, "window-start"),
      windowEnd: readRequiredFlag(flags, "window-end"),
      mailbox: readOptionalStringFlag(flags, "mailbox"),
    });

    console.info(JSON.stringify(result, null, 2));
  } finally {
    await closeDatabaseConnection(connection);
  }
}

async function runImportGmailMbox(args: readonly string[]): Promise<void> {
  const flags = parseCliFlags(args);
  const connection = createDatabaseConnection({
    connectionString: readConnectionString(process.env),
  });

  try {
    const gmailConfig = readStage1LaunchScopeGmailConfig(process.env);
    const repositories = createStage1RepositoryBundleFromConnection(connection);
    const persistence = createStage1PersistenceService(repositories);
    const normalization = createStage1NormalizationService(persistence);
    const ingest = createStage1IngestService(normalization);
    const syncState = createStage1SyncStateService(persistence);
    const importer = createStage1GmailMboxImportService({
      ingest,
      persistence,
      syncState,
    });
    const mboxPath = readRequiredFlag(flags, "mbox-path");
    const mboxText = await readFile(mboxPath, "utf8");
    const result = await importer.importMbox({
      mboxText,
      mboxPath,
      capturedMailbox: readRequiredFlag(flags, "captured-mailbox"),
      projectInboxAliasOverride: readOptionalStringFlag(
        flags,
        "project-inbox-alias",
      ),
      liveAccount: gmailConfig.liveAccount,
      projectInboxAliases: [...gmailConfig.projectInboxAliases],
      syncStateId:
        readOptionalStringFlag(flags, "sync-state-id") ??
        buildOperationId("stage1:gmail:mbox:sync-state"),
      correlationId:
        readOptionalStringFlag(flags, "correlation-id") ??
        buildOperationId("stage1:gmail:mbox:correlation"),
      traceId: readOptionalStringFlag(flags, "trace-id"),
      receivedAt: readOptionalStringFlag(flags, "received-at"),
      limit: readOptionalIntegerFlag(flags, "limit", 0) || null,
      overwriteBodies: readOptionalBooleanFlag(
        flags,
        "overwrite-bodies",
        false,
      ),
    });

    console.info(JSON.stringify(result, null, 2));
  } finally {
    await closeDatabaseConnection(connection);
  }
}

async function runInspect(args: readonly string[]): Promise<void> {
  const subcommand = args[0];
  const flags = parseCliFlags(args.slice(1));
  const connection = createDatabaseConnection({
    connectionString: readConnectionString(process.env),
  });

  try {
    const repositories = createStage1RepositoryBundleFromConnection(connection);

    switch (subcommand) {
      case "contact": {
        const contactId = readOptionalStringFlag(flags, "contact-id");
        const salesforceContactId = readOptionalStringFlag(
          flags,
          "salesforce-contact-id",
        );
        const email = readOptionalStringFlag(flags, "email");
        const result = await inspectStage1Contact(repositories, {
          ...(contactId === null ? {} : { contactId }),
          ...(salesforceContactId === null ? {} : { salesforceContactId }),
          ...(email === null ? {} : { email }),
        });

        console.info(JSON.stringify(result, null, 2));
        return;
      }
      case "source-evidence": {
        const result = await inspectSourceEvidenceForProviderRecord(
          repositories,
          {
            provider: readRequiredFlag(flags, "provider") as
              | "gmail"
              | "salesforce"
              | "simpletexting"
              | "mailchimp",
            providerRecordType: readRequiredFlag(flags, "provider-record-type"),
            providerRecordId: readRequiredFlag(flags, "provider-record-id"),
          },
        );

        console.info(JSON.stringify(result, null, 2));
        return;
      }
      case "sync": {
        const syncStateId = readOptionalStringFlag(flags, "sync-state-id");
        const result =
          syncStateId !== null
            ? await inspectLatestSyncState(repositories, { syncStateId })
            : await inspectLatestSyncState(repositories, {
                scope: (readOptionalStringFlag(flags, "scope") ??
                  "provider") as "provider" | "orchestration",
                provider:
                  (readOptionalStringFlag(flags, "provider") as
                    | "gmail"
                    | "salesforce"
                    | "simpletexting"
                    | "mailchimp"
                    | null) ?? null,
                jobType: readRequiredFlag(flags, "job-type") as
                  | "historical_backfill"
                  | "live_ingest"
                  | "projection_rebuild"
                  | "parity_snapshot"
                  | "final_delta_sync"
                  | "dead_letter_reprocess",
              });

        console.info(JSON.stringify(result, null, 2));
        return;
      }
      case "audit": {
        const result = await inspectAuditEvidence(repositories, {
          entityType: readRequiredFlag(flags, "entity-type"),
          entityId: readRequiredFlag(flags, "entity-id"),
        });

        console.info(JSON.stringify(result, null, 2));
        return;
      }
      default:
        throw new Error(
          "Unknown inspect command. Use one of: contact, source-evidence, sync, audit.",
        );
    }
  } finally {
    await closeDatabaseConnection(connection);
  }
}

async function runReconcileIdentityQueue(
  args: readonly string[],
): Promise<void> {
  const dryRun = !args.includes("--execute");
  const limit = readOptionalLimitArg(args);
  const config = readWorkerConfig({
    ...process.env,
    WORKER_BOOT_MODE: "run",
  });

  if (config === null) {
    throw new Error("Expected a validated worker config.");
  }

  const connection = createDatabaseConnection({
    connectionString: readConnectionString(process.env),
  });

  try {
    const repositories = createStage1RepositoryBundleFromConnection(connection);
    const report = await reconcileIdentityQueue({
      db: connection.db,
      repositories,
      capture: {
        gmail: createGmailCapturePort(config.capture.gmail),
        salesforce: createSalesforceCapturePort(config.capture.salesforce),
        simpleTexting:
          config.capture.simpleTexting === undefined
            ? {
                captureHistoricalBatch: () =>
                  rejectUnconfiguredProvider("SimpleTexting"),
                captureLiveBatch: () =>
                  rejectUnconfiguredProvider("SimpleTexting"),
              }
            : createSimpleTextingCapturePort(config.capture.simpleTexting),
        mailchimp:
          config.capture.mailchimp === undefined
            ? {
                captureHistoricalBatch: () =>
                  rejectUnconfiguredProvider("Mailchimp"),
                captureTransitionBatch: () =>
                  rejectUnconfiguredProvider("Mailchimp"),
              }
            : createMailchimpCapturePort(config.capture.mailchimp),
      },
      gmailHistoricalReplay: {
        liveAccount: config.launchScope.gmail.liveAccount,
        projectInboxAliases: [...config.launchScope.gmail.projectInboxAliases],
      },
      dryRun,
      ...(limit === undefined ? {} : { limit }),
    });

    console.log("Final report:", report);
  } finally {
    await closeDatabaseConnection(connection);
  }
}

async function runReconcileRoutingReviewQueue(
  args: readonly string[],
): Promise<void> {
  const dryRun = !args.includes("--execute");
  const limit = readOptionalLimitArg(args);
  const connection = createDatabaseConnection({
    connectionString: readConnectionString(process.env),
  });

  try {
    const repositories = createStage1RepositoryBundleFromConnection(connection);
    const report = await reconcileRoutingReviewQueue({
      db: connection.db,
      repositories,
      dryRun,
      ...(limit === undefined ? {} : { limit }),
    });

    console.log("Final report:", report);
  } finally {
    await closeDatabaseConnection(connection);
  }
}

async function runReprocessPendingCampaignSends(
  args: readonly string[],
): Promise<void> {
  const limit = readOptionalLimitArg(args) ?? 100;
  const connection = createDatabaseConnection({
    connectionString: readConnectionString(process.env),
  });

  try {
    const campaigns = createStage5RepositoryBundleFromConnection(connection);
    const runs = await campaigns.campaignRuns.listRecent({
      limit,
      state: ["scheduled", "sending"],
    });
    const requeued: string[] = [];

    for (const run of runs) {
      const snapshots = await campaigns.audienceSnapshots.listForRun(run.id);
      if (!snapshots.some((snapshot) => snapshot.deliveryStatus === "pending")) {
        continue;
      }

      const payload = campaignSendPayloadSchema.parse({
        runId: run.id,
      });

      await connection.sql`
        select graphile_worker.add_job(
          identifier => ${campaignSendJobName},
          payload => ${JSON.stringify(payload)}::json,
          job_key => ${`campaign-send:${run.id}`},
          job_key_mode => 'replace',
          max_attempts => ${campaignSendJobMaxAttempts}
        )
      `;

      requeued.push(run.id);
    }

    console.info(
      JSON.stringify(
        {
          scanned: runs.length,
          requeued,
        },
        null,
        2,
      ),
    );
  } finally {
    await closeDatabaseConnection(connection);
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);

  switch (command) {
    case "check-config":
      runCheckConfig();
      return;
    case "enqueue":
      await runEnqueue(rest);
      return;
    case "import-gmail-mbox":
      await runImportGmailMbox(rest);
      return;
    case "inspect":
      await runInspect(rest);
      return;
    case "backfill-salesforce-communication-details":
      await runBackfillSalesforceCommunicationDetailsCommand(rest, process.env);
      return;
    case "backfill-membership-sf-ids":
      await runBackfillMembershipSfIdsCommand(rest, process.env);
      return;
    case "backfill-gmail-mbox-bodies":
      await runBackfillGmailMboxBodiesCommand(rest, process.env);
      return;
    case "backfill-drive-attachments":
      await runBackfillDriveAttachmentsCommand(rest, process.env);
      return;
    case "backfill-content-fingerprint":
      await runBackfillContentFingerprintCommand(rest, process.env);
      return;
    case "backfill-garbled-message-bodies":
      await runBackfillGarbledMessageBodiesCommand(rest, process.env);
      return;
    case "re-extract-signed-envelope-bodies":
      await runReExtractSignedEnvelopeBodiesCommand(rest, process.env);
      return;
    case "backfill-mailchimp-campaign-body":
      await runBackfillMailchimpCampaignBodyCommand(rest, process.env);
      return;
    case "mailchimp-capture-historical":
      await runMailchimpHistoricalCaptureCommand(rest, process.env);
      return;
    case "cleanup-salesforce-owner-scope":
      await runCleanupSalesforceOwnerScopeCommand(rest, process.env);
      return;
    case "cleanup-gmail-draft-events":
      await runCleanupGmailDraftEventsCommand(rest, process.env);
      return;
    case "detect-mbox-direction-misclassification":
      await runDetectMboxDirectionMisclassificationCommand(rest, process.env);
      return;
    case "apply-mbox-direction-backfill":
      await runApplyMboxDirectionBackfillCommand(rest, process.env);
      return;
    case "recover-orphan-gmail-details":
      await runRecoverOrphanGmailDetailsCommand(rest, process.env);
      return;
    case "recover-gmail-date-window":
      await runRecoverGmailDateWindowCommand(rest, process.env);
      return;
    case "enqueue-integration-backfill-gmail":
      await runEnqueueIntegrationBackfillGmail(rest);
      return;
    case "recover-gmail-spam-window":
      await runRecoverGmailSpamWindowCommand(rest, process.env);
      return;
    case "recompute-attachment-decoration":
      await runRecomputeAttachmentDecorationCommand(rest, process.env);
      return;
    case "rebuild-inbox-projection-stuck-on-new":
      await runRebuildInboxProjectionStuckOnNewCommand(process.env);
      return;
    case "rebuild-inbox-projection-snippet-bias":
      await runRebuildInboxProjectionSnippetBiasCommand(process.env);
      return;
    case "backfill-canonical-event-audience":
      await runBackfillCanonicalEventAudienceCommand(rest, process.env);
      return;
    case "reprocess-pending-campaign-sends":
      await runReprocessPendingCampaignSends(rest);
      return;
    case "dedup-historical-ledger":
      await runDedupHistoricalLedgerCommand(rest, process.env);
      return;
    case "merge-email-only-into-sf-anchored":
      await runMergeEmailOnlyIntoSfAnchoredCommand(rest, process.env);
      return;
    case "merge-sf-contact-pair":
      await runMergeSfContactPairCommand(rest, process.env);
      return;
    case "backfill-broadcast-timeline":
      await runBackfillBroadcastTimelineCommand(rest, process.env);
      return;
    case "report-broadcast-timeline-links":
      await runReportBroadcastTimelineLinksCommand(rest, process.env);
      return;
    case "backfill-endurance-emails":
      await runBackfillEnduranceEmailsCommand(rest, process.env);
      return;
    case "reconcile-identity-queue":
      await runReconcileIdentityQueue(rest);
      return;
    case "reconcile-routing-review-queue":
      await runReconcileRoutingReviewQueue(rest);
      return;
    case "reclassify-sf-direction":
      await runReclassifySfDirectionCommand(rest, process.env);
      return;
    case "inspect-sf-expedition-member-statuses":
      await runInspectSfExpeditionMemberStatusesCommand(rest, process.env);
      return;
    case "reconcile-stale-canonical":
      await runReconcileStaleCanonicalCommand(rest, process.env);
      return;
    case "reconcile-superseded-projections":
      await runReconcileSupersededProjectionsCommand(rest, process.env);
      return;
    default:
      throw new Error(
        "Unknown Stage 1 ops command. Use one of: check-config, enqueue, import-gmail-mbox, inspect, backfill-salesforce-communication-details, backfill-membership-sf-ids, backfill-gmail-mbox-bodies, backfill-drive-attachments, backfill-content-fingerprint, backfill-garbled-message-bodies, re-extract-signed-envelope-bodies, backfill-mailchimp-campaign-body, mailchimp-capture-historical, cleanup-gmail-draft-events, cleanup-salesforce-owner-scope, detect-mbox-direction-misclassification, apply-mbox-direction-backfill, recover-orphan-gmail-details, recover-gmail-date-window, enqueue-integration-backfill-gmail, recover-gmail-spam-window, recompute-attachment-decoration, rebuild-inbox-projection-stuck-on-new, rebuild-inbox-projection-snippet-bias, backfill-canonical-event-audience, reprocess-pending-campaign-sends, dedup-historical-ledger, merge-email-only-into-sf-anchored, merge-sf-contact-pair, backfill-broadcast-timeline, report-broadcast-timeline-links, backfill-endurance-emails, reconcile-identity-queue, reconcile-routing-review-queue, reclassify-sf-direction, reconcile-stale-canonical, reconcile-superseded-projections.",
      );
  }
}

void main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : "Stage 1 ops command failed.",
  );
  process.exitCode = 1;
});
