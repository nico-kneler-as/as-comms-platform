import {
  countAmbiguousLifecycleExternalEmailSends,
  linkExternalEmailSendContact,
  listUnlinkedLifecycleExternalEmailSends,
  type Stage1Database,
} from "@as-comms/db";
import {
  recordExternalAutomatedEmail,
  resolveExternalRecipientContact,
  type Stage1NormalizationService,
  type Stage1PersistenceService,
} from "@as-comms/domain";

/**
 * Links Endurance lifecycle emails that went out before Houston had the
 * recipient's contact, and puts them on that contact's timeline.
 *
 * Endurance sends "You're in" the moment someone is approved; Houston only
 * creates the contact at its next Salesforce poll, minutes later. The send
 * path then stores the row as `no_contact` and records nothing. This job
 * matches those rows again the same way the send path does (Salesforce
 * Contact id first, then email) and records the same timeline event, dated
 * when the email was sent.
 *
 * Timeline only, never the Inbox (D-063). Safe to re-run: the timeline event
 * is keyed by the Postmark message id, and a row is linked only while it is
 * still `no_contact`. `ambiguous_contact` rows are counted, never touched.
 */

export const DEFAULT_EXTERNAL_SEND_RELINK_LOOKBACK_DAYS = 60;
export const DEFAULT_EXTERNAL_SEND_RELINK_MAX_PER_RUN = 200;

export interface ReconcileExternalSendContactsReport {
  readonly scanned: number;
  readonly linked: number;
  readonly stillNoContact: number;
  readonly stillAmbiguous: number;
  readonly ambiguousRows: number;
  readonly errors: readonly { readonly sendId: string; readonly errorName: string }[];
}

export interface ReconcileExternalSendContactsDependencies {
  readonly db: Stage1Database;
  readonly persistence: Stage1PersistenceService;
  readonly normalization: Pick<
    Stage1NormalizationService,
    "applyTimelineProjection"
  >;
  readonly now?: () => Date;
  readonly lookbackDays?: number;
  readonly maxPerRun?: number;
  readonly logger?: Pick<Console, "log">;
}

export async function reconcileExternalSendContacts(
  deps: ReconcileExternalSendContactsDependencies,
): Promise<ReconcileExternalSendContactsReport> {
  const now = deps.now ?? (() => new Date());
  const logger = deps.logger ?? console;
  const lookbackDays =
    deps.lookbackDays ?? DEFAULT_EXTERNAL_SEND_RELINK_LOOKBACK_DAYS;
  const createdSince = new Date(
    now().getTime() - lookbackDays * 24 * 60 * 60 * 1000,
  );

  const candidates = await listUnlinkedLifecycleExternalEmailSends(deps.db, {
    createdSince,
    limit: deps.maxPerRun ?? DEFAULT_EXTERNAL_SEND_RELINK_MAX_PER_RUN,
  });
  const ambiguousRows = await countAmbiguousLifecycleExternalEmailSends(
    deps.db,
    { createdSince },
  );

  let linked = 0;
  let stillNoContact = 0;
  let stillAmbiguous = 0;
  const errors: { sendId: string; errorName: string }[] = [];

  for (const { record, senderSystem } of candidates) {
    try {
      const contact = await resolveExternalRecipientContact(
        deps.persistence.repositories,
        {
          email: record.recipientEmail,
          salesforceContactId: record.salesforceContactId,
        },
      );
      if (contact.status === "no_contact") {
        stillNoContact += 1;
        continue;
      }
      if (contact.status === "ambiguous_contact") {
        stillAmbiguous += 1;
        continue;
      }

      // Timeline first, then the row: if linking the row fails, the next run
      // records the same event again, which is a no-op.
      await recordExternalAutomatedEmail(
        {
          persistence: deps.persistence,
          normalization: deps.normalization,
          now,
        },
        {
          senderSystem,
          providerMessageId: record.providerMessageId ?? "",
          recipientEmail: record.recipientEmail,
          subject: record.subject,
          textBody: record.textBody,
          sentAt: record.submittedAt ?? record.createdAt,
          messageKey: record.messageKey,
        },
        { contactId: contact.contactId },
      );
      if (
        await linkExternalEmailSendContact(
          deps.db,
          record.id,
          contact.contactId,
          now(),
        )
      ) {
        linked += 1;
      }
    } catch (error) {
      errors.push({
        sendId: record.id,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  const report: ReconcileExternalSendContactsReport = {
    scanned: candidates.length,
    linked,
    stillNoContact,
    stillAmbiguous,
    ambiguousRows,
    errors,
  };
  logger.log(
    JSON.stringify({
      event: "external_send_contacts.reconcile.completed",
      scanned: report.scanned,
      linked: report.linked,
      stillNoContact: report.stillNoContact,
      stillAmbiguous: report.stillAmbiguous,
      ambiguousRows: report.ambiguousRows,
      errors: report.errors.length,
      errorSample: report.errors.slice(0, 5),
    }),
  );
  return report;
}
