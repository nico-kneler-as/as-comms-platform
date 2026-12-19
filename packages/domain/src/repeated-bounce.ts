/**
 * Repeated broadcast bounces (2026-12-19).
 *
 * Postmark only deactivates an address on a hard bounce; those land on the
 * suppression list. Soft bounces (mailbox full, transient, DNS, ISP block)
 * leave the address active, so every new broadcast was sent to it again.
 * On 2026-12-19, 91 addresses had bounced on each of their last 3 broadcasts
 * without a single delivery, open or click, and were still being sent to.
 *
 * Rule: an address whose last {@link REPEATED_BOUNCE_STRIKES} email broadcast
 * sends all bounced (none delivered, opened or clicked) is left out of new
 * email broadcasts. It is reconsidered on its own once the newest of those
 * bounces is {@link REPEATED_BOUNCE_RECONSIDER_AFTER_DAYS} days old: the next
 * broadcast tries it again, and one more bounce leaves it out again.
 *
 * Computed from `audience_snapshots` at send time, never written anywhere:
 * nothing reaches Salesforce, the suppression list, 1:1 email or automated
 * emails.
 */
export const REPEATED_BOUNCE_STRIKES = 3;
export const REPEATED_BOUNCE_RECONSIDER_AFTER_DAYS = 90;

/** The oldest bounce time that still keeps an address out at `at`. */
export function repeatedBounceWindowStart(at: Date): Date {
  return new Date(
    at.getTime() - REPEATED_BOUNCE_RECONSIDER_AFTER_DAYS * 24 * 60 * 60 * 1000,
  );
}
