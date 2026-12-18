import { describe, expect, it } from "vitest";

import {
  planRepeatUnsubscribeFixes,
  type UnsubscribedSnapshotRow,
} from "../src/ops/fix-repeat-unsubscribes.js";

function row(
  id: string,
  unsubscribedAt: string,
  overrides: Partial<UnsubscribedSnapshotRow> = {},
): UnsubscribedSnapshotRow {
  return {
    id,
    email: "jane@example.org",
    campaignRunId: `run-${id}`,
    unsubscribedAt,
    deliveryStatus: "unsubscribed",
    sentAt: "2026-09-01T00:00:00.000Z",
    deliveredAt: "2026-09-01T00:00:05.000Z",
    openedAt: null,
    clickedAt: null,
    bouncedAt: null,
    complainedAt: null,
    ...overrides,
  };
}

describe("planRepeatUnsubscribeFixes", () => {
  it("keeps the first unsubscribe and undoes the repeats Postmark sent for older messages", () => {
    const fixes = planRepeatUnsubscribeFixes([
      row("newest", "2026-10-25T19:21:36.000Z"),
      row("older", "2026-10-25T19:26:37.000Z"),
      row("oldest", "2026-10-26T07:56:43.000Z", {
        deliveredAt: null,
      }),
    ]);

    expect(fixes).toEqual([
      expect.objectContaining({ id: "older", toStatus: "delivered" }),
      expect.objectContaining({ id: "oldest", toStatus: "sent" }),
    ]);
  });

  it("matches the address case-insensitively", () => {
    const fixes = planRepeatUnsubscribeFixes([
      row("a", "2026-12-08T03:30:00.000Z"),
      row("b", "2026-12-08T03:35:00.000Z", { email: "Jane@Example.org " }),
    ]);

    expect(fixes.map((fix) => fix.id)).toEqual(["b"]);
  });

  it("leaves separate unsubscribes more than 48 hours apart alone", () => {
    const fixes = planRepeatUnsubscribeFixes([
      row("a", "2026-10-01T00:00:00.000Z"),
      row("b", "2026-10-05T00:00:00.000Z"),
    ]);

    expect(fixes).toEqual([]);
  });

  it("leaves different people alone", () => {
    const fixes = planRepeatUnsubscribeFixes([
      row("a", "2026-10-01T00:00:00.000Z"),
      row("b", "2026-10-01T00:05:00.000Z", { email: "other@example.org" }),
    ]);

    expect(fixes).toEqual([]);
  });

  it("restores a bounced or complained send to that status", () => {
    const fixes = planRepeatUnsubscribeFixes([
      row("a", "2026-10-01T00:00:00.000Z"),
      row("b", "2026-10-01T00:05:00.000Z", {
        bouncedAt: "2026-09-01T00:00:05.000Z",
      }),
      row("c", "2026-10-01T00:10:00.000Z", {
        complainedAt: "2026-09-02T00:00:00.000Z",
      }),
    ]);

    expect(fixes.map((fix) => fix.toStatus)).toEqual(["bounced", "complained"]);
  });
});
