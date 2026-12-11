import {
  createExternalEmailSendService,
  createStage1PersistenceService,
  recordExternalAutomatedEmail,
  resolveExternalRecipientContact,
  type ExternalEmailSendService,
  type ExternalSenderAuthPorts,
} from "@as-comms/domain";
import { createPostmarkSingleSender } from "@as-comms/integrations";

import { readWebEnv } from "../env";
import type { Stage1WebRuntime } from "../stage1-runtime";

/**
 * Wires the send API for external systems (PRD #784 step 2) to the database,
 * Houston's Postmark server and the contact timeline.
 */

function log(event: Readonly<Record<string, string | number | null>>): void {
  const line = JSON.stringify(event);
  if (String(event.event).endsWith("unknown_outcome") || String(event.event).endsWith("failed")) {
    console.error(line);
    return;
  }
  console.info(line);
}

export function createExternalSenderAuthPorts(
  runtime: Stage1WebRuntime,
): ExternalSenderAuthPorts {
  return {
    findSenderByKeyHash: (keyHash) =>
      runtime.externalSends.findSenderByKeyHash(keyHash),
  };
}

/** Null when Houston's Postmark server token is not configured. */
export function createExternalEmailSendServiceForRuntime(
  runtime: Stage1WebRuntime,
  options: { readonly fetchImpl?: typeof fetch; readonly now?: () => Date } = {},
): ExternalEmailSendService | null {
  const env = readWebEnv();
  if (env.POSTMARK_SERVER_TOKEN === undefined) {
    return null;
  }
  const sends = runtime.externalSends;
  const persistence = createStage1PersistenceService(runtime.repositories);
  const postmark = createPostmarkSingleSender({
    serverToken: env.POSTMARK_SERVER_TOKEN,
    baseUrl: env.POSTMARK_BASE_URL,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });

  return createExternalEmailSendService({
    sends: {
      claim: (input) => sends.claim(input),
      findByKey: (senderId, key) => sends.findByKey(senderId, key),
      reclaimRefused: (id, at) => sends.reclaimRefused(id, at),
      markStaleUnknown: (id, claimedBefore, at) =>
        sends.markStaleUnknown(id, claimedBefore, at),
      finish: (id, input, at) => sends.finish(id, input, at),
      setContact: (id, input, at) => sends.setContact(id, input, at),
    },
    registry: {
      findProject: (senderId, projectKey) =>
        sends.findSenderProject(senderId, projectKey),
    },
    sendability: {
      suppressionList: runtime.campaigns.suppressionList,
      contactConsent: runtime.campaigns.contactConsent,
    },
    contacts: {
      resolve: (input) =>
        resolveExternalRecipientContact(persistence.repositories, input),
    },
    postmark,
    timeline: {
      async record(input) {
        await recordExternalAutomatedEmail(
          { persistence, normalization: runtime.normalization },
          {
            senderSystem: input.senderSystem,
            providerMessageId: input.providerMessageId,
            recipientEmail: input.recipientEmail,
            subject: input.subject,
            textBody: input.textBody,
            sentAt: input.sentAt,
            messageKey: input.messageKey,
          },
          { contactId: input.contactId },
        );
      },
    },
    messageStream: env.POSTMARK_TRANSACTIONAL_STREAM_ID,
    now: options.now ?? (() => new Date()),
    log,
  });
}
