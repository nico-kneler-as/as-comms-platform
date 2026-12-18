import type { TimelineItem } from "@as-comms/contracts";

import { ORG_TIMEZONE } from "@/app/_lib/org-timezone";

/**
 * Where date-only lifecycle milestones sit inside a contact's timeline.
 *
 * Salesforce stores "received training", "completed training" and "submitted
 * first data" as DATE fields. Capture parks them at a placeholder time
 * (12:00Z today, 00:00Z for older backfills), so sorting them by that fake
 * instant puts "Completed training" before the reminder that prompted it, or
 * on the previous evening in Mountain Time.
 *
 * Rule (measured on production 2026-12-18, see PR description):
 * - A date-only milestone belongs to its Salesforce calendar day (the stored
 *   UTC date), compared with the org-local day of timed items.
 * - It opens its day: before that day's timed items, because most same-day
 *   automated email is triggered by the milestone ("Start your training",
 *   "Claim your adventure").
 * - It never moves ahead of a same-day lifecycle step that comes earlier in
 *   the journey (a timed "Signed up", or another date-only milestone).
 * - "Completed training" also follows any same-day outbound email about
 *   training: those are the reminders the volunteer answered by finishing.
 *
 * Stored timestamps are never rewritten; this only changes display order.
 */

type SalesforceEventItem = Extract<
  TimelineItem,
  { family: "salesforce_event" }
>;
type LifecycleMilestone = SalesforceEventItem["milestone"];

const DATE_ONLY_MILESTONES: ReadonlySet<LifecycleMilestone> = new Set([
  "received_training",
  "completed_training",
  "submitted_first_data",
]);
const TRAINING_SUBJECT_PATTERN = /train|capacitaci/iu;
const REPLY_OR_FORWARD_SUBJECT_PATTERN = /^\s*(?:re|fwd?)\s*:/iu;

export function lifecycleMilestoneOrdinal(
  milestone: LifecycleMilestone,
): number {
  switch (milestone) {
    case "signed_up":
      return 1;
    case "received_training":
      return 2;
    case "completed_training":
      return 3;
    case "submitted_first_data":
      return 4;
    case "withdrew_from_project":
      return 5;
  }
}

/**
 * True for milestones that come from Salesforce DATE fields
 * (`Date_Training_Sent__c`, `Date_Training_Completed__c`,
 * `Date_First_Sample_Collected__c`). Their stored time is always a
 * placeholder (all 11,287 production rows on 2026-12-18 sit at 00:00Z or
 * 12:00Z). If one of them ever gets a real time, drop it from this set.
 */
export function isDateOnlyLifecycleItem(item: TimelineItem): boolean {
  return (
    item.family === "salesforce_event" &&
    DATE_ONLY_MILESTONES.has(item.milestone)
  );
}

const DAY_KEY_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function localDayKey(timestamp: string, timeZone: string): string {
  let formatter = DAY_KEY_FORMATTER_CACHE.get(timeZone);

  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    DAY_KEY_FORMATTER_CACHE.set(timeZone, formatter);
  }

  return formatter.format(new Date(timestamp));
}

/**
 * The calendar day an item belongs to, as `YYYY-MM-DD`: the Salesforce date
 * for date-only milestones, the org-local day for everything else.
 */
export function timelineCalendarDay(
  item: TimelineItem,
  timeZone: string = ORG_TIMEZONE,
): string {
  return isDateOnlyLifecycleItem(item)
    ? item.occurredAt.slice(0, 10)
    : localDayKey(item.occurredAt, timeZone);
}

function isTrainingEmail(item: TimelineItem): boolean {
  const subject =
    item.family === "auto_email" ||
    (item.family === "one_to_one_email" && item.direction === "outbound")
      ? item.subject
      : null;

  return (
    subject !== null &&
    !REPLY_OR_FORWARD_SUBJECT_PATTERN.test(subject) &&
    TRAINING_SUBJECT_PATTERN.test(subject)
  );
}

interface TimelinePlacement {
  readonly day: string;
  /** Instant the item sits at, or after; -Infinity opens the day. */
  readonly anchorMs: number;
  /** 0 = at the anchor instant, 1 = just after it. */
  readonly afterAnchor: 0 | 1;
  readonly ordinal: number;
  readonly occurredAtMs: number;
  readonly id: string;
}

