import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  findListedSuppressionEmails,
  insertCopiedSuppressionIfAbsent,
} from "../src/suppression-copy-repository.js";
import { createStage5RepositoryBundle, suppressionList } from "../src/index.js";
import { createTestStage1Context, type TestStage1Context } from "./helpers.js";

const AT = new Date("2026-12-11T12:00:00.000Z");
const SUPPRESSED_AT = new Date("2026-06-01T14:00:00.000Z");

describe("suppression copy repository", () => {
  let context: TestStage1Context;

  beforeEach(async () => {
    context = await createTestStage1Context();
  });

  afterEach(async () => {
    await context.dispose();
  });

  it("adds a copied row with its reason and date, once", async () => {
    const input = {
      normalizedEmail: "Volunteer@Example.org",
      reason: "complaint" as const,
      suppressedAt: SUPPRESSED_AT,
      notes: "Copied from Endurance's Postmark server (PRD #784).",
      at: AT,
    };

    expect(await insertCopiedSuppressionIfAbsent(context.db, input)).toBe(true);
    expect(await insertCopiedSuppressionIfAbsent(context.db, input)).toBe(false);

    const rows = await context.db.select().from(suppressionList);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      normalizedEmail: "volunteer@example.org",
      reason: "complaint",
      firstEventAt: SUPPRESSED_AT,
      lastProviderEventId: "endurance-postmark-suppression",
    });
  });

  it("never overwrites a row Houston already has", async () => {
    await createStage5RepositoryBundle(context.db).suppressionList.upsertFromBounce(
      "kept@example.org",
      "hard_bounce",
      "houston-event",
      AT,
    );

    const added = await insertCopiedSuppressionIfAbsent(context.db, {
      normalizedEmail: "kept@example.org",
      reason: "manual",
      suppressedAt: SUPPRESSED_AT,
      notes: "copied",
      at: AT,
    });

    expect(added).toBe(false);
    const [row] = await context.db.select().from(suppressionList);
    expect(row).toMatchObject({
      reason: "hard_bounce",
      lastProviderEventId: "houston-event",
    });
  });

  it("finds which addresses are already listed", async () => {
    await insertCopiedSuppressionIfAbsent(context.db, {
      normalizedEmail: "listed@example.org",
      reason: "hard_bounce",
      suppressedAt: SUPPRESSED_AT,
      notes: "copied",
      at: AT,
    });

    const listed = await findListedSuppressionEmails(context.db, [
      "Listed@Example.org",
      "new@example.org",
    ]);

    expect([...listed]).toEqual(["listed@example.org"]);
  });
});
