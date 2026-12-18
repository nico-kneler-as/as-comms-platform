import type {
  CampaignEmailActivitySummary,
  CanonicalEventRecord,
  TimelineItem,
} from "@as-comms/contracts";

import { createMergeRenderer } from "./merge-renderer.js";
import type {
  BroadcastTimelineLinkRecord,
  Stage1RepositoryBundle,
} from "./repositories.js";

/**
 * Houston broadcasts (sent through Postmark) in the contact timeline.
 *
 * Postmark writes one ledger event per delivery event (delivered, opened,
 * clicked, bounced, unsubscribed...). Each one carries the Postmark MessageID
 * in `provenance.sourceRecordId`, and the audience snapshot of the send stores
 * the same id in `provider_message_id`, so every event links exactly to the
 * campaign run it belongs to. With that link the timeline shows one item per
 * (contact, run) with the run's subject, and the events become its status.
 */

export function isHoustonBroadcastEvent(event: CanonicalEventRecord): boolean {
  return (
    event.provenance.primaryProvider === "postmark" &&
    event.channel === "campaign_email" &&
    event.eventType.startsWith("campaign.email.")
  );
}

function readProviderMessageId(event: CanonicalEventRecord): string | null {
  const value = event.provenance.sourceRecordId?.trim() ?? "";
  return value.length === 0 ? null : value;
}

export async function loadBroadcastTimelineLinks(
  repositories: Stage1RepositoryBundle,
  canonicalEvents: readonly CanonicalEventRecord[],
): Promise<ReadonlyMap<string, BroadcastTimelineLinkRecord>> {
  const repository = repositories.broadcastTimelineLinks;

  if (repository === undefined) {
    return new Map();
  }

  const messageIds = [
    ...new Set(
      canonicalEvents
        .filter(isHoustonBroadcastEvent)
        .map(readProviderMessageId)
        .filter((value): value is string => value !== null),
    ),
  ];

  if (messageIds.length === 0) {
    return new Map();
  }

  const links = await repository.listByProviderMessageIds(messageIds);
  const linkByMessageId = new Map<string, BroadcastTimelineLinkRecord>();

  // A MessageID should belong to one snapshot. If it ever matches several,
  // pick the lowest run id so the choice is stable (the link report counts
  // these as "ambiguous" with the same rule).
  for (const link of [...links].sort((left, right) =>
    left.campaignRunId.localeCompare(right.campaignRunId),
  )) {
    if (!linkByMessageId.has(link.providerMessageId)) {
      linkByMessageId.set(link.providerMessageId, link);
    }
  }

  return linkByMessageId;
}

export function findBroadcastTimelineLink(
  event: CanonicalEventRecord,
  linksByMessageId: ReadonlyMap<string, BroadcastTimelineLinkRecord>,
): BroadcastTimelineLinkRecord | null {
  if (!isHoustonBroadcastEvent(event)) {
    return null;
  }

  const messageId = readProviderMessageId(event);
  return messageId === null ? null : (linksByMessageId.get(messageId) ?? null);
}

const mergeRenderer = createMergeRenderer();

/** The subject this contact saw, merge tags filled from their snapshot. */
export function renderBroadcastTimelineSubject(
  link: BroadcastTimelineLinkRecord,
): string | null {
  const template = link.subjectTemplate?.trim() ?? "";

  if (template.length === 0) {
    return normalizeName(link.runName);
  }

  const rendered = mergeRenderer
    .render(
      { subject: template, bodyHtml: "", bodyText: "" },
      {
        firstName: link.frozenFirstName,
        projectName: link.frozenProjectName,
        aliasEmail: link.frozenAliasEmail,
        viewInBrowserUrl: null,
      },
    )
    .subject.trim();

  return rendered.length === 0 ? normalizeName(link.runName) : rendered;
}

function normalizeName(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? null : trimmed;
}

function emptySummary(): CampaignEmailActivitySummary {
  return {
    deliveredAt: null,
    openedAt: null,
    clickedAt: null,
    bouncedAt: null,
    complainedAt: null,
    unsubscribedAt: null,
  };
}

