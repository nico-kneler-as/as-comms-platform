import {
  closeDatabaseConnection,
  createDatabaseConnection,
  createStage1RepositoryBundle,
  type Stage1Database,
} from "@as-comms/db";
import {
  createStage1NormalizationService,
  createStage1PersistenceService,
  externalAutomatedEmailFromPostmarkDetails,
  normalizeEmailAddress,
  recordExternalAutomatedEmail,
  resolveContactsByEmail,
  type ExternalAutomatedEmailOutcome,
} from "@as-comms/domain";
import {
  createPostmarkMessagesClient,
  POSTMARK_OUTBOUND_PAGE_SIZE,
  POSTMARK_OUTBOUND_SEARCH_WINDOW,
  type PostmarkMessagesClient,
  type PostmarkOutboundMessageSummary,
} from "@as-comms/integrations";

import {
  parseCliFlags,
  readOptionalBooleanFlag,
  readOptionalStringFlag,
} from "./helpers.js";

/**
 * Records in Houston the emails Endurance already sent through its own
 * Postmark server, so they show in each recipient's history.
 *
 * Reads Postmark's sent-message list for the date range, then, for each
 * message, its subject and text, and records it as an automated email on the
 * recipient's timeline (never the Inbox, D-063). Recipients Houston has no
 * contact for are skipped and counted. Safe to re-run: every email is keyed by
 * its Postmark MessageID.
 *
 * Postmark keeps message content for 45 days (default retention), so run this
 * before older emails lose their subject and text.
 *
 * Dry-run by default (lists and matches recipients, writes nothing); pass
 * --execute to write.
 */

const DEFAULT_FROM_DATE = "2026-12-01";
const DEFAULT_MESSAGE_STREAM = "outbound";

interface Logger {
  log(...args: readonly unknown[]): void;
  error(...args: readonly unknown[]): void;
}

export interface BackfillEnduranceEmailsResult {
  readonly dryRun: boolean;
  readonly fromDate: string;
  readonly toDate: string | null;
  readonly listed: number;
  readonly matchedContact: number;
  readonly noContact: number;
  readonly ambiguousContact: number;
  readonly recorded: number;
  readonly alreadyRecorded: number;
  readonly contentGone: number;
  readonly failed: number;
  readonly failedMessageIds: readonly string[];
}

async function listAllOutboundMessages(input: {
  readonly client: PostmarkMessagesClient;
  readonly fromDate: string;
  readonly toDate: string | null;
  readonly messageStream: string;
}): Promise<readonly PostmarkOutboundMessageSummary[]> {
  const messages: PostmarkOutboundMessageSummary[] = [];
  for (let offset = 0; ; offset += POSTMARK_OUTBOUND_PAGE_SIZE) {
    const page = await input.client.listOutboundMessages({
      count: POSTMARK_OUTBOUND_PAGE_SIZE,
      offset,
      fromDate: input.fromDate,
      ...(input.toDate === null ? {} : { toDate: input.toDate }),
      messageStream: input.messageStream,
    });
    if (page.totalCount > POSTMARK_OUTBOUND_SEARCH_WINDOW) {
      throw new Error(
        `Postmark lists ${String(page.totalCount)} messages in this range; it only pages through ${String(POSTMARK_OUTBOUND_SEARCH_WINDOW)}. Run it in smaller ranges with --from and --to.`,
      );
    }
    messages.push(...page.messages);
    if (
      page.messages.length < POSTMARK_OUTBOUND_PAGE_SIZE ||
      messages.length >= page.totalCount
    ) {
      return messages;
    }
  }
}

function firstRecipient(
  message: PostmarkOutboundMessageSummary,
): string | null {
  return message.Recipients.find((email) => email.trim().length > 0) ?? null;
}

