import { describe, expect, it } from "vitest";

import {
  copyPostmarkSuppressions,
  planSuppressionCopy,
  suppressionReasonFromPostmark,
  type SourcePostmarkSuppression,
  type SuppressionCopyEntry,
  type SuppressionCopyPorts,
} from "../src/postmark-suppression-copy.js";

function row(
  email: string,
  reason: string,
  createdAt = "2026-06-01T10:00:00-04:00",
): SourcePostmarkSuppression {
  return { email, reason, createdAt };
}

interface Fakes {
  readonly ports: SuppressionCopyPorts;
  readonly list: Map<string, SuppressionCopyEntry>;
  readonly stream: Set<string>;
  readonly suppressCalls: string[][];
}

function fakes(input: {
  readonly source: readonly SourcePostmarkSuppression[];
  readonly listed?: readonly SuppressionCopyEntry[];
  readonly onStream?: readonly string[];
  readonly failOnStream?: readonly string[];
  readonly batchSize?: number;
}): Fakes {
  const list = new Map(
    (input.listed ?? []).map((entry) => [entry.normalizedEmail, entry]),
  );
  const stream = new Set(input.onStream ?? []);
  const fail = new Set(input.failOnStream ?? []);
  const suppressCalls: string[][] = [];
  return {
    list,
    stream,
    suppressCalls,
    ports: {
      source: { dump: () => Promise.resolve(input.source) },
      houstonStream: {
        batchSize: input.batchSize ?? 50,
        dump: () => Promise.resolve([...stream].map((email) => ({ email }))),
        suppress: (emails) => {
          suppressCalls.push([...emails]);
          return Promise.resolve(
            emails.map((email) => {
              if (fail.has(email)) return { email, suppressed: false };
              stream.add(email);
              return { email, suppressed: true };
            }),
          );
        },
      },
      houstonList: {
        findListed: (emails) =>
          Promise.resolve(new Set(emails.filter((email) => list.has(email)))),
        insertIfAbsent: (entry) => {
          if (list.has(entry.normalizedEmail)) return Promise.resolve(false);
          list.set(entry.normalizedEmail, entry);
          return Promise.resolve(true);
        },
      },
    },
  };
}

describe("suppressionReasonFromPostmark", () => {
  it("maps Postmark's three reasons and nothing else", () => {
    expect(suppressionReasonFromPostmark("HardBounce")).toBe("hard_bounce");
    expect(suppressionReasonFromPostmark("SpamComplaint")).toBe("complaint");
    expect(suppressionReasonFromPostmark("ManualSuppression")).toBe("manual");
    expect(suppressionReasonFromPostmark("Unsubscribe")).toBeNull();
  });
});

describe("planSuppressionCopy", () => {
  it("keeps one entry per address, with the earliest date and strongest reason", () => {
    const plan = planSuppressionCopy([
      row(" Volunteer@Example.org ", "ManualSuppression", "2026-05-01T00:00:00Z"),
      row("volunteer@example.org", "SpamComplaint", "2026-07-01T00:00:00Z"),
      row("other@example.org", "HardBounce"),
    ]);

    expect(plan.duplicates).toBe(1);
    expect(plan.entries).toEqual([
      {
        normalizedEmail: "volunteer@example.org",
        reason: "complaint",
        suppressedAt: new Date("2026-05-01T00:00:00Z"),
      },
      {
        normalizedEmail: "other@example.org",
        reason: "hard_bounce",
        suppressedAt: new Date("2026-06-01T14:00:00Z"),
      },
    ]);
    expect([plan.hardBounce, plan.complaint, plan.manual]).toEqual([1, 1, 0]);
  });

  it("counts rows it cannot copy instead of copying them", () => {
    const plan = planSuppressionCopy([
      row("not-an-address", "HardBounce"),
      row("dated@example.org", "HardBounce", "yesterday"),
      row("odd@example.org", "SomethingNew"),
    ]);

    expect(plan.entries).toEqual([]);
    expect(plan.unreadable).toBe(2);
    expect(plan.unknownReason).toBe(1);
  });
});

describe("copyPostmarkSuppressions", () => {
  const source = [
    row("bounced@example.org", "HardBounce"),
    row("complained@example.org", "SpamComplaint"),
    row("blocked@example.org", "ManualSuppression"),
  ];

  it("changes nothing on a dry run and counts what it would add", async () => {
    const f = fakes({ source, onStream: ["bounced@example.org"] });

    const counts = await copyPostmarkSuppressions(f.ports, { apply: false });

    expect(counts).toMatchObject({
      apply: false,
      source: 3,
      hardBounce: 1,
      complaint: 1,
      manual: 1,
      alreadyOnHoustonList: 0,
      addedToHoustonList: 3,
      alreadyOnHoustonStream: 1,
      addedToHoustonStream: 2,
      houstonStreamFailed: 0,
    });
    expect(f.list.size).toBe(0);
    expect(f.suppressCalls).toEqual([]);
  });

  it("adds each address to the list with its reason and to Houston's stream", async () => {
    const f = fakes({ source });

    const counts = await copyPostmarkSuppressions(f.ports, { apply: true });

    expect(counts.addedToHoustonList).toBe(3);
    expect(counts.addedToHoustonStream).toBe(3);
    expect(f.list.get("complained@example.org")?.reason).toBe("complaint");
    expect(f.list.get("blocked@example.org")?.reason).toBe("manual");
    expect(f.stream.has("bounced@example.org")).toBe(true);
  });

  it("leaves an address Houston already lists as it is", async () => {
    const houstonOwn: SuppressionCopyEntry = {
      normalizedEmail: "bounced@example.org",
      reason: "complaint",
      suppressedAt: new Date("2025-01-01T00:00:00Z"),
    };
    const f = fakes({ source, listed: [houstonOwn] });

    const counts = await copyPostmarkSuppressions(f.ports, { apply: true });

    expect(counts.alreadyOnHoustonList).toBe(1);
    expect(counts.addedToHoustonList).toBe(2);
    expect(f.list.get("bounced@example.org")).toBe(houstonOwn);
  });

  it("is safe to run twice: the second run adds nothing", async () => {
    const f = fakes({ source });
    await copyPostmarkSuppressions(f.ports, { apply: true });
    f.suppressCalls.length = 0;

    const counts = await copyPostmarkSuppressions(f.ports, { apply: true });

    expect(counts).toMatchObject({
      alreadyOnHoustonList: 3,
      addedToHoustonList: 0,
      alreadyOnHoustonStream: 3,
      addedToHoustonStream: 0,
    });
    expect(f.suppressCalls).toEqual([]);
  });

  it("sends Houston's stream batches no bigger than Postmark allows and counts failures", async () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      row(`v${String(i)}@example.org`, "HardBounce"),
    );
    const f = fakes({
      source: many,
      batchSize: 2,
      failOnStream: ["v3@example.org"],
    });

    const counts = await copyPostmarkSuppressions(f.ports, { apply: true });

    expect(f.suppressCalls.map((call) => call.length)).toEqual([2, 2, 1]);
    expect(counts.addedToHoustonStream).toBe(4);
    expect(counts.houstonStreamFailed).toBe(1);
    expect(counts.addedToHoustonList).toBe(5);
  });

  it("returns counts only, never an address", async () => {
    const f = fakes({ source });

    const counts = await copyPostmarkSuppressions(f.ports, { apply: true });

    expect(JSON.stringify(counts)).not.toContain("@");
  });
});
