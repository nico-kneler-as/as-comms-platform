import { describe, expect, it } from "vitest";
import type { TimelineItem } from "@as-comms/contracts";

import {
  isDateOnlyLifecycleItem,
  orderTimelineItemsByDay,
  timelineCalendarDay,
} from "../../app/inbox/_lib/timeline-day-order";

const TIME_ZONE = "America/Denver";

function base(id: string, occurredAt: string) {
  return {
    id,
    contactId: "contact:test",
    canonicalEventId: `event:${id}`,
    occurredAt,
    sortKey: `${occurredAt}::00::${id}`,
    reviewState: "clear",
    primaryProvider: "salesforce",
    summary: id,
  };
}

function lifecycle(
  id: string,
  occurredAt: string,
  milestone: Extract<TimelineItem, { family: "salesforce_event" }>["milestone"],
): TimelineItem {
  return {
    ...base(id, occurredAt),
    family: "salesforce_event",
    milestone,
    projectId: null,
    projectName: null,
    expeditionName: null,
    sourceField: null,
  } as TimelineItem;
}

function autoEmail(
  id: string,
  occurredAt: string,
  subject: string,
): TimelineItem {
  return {
    ...base(id, occurredAt),
    family: "auto_email",
    subject,
  } as unknown as TimelineItem;
}

function oneToOneEmail(
  id: string,
  occurredAt: string,
  subject: string,
  direction: "inbound" | "outbound",
): TimelineItem {
  return {
    ...base(id, occurredAt),
    family: "one_to_one_email",
    subject,
    direction,
  } as unknown as TimelineItem;
}

function order(items: readonly TimelineItem[]): string[] {
  return orderTimelineItemsByDay(items, TIME_ZONE).map((item) => item.id);
}

describe("timeline day order", () => {
  it("treats Salesforce date milestones as date-only and sign-up as timed", () => {
    expect(
      isDateOnlyLifecycleItem(
        lifecycle("c", "2026-12-14T12:00:00.000Z", "completed_training"),
      ),
    ).toBe(true);
    expect(
      isDateOnlyLifecycleItem(
        lifecycle("s", "2026-12-14T12:00:00.000Z", "signed_up"),
      ),
    ).toBe(false);
  });

  it("reads the day of a 00:00Z date-only milestone as its Salesforce date", () => {
    // 00:00Z is 5 PM the previous day in Mountain Time.
    expect(
      timelineCalendarDay(
        lifecycle("r", "2025-10-27T00:00:00.000Z", "received_training"),
        TIME_ZONE,
      ),
    ).toBe("2025-10-27");
    expect(
      timelineCalendarDay(
        oneToOneEmail("e", "2025-10-27T00:00:00.000Z", "Hi", "inbound"),
        TIME_ZONE,
      ),
    ).toBe("2025-10-26");
  });

  it("opens the day with a date-only milestone when nothing earlier in the journey happened that day", () => {
    expect(
      order([
        autoEmail(
          "claim",
          "2026-03-03T22:00:00.000Z",
          "Claim Your Adventure Today",
        ),
        lifecycle(
          "completed",
          "2026-03-03T12:00:00.000Z",
          "completed_training",
        ),
        oneToOneEmail(
          "previous-day",
          "2026-03-03T05:00:00.000Z",
          "Hello",
          "inbound",
        ),
      ]),
    ).toEqual(["previous-day", "completed", "claim"]);
  });

  it("puts training completion after same-day outbound training emails only", () => {
    expect(
      order([
        lifecycle(
          "completed",
          "2026-12-14T12:00:00.000Z",
          "completed_training",
        ),
        autoEmail(
          "reminder",
          "2026-12-14T17:00:00.000Z",
          "Last Call: PNW Training",
        ),
        oneToOneEmail(
          "reply",
          "2026-12-14T18:00:00.000Z",
          "Re: Last Call: PNW Training",
          "outbound",
        ),
        oneToOneEmail(
          "volunteer",
          "2026-12-14T19:00:00.000Z",
          "I finished the training!",
          "inbound",
        ),
        autoEmail(
          "agreement",
          "2026-12-14T20:00:00.000Z",
          "Sign the Agreement",
        ),
      ]),
    ).toEqual(["reminder", "completed", "reply", "volunteer", "agreement"]);
  });

  it("does not move received training behind the training email it triggered", () => {
    expect(
      order([
        autoEmail(
          "training-email",
          "2026-05-01T16:00:00.000Z",
          "Application Received — Start Your Training Now!",
        ),
        lifecycle("received", "2026-05-01T12:00:00.000Z", "received_training"),
        lifecycle("signed", "2026-05-01T15:59:00.000Z", "signed_up"),
      ]),
    ).toEqual(["signed", "received", "training-email"]);
  });

  it("keeps the journey order when several date-only milestones share a day", () => {
    expect(
      order([
        lifecycle(
          "first-data",
          "2026-06-01T00:00:00.000Z",
          "submitted_first_data",
        ),
        lifecycle(
          "completed",
          "2026-06-01T12:00:00.000Z",
          "completed_training",
        ),
        lifecycle("received", "2026-06-01T00:00:00.000Z", "received_training"),
        autoEmail("reminder", "2026-06-01T15:00:00.000Z", "Get Trained Today!"),
      ]),
    ).toEqual(["received", "reminder", "completed", "first-data"]);
  });
});