function summaryKey(
  activityType: Extract<
    TimelineItem,
    { family: "campaign_email" }
  >["activityType"],
): keyof CampaignEmailActivitySummary | null {
  switch (activityType) {
    case "delivered":
      return "deliveredAt";
    case "opened":
      return "openedAt";
    case "clicked":
      return "clickedAt";
    case "bounced":
      return "bouncedAt";
    case "complained":
      return "complainedAt";
    case "unsubscribed":
      return "unsubscribedAt";
    case "sent":
      return null;
  }
}

function keepEarliest(current: string | null, candidate: string): string {
  return current === null || candidate < current ? candidate : current;
}

/**
 * Gives every Houston broadcast item the statuses of all its sibling events
 * (same contact + run), so whichever item survives the duplicate collapse
 * carries the whole story. Repeated events of one type (Postmark re-sends an
 * unsubscribe, or a reader opens twice) keep the first time. Mailchimp-era
 * items have no run id and pass through untouched.
 */
export function attachBroadcastActivitySummaries(
  allItems: readonly TimelineItem[],
): readonly TimelineItem[] {
  const items = dropRepeatUnsubscribes(allItems);
  const summaryByKey = new Map<string, CampaignEmailActivitySummary>();
  const keyFor = (item: TimelineItem): string | null =>
    item.family === "campaign_email" && typeof item.campaignRunId === "string"
      ? `${item.contactId}:${item.campaignRunId}`
      : null;

  for (const item of items) {
    const key = keyFor(item);

    if (key === null || item.family !== "campaign_email") {
      continue;
    }

    const field = summaryKey(item.activityType);

    if (field === null) {
      continue;
    }

    const summary = summaryByKey.get(key) ?? emptySummary();
    summaryByKey.set(key, {
      ...summary,
      [field]: keepEarliest(summary[field], item.occurredAt),
    });
  }

  if (summaryByKey.size === 0) {
    return items;
  }

  return items.map((item) => {
    const key = keyFor(item);
    const summary = key === null ? undefined : summaryByKey.get(key);

    return summary === undefined || item.family !== "campaign_email"
      ? item
      : { ...item, activitySummary: summary };
  });
}

/** How far apart Postmark's repeated SubscriptionChange events can arrive. */
const REPEAT_UNSUBSCRIBE_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * One unsubscribe makes Postmark send a SubscriptionChange for each earlier
 * message too (newest first, minutes apart), so older sends looked
 * unsubscribed. Keep the contact's first unsubscribe and drop the ones for
 * other runs that follow it within 48 hours. New repeats are no longer
 * recorded (the Postmark webhook skips them); this covers the stored ones.
 */
export function dropRepeatUnsubscribes(
  items: readonly TimelineItem[],
): readonly TimelineItem[] {
  const unsubscribes = items
    .filter(
      (item) =>
        item.family === "campaign_email" &&
        item.activityType === "unsubscribed" &&
        typeof item.campaignRunId === "string",
    )
    .sort((left, right) =>
      left.occurredAt < right.occurredAt
        ? -1
        : left.occurredAt > right.occurredAt
          ? 1
          : 0,
    );

  if (unsubscribes.length < 2) {
    return items;
  }

  const dropped = new Set<TimelineItem>();
  const keptByContact = new Map<string, TimelineItem>();

  for (const item of unsubscribes) {
    if (item.family !== "campaign_email") {
      continue;
    }
    const kept = keptByContact.get(item.contactId);
    const isRepeat =
      kept?.family === "campaign_email" &&
      kept.campaignRunId !== item.campaignRunId &&
      Date.parse(item.occurredAt) - Date.parse(kept.occurredAt) <=
        REPEAT_UNSUBSCRIBE_WINDOW_MS;

    if (isRepeat) {
      dropped.add(item);
    } else {
      keptByContact.set(item.contactId, item);
    }
  }

  return dropped.size === 0
    ? items
    : items.filter((item) => !dropped.has(item));
}
