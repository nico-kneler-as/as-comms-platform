import { describe, expect, it } from "vitest";

import {
  asTeamLabel,
  firstNameFromDisplayName,
  resolveStaffEmailMarkers,
} from "../../app/inbox/_lib/staff-sender";

const PROJECT = new Set([
  "pnwbio@adventurescientists.org",
  "volunteers@adventurescientists.org",
]);

describe("firstNameFromDisplayName", () => {
  it.each([
    ["Lila Sadler", "Lila"],
    ["Sadler, Lila", "Lila"],
    ["  Lila  ", "Lila"],
    ["lila@adventurescientists.org", null],
    ["", null],
    [null, null],
  ])("%s -> %s", (input, expected) => {
    expect(firstNameFromDisplayName(input)).toBe(expected);
  });
});

describe("asTeamLabel", () => {
  it("adds the first name when known", () => {
    expect(asTeamLabel("Lila")).toBe("AS team · Lila");
    expect(asTeamLabel(null)).toBe("AS team");
  });
});

describe("resolveStaffEmailMarkers", () => {
  it("labels staff mail to a volunteer as AS team, not internal", () => {
    expect(
      resolveStaffEmailMarkers({
        fromHeader: "Lila Sadler <lila@adventurescientists.org>",
        toHeader: "maya@example.org",
        ccHeader: null,
        projectAddresses: PROJECT,
      }),
    ).toEqual({
      senderRole: "staff",
      isInternal: false,
      staffActorLabel: "AS team · Lila",
    });
  });

  it("marks colleague-only mail as internal, project aliases included", () => {
    expect(
      resolveStaffEmailMarkers({
        fromHeader: "Lila <lila@adventurescientists.org>",
        toHeader: "chrissy@adventurescientists.org",
        ccHeader: "PNW Bio <pnwbio@adventurescientists.org>",
        projectAddresses: PROJECT,
      }).isInternal,
    ).toBe(true);
  });

  it("falls back to the staff contact's name when From has no display name", () => {
    expect(
      resolveStaffEmailMarkers({
        fromHeader: "lila@adventurescientists.org",
        toHeader: "maya@example.org",
        ccHeader: null,
        projectAddresses: PROJECT,
        staffDisplayNameByEmail: new Map([
          ["lila@adventurescientists.org", "Lila Sadler"],
        ]),
      }).staffActorLabel,
    ).toBe("AS team · Lila");
  });

  it("treats a project alias or the captured mailbox as the project, not staff", () => {
    for (const from of [
      "PNW Bio <pnwbio@adventurescientists.org>",
      "volunteers@adventurescientists.org",
    ]) {
      expect(
        resolveStaffEmailMarkers({
          fromHeader: from,
          toHeader: "maya@example.org",
          ccHeader: null,
          projectAddresses: PROJECT,
        }),
      ).toEqual({
        senderRole: "project",
        isInternal: false,
        staffActorLabel: null,
      });
    }
  });

  it("treats a staff member's personal Gmail as external", () => {
    expect(
      resolveStaffEmailMarkers({
        fromHeader: "Lila Sadler <lila.sadler@gmail.com>",
        toHeader: "pnwbio@adventurescientists.org",
        ccHeader: null,
        projectAddresses: PROJECT,
      }).senderRole,
    ).toBe("external");
  });

  it("uses parsed From addresses when the header is missing", () => {
    expect(
      resolveStaffEmailMarkers({
        fromHeader: null,
        fromEmails: ["Lila@AdventureScientists.org"],
        toHeader: null,
        ccHeader: null,
        recipientEmails: ["maya@example.org"],
        projectAddresses: PROJECT,
      }),
    ).toEqual({
      senderRole: "staff",
      isInternal: false,
      staffActorLabel: "AS team",
    });
  });
});
