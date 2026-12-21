import { describe, expect, it } from "vitest";

import {
  asTeamLabel,
  coordinatorLabel,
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

describe("coordinatorLabel", () => {
  it("adds the first name when known", () => {
    expect(coordinatorLabel("Deb")).toBe("Coordinator · Deb");
    expect(coordinatorLabel(null)).toBe("Coordinator");
  });
});

describe("resolveStaffEmailMarkers for coordinators (D-070)", () => {
  it("labels a coordinator's mail to a volunteer as Coordinator", () => {
    expect(
      resolveStaffEmailMarkers({
        fromHeader: "Deb Smith <wa-rural-coordinator@adventurescientists.org>",
        toHeader: "maya@example.org",
        ccHeader: null,
        projectAddresses: PROJECT,
      }),
    ).toEqual({
      senderRole: "coordinator",
      isInternal: false,
      staffActorLabel: "Coordinator · Deb",
    });
  });

  it("drops a role display name instead of using its first word", () => {
    expect(
      resolveStaffEmailMarkers({
        fromHeader:
          "CA Rural Coordinator <ca-rural-coordinator@adventurescientists.org>",
        toHeader: "maya@example.org",
        ccHeader: null,
        projectAddresses: PROJECT,
      }).staffActorLabel,
    ).toBe("Coordinator");
  });

  it("falls back to a person-like contact name, not a role name", () => {
    const base = {
      fromHeader: "or-urban-coordinator@adventurescientists.org",
      toHeader: "maya@example.org",
      ccHeader: null,
      projectAddresses: PROJECT,
    };

    expect(
      resolveStaffEmailMarkers({
        ...base,
        staffDisplayNameByEmail: new Map([
          ["or-urban-coordinator@adventurescientists.org", "Deb Smith"],
        ]),
      }).staffActorLabel,
    ).toBe("Coordinator · Deb");
    expect(
      resolveStaffEmailMarkers({
        ...base,
        staffDisplayNameByEmail: new Map([
          [
            "or-urban-coordinator@adventurescientists.org",
            "OR Urban Coordinator",
          ],
        ]),
      }).staffActorLabel,
    ).toBe("Coordinator");
  });

  it("still labels a staff member who writes to a coordinator as AS team", () => {
    expect(
      resolveStaffEmailMarkers({
        fromHeader: "Lila <lila@adventurescientists.org>",
        toHeader: "wa-rural-coordinator@adventurescientists.org",
        ccHeader: null,
        projectAddresses: PROJECT,
      }),
    ).toEqual({
      senderRole: "staff",
      isInternal: true,
      staffActorLabel: "AS team · Lila",
    });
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
