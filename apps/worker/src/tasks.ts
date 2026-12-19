import type { TaskList } from "graphile-worker";

import { noopJobName } from "@as-comms/contracts";

import {
  createCampaignEventsTailFinalizeTask,
  campaignEventsTailFinalizeJobName,
  type CampaignEventsTailFinalizeDependencies,
} from "./jobs/campaign-events-tail-finalize/index.js";
import {
  createCampaignSendTask,
  campaignSendJobName,
  type CampaignSendTaskDependencies,
} from "./jobs/campaign-send/index.js";
import {
  createCampaignResendTask,
  campaignResendJobName,
  type CampaignResendTaskDependencies,
} from "./jobs/campaign-resend/index.js";
import {
  createAutomatedEmailSendTask,
  automatedEmailSendJobName,
  type AutomatedEmailSendTaskDependencies,
} from "./jobs/send-automated-email/index.js";
import {
  createSalesforceExpeditionMemberWithdrawTask,
  salesforceExpeditionMemberWithdrawJobName,
  type SalesforceExpeditionMemberWithdrawTaskDependencies,
} from "./jobs/salesforce-expedition-member-withdraw.js";
import {
  createSmsBroadcastSendTask,
  smsBroadcastSendJobName,
  type SmsBroadcastSendTaskDependencies,
} from "./jobs/sms-broadcast-send/index.js";
import {
  createSalesforceAudienceListsSyncTask,
  salesforceAudienceListsSyncJobName,
  type SalesforceAudienceListsSyncTaskDependencies,
} from "./jobs/salesforce-audience-lists-sync.js";
import {
  createSalesforceContactStatesSyncTask,
  salesforceContactStatesSyncJobName,
  type SalesforceContactStatesSyncTaskDependencies,
} from "./jobs/salesforce-contact-states-sync.js";
import {
  createSalesforceProjectBoxesSyncTask,
  salesforceProjectBoxesSyncJobName,
  type SalesforceProjectBoxesSyncTaskDependencies,
} from "./jobs/salesforce-project-boxes-sync.js";
import {
  createSalesforceSubscriptionPushTask,
  salesforceSubscriptionPushJobName,
  type SalesforceSubscriptionPushTaskDependencies,
} from "./jobs/salesforce-subscription-push.js";
import {
  createSalesforceSubscriptionReadbackTask,
  salesforceSubscriptionReadbackJobName,
  type SalesforceSubscriptionReadbackTaskDependencies,
} from "./jobs/salesforce-subscription-readback.js";
import {
  createDedupHistoricalLedgerTask,
  dedupHistoricalLedgerJobName,
  type DedupHistoricalLedgerTaskDependencies,
} from "./jobs/dedup-historical-ledger.js";
import {
  createDailyOpsDigestTask,
  dailyOpsDigestJobName,
  type DailyOpsDigestTaskDependencies,
} from "./jobs/daily-ops-digest/index.js";
import {
  createSweepPendingOutboundsTask,
  sweepPendingOutboundsJobName,
  type PendingOutboundSweepTaskDependencies,
} from "./jobs/sweep-pending-outbounds.js";
import {
  createReconcileIdentityQueueTask,
  reconcileIdentityQueueJobName,
  type ReconcileIdentityQueueTaskDependencies,
} from "./jobs/reconcile-identity-queue.js";
import {
  createReconcileRoutingReviewQueueTask,
  reconcileRoutingReviewQueueJobName,
  type ReconcileRoutingReviewQueueTaskDependencies,
} from "./jobs/reconcile-routing-review-queue.js";
import {
  createReconcileStaleRunningTask,
  reconcileStaleRunningJobName,
  type ReconcileStaleRunningTaskDependencies,
} from "./jobs/reconcile-stale-running.js";
import {
  createReconcileSalesforceStateTask,
  reconcileSalesforceStateJobName,
  type ReconcileSalesforceStateTaskDependencies,
} from "./jobs/reconcile-salesforce-state.js";
import {
  createReconcileSupersededProjectionsTask,
  reconcileSupersededProjectionsJobName,
  type ReconcileSupersededProjectionsTaskDependencies,
} from "./jobs/reconcile-superseded-projections.js";
import {
  createReconcileExternalSendContactsTask,
  reconcileExternalSendContactsJobName,
  type ReconcileExternalSendContactsTaskDependencies,
} from "./jobs/reconcile-external-send-contacts.js";
import {
  createReconcileStrandedCampaignRunsTask,
  reconcileStrandedCampaignRunsJobName,
  type ReconcileStrandedCampaignRunsTaskDependencies,
} from "./jobs/reconcile-stranded-campaign-runs.js";
import {
  createReconcileCaptureGapsTask,
  reconcileCaptureGapsJobName,
  type ReconcileCaptureGapsTaskDependencies,
} from "./jobs/reconcile-capture-gaps.js";
import {
  createPollInboxReadStateTask,
  pollInboxReadStateJobName,
  type PollInboxReadStateTaskDependencies,
} from "./jobs/poll-inbox-read-state.js";
import {
  createNotionKnowledgeSyncTask,
  notionKnowledgeSyncJobName,
  type NotionKnowledgeSyncDependencies,
} from "./jobs/notion-knowledge-sync/index.js";
import {
  createPollPostmarkSenderStatusTask,
  pollPostmarkSenderStatusJobName,
  type PollPostmarkSenderStatusDependencies,
} from "./jobs/poll-postmark-sender-status/index.js";
import {
  createSynthesizeProjectKnowledgeTask,
  synthesizeProjectKnowledgeJobName,
  type SynthesizeProjectKnowledgeDependencies,
} from "./jobs/synthesize-project-knowledge/index.js";
import { runStage0NoopJob } from "./jobs/noop.js";
import {
  createStage1TaskList,
  type IntegrationHealthTaskDependencies,
  type IntegrationBackfillGmailTaskDependencies,
  type PollAiKnowledgeAutoSyncTaskDependencies,
  type Stage1WorkerOrchestrationService,
} from "./orchestration/index.js";

