import { describe, expect, it, vi } from "vitest";

import {
  gmailHistoricalCaptureBatchJobName,
  gmailHistoricalCaptureBatchPayloadSchema,
  salesforceAudienceListsSyncJobName,
  salesforceContactStatesSyncJobName,
  salesforceProjectBoxesSyncJobName,
  salesforceSubscriptionPushJobName,
  salesforceSubscriptionReadbackJobName,
} from "@as-comms/contracts";

import {
  buildWorkerCrontab,
  readAutomatedEmailWithdrawLinkSettings,
  readCampaignSendPacingConfig,
  readSalesforceExpeditionWithdrawSettings,
  readSalesforceSubscriptionReadbackSettings,
  readWorkerConfig,
} from "../src/runtime.js";
import { dailyOpsDigestJobName } from "../src/jobs/daily-ops-digest/index.js";
import { dedupHistoricalLedgerJobName } from "../src/jobs/dedup-historical-ledger.js";
import { pollInboxReadStateJobName } from "../src/jobs/poll-inbox-read-state.js";
import { reconcileCaptureGapsJobName } from "../src/jobs/reconcile-capture-gaps.js";
import {
  pollGmailLiveJobName,
  pollAiKnowledgeAutoSyncJobName,
  pollIntegrationHealthJobName,
  pollSalesforceLiveJobName,
} from "../src/orchestration/tasks.js";
import { reconcileStaleRunningJobName } from "../src/jobs/reconcile-stale-running.js";
import { reconcileSalesforceStateJobName } from "../src/jobs/reconcile-salesforce-state.js";
import { reconcileStrandedCampaignRunsJobName } from "../src/jobs/reconcile-stranded-campaign-runs.js";
import { sweepPendingOutboundsJobName } from "../src/jobs/sweep-pending-outbounds.js";
import { campaignEventsTailFinalizeJobName } from "../src/jobs/campaign-events-tail-finalize/index.js";
import { createTaskList } from "../src/tasks.js";
import { salesforceExpeditionMemberWithdrawJobName } from "../src/jobs/salesforce-expedition-member-withdraw.js";
import {
  buildCapturedBatch,
  createEmptyCapturePorts,
  createTestWorkerContext,
  type TestWorkerContext,
} from "./helpers.js";

const contactId = "contact:salesforce:003-stage1";
const salesforceContactId = "003-stage1";
const launchScopeEnv = {
  WORKER_BOOT_MODE: "run",
  DATABASE_URL: "postgres://stage1:test@localhost:5432/as_comms_stage1",
  GMAIL_CAPTURE_BASE_URL: "https://capture.example.test/gmail",
  GMAIL_CAPTURE_TOKEN: "gmail-token",
  GMAIL_LIVE_ACCOUNT: "volunteers@adventurescientists.org",
  GMAIL_PROJECT_INBOX_ALIASES:
    "project-antarctica@example.org,project-oceans@example.org",
  SALESFORCE_CAPTURE_BASE_URL: "https://capture.example.test/salesforce",
  SALESFORCE_CAPTURE_TOKEN: "salesforce-token",
  SALESFORCE_CONTACT_CAPTURE_MODE: "cdc_compatible",
  SALESFORCE_MEMBERSHIP_CAPTURE_MODE: "cdc_compatible",
  SALESFORCE_TASK_POLL_INTERVAL_SECONDS: "300",
} as const;