export async function backfillEnduranceEmails(input: {
  readonly db: Stage1Database;
  readonly client: PostmarkMessagesClient;
  readonly dryRun: boolean;
  readonly fromDate?: string;
  readonly toDate?: string | null;
  readonly messageStream?: string;
  readonly logger?: Logger;
}): Promise<BackfillEnduranceEmailsResult> {
  const logger = input.logger ?? console;
  const fromDate = input.fromDate ?? DEFAULT_FROM_DATE;
  const toDate = input.toDate ?? null;
  const repositories = createStage1RepositoryBundle(input.db);
  const persistence = createStage1PersistenceService(repositories);
  const normalization = createStage1NormalizationService(persistence);

  const messages = await listAllOutboundMessages({
    client: input.client,
    fromDate,
    toDate,
    messageStream: input.messageStream ?? DEFAULT_MESSAGE_STREAM,
  });

  const recipients = messages
    .map(firstRecipient)
    .filter((email): email is string => email !== null);
  const resolutions = await resolveContactsByEmail({
    normalizedEmails: recipients,
    repositories,
  });
  const statusByEmail = new Map(
    resolutions.map((resolution) => [
      resolution.normalizedEmail,
      resolution.status,
    ]),
  );

  let matchedContact = 0;
  let noContact = 0;
  let ambiguousContact = 0;
  for (const message of messages) {
    const recipient = firstRecipient(message);
    const normalized =
      recipient === null ? null : normalizeEmailAddress(recipient);
    const status =
      normalized === null ? undefined : statusByEmail.get(normalized);
    if (status === "matched") matchedContact += 1;
    else if (status === "ambiguous_match") ambiguousContact += 1;
    else noContact += 1;
  }

  const counts: Record<ExternalAutomatedEmailOutcome, number> = {
    recorded: 0,
    already_recorded: 0,
    no_contact: 0,
    ambiguous_contact: 0,
  };
  let contentGone = 0;
  const failedMessageIds: string[] = [];

  if (!input.dryRun) {
    for (const [index, message] of messages.entries()) {
      try {
        const details = await input.client.getOutboundMessageDetails(
          message.MessageID,
        );
        const email =
          details === null
            ? null
            : externalAutomatedEmailFromPostmarkDetails("endurance", details);
        if (email === null) {
          contentGone += 1;
          continue;
        }
        const result = await recordExternalAutomatedEmail(
          { persistence, normalization },
          email,
        );
        counts[result.outcome] += 1;
      } catch (error) {
        failedMessageIds.push(message.MessageID);
        logger.error(
          JSON.stringify({
            event: "backfill_endurance_emails.message_failed",
            messageId: message.MessageID,
            errorName: error instanceof Error ? error.name : "unknown",
          }),
        );
      }

      if ((index + 1) % 100 === 0) {
        logger.log(
          JSON.stringify({
            event: "backfill_endurance_emails.progress",
            done: index + 1,
            listed: messages.length,
          }),
        );
      }
    }
  }

  return {
    dryRun: input.dryRun,
    fromDate,
    toDate,
    listed: messages.length,
    matchedContact,
    noContact,
    ambiguousContact,
    recorded: counts.recorded,
    alreadyRecorded: counts.already_recorded,
    contentGone,
    failed: failedMessageIds.length,
    failedMessageIds,
  };
}

export async function runBackfillEnduranceEmailsCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const flags = parseCliFlags(args);
  const execute = readOptionalBooleanFlag(flags, "execute", false);
  const fromDate = readOptionalStringFlag(flags, "from") ?? DEFAULT_FROM_DATE;
  const toDate = readOptionalStringFlag(flags, "to") ?? null;
  const serverToken = env.ENDURANCE_POSTMARK_SERVER_TOKEN?.trim() ?? "";
  const connectionString =
    env.WORKER_DATABASE_URL ?? env.DATABASE_URL ?? env.DATABASE_PUBLIC_URL;

  if (serverToken.length === 0) {
    throw new Error(
      "ENDURANCE_POSTMARK_SERVER_TOKEN is required: the server token of Endurance's Postmark server.",
    );
  }
  if (connectionString === undefined || connectionString.trim().length === 0) {
    throw new Error(
      "DATABASE_PUBLIC_URL, DATABASE_URL, or WORKER_DATABASE_URL is required for this ops command.",
    );
  }

  const connection = createDatabaseConnection({
    connectionString: connectionString.trim(),
  });

  try {
    const result = await backfillEnduranceEmails({
      db: connection.db,
      client: createPostmarkMessagesClient({ serverToken }),
      dryRun: !execute,
      fromDate,
      toDate,
    });
    console.log(
      JSON.stringify({
        event: "backfill_endurance_emails.completed",
        ...result,
      }),
    );
  } finally {
    await closeDatabaseConnection(connection);
  }
}