export function createTaskList(
  orchestration?: Stage1WorkerOrchestrationService,
  input?: {
    readonly campaignSend?: CampaignSendTaskDependencies;
    readonly campaignResend?: CampaignResendTaskDependencies;
    readonly automatedEmailSend?: AutomatedEmailSendTaskDependencies;
    readonly salesforceExpeditionMemberWithdraw?: SalesforceExpeditionMemberWithdrawTaskDependencies;
    readonly smsBroadcastSend?: SmsBroadcastSendTaskDependencies;
    readonly salesforceAudienceListsSync?: SalesforceAudienceListsSyncTaskDependencies;
    readonly salesforceContactStatesSync?: SalesforceContactStatesSyncTaskDependencies;
    readonly salesforceProjectBoxesSync?: SalesforceProjectBoxesSyncTaskDependencies;
    readonly salesforceSubscriptionPush?: SalesforceSubscriptionPushTaskDependencies;
    readonly salesforceSubscriptionReadback?: SalesforceSubscriptionReadbackTaskDependencies;
    readonly campaignEventsTailFinalize?: CampaignEventsTailFinalizeDependencies;
    readonly dailyOpsDigest?: DailyOpsDigestTaskDependencies;
    readonly dedupHistoricalLedger?: DedupHistoricalLedgerTaskDependencies;
    readonly integrationHealth?: IntegrationHealthTaskDependencies;
    readonly integrationBackfill?: IntegrationBackfillGmailTaskDependencies;
    readonly aiKnowledgeAutoSync?: PollAiKnowledgeAutoSyncTaskDependencies;
    readonly notionKnowledgeSync?: NotionKnowledgeSyncDependencies;
    readonly pendingOutboundSweep?: PendingOutboundSweepTaskDependencies;
    readonly pollInboxReadState?: PollInboxReadStateTaskDependencies;
    readonly reconcileIdentityQueue?: ReconcileIdentityQueueTaskDependencies;
    readonly reconcileRoutingReviewQueue?: ReconcileRoutingReviewQueueTaskDependencies;
    readonly reconcileCaptureGaps?: ReconcileCaptureGapsTaskDependencies;
    readonly reconcileStaleRunning?: ReconcileStaleRunningTaskDependencies;
    readonly reconcileSalesforceState?: ReconcileSalesforceStateTaskDependencies;
    readonly reconcileSupersededProjections?: ReconcileSupersededProjectionsTaskDependencies;
    readonly reconcileStrandedCampaignRuns?: ReconcileStrandedCampaignRunsTaskDependencies;
    readonly reconcileExternalSendContacts?: ReconcileExternalSendContactsTaskDependencies;
    readonly synthesizeProjectKnowledge?: SynthesizeProjectKnowledgeDependencies;
    readonly pollPostmarkSenderStatus?: PollPostmarkSenderStatusDependencies;
  },
): TaskList {
  return {
    [noopJobName]: runStage0NoopJob,
    ...(input?.campaignSend === undefined
      ? {}
      : {
          [campaignSendJobName]: createCampaignSendTask(input.campaignSend),
        }),
    ...(input?.campaignResend === undefined
      ? {}
      : {
          [campaignResendJobName]: createCampaignResendTask(input.campaignResend),
        }),
    ...(input?.automatedEmailSend === undefined
      ? {}
      : {
          [automatedEmailSendJobName]: createAutomatedEmailSendTask(
            input.automatedEmailSend,
          ),
        }),
    ...(input?.salesforceExpeditionMemberWithdraw === undefined
      ? {}
      : {
          [salesforceExpeditionMemberWithdrawJobName]:
            createSalesforceExpeditionMemberWithdrawTask(
              input.salesforceExpeditionMemberWithdraw,
            ),
        }),
    ...(input?.smsBroadcastSend === undefined
      ? {}
      : {
          [smsBroadcastSendJobName]: createSmsBroadcastSendTask(
            input.smsBroadcastSend,
          ),
        }),
    ...(input?.salesforceAudienceListsSync === undefined
      ? {}
      : {
          [salesforceAudienceListsSyncJobName]: createSalesforceAudienceListsSyncTask(
            input.salesforceAudienceListsSync,
          ),
        }),
    ...(input?.salesforceContactStatesSync === undefined
      ? {}
      : {
          [salesforceContactStatesSyncJobName]: createSalesforceContactStatesSyncTask(
            input.salesforceContactStatesSync,
          ),
        }),
    ...(input?.salesforceProjectBoxesSync === undefined
      ? {}
      : {
          [salesforceProjectBoxesSyncJobName]:
            createSalesforceProjectBoxesSyncTask(
              input.salesforceProjectBoxesSync,
            ),
        }),
    ...(input?.salesforceSubscriptionPush === undefined
      ? {}
      : {
          [salesforceSubscriptionPushJobName]:
            createSalesforceSubscriptionPushTask(
              input.salesforceSubscriptionPush,
            ),
        }),
    ...(input?.salesforceSubscriptionReadback === undefined
      ? {}
      : {
          [salesforceSubscriptionReadbackJobName]: createSalesforceSubscriptionReadbackTask(
            input.salesforceSubscriptionReadback,
          ),
        }),
    ...(input?.campaignEventsTailFinalize === undefined
      ? {}
      : {
          [campaignEventsTailFinalizeJobName]:
            createCampaignEventsTailFinalizeTask(
              input.campaignEventsTailFinalize,
            ),
        }),
    ...(input?.pendingOutboundSweep === undefined
      ? {}
      : {
          [sweepPendingOutboundsJobName]: createSweepPendingOutboundsTask(
            input.pendingOutboundSweep,
          ),
        }),
    ...(input?.dailyOpsDigest === undefined
      ? {}
      : {
          [dailyOpsDigestJobName]: createDailyOpsDigestTask(
            input.dailyOpsDigest,
          ),
        }),
    ...(input?.pollInboxReadState === undefined
      ? {}
      : {
          [pollInboxReadStateJobName]: createPollInboxReadStateTask(
            input.pollInboxReadState,
          ),
        }),
    ...(input?.dedupHistoricalLedger === undefined
      ? {}
      : {
          [dedupHistoricalLedgerJobName]: createDedupHistoricalLedgerTask(
            input.dedupHistoricalLedger,
          ),
        }),
    ...(input?.reconcileIdentityQueue === undefined
      ? {}
      : {
          [reconcileIdentityQueueJobName]: createReconcileIdentityQueueTask(
            input.reconcileIdentityQueue,
          ),
        }),
    ...(input?.reconcileRoutingReviewQueue === undefined
      ? {}
      : {
          [reconcileRoutingReviewQueueJobName]:
            createReconcileRoutingReviewQueueTask(
              input.reconcileRoutingReviewQueue,
            ),
        }),
    ...(input?.reconcileCaptureGaps === undefined
      ? {}
      : {
          [reconcileCaptureGapsJobName]: createReconcileCaptureGapsTask(
            input.reconcileCaptureGaps,
          ),
        }),
    ...(input?.reconcileStaleRunning === undefined
      ? {}
      : {
          [reconcileStaleRunningJobName]: createReconcileStaleRunningTask(
            input.reconcileStaleRunning,
          ),
        }),
    ...(input?.reconcileSalesforceState === undefined
      ? {}
      : {
          [reconcileSalesforceStateJobName]: createReconcileSalesforceStateTask(
            input.reconcileSalesforceState,
          ),
        }),
    ...(input?.reconcileSupersededProjections === undefined
      ? {}
      : {
          [reconcileSupersededProjectionsJobName]:
            createReconcileSupersededProjectionsTask(
              input.reconcileSupersededProjections,
            ),
        }),
    ...(input?.reconcileStrandedCampaignRuns === undefined
      ? {}
      : {
          [reconcileStrandedCampaignRunsJobName]:
            createReconcileStrandedCampaignRunsTask(
              input.reconcileStrandedCampaignRuns,
            ),
        }),
    ...(input?.reconcileExternalSendContacts === undefined
      ? {}
      : {
          [reconcileExternalSendContactsJobName]:
            createReconcileExternalSendContactsTask(
              input.reconcileExternalSendContacts,
            ),
        }),
    ...(input?.notionKnowledgeSync === undefined
      ? {}
      : {
          [notionKnowledgeSyncJobName]: createNotionKnowledgeSyncTask(
            input.notionKnowledgeSync,
          ),
        }),
    ...(input?.pollPostmarkSenderStatus === undefined
      ? {}
      : {
          [pollPostmarkSenderStatusJobName]: createPollPostmarkSenderStatusTask(
            input.pollPostmarkSenderStatus,
          ),
        }),
    ...(input?.synthesizeProjectKnowledge === undefined
      ? {}
      : {
          [synthesizeProjectKnowledgeJobName]:
            createSynthesizeProjectKnowledgeTask(
              input.synthesizeProjectKnowledge,
            ),
        }),
    ...(orchestration ? createStage1TaskList(orchestration, input) : {}),
  };
}
