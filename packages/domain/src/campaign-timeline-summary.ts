import type { CanonicalEventRecord } from "@as-comms/contracts";

/**
 * Timeline summary for a broadcast (campaign email) event. The Postmark
 * webhook and the broadcast-timeline backfill both use it, and it matches the
 * worker's projection-rebuild wording, so a row reads the same however it was
 * written.
 */
export function campaignTimelineSummary(
  eventType: CanonicalEventRecord["eventType"],
): string {
  switch (eventType) {
    case "campaign.email.sent":
      return "Campaign email sent";
    case "campaign.email.delivered":
      return "Campaign email delivered";
    case "campaign.email.bounced":
      return "Campaign email bounced";
    case "campaign.email.complained":
      return "Campaign email marked as spam";
    case "campaign.email.opened":
      return "Campaign email opened";
    case "campaign.email.clicked":
      return "Campaign email clicked";
    case "campaign.email.unsubscribed":
      return "Campaign email unsubscribed";
    default:
      return "";
  }
}