function comparePlacements(
  left: TimelinePlacement,
  right: TimelinePlacement,
): number {
  if (left.day !== right.day) {
    return left.day < right.day ? -1 : 1;
  }

  if (left.anchorMs !== right.anchorMs) {
    return left.anchorMs < right.anchorMs ? -1 : 1;
  }

  if (left.afterAnchor !== right.afterAnchor) {
    return left.afterAnchor - right.afterAnchor;
  }

  if (left.ordinal !== right.ordinal) {
    return left.ordinal - right.ordinal;
  }

  if (left.occurredAtMs !== right.occurredAtMs) {
    return left.occurredAtMs - right.occurredAtMs;
  }

  return left.id.localeCompare(right.id);
}

function timedOrdinal(item: TimelineItem): number {
  return item.family === "salesforce_event"
    ? lifecycleMilestoneOrdinal(item.milestone)
    : 0;
}

/**
 * Returns the items in display order (oldest first), placing date-only
 * lifecycle milestones by the rule documented at the top of this file.
 */
export function orderTimelineItemsByDay<T extends TimelineItem>(
  items: readonly T[],
  timeZone: string = ORG_TIMEZONE,
): readonly T[] {
  const placementById = new Map<string, TimelinePlacement>();
  const dateOnlyItemsByDay = new Map<string, SalesforceEventItem[]>();
  const timedLifecycleByDay = new Map<string, SalesforceEventItem[]>();
  const latestTrainingEmailMsByDay = new Map<string, number>();

  for (const item of items) {
    const day = timelineCalendarDay(item, timeZone);
    const occurredAtMs = Date.parse(item.occurredAt);

    if (item.family === "salesforce_event" && isDateOnlyLifecycleItem(item)) {
      const dayItems = dateOnlyItemsByDay.get(day) ?? [];
      dayItems.push(item);
      dateOnlyItemsByDay.set(day, dayItems);
      continue;
    }

    placementById.set(item.id, {
      day,
      anchorMs: occurredAtMs,
      afterAnchor: 0,
      ordinal: timedOrdinal(item),
      occurredAtMs,
      id: item.id,
    });

    if (item.family === "salesforce_event") {
      const dayItems = timedLifecycleByDay.get(day) ?? [];
      dayItems.push(item);
      timedLifecycleByDay.set(day, dayItems);
    } else if (isTrainingEmail(item)) {
      latestTrainingEmailMsByDay.set(
        day,
        Math.max(
          latestTrainingEmailMsByDay.get(day) ?? Number.NEGATIVE_INFINITY,
          occurredAtMs,
        ),
      );
    }
  }

  for (const [day, dayItems] of dateOnlyItemsByDay) {
    const timedLifecycle = timedLifecycleByDay.get(day) ?? [];
    let floorMs = Number.NEGATIVE_INFINITY;

    const journeyOrder = [...dayItems].sort(
      (left, right) =>
        lifecycleMilestoneOrdinal(left.milestone) -
          lifecycleMilestoneOrdinal(right.milestone) ||
        left.id.localeCompare(right.id),
    );

    for (const item of journeyOrder) {
      const ordinal = lifecycleMilestoneOrdinal(item.milestone);
      let anchorMs = floorMs;

      for (const earlierStep of timedLifecycle) {
        if (lifecycleMilestoneOrdinal(earlierStep.milestone) < ordinal) {
          anchorMs = Math.max(anchorMs, Date.parse(earlierStep.occurredAt));
        }
      }

      if (item.milestone === "completed_training") {
        anchorMs = Math.max(
          anchorMs,
          latestTrainingEmailMsByDay.get(day) ?? Number.NEGATIVE_INFINITY,
        );
      }

      placementById.set(item.id, {
        day,
        anchorMs,
        afterAnchor: 1,
        ordinal,
        occurredAtMs: Date.parse(item.occurredAt),
        id: item.id,
      });
      floorMs = anchorMs;
    }
  }

  return [...items].sort((left, right) => {
    const leftPlacement = placementById.get(left.id);
    const rightPlacement = placementById.get(right.id);

    if (leftPlacement === undefined || rightPlacement === undefined) {
      return left.id.localeCompare(right.id);
    }

    return comparePlacements(leftPlacement, rightPlacement);
  });
}
