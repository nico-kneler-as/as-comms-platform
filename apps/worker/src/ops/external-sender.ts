import { parseArgs } from "node:util";

import { postmarkWebhookEventSchema } from "@as-comms/contracts";
import {
  closeDatabaseConnection,
  countActiveExternalSenderKeys,
  createDatabaseConnection,
  createStage5RepositoryBundle,
  findExternalEmailSendById,
  findExternalSenderById,
  findListedSuppressionEmails,
  insertCopiedSuppressionIfAbsent,
  listPendingExternalSendDeadLetters,
  recordExternalEmailSendDelivery,
  insertExternalSenderKey,
  listExternalSenderKeys,
  revokeExternalSenderKey,
  setExternalSenderPaused,
  upsertExternalSender,
  upsertExternalSenderProject,
} from "@as-comms/db";
import {
  applyExternalSendWebhookEvent,
  classifyPostmarkMessageOrigin,
  copyPostmarkSuppressions,
  generateExternalSenderKey,
  hashExternalSenderKey,
  toExternalSendWebhookEvent,
} from "@as-comms/domain";
import {
  createPostmarkSuppressionsClient,
  POSTMARK_SUPPRESSION_BATCH_SIZE,
} from "@as-comms/integrations";

/**
 * Sets up callers of the send API for external systems (PRD #784 step 2).
 * Nico runs it; every command changes production data only when asked.
 *
 *   configure    --sender endurance-staging --environment staging --allowlist a@x,b@y
 *   map-project  --sender endurance-staging --project-key TWBP --project-id <houston id>
 *                --from sender@x[,..] --reply-to reply@x[,..]
 *   issue-key    --sender endurance-staging --label "staging 2026-12"
 *   revoke-key   --key-id <uuid>
 *   pause | resume --sender endurance-staging
 *   show         --sender endurance-staging
 *   replay-webhooks [--apply]
 *   copy-suppressions [--apply] [--source-stream outbound] [--houston-stream outbound]
 *
 * `issue-key` prints the key once. Houston stores only its hash, so a lost
 * key is revoked and a new one issued. At most two keys are active per
 * caller, so a key can be rotated without downtime.
 *
 * `replay-webhooks` applies Postmark webhook events for external sends that
 * were dead-lettered before the webhook knew these sends: delivery status on
 * the send row, and hard bounces and complaints on the suppression list. It
 * is a dry run unless `--apply` is given, and prints counts only. Replayed
 * rows are marked `retried`. A spam complaint replayed here gets no contact
 * review task (the live webhook writes one); the count says if any did.
 *
 * `copy-suppressions` copies the suppressions on Endurance's Postmark server
 * (PRD #784 step 5) into Houston's suppression list, keeping the reason (hard
 * bounce, spam complaint, manual), and onto Houston's transactional stream as
 * manual suppressions. It reads ENDURANCE_POSTMARK_SERVER_TOKEN and
 * POSTMARK_SERVER_TOKEN. A dry run unless `--apply` is given; counts only;
 * safe to run again (the PRD runs it again right after cutover).
 */

