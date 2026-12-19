import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createStage5RepositoryBundle } from "../src/index.js";
import { createTestStage1Context, type TestStage1Context } from "./helpers.js";

type SendOutcome =
  | "bounced"
  | "delivered"
  | "bounced_after_open"
  | "bounced_after_delivery"
  | "pending";

let runCounter = 0;
let snapshotCounter = 0;

async function seedSend(
  context: TestStage1Context,
  input: {
    readonly email: string;
    readonly sentAt: string;
    readonly outcome: SendOutcome;
    readonly launchType?: "normal_email" | "html_email" | "sms";
  },
): Promise<void> {
  runCounter += 1;
  snapshotCounter += 1;
  const runId = `run-${String(runCounter)}`;
  const snapshotId = `snapshot-${String(snapshotCounter)}`;
  const bounced = input.outcome.startsWith("bounced");
  const status =
    input.outcome === "pending" ? "sent" : bounced ? "bounced" : "delivered";
  const sql = (value: string | null) => (value === null ? "null" : `'${value}'`);

  await context.client.exec(`
    insert into campaign_runs (id, kind, launch_type, state, created_at, updated_at)
    values ('${runId}', 'newsletter', '${input.launchType ?? "normal_email"}', 'complete', '${input.sentAt}', '${input.sentAt}');
    insert into audience_snapshots (
      id, campaign_run_id, frozen_email, unsubscribe_token, delivery_status,
      provider_message_id, sent_at, delivered_at, bounced_at, opened_at
    ) values (
      '${snapshotId}', '${runId}', '${input.email}', 'token-${snapshotId}', '${status}',
      'pm-${snapshotId}', '${input.sentAt}',
      ${sql(input.outcome === "delivered" || input.outcome === "bounced_after_delivery" ? input.sentAt : null)},
      ${sql(bounced ? input.sentAt : null)},
      ${sql(input.outcome === "bounced_after_open" ? input.sentAt : null)}
    );
  `);
}

async function seedHistory(
  context: TestStage1Context,
  email: string,
  outcomes: readonly SendOutcome[],
  startDay = "2026-11-01",
): Promise<void> {
  const start = new Date(`${startDay}T15:00:00.000Z`).getTime();
  for (const [index, outcome] of outcomes.entries()) {
    await seedSend(context, {
      email,
      outcome,
      sentAt: new Date(start + index * 7 * 24 * 60 * 60 * 1000).toISOString(),
    });
  }
}

describe("repeatedBounces.listEmails", () => {
  let context: TestStage1Context;
  const at = new Date("2026-12-19T12:00:00.000Z");

  beforeEach(async () => {
    context = await createTestStage1Context();
  });

  afterEach(async () => {
    await context.dispose();
  });

  async function listEmails(when = at) {
    return [...(await createStage5RepositoryBundle(context.db).repeatedBounces.listEmails(when))].sort();
  }

  it("leaves out an address whose last 3 broadcasts all bounced", async () => {
    await seedHistory(context, "three@example.org", ["delivered", "bounced", "bounced", "bounced"]);
    await seedHistory(context, "two@example.org", ["bounced", "bounced"]);

    await expect(listEmails()).resolves.toEqual(["three@example.org"]);
  });

  it("matches the address case- and space-insensitively", async () => {
    await seedHistory(context, " Mixed@Example.org", ["bounced", "bounced"]);
    await seedHistory(context, "mixed@example.org ", ["bounced"], "2026-11-20");

    await expect(listEmails()).resolves.toEqual(["mixed@example.org"]);
  });

  it("keeps an address with a delivery in between", async () => {
    await seedHistory(context, "between@example.org", ["bounced", "bounced", "delivered", "bounced", "bounced"]);

    await expect(listEmails()).resolves.toEqual([]);
  });

  it("keeps an address that opened or was delivered before a late bounce", async () => {
    await seedHistory(context, "opened@example.org", ["bounced", "bounced_after_open", "bounced"]);
    await seedHistory(context, "late@example.org", ["bounced", "bounced", "bounced_after_delivery"]);

    await expect(listEmails()).resolves.toEqual([]);
  });

  it("keeps an address while its latest send has no outcome yet", async () => {
    await seedHistory(context, "pending@example.org", ["bounced", "bounced", "bounced", "pending"]);

    await expect(listEmails()).resolves.toEqual([]);
  });

  it("includes the address again once the latest bounce is over 90 days old", async () => {
    await seedHistory(context, "old@example.org", ["bounced", "bounced", "bounced"], "2026-08-01");
    // Latest bounce: 2026-08-15. Still out 89 days later, back in after 90.
    await expect(listEmails(new Date("2026-11-12T12:00:00.000Z"))).resolves.toEqual(["old@example.org"]);
    await expect(listEmails(new Date("2026-11-14T12:00:00.000Z"))).resolves.toEqual([]);

    // The next send bounces again: out for another 90 days.
    await seedSend(context, { email: "old@example.org", outcome: "bounced", sentAt: "2026-12-01T15:00:00.000Z" });
    await expect(listEmails()).resolves.toEqual(["old@example.org"]);
  });

  it("ignores sends after the time asked about", async () => {
    await seedHistory(context, "future@example.org", ["bounced", "bounced", "bounced"], "2026-12-10");

    await expect(listEmails(new Date("2026-12-20T12:00:00.000Z"))).resolves.toEqual([]);
  });

  it("only counts email broadcasts", async () => {
    await seedHistory(context, "mixed-channel@example.org", ["bounced", "bounced"]);
    await seedSend(context, {
      email: "mixed-channel@example.org",
      outcome: "bounced",
      sentAt: "2026-11-30T15:00:00.000Z",
      launchType: "sms",
    });

    await expect(listEmails()).resolves.toEqual([]);
  });
});
