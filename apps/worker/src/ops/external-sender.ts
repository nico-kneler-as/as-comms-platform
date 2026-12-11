import { parseArgs } from "node:util";

import {
  closeDatabaseConnection,
  countActiveExternalSenderKeys,
  createDatabaseConnection,
  findExternalSenderById,
  insertExternalSenderKey,
  listExternalSenderKeys,
  revokeExternalSenderKey,
  setExternalSenderPaused,
  upsertExternalSender,
  upsertExternalSenderProject,
} from "@as-comms/db";
import {
  generateExternalSenderKey,
  hashExternalSenderKey,
} from "@as-comms/domain";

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
 *
 * `issue-key` prints the key once. Houston stores only its hash, so a lost
 * key is revoked and a new one issued. At most two keys are active per
 * caller, so a key can be rotated without downtime.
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
      default:
        throw new Error(
          "Usage: external-sender <configure|map-project|issue-key|revoke-key|pause|resume|show> [options]",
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