async function seedContact(context: TestWorkerContext): Promise<void> {
  await context.normalization.upsertNormalizedContactGraph({
    contact: {
      id: contactId,
      salesforceContactId,
      displayName: "Stage One Volunteer",
      primaryEmail: "volunteer@example.org",
      primaryPhone: "+15555550123",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    identities: [
      {
        id: `identity:${contactId}:salesforce`,
        contactId,
        kind: "salesforce_contact_id",
        normalizedValue: salesforceContactId,
        isPrimary: true,
        source: "salesforce",
        verifiedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: `identity:${contactId}:email`,
        contactId,
        kind: "email",
        normalizedValue: "volunteer@example.org",
        isPrimary: true,
        source: "salesforce",
        verifiedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    memberships: [
      {
        id: `membership:${contactId}:project-stage1`,
        contactId,
        salesforceMembershipId: `membership:${contactId}:project-stage1:sf`,
        projectId: "project-stage1",
        expeditionId: "expedition-stage1",
        role: "volunteer",
        status: "active",
        source: "salesforce",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  });
}

describe("Stage 1 worker runtime task registration", () => {
  it.each([
    ["unset", {}, "mode_off"],
    ["off", { SALESFORCE_SUBSCRIPTION_READBACK_MODE: "off" }, "mode_off"],
    ["blank", { SALESFORCE_SUBSCRIPTION_READBACK_MODE: "  " }, "mode_off"],
    ["invalid", { SALESFORCE_SUBSCRIPTION_READBACK_MODE: "yes" }, "invalid_mode"],
    [
      "no Salesforce username",
      { SALESFORCE_SUBSCRIPTION_READBACK_MODE: "apply" },
      "missing_salesforce_username",
    ],
  ] as const)(
    "keeps subscription readback off when %s",
    (_name, env, reason) => {
      expect(readSalesforceSubscriptionReadbackSettings(env)).toEqual({
        enabled: false,
        reason,
      });
    },
  );
  it.each(["dry_run", "apply", " APPLY "])(
    "enables subscription readback for mode %s with the default forms user",
    (mode) => {
      expect(
        readSalesforceSubscriptionReadbackSettings({
          SALESFORCE_SUBSCRIPTION_READBACK_MODE: mode,
          SALESFORCE_USERNAME: "volunteers@example.org",
        }),
      ).toEqual({
        enabled: true,
        mode: mode.trim().toLowerCase(),
        integrationUsername: "volunteers@example.org",
        formsUsernames: ["admin+1@adventurescientists.org"],
      });
    },
  );
  it.each([
    ["a list", "a@example.org, ,b@example.org", ["a@example.org", "b@example.org"]],
    ["a blank value", " , ", ["admin+1@adventurescientists.org"]],
  ])("reads forms usernames from %s", (_name, value, expected) => {
    const settings = readSalesforceSubscriptionReadbackSettings({
      SALESFORCE_SUBSCRIPTION_READBACK_MODE: "dry_run",
      SALESFORCE_USERNAME: "volunteers@example.org",
      SALESFORCE_SUBSCRIPTION_FORMS_USERNAMES: value,
    });
    expect(settings.enabled && settings.formsUsernames).toEqual(expected);
  });
  const withdrawJwtEnv = {
    SALESFORCE_LOGIN_URL: "https://login.example.test",
    SALESFORCE_CLIENT_ID: "client",
    SALESFORCE_USERNAME: "volunteers@example.org",
    SALESFORCE_JWT_PRIVATE_KEY: "key",
  };
  it.each([
    ["the flag is unset", { ...withdrawJwtEnv }, "disabled"],
    ["the flag is false", { ...withdrawJwtEnv, SALESFORCE_EXPEDITION_WITHDRAW_ENABLED: "false" }, "disabled"],
    [
      "a JWT variable is missing",
      { ...withdrawJwtEnv, SALESFORCE_JWT_PRIVATE_KEY: " ", SALESFORCE_EXPEDITION_WITHDRAW_ENABLED: "true" },
      "missing_salesforce_jwt_config",
    ],
  ] as const)("keeps the Salesforce withdraw job off when %s", (_name, env, reason) => {
    expect(readSalesforceExpeditionWithdrawSettings(env)).toEqual({ enabled: false, reason });
  });
  it("enables the Salesforce withdraw job with the flag and full JWT config", () => {
    expect(
      readSalesforceExpeditionWithdrawSettings({
        ...withdrawJwtEnv,
        SALESFORCE_EXPEDITION_WITHDRAW_ENABLED: "true",
      }),
    ).toEqual({ enabled: true });
  });
  it("registers the withdraw task only when its dependencies are wired", () => {
    const withdrawDeps = {
      salesforceClient: { queryAll: () => Promise.resolve([]) },
      writeClient: { setExpeditionMemberStatus: () => Promise.resolve() },
    };
    expect(Object.keys(createTaskList(undefined, {}))).not.toContain(
      salesforceExpeditionMemberWithdrawJobName,
    );
    expect(
      Object.keys(
        createTaskList(undefined, { salesforceExpeditionMemberWithdraw: withdrawDeps }),
      ),
    ).toContain(salesforceExpeditionMemberWithdrawJobName);
  });
  it.each([
    ["the secret is missing", { WEB_BASE_URL: "https://comms.example.test" }, "missing_secret"],
    [
      "the secret is too short",
      { WEB_BASE_URL: "https://comms.example.test", EXPEDITION_WITHDRAW_LINK_SECRET: "short" },
      "invalid_secret",
    ],
    [
      "the base URL is missing",
      { EXPEDITION_WITHDRAW_LINK_SECRET: "x".repeat(32) },
      "missing_web_base_url",
    ],
  ] as const)("disables the automated-email withdraw link when %s", (_name, env, reason) => {
    expect(readAutomatedEmailWithdrawLinkSettings(env)).toEqual({ enabled: false, reason });
  });
  it("enables the automated-email withdraw link with a secret and base URL", () => {
    expect(
      readAutomatedEmailWithdrawLinkSettings({
        EXPEDITION_WITHDRAW_LINK_SECRET: ` ${"s".repeat(40)} `,
        WEB_BASE_URL: "https://comms.example.test",
      }),
    ).toEqual({
      enabled: true,
      secret: "s".repeat(40),
      baseUrl: "https://comms.example.test",
    });
  });
  it("registers the subscription readback cron only when explicitly wired", () => {
    const config = readWorkerConfig(launchScopeEnv);
    if (config === null) throw new Error("Expected a worker config.");
    expect(
      buildWorkerCrontab(config, {
        salesforceSubscriptionReadbackRegistered: false,
      }),
    ).not.toContain(salesforceSubscriptionReadbackJobName);
    expect(
      buildWorkerCrontab(config, {
        salesforceSubscriptionReadbackRegistered: true,
      }),
    ).toContain(
      `*/5 * * * * ${salesforceSubscriptionReadbackJobName} ?id=salesforce-subscription-readback&max=1`,
    );
  });
  it("uses default paced-send configuration when the optional env is absent", () => {
    expect(readCampaignSendPacingConfig({})).toEqual({
      thresholdRecipients: 5_000,
      batchesPerExecution: 3,
      intervalMs: 300_000,
    });
  });

  it("falls back to paced-send defaults and warns once for each invalid env value", () => {
    const warn = vi.fn();

    expect(
      readCampaignSendPacingConfig(
        {
          CAMPAIGN_SEND_PACED_THRESHOLD: "0",
          CAMPAIGN_SEND_PACED_BATCHES_PER_EXECUTION: "1.5",
          CAMPAIGN_SEND_PACED_INTERVAL_SECONDS: "five minutes",
        },
        { warn },
      ),
    ).toEqual({
      thresholdRecipients: 5_000,
      batchesPerExecution: 3,
      intervalMs: 300_000,
    });
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("accepts narrowed launch-scope env with only Gmail and Salesforce capture ports", () => {
    const config = readWorkerConfig(launchScopeEnv);

    expect(config).not.toBeNull();
    expect(config?.capture.gmail.baseUrl).toBe(
      "https://capture.example.test/gmail",
    );
    expect(config?.capture.salesforce.baseUrl).toBe(
      "https://capture.example.test/salesforce",
    );
    expect(config?.launchScope.gmail.liveAccount).toBe(
      "volunteers@adventurescientists.org",
    );
    expect(config?.launchScope.gmail.historicalBackfillMode).toBe(
      "mbox_import",
    );
    expect(config?.launchScope.salesforce.contactCaptureMode).toBe(
      "cdc_compatible",
    );
    expect(config?.capture.simpleTexting).toBeUndefined();
    expect(config?.capture.mailchimp).toBeUndefined();
  });

  it("fails closed when required Gmail or Salesforce launch-scope env is missing", () => {
    expect(() =>
      readWorkerConfig({
        ...launchScopeEnv,
        GMAIL_CAPTURE_TOKEN: undefined,
      }),
    ).toThrow();

    expect(() =>
      readWorkerConfig({
        ...launchScopeEnv,
        SALESFORCE_CONTACT_CAPTURE_MODE: undefined,
      }),
    ).toThrow();
  });

  it("fails closed when the Gmail live account is not volunteers@...", () => {
    expect(() =>
      readWorkerConfig({
        ...launchScopeEnv,
        GMAIL_LIVE_ACCOUNT: "project-antarctica@example.org",
      }),
    ).toThrow("Gmail live account must be a volunteers@... address.");
  });

  it("omits the Salesforce reconciliation cron when its handler is not registered", () => {
    const config = readWorkerConfig(launchScopeEnv);

    expect(config).not.toBeNull();
    if (config === null) {
      throw new Error("Expected launch-scope config to be present.");
    }

    const crontabWithoutSalesforceReconciliation = buildWorkerCrontab(config, {
      reconcileSalesforceStateRegistered: false,
    });

    expect(crontabWithoutSalesforceReconciliation).toBe(
      [
        `*/1 * * * * ${pollGmailLiveJobName} ?id=gmail-live-poll&max=1`,
        `*/5 * * * * ${pollSalesforceLiveJobName} ?id=salesforce-live-poll&max=1`,
        `0 * * * * poll-mailchimp-transition-scheduler ?id=mailchimp-transition-scheduler&max=1`,
        `0 * * * * ${pollAiKnowledgeAutoSyncJobName} ?id=ai-knowledge-auto-sync-poll&max=1`,
        `*/5 * * * * ${pollIntegrationHealthJobName} ?id=integration-health-poll&max=1`,
        `*/5 * * * * poll-postmark-sender-status ?id=postmark-sender-status-poll&max=1`,
        `0 3 * * * ${campaignEventsTailFinalizeJobName} ?id=campaign-events-tail-finalize&max=1`,
        `*/5 * * * * ${sweepPendingOutboundsJobName} ?id=composer-orphan-sweep&max=1`,
        `* * * * * ${reconcileStaleRunningJobName} ?id=stale-running-sweep&max=1`,
        `*/5 * * * * ${reconcileStrandedCampaignRunsJobName} ?id=stranded-campaign-run-reconcile&max=1`,
        "*/15 * * * * reconcile-identity-queue ?id=identity-queue-reconcile&max=1",
        "*/15 * * * * reconcile-external-send-contacts ?id=external-send-contacts-reconcile&max=1",
        `*/10 * * * * ${pollInboxReadStateJobName} ?id=inbox-read-state-poll&max=1`,
        `0 10 * * * ${dedupHistoricalLedgerJobName} ?id=dedup-historical-ledger&max=1`,
        `30 10 * * * ${reconcileCaptureGapsJobName} ?id=capture-gap-reconcile&max=1`,
        "*/15 * * * * reconcile-routing-review-queue ?id=routing-review-queue-reconcile&max=1",
        `*/30 * * * * ${salesforceAudienceListsSyncJobName} ?id=salesforce-audience-lists-sync&max=1`,
        `20 */6 * * * ${salesforceContactStatesSyncJobName} ?id=salesforce-contact-states-sync&max=1`,
        `35 * * * * ${salesforceProjectBoxesSyncJobName} ?id=salesforce-project-boxes-sync&max=1`,
        "0 11 * * 0 reconcile-superseded-projections ?id=superseded-projections-reconcile&max=1",
        `0 13 * * * ${dailyOpsDigestJobName} ?id=daily-ops-digest&max=1`,
      ].join("\n"),
    );

    expect(
      buildWorkerCrontab(config, {
        reconcileSalesforceStateRegistered: true,
      }),
    ).toContain(
      `0 6 * * 0 ${reconcileSalesforceStateJobName} ?id=sf-state-reconcile&max=1`,
    );
    expect(crontabWithoutSalesforceReconciliation).not.toContain(
      salesforceSubscriptionPushJobName,
    );
    expect(
      buildWorkerCrontab(config, {
        reconcileSalesforceStateRegistered: false,
        salesforceSubscriptionPushRegistered: true,
      }),
    ).toContain(
      `* * * * * ${salesforceSubscriptionPushJobName} ?id=salesforce-subscription-push&max=1`,
    );
    expect(createTaskList()[salesforceSubscriptionPushJobName]).toBeUndefined();
  });

  it("registers Stage 1 task names and executes them through the existing orchestration path", async () => {
    const gmailRecord = {
      recordType: "message" as const,
      recordId: "gmail-message-runtime-1",
      direction: "inbound" as const,
      occurredAt: "2026-01-01T00:00:00.000Z",
      receivedAt: "2026-01-01T00:01:00.000Z",
      payloadRef: "capture://gmail/gmail-message-runtime-1",
      checksum: "checksum-runtime-1",
      snippet: "Hello from runtime",
      threadId: "thread-runtime-1",
      rfc822MessageId: "<runtime-1@example.org>",
      normalizedParticipantEmails: ["volunteer@example.org"],
      salesforceContactId,
      volunteerIdPlainValues: [],
      normalizedPhones: [],
      supportingRecords: [],
      crossProviderCollapseKey: "collapse:runtime:1",
    };
    const capture = createEmptyCapturePorts();
    capture.gmail.captureHistoricalBatch = () =>
      Promise.resolve(
        buildCapturedBatch([gmailRecord], {
          nextCursor: "gmail:cursor:runtime:1",
          checkpoint: "gmail:checkpoint:runtime:1",
        }),
      );

    const context = await createTestWorkerContext({ capture });

    try {
      await seedContact(context);

      const taskList = createTaskList(context.orchestration);
      const task = taskList[gmailHistoricalCaptureBatchJobName];

      expect(typeof task).toBe("function");
      if (task === undefined) {
        throw new Error("Expected Gmail historical task to be registered.");
      }

      await task(
        gmailHistoricalCaptureBatchPayloadSchema.parse({
          version: 1,
          jobId: "job:gmail:runtime:1",
          correlationId: "corr:gmail:runtime:1",
          traceId: null,
          batchId: "batch:gmail:runtime:1",
          syncStateId: "sync:gmail:runtime:1",
          attempt: 1,
          maxAttempts: 3,
          provider: "gmail",
          mode: "historical",
          jobType: "historical_backfill",
          cursor: null,
          checkpoint: null,
          windowStart: "2026-01-01T00:00:00.000Z",
          windowEnd: "2026-01-01T01:00:00.000Z",
          recordIds: [gmailRecord.recordId],
          maxRecords: 10,
        }),
        {} as never,
      );

      await expect(
        context.repositories.canonicalEvents.countAll(),
      ).resolves.toBe(1);
      await expect(
        context.repositories.syncState.findById("sync:gmail:runtime:1"),
      ).resolves.toMatchObject({
        scope: "provider",
        provider: "gmail",
        jobType: "historical_backfill",
        status: "succeeded",
      });
    } finally {
      await context.dispose();
    }
  });
});
