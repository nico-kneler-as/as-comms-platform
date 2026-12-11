import type { SuppressionReason } from "@as-comms/contracts";

/**
 * Whether Houston may send a one-to-one transactional email (an automated
 * lifecycle email today; Endurance's emails through Houston next, PRD #784)
 * to an address.
 *
 * Only Houston's suppression list blocks these sends: hard bounces, repeated
 * soft bounces, spam complaints and manual blocks, from any Houston send. A
 * newsletter, list or project broadcast unsubscribe does not: those stop
 * content email, not the messages a volunteer needs to take part.
 *
 * Broadcasts decide who they reach with the exclusion filter, which applies
 * the same suppression list plus the opt-outs.
 */

export interface SendSuppressionPorts {
  readonly suppressionList: {
    findActive(
      email: string,
      at: Date,
    ): Promise<{ readonly reason: SuppressionReason } | null>;
  };
}

export type SendSuppressionCheck =
  | { readonly suppressed: false }
  | { readonly suppressed: true; readonly reason: SuppressionReason };

export async function checkSendSuppression(
  ports: SendSuppressionPorts,
  input: { readonly email: string; readonly at: Date },
): Promise<SendSuppressionCheck> {
  const email = input.email.trim().toLowerCase();
  if (email.length === 0) {
    return { suppressed: false };
  }

  const row = await ports.suppressionList.findActive(email, input.at);
  return row === null
    ? { suppressed: false }
    : { suppressed: true, reason: row.reason };
}