const MAX_ACTIVE_KEYS = 2;

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`--${name} is required.`);
  }
  return value.trim();
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      sender: { type: "string" },
      environment: { type: "string" },
      allowlist: { type: "string" },
      "project-key": { type: "string" },
      "project-id": { type: "string" },
      from: { type: "string" },
      "reply-to": { type: "string" },
      label: { type: "string" },
      "key-id": { type: "string" },
      apply: { type: "boolean", default: false },
      "source-stream": { type: "string" },
      "houston-stream": { type: "string" },
    },
  });

  const databaseUrl =
    process.env.WORKER_DATABASE_URL ??
    process.env.DATABASE_URL ??
    process.env.DATABASE_PUBLIC_URL;
  if (databaseUrl === undefined) {
    throw new Error("DATABASE_URL (or WORKER_DATABASE_URL / DATABASE_PUBLIC_URL) is required.");
  }
  const connection = createDatabaseConnection({ connectionString: databaseUrl });
  const db = connection.db;

  try {
    switch (command) {
      case "configure": {
        const environment = required(values.environment, "environment");
        if (environment !== "staging" && environment !== "production") {
          throw new Error("--environment must be staging or production.");
        }
        const allowlist = list(values.allowlist);
        if (environment === "staging" && allowlist.length === 0) {
          throw new Error("A staging caller needs --allowlist so it can never reach volunteers.");
        }
        const sender = await upsertExternalSender(db, {
          id: required(values.sender, "sender"),
          system: "endurance",
          environment,
          recipientAllowlist: allowlist.length === 0 ? null : allowlist,
        });
        console.log(
          JSON.stringify({
            configured: sender.id,
            environment: sender.environment,
            paused: sender.paused,
            allowlistSize: sender.recipientAllowlist?.length ?? null,
          }),
        );
        return;
      }
      case "map-project": {
        const from = list(values.from);
        const replyTo = list(values["reply-to"]);
        if (from.length === 0) {
          throw new Error("--from needs at least one address.");
        }
        const project = await upsertExternalSenderProject(db, {
          senderId: required(values.sender, "sender"),
          projectKey: required(values["project-key"], "project-key"),
          projectId: required(values["project-id"], "project-id"),
          allowedFrom: from,
          allowedReplyTo: replyTo,
        });
        console.log(JSON.stringify({ mapped: project }));
        return;
      }
      case "issue-key": {
        const senderId = required(values.sender, "sender");
        if ((await findExternalSenderById(db, senderId)) === null) {
          throw new Error(`No caller ${senderId}. Run configure first.`);
        }
        const active = await countActiveExternalSenderKeys(db, senderId);
        if (active >= MAX_ACTIVE_KEYS) {
          throw new Error(
            `${senderId} already has ${String(active)} active keys. Revoke one first.`,
          );
        }
        const key = generateExternalSenderKey();
        const row = await insertExternalSenderKey(db, {
          senderId,
          keyHash: hashExternalSenderKey(key),
          label: required(values.label, "label"),
        });
        console.log(JSON.stringify({ keyId: row.id, senderId }));
        console.log("Key (shown once, store it in the caller's secret store now):");
        console.log(key);
        return;
      }
      case "revoke-key": {
        const revoked = await revokeExternalSenderKey(
          db,
          required(values["key-id"], "key-id"),
          new Date(),
        );
        console.log(JSON.stringify({ revoked }));
        return;
      }
      case "pause":
      case "resume": {
        const changed = await setExternalSenderPaused(
          db,
          required(values.sender, "sender"),
          command === "pause",
        );
        console.log(JSON.stringify({ changed, paused: command === "pause" }));
        return;
      }
      case "show": {
        const senderId = required(values.sender, "sender");
        const sender = await findExternalSenderById(db, senderId);
        const keys = await listExternalSenderKeys(db, senderId);
        console.log(JSON.stringify({ sender, keys }, null, 2));
        return;
      }
      case "replay-webhooks": {
        const apply = values.apply;
        const stage5 = createStage5RepositoryBundle(db);
        const rows = await listPendingExternalSendDeadLetters(db, 500);
        const counts = {
          pending: rows.length,
          replayed: 0,
          unknownSend: 0,
          unreadable: 0,
          delivered: 0,
          bounced: 0,
          complained: 0,
          suppressed: 0,
        };
        for (const row of rows) {
          const parsed = postmarkWebhookEventSchema.safeParse(row.payloadJson);
          if (!parsed.success) {
            counts.unreadable += 1;
            continue;
          }
          const origin = classifyPostmarkMessageOrigin(parsed.data.Metadata);
          if (origin.kind !== "external_send") {
            counts.unreadable += 1;
            continue;
          }
          const event = toExternalSendWebhookEvent(parsed.data, origin.externalSendId);
          if (!apply) {
            const send = await findExternalEmailSendById(db, origin.externalSendId);
            if (send === null) counts.unknownSend += 1;
            else counts.replayed += 1;
            continue;
          }
          const result = await applyExternalSendWebhookEvent(
            {
              sends: {
                findById: (id) => findExternalEmailSendById(db, id),
                recordDelivery: (id, status, eventAt, at) =>
                  recordExternalEmailSendDelivery(db, id, status, eventAt, at),
              },
              suppressionList: stage5.suppressionList,
              now: () => new Date(),
            },
            event,
          );
          if (!result.handled) {
            counts.unknownSend += 1;
            continue;
          }
          await stage5.webhookDeadLetter.markRetried(row.id, new Date());
          counts.replayed += 1;
          if (result.deliveryStatus !== null) counts[result.deliveryStatus] += 1;
          if (result.suppressed !== null) counts.suppressed += 1;
        }
        console.log(JSON.stringify({ apply, ...counts }));
        return;
      }
      case "copy-suppressions": {
        const sourceToken = process.env.ENDURANCE_POSTMARK_SERVER_TOKEN?.trim() ?? "";
        const houstonToken = process.env.POSTMARK_SERVER_TOKEN?.trim() ?? "";
        if (sourceToken.length === 0 || houstonToken.length === 0) {
          throw new Error(
            "ENDURANCE_POSTMARK_SERVER_TOKEN and POSTMARK_SERVER_TOKEN are both required.",
          );
        }
        const sourceStream = values["source-stream"]?.trim() ?? "outbound";
        const houstonStream =
          values["houston-stream"]?.trim() ??
          process.env.POSTMARK_TRANSACTIONAL_STREAM_ID?.trim() ??
          "outbound";
        const source = createPostmarkSuppressionsClient({ serverToken: sourceToken });
        const houston = createPostmarkSuppressionsClient({ serverToken: houstonToken });
        const counts = await copyPostmarkSuppressions(
          {
            source: { dump: () => source.dump(sourceStream) },
            houstonStream: {
              dump: () => houston.dump(houstonStream),
              suppress: (emails) => houston.suppress(houstonStream, emails),
              batchSize: POSTMARK_SUPPRESSION_BATCH_SIZE,
            },
            houstonList: {
              findListed: (emails) => findListedSuppressionEmails(db, emails),
              insertIfAbsent: (entry) =>
                insertCopiedSuppressionIfAbsent(db, {
                  ...entry,
                  notes: "Copied from Endurance's Postmark server (PRD #784).",
                  at: new Date(),
                }),
            },
          },
          { apply: values.apply },
        );
        console.log(JSON.stringify({ sourceStream, houstonStream, ...counts }));
        return;
      }
      default:
        throw new Error(
          "Usage: external-sender <configure|map-project|issue-key|revoke-key|pause|resume|show|replay-webhooks|copy-suppressions> [options]",
        );
    }
  } finally {
    await closeDatabaseConnection(connection);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
