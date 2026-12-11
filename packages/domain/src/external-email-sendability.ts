import type {
  ExternalEmailCategory,
  SuppressionReason,
} from "@as-comms/contracts";

import { checkSendSuppression, type SendSuppressionPorts } from "./send-suppression.js";

/**
 * Whether Houston may send one email that an external system asked for
 * (PRD #784, decisions 2 and 5).
 *
 * - Every category: Houston's suppression list (hard bounce, third soft
 *   bounce, spam complaint, manual block).
 * - `lifecycle` only: the recipient's opt-out from this project, the same one
 *   that stops the project's broadcasts.
 *
 * Newsletter and list unsubscribes, "unsubscribe from all" and Salesforce's
 * Email Opt Out / Do Not Contact do not block these emails: they are the
 * messages a volunteer needs to take part.
 */

export type ExternalEmailBlockReason = SuppressionReason | "project_opt_out";

export type ExternalEmailSendability =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: ExternalEmailBlockReason };

export interface ExternalEmailSendabilityPorts extends SendSuppressionPorts {
  readonly contactConsent: {
    isOptedOut(
      contactId: string,
      scope: { readonly type: "project"; readonly id: string },
      at: Date,
    ): Promise<boolean>;
  };
}

export async function checkExternalEmailSendability(
  ports: ExternalEmailSendabilityPorts,
  input: {
    readonly email: string;
    readonly category: ExternalEmailCategory;
    readonly projectId: string;
    /** The matched Houston contact, when there is exactly one. */
    readonly contactId: string | null;
    readonly at: Date;
  },
): Promise<ExternalEmailSendability> {
  const suppression = await checkSendSuppression(ports, {
    email: input.email,
    at: input.at,
  });
  if (suppression.suppressed) {
    return { allowed: false, reason: suppression.reason };
  }

  if (input.category === "lifecycle" && input.contactId !== null) {
    const optedOut = await ports.contactConsent.isOptedOut(
      input.contactId,
      { type: "project", id: input.projectId },
      input.at,
    );
    if (optedOut) {
      return { allowed: false, reason: "project_opt_out" };
    }
  }

  return { allowed: true };
}
