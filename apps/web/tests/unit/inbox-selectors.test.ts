import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ContactMembershipRecord } from "@as-comms/contracts";

vi.mock("next/cache", () => ({
  unstable_cache: (loader: () => unknown) => loader,
  revalidateTag: vi.fn(),
}));

// Stub the session module so importing selectors.ts does not pull in
// next-auth (and therefore `next/server`, which Node ESM cannot resolve
// from inside next-auth's package layout in the test environment).
vi.mock("@/src/server/auth/session", () => ({
  getCurrentUser: vi.fn().mockResolvedValue(null),
}));

Object.assign(globalThis, { React });

vi.mock("@/components/ui/button", () => ({
  Button: ({ children }: { readonly children?: ReactNode }) =>
    createElement("button", null, children),
}));

vi.mock("@/components/ui/section-label", () => ({
  SectionLabel: ({ children }: { readonly children?: ReactNode }) =>
    createElement("span", null, children),
}));

vi.mock("@/components/ui/status-badge", () => ({
  StatusBadge: ({ label }: { readonly label: string }) =>
    createElement("span", null, label),
}));

vi.mock("@/app/_lib/design-tokens", () => ({
  LAYOUT: {
    railWidth: "w-80",
    headerHeight: "h-14",
  },
  PROJECT_STATUS_BADGE: {
    lead: "",
    applied: "",
    "in-training": "",
    "trip-planning": "",
    "in-field": "",
    successful: "",
  },
  TEXT: {
    headingSm: "text-sm",
    label: "text-xs",
  },
  TONE: {
    slate: {
      subtle: "bg-slate-50",
    },
  },
  SPACING: {
    section: "p-4",
  },
}));

import {
  compareInboxOutboundRecency,
  compareInboxRecency,
  formatBubbleTimestamp,
  getInboxDetail,
  getInboxDetailSummary,
  getInboxDetailTimeline,
  getInboxList,
  getInboxTimelinePage,
  getInboxWelcomeWorkload,
  groupInboxTimelineSystemMessages,
  mapUnresolvedReasonLabel,
  resolvePrimaryProjectForContact,
  sortMembershipsByCreatedAt,
  stripSignature,
} from "../../app/inbox/_lib/selectors";
import { stripDriveAttachmentBareFilenames } from "../../app/inbox/_lib/message-formatting";
import { InboxContactRail } from "../../app/inbox/_components/inbox-contact-rail";
import type {
  InboxListItemViewModel,
  InboxTimelineEntryViewModel,
} from "../../app/inbox/_lib/view-models";
import {
  createInboxTestRuntime,
  seedInboxAutoEmailEvent,
  seedInboxAutomatedEmailLedgerEvent,
  seedInboxAutoSmsEvent,
  seedInboxCampaignEmailEvent,
  seedInboxCampaignSmsEvent,
  seedInboxContact,
  seedInboxEmailEvent,
  seedInboxInternalNoteEvent,
  seedInboxLifecycleEvent,
  seedInboxMessageAttachment,
  seedInboxProjection,
  seedInboxLegacySalesforceOutboundEmailEvent,
  seedInboxSalesforceOutboundEmailEvent,
  seedInboxSmsEvent,
  type InboxTestRuntime,
} from "./inbox-stage1-helpers";
import {
  inboxRecencyExpectedOrder,
  inboxRecencyFixture,
  inboxSentExpectedOrder,
} from "./fixtures/inbox-recency-fixture.js";

function buildItem(
  overrides: Partial<InboxListItemViewModel>,
): InboxListItemViewModel {
  return {
    contactId: overrides.contactId ?? "contact_1",
    displayName: overrides.displayName ?? "Contact One",
    primaryEmail: overrides.primaryEmail ?? "contact.one@example.org",
    initials: overrides.initials ?? "CO",
    avatarTone: overrides.avatarTone ?? "indigo",
    latestSubject: overrides.latestSubject ?? "Subject",
    snippet: overrides.snippet ?? "Snippet",
    latestChannel: overrides.latestChannel ?? "email",
    projectLabel: overrides.projectLabel ?? null,
    projectSubLabel: overrides.projectSubLabel ?? null,
    additionalActiveProjectsCount: overrides.additionalActiveProjectsCount ?? 0,
    volunteerStage: overrides.volunteerStage ?? "active",
    bucket: overrides.bucket ?? "opened",
    needsFollowUp: overrides.needsFollowUp ?? false,
    hasUnresolved: overrides.hasUnresolved ?? false,
    isArchived: overrides.isArchived ?? false,
    isUnread: overrides.isUnread ?? false,
    unreadCount: overrides.unreadCount ?? 0,
    isUnanswered: overrides.isUnanswered ?? false,
    lastInboundAt: overrides.lastInboundAt ?? null,
    lastNonAliasMessageAt:
      overrides.lastNonAliasMessageAt ?? overrides.lastInboundAt ?? null,
    lastOutboundAt: overrides.lastOutboundAt ?? null,
    lastActivityAt: overrides.lastActivityAt ?? "2026-04-14T14:00:00.000Z",
    lastEventType: overrides.lastEventType ?? "communication.email.outbound",
    lastActivityLabel: overrides.lastActivityLabel ?? "today",
  };
}

function buildTimelineEntry(
  overrides: Partial<InboxTimelineEntryViewModel>,
): InboxTimelineEntryViewModel {
  return {
    id: "timeline:entry",
    kind: "inbound-email",
    occurredAt: "2026-04-16T12:00:00.000Z",
    occurredAtLabel: "2h ago",
    actorLabel: "Sarah Martinez",
    subject: "Question",
    body: "Can you send the field packet?",
    channel: "email",
    isUnread: false,
    isPreview: true,
    fromHeader: null,
    toHeader: null,
    ccHeader: null,
    mailbox: null,
    threadId: null,
    rfc822MessageId: null,
    inReplyToRfc822: null,
    sendStatus: null,
    failedReason: null,
    failedDetail: null,
    attachmentCount: 0,
    attachments: [],
    campaignActivity: [],
    ...overrides,
  };
}

describe("formatBubbleTimestamp", () => {
  const timeZone = "UTC";

  it("renders time only for messages from today", () => {
    expect(
      formatBubbleTimestamp(
        "2026-05-01T21:42:00.000Z",
        "2026-05-01T22:15:00.000Z",
        timeZone,
      ),
    ).toBe("9:42 PM");
  });

  it("renders month and day for yesterday", () => {
    expect(
      formatBubbleTimestamp(
        "2026-05-01T18:00:00.000Z",
        "2026-05-02T12:00:00.000Z",
        timeZone,
      ),
    ).toBe("May 1");
  });

  it("renders month and day for five days ago in the current year", () => {
    expect(
      formatBubbleTimestamp(
        "2026-04-26T12:00:00.000Z",
        "2026-05-01T12:00:00.000Z",
        timeZone,
      ),
    ).toBe("Apr 26");
  });

  it("renders month and day for older messages in the current year", () => {
    expect(
      formatBubbleTimestamp(
        "2026-03-01T12:00:00.000Z",
        "2026-05-01T12:00:00.000Z",
        timeZone,
      ),
    ).toBe("Mar 1");
  });

  it("renders month, day, and year for prior-year messages", () => {
    expect(
      formatBubbleTimestamp(
        "2025-11-10T12:00:00.000Z",
        "2026-01-15T12:00:00.000Z",
        timeZone,
      ),
    ).toBe("Nov 10, 2025");
  });
});

describe("mapUnresolvedReasonLabel", () => {
  it("maps known identity reasons and falls back for unknown values", () => {
    expect(mapUnresolvedReasonLabel("identity_anchor_mismatch")).toBe(
      "Possible duplicate contact",
    );
    expect(mapUnresolvedReasonLabel("identity_multi_candidate")).toBe(
      "Multiple matching contacts",
    );
    expect(mapUnresolvedReasonLabel("identity_missing_anchor")).toBe(
      "No Salesforce match",
    );
    expect(mapUnresolvedReasonLabel("identity_conflict")).toBe("Needs review");
    expect(mapUnresolvedReasonLabel("routing_context_conflict")).toBe(
      "Needs review",
    );
    expect(mapUnresolvedReasonLabel("future_reason_code")).toBe("Needs review");
  });
});

function buildMembership(
  overrides: Partial<ContactMembershipRecord> & {
    readonly id: string;
    readonly projectId: string | null;
    readonly createdAt: string;
  },
): ContactMembershipRecord {
  return {
    id: overrides.id,
    contactId: overrides.contactId ?? "contact:test",
    projectId: overrides.projectId,
    expeditionId: overrides.expeditionId ?? null,
    role: overrides.role ?? "volunteer",
    status: overrides.status ?? "active",
    source: overrides.source ?? "salesforce",
    createdAt: overrides.createdAt,
  };
}

async function seedOperatorUser(runtime: InboxTestRuntime): Promise<void> {
  const now = new Date("2026-04-20T10:00:00.000Z");
  await runtime.context.settings.users.upsert({
    id: "user:operator",
    email: "operator@test.local",
    name: "Operator",
    emailVerified: now,
    image: null,
    role: "operator",
    deactivatedAt: null,
    createdAt: now,
    updatedAt: now,
  });
}

async function seedInboxFixture(runtime: InboxTestRuntime): Promise<void> {
  await seedInboxContact(runtime.context, {
    contactId: "contact:lisa-zhang",
    salesforceContactId: "003-lisa",
    displayName: "Lisa Zhang",
    primaryEmail: "lisa@example.org",
    primaryPhone: null,
    projectId: "project:killer-whales",
    projectName: "Searching for Killer Whales",
    membershipId: "membership:lisa",
    membershipStatus: "successful",
  });
  const lisaLatest = await seedInboxEmailEvent(runtime.context, {
    id: "lisa-outbound-1",
    contactId: "contact:lisa-zhang",
    occurredAt: "2026-04-14T15:00:00.000Z",
    direction: "outbound",
    subject: "Safety protocols",
    snippet: "Sending the final safety protocol packet for review.",
  });
  await seedInboxProjection(runtime.context, {
    contactId: "contact:lisa-zhang",
    bucket: "Opened",
    needsFollowUp: false,
    hasUnresolved: false,
    // PR #329: Inbox default scope requires lastInboundAt IS NOT NULL.
    // Synthesize an inbound timestamp older than alex's (2026-04-12T19:00Z)
    // so the [sarah, alex, lisa] ordering is preserved under inbound-first
    // sort. Outbound stays the latest activity.
    lastInboundAt: "2026-04-10T00:00:00.000Z",
    lastOutboundAt: "2026-04-14T15:00:00.000Z",
    lastActivityAt: "2026-04-14T15:00:00.000Z",
    snippet: "Sending the final safety protocol packet for review.",
    lastCanonicalEventId: lisaLatest.canonicalEventId,
    lastEventType: "communication.email.outbound",
  });

  await seedInboxContact(runtime.context, {
    contactId: "contact:sarah-martinez",
    salesforceContactId: "003-sarah",
    displayName: "Sarah Martinez",
    primaryEmail: "sarah@example.org",
    primaryPhone: "+15550000001",
    projectId: "project:amazon-basin",
    projectName: "Amazon Basin Research",
    membershipId: "membership:sarah",
    salesforceMembershipId: "a0B-sarah-membership",
    membershipStatus: "in_training",
  });
  await seedInboxEmailEvent(runtime.context, {
    id: "sarah-outbound-1",
    contactId: "contact:sarah-martinez",
    occurredAt: "2026-04-13T12:00:00.000Z",
    direction: "outbound",
    subject: "Amazon Basin equipment list",
    snippet: "Sharing the equipment list for the next field session.",
  });
  const sarahLatest = await seedInboxEmailEvent(runtime.context, {
    id: "sarah-inbound-1",
    contactId: "contact:sarah-martinez",
    occurredAt: "2026-04-14T13:00:00.000Z",
    direction: "inbound",
    subject: "Re: Amazon Basin equipment list",
    snippet:
      "Following up on the field study logistics for the Amazon basin project.",
  });
  await seedInboxProjection(runtime.context, {
    contactId: "contact:sarah-martinez",
    bucket: "New",
    needsFollowUp: true,
    hasUnresolved: false,
    lastInboundAt: "2026-04-14T13:00:00.000Z",
    lastOutboundAt: "2026-04-13T12:00:00.000Z",
    lastActivityAt: "2026-04-14T13:00:00.000Z",
    snippet:
      "Following up on the field study logistics for the Amazon basin project.",
    lastCanonicalEventId: sarahLatest.canonicalEventId,
    lastEventType: "communication.email.inbound",
  });

  await seedInboxContact(runtime.context, {
    contactId: "contact:alex-thompson",
    salesforceContactId: "003-alex",
    displayName: "Alex Thompson",
    primaryEmail: null,
    primaryPhone: "+15550000002",
    projectId: "project:whitebark-pine",
    projectName: "Tracking Whitebark Pine",
    membershipId: "membership:alex",
    membershipStatus: "trip_planning",
  });
  await seedInboxSmsEvent(runtime.context, {
    id: "alex-outbound-1",
    contactId: "contact:alex-thompson",
    occurredAt: "2026-04-12T18:00:00.000Z",
    direction: "outbound",
    summary: "We can shift the mountain research dates if weather stays rough.",
  });
  const alexLatest = await seedInboxSmsEvent(runtime.context, {
    id: "alex-inbound-1",
    contactId: "contact:alex-thompson",
    occurredAt: "2026-04-12T19:00:00.000Z",
    direction: "inbound",
    summary: "Had to postpone due to weather. Proposing new dates.",
  });
  await seedInboxProjection(runtime.context, {
    contactId: "contact:alex-thompson",
    bucket: "Opened",
    needsFollowUp: false,
    hasUnresolved: true,
    lastInboundAt: "2026-04-12T19:00:00.000Z",
    lastOutboundAt: "2026-04-12T18:00:00.000Z",
    lastActivityAt: "2026-04-12T19:00:00.000Z",
    snippet: "Had to postpone due to weather. Proposing new dates.",
    lastCanonicalEventId: alexLatest.canonicalEventId,
    lastEventType: "communication.sms.inbound",
  });
}

async function seedInboxEmailOnlyContact(
  runtime: InboxTestRuntime,
  input: {
    readonly contactId: string;
    readonly displayName: string;
    readonly salesforceContactId: string | null;
    readonly subject: string;
    readonly snippet: string;
    readonly occurredAt: string;
  },
): Promise<void> {
  await seedInboxContact(runtime.context, {
    contactId: input.contactId,
    salesforceContactId: input.salesforceContactId,
    displayName: input.displayName,
    primaryEmail: `${input.contactId}@example.org`,
    primaryPhone: null,
  });

  const latest = await seedInboxEmailEvent(runtime.context, {
    id: `${input.contactId}-email-1`,
    contactId: input.contactId,
    occurredAt: input.occurredAt,
    direction: "inbound",
    subject: input.subject,
    snippet: input.snippet,
  });

  await seedInboxProjection(runtime.context, {
    contactId: input.contactId,
    bucket: "New",
    needsFollowUp: false,
    hasUnresolved: false,
    lastInboundAt: input.occurredAt,
    lastOutboundAt: null,
    lastActivityAt: input.occurredAt,
    snippet: input.snippet,
    lastCanonicalEventId: latest.canonicalEventId,
    lastEventType: "communication.email.inbound",
  });
}

async function seedSharedInboxRecencyFixture(
  runtime: InboxTestRuntime,
): Promise<void> {
  for (const row of inboxRecencyFixture) {
    await seedInboxContact(runtime.context, {
      contactId: row.contactId,
      salesforceContactId: row.contactId.replace("contact:", "003-"),
      displayName: row.displayName,
      primaryEmail: `${row.contactId}@example.org`,
      primaryPhone: null,
    });

    if (row.lastInboundAt !== null) {
      await seedInboxEmailEvent(runtime.context, {
        id: `${row.contactId}-inbound`,
        contactId: row.contactId,
        occurredAt: row.lastInboundAt,
        direction: "inbound",
        subject: `${row.displayName} inbound`,
        snippet: `${row.displayName} inbound message`,
      });
    }

    if (row.lastOutboundAt !== null) {
      await seedInboxEmailEvent(runtime.context, {
        id: `${row.contactId}-outbound`,
        contactId: row.contactId,
        occurredAt: row.lastOutboundAt,
        direction: "outbound",
        subject: `${row.displayName} outbound`,
        snippet: `${row.displayName} outbound message`,
      });
    }

    await seedInboxProjection(runtime.context, {
      contactId: row.contactId,
      bucket: row.lastInboundAt === null ? "Opened" : "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: row.lastInboundAt,
      lastOutboundAt: row.lastOutboundAt,
      lastActivityAt: row.lastActivityAt,
      snippet: `${row.displayName} preview`,
      lastCanonicalEventId:
        row.lastActivityAt === row.lastInboundAt
          ? `event:${row.contactId}-inbound`
          : `event:${row.contactId}-outbound`,
      lastEventType:
        row.lastActivityAt === row.lastInboundAt
          ? "communication.email.inbound"
          : "communication.email.outbound",
    });
  }
}

describe("compareInboxRecency", () => {
  it("matches the shared inbound-first ordering fixture", () => {
    const orderedContactIds = inboxRecencyFixture
      .map((row) =>
        buildItem({
          contactId: row.contactId,
          displayName: row.displayName,
          lastInboundAt: row.lastInboundAt,
          lastActivityAt: row.lastActivityAt,
          lastEventType:
            row.lastActivityAt === row.lastInboundAt
              ? "communication.email.inbound"
              : "communication.email.outbound",
        }),
      )
      .sort(compareInboxRecency)
      .map((item) => item.contactId);

    expect(orderedContactIds).toEqual(inboxRecencyExpectedOrder);
  });

  it("orders sent mode by last outbound activity", () => {
    const orderedContactIds = inboxRecencyFixture
      .map((row) =>
        buildItem({
          contactId: row.contactId,
          displayName: row.displayName,
          lastInboundAt: row.lastInboundAt,
          lastOutboundAt: row.lastOutboundAt,
          lastActivityAt: row.lastActivityAt,
          lastEventType:
            row.lastActivityAt === row.lastInboundAt
              ? "communication.email.inbound"
              : "communication.email.outbound",
        }),
      )
      .filter((item) => item.lastOutboundAt !== null)
      .sort(compareInboxOutboundRecency)
      .map((item) => item.contactId);

    expect(orderedContactIds).toEqual(inboxSentExpectedOrder);
  });
});

describe("groupInboxTimelineSystemMessages", () => {
  it("leaves non-system timelines unchanged", () => {
    const inbound = buildTimelineEntry({ id: "timeline:inbound-1" });
    const note = buildTimelineEntry({
      id: "timeline:note-1",
      kind: "internal-note",
      channel: null,
    });

    expect(groupInboxTimelineSystemMessages([inbound, note])).toEqual([
      inbound,
      note,
    ]);
  });

  it("collapses three consecutive automated entries into one group", () => {
    const grouped = groupInboxTimelineSystemMessages([
      buildTimelineEntry({
        id: "timeline:auto-1",
        kind: "outbound-auto-email",
      }),
      buildTimelineEntry({
        id: "timeline:auto-2",
        kind: "outbound-auto-email",
      }),
      buildTimelineEntry({
        id: "timeline:auto-3",
        kind: "outbound-auto-sms",
        channel: "sms",
      }),
    ]);

    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({
      kind: "system-message-group",
      automatedCount: 3,
      campaignCount: 0,
    });
  });

  it("collapses mixed consecutive automated and broadcast entries with separate counts", () => {
    const grouped = groupInboxTimelineSystemMessages([
      buildTimelineEntry({
        id: "timeline:auto-1",
        kind: "outbound-auto-email",
      }),
      buildTimelineEntry({
        id: "timeline:auto-2",
        kind: "outbound-auto-email",
      }),
      buildTimelineEntry({
        id: "timeline:campaign-1",
        kind: "outbound-campaign-email",
      }),
    ]);

    expect(grouped[0]).toMatchObject({
      kind: "system-message-group",
      automatedCount: 2,
      campaignCount: 1,
    });
  });

  it("does not group non-consecutive automated entries across a 1:1 entry", () => {
    const autoOne = buildTimelineEntry({
      id: "timeline:auto-1",
      kind: "outbound-auto-email",
    });
    const inbound = buildTimelineEntry({ id: "timeline:inbound-1" });
    const autoTwo = buildTimelineEntry({
      id: "timeline:auto-2",
      kind: "outbound-auto-email",
    });

    expect(
      groupInboxTimelineSystemMessages([autoOne, inbound, autoTwo]),
    ).toEqual([autoOne, inbound, autoTwo]);
  });

  it("renders a single automated entry inline instead of wrapping it in a group", () => {
    const auto = buildTimelineEntry({
      id: "timeline:auto-1",
      kind: "outbound-auto-email",
    });

    expect(groupInboxTimelineSystemMessages([auto])).toEqual([auto]);
  });

  it("preserves child ordering and content inside grouped entries", () => {
    const autoOne = buildTimelineEntry({
      id: "timeline:auto-1",
      kind: "outbound-auto-email",
      body: "First automation body",
    });
    const campaign = buildTimelineEntry({
      id: "timeline:campaign-1",
      kind: "outbound-campaign-email",
      body: "Broadcast body",
    });
    const autoTwo = buildTimelineEntry({
      id: "timeline:auto-2",
      kind: "outbound-auto-sms",
      channel: "sms",
      body: "Second automation body",
    });

    const grouped = groupInboxTimelineSystemMessages([
      autoOne,
      campaign,
      autoTwo,
    ]);

    expect(grouped[0]?.kind).toBe("system-message-group");

    if (grouped[0]?.kind !== "system-message-group") {
      throw new Error("Expected a grouped system message");
    }

    expect(grouped[0].entries.map((entry) => entry.id)).toEqual([
      "timeline:auto-1",
      "timeline:campaign-1",
      "timeline:auto-2",
    ]);
    expect(grouped[0].entries.map((entry) => entry.body)).toEqual([
      "First automation body",
      "Broadcast body",
      "Second automation body",
    ]);
  });
});

describe("sortMembershipsByCreatedAt", () => {
  it("sorts memberships by createdAt descending", () => {
    const memberships = [
      buildMembership({
        id: "membership:1",
        projectId: "project:illegal-timber",
        createdAt: "2026-04-04T23:52:53.343Z",
      }),
      buildMembership({
        id: "membership:2",
        projectId: "project:passive-acoustic",
        createdAt: "2026-04-04T23:52:53.368Z",
      }),
      buildMembership({
        id: "membership:3",
        projectId: "project:whitebark-pine",
        createdAt: "2026-04-04T23:52:53.349Z",
      }),
    ];

    expect(
      sortMembershipsByCreatedAt(memberships).map(
        (membership) => membership.id,
      ),
    ).toEqual(["membership:2", "membership:3", "membership:1"]);
  });
});

describe("resolvePrimaryProjectForContact", () => {
  // Two active memberships across two projects; identical metadata for
  // both so behavior depends only on the activity index / fallback.
  const memberships = [
    buildMembership({
      id: "membership:older",
      projectId: "project:illegal-timber",
      createdAt: "2026-04-01T10:00:00.000Z",
      status: "lead",
    }),
    buildMembership({
      id: "membership:newest",
      projectId: "project:passive-acoustic",
      createdAt: "2026-04-03T10:00:00.000Z",
      status: "active",
    }),
  ];
  const projectMetadataById = {
    "project:illegal-timber": {
      projectName: "Illegal Timber",
      isActive: true,
      connectedToProjectId: null,
      hostProjectName: null,
    },
    "project:passive-acoustic": {
      projectName: "Passive Acoustic",
      isActive: true,
      connectedToProjectId: null,
      hostProjectName: null,
    },
  } as const;

  it("picks the active membership with the most recent project activity", () => {
    const primary = resolvePrimaryProjectForContact({
      memberships,
      projectMetadataById,
      lastOccurredAtByProjectId: new Map([
        ["project:illegal-timber", "2026-04-20T10:00:00.000Z"],
        ["project:passive-acoustic", "2026-04-10T10:00:00.000Z"],
      ]),
      conversationProjectFallback: null,
    });

    expect(primary?.projectId).toBe("project:illegal-timber");
    expect(primary?.source).toBe("membership");
  });

  // Regression for the inbox-row-vs-header divergence: a contact whose
  // lastInboundAlias maps to project B must NOT shadow active project A
  // on the inbox row chip — the header always shows A first, and the row
  // must agree.
  it("ignores lastInboundAlias and prefers the only active membership (matches conversation header)", () => {
    const singleActive = [
      buildMembership({
        id: "membership:beech-butternut",
        projectId: "project:beech-butternut",
        createdAt: "2026-04-01T10:00:00.000Z",
        status: "active",
      }),
    ];
    const metadata = {
      "project:beech-butternut": {
        projectName: "Beech & Butternut",
        isActive: true,
        connectedToProjectId: null,
        hostProjectName: null,
      },
    } as const;
    const primary = resolvePrimaryProjectForContact({
      memberships: singleActive,
      projectMetadataById: metadata,
      // The activity index is empty: there are no SF lifecycle events for
      // this contact yet (the inbound message that defined
      // lastInboundAlias is a Gmail event, not SF lifecycle). The helper
      // must still pick the single active membership rather than falling
      // through to the alias-derived projectId.
      lastOccurredAtByProjectId: new Map(),
      conversationProjectFallback: null,
    });

    expect(primary?.projectId).toBe("project:beech-butternut");
    expect(primary?.projectName).toBe("Beech & Butternut");
    expect(primary?.source).toBe("membership");
  });

  it("falls back to createdAt order when no activity index is provided", () => {
    const primary = resolvePrimaryProjectForContact({
      memberships,
      projectMetadataById,
      lastOccurredAtByProjectId: new Map(),
      conversationProjectFallback: null,
    });

    expect(primary?.projectId).toBe("project:passive-acoustic");
  });

  it("skips memberships whose project is inactive", () => {
    const inactiveMetadata = {
      "project:illegal-timber": {
        projectName: "Illegal Timber",
        isActive: false,
        connectedToProjectId: null,
        hostProjectName: null,
      },
      "project:passive-acoustic": {
        projectName: "Passive Acoustic",
        isActive: true,
        connectedToProjectId: null,
        hostProjectName: null,
      },
    } as const;
    const primary = resolvePrimaryProjectForContact({
      memberships,
      projectMetadataById: inactiveMetadata,
      lastOccurredAtByProjectId: new Map([
        ["project:illegal-timber", "2026-04-30T10:00:00.000Z"],
      ]),
      conversationProjectFallback: null,
    });

    expect(primary?.projectId).toBe("project:passive-acoustic");
  });

  // Mirrors the conversation header's `conversationProject` fallback
  // (latest SF lifecycle event with a known projectId). Without this
  // path, contacts who have only past memberships would render an empty
  // chip on the row even though the header surfaces the project.
  it("falls back to conversationProject when no active membership exists", () => {
    const primary = resolvePrimaryProjectForContact({
      memberships: [],
      projectMetadataById,
      lastOccurredAtByProjectId: new Map(),
      conversationProjectFallback: {
        projectId: "project:illegal-timber",
        projectName: "Illegal Timber",
      },
    });

    expect(primary?.projectId).toBe("project:illegal-timber");
    expect(primary?.source).toBe("conversation");
  });

  it("returns null when there are no memberships and no conversation fallback", () => {
    expect(
      resolvePrimaryProjectForContact({
        memberships: [],
        projectMetadataById,
        lastOccurredAtByProjectId: new Map(),
        conversationProjectFallback: null,
      }),
    ).toBeNull();
  });

  it("returns null when memberships have null projectId and no fallback", () => {
    const primary = resolvePrimaryProjectForContact({
      memberships: [
        buildMembership({
          id: "membership:no-project",
          projectId: null,
          createdAt: "2026-04-01T10:00:00.000Z",
          status: "active",
        }),
      ],
      projectMetadataById,
      lastOccurredAtByProjectId: new Map(),
      conversationProjectFallback: null,
    });

    expect(primary).toBeNull();
  });

  // Connected-projects host/sub label: a Beech-only volunteer whose only
  // active membership is on the connected sub `project:beech` should
  // surface "Beech & Butternut" (host) as the chip's primary text and
  // "Saving American Beech" as the secondary `subProjectName`.
  it("returns the host name as projectName and the sub name as subProjectName when the membership is on a connected sub", () => {
    const primary = resolvePrimaryProjectForContact({
      memberships: [
        buildMembership({
          id: "membership:beech",
          projectId: "project:beech",
          createdAt: "2026-04-01T10:00:00.000Z",
          status: "active",
        }),
      ],
      projectMetadataById: {
        "project:beech": {
          projectName: "Saving American Beech",
          isActive: true,
          connectedToProjectId: "host:forests",
          hostProjectName: "Beech & Butternut",
        },
      },
      lastOccurredAtByProjectId: new Map(),
      conversationProjectFallback: null,
    });

    expect(primary).toEqual({
      projectId: "project:beech",
      projectName: "Beech & Butternut",
      subProjectName: "Saving American Beech",
      isConnectedSub: true,
      source: "membership",
    });
  });

  // Same logic should apply to the conversation-fallback path so the
  // header chip stays consistent when a contact has no active memberships
  // but the conversation resolved to a connected sub via SF event context.
  it("applies the host/sub label to the conversation fallback path", () => {
    const primary = resolvePrimaryProjectForContact({
      memberships: [],
      projectMetadataById: {
        "project:beech": {
          projectName: "Saving American Beech",
          isActive: true,
          connectedToProjectId: "host:forests",
          hostProjectName: "Beech & Butternut",
        },
      },
      lastOccurredAtByProjectId: new Map(),
      conversationProjectFallback: {
        projectId: "project:beech",
        projectName: "Saving American Beech",
      },
    });

    expect(primary).toEqual({
      projectId: "project:beech",
      projectName: "Beech & Butternut",
      subProjectName: "Saving American Beech",
      isConnectedSub: true,
      source: "conversation",
    });
  });

  // Defensive: when the metadata index says "connected" but the host name
  // failed to resolve (e.g., the host row was missing from the IN(...)
  // batch query), fall back to the sub's own name as a single-line label
  // rather than rendering an empty chip.
  it("falls back to the sub name when the host name is missing from the metadata", () => {
    const primary = resolvePrimaryProjectForContact({
      memberships: [
        buildMembership({
          id: "membership:beech",
          projectId: "project:beech",
          createdAt: "2026-04-01T10:00:00.000Z",
          status: "active",
        }),
      ],
      projectMetadataById: {
        "project:beech": {
          projectName: "Saving American Beech",
          isActive: true,
          connectedToProjectId: "host:forests",
          // hostProjectName intentionally null — host row missing.
          hostProjectName: null,
        },
      },
      lastOccurredAtByProjectId: new Map(),
      conversationProjectFallback: null,
    });

    expect(primary).toEqual({
      projectId: "project:beech",
      projectName: "Saving American Beech",
      subProjectName: null,
      isConnectedSub: false,
      source: "membership",
    });
  });
});

describe("real inbox selectors", () => {
  let runtime: InboxTestRuntime | null = null;

  beforeEach(async () => {
    runtime = await createInboxTestRuntime();
    await seedInboxFixture(runtime);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await runtime?.dispose();
    runtime = null;
  });

  type TimelineOrderingIncidentEntryKey =
    | "receivedTraining"
    | "inbound1559"
    | "outbound1632"
    | "inbound1645"
    | "signedUp"
    | "automated1655";

  async function seedTimelineOrderingContact(input: {
    readonly contactId: string;
    readonly insertionOrder: readonly TimelineOrderingIncidentEntryKey[];
  }): Promise<void> {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const testRuntime = runtime;

    await seedInboxContact(testRuntime.context, {
      contactId: input.contactId,
      salesforceContactId: null,
      displayName: `Timeline ${input.contactId}`,
      primaryEmail: `${input.contactId}@example.org`,
      primaryPhone: null,
    });
    const seedByKey: Record<
      TimelineOrderingIncidentEntryKey,
      () => Promise<void>
    > = {
      receivedTraining: async () => {
        await seedInboxLifecycleEvent(testRuntime.context, {
          id: `${input.contactId}-received-training`,
          contactId: input.contactId,
          occurredAt: "2026-07-22T12:00:00.000Z",
          eventType: "lifecycle.received_training",
          summary: "Received training",
        });
      },
      inbound1559: async () => {
        await seedInboxEmailEvent(testRuntime.context, {
          id: `${input.contactId}-inbound-1559`,
          contactId: input.contactId,
          occurredAt: "2026-07-22T15:59:00.000Z",
          direction: "inbound",
          subject: "Question before training",
          snippet: "I have a question before training.",
        });
      },
      outbound1632: async () => {
        await seedInboxEmailEvent(testRuntime.context, {
          id: `${input.contactId}-outbound-1632`,
          contactId: input.contactId,
          occurredAt: "2026-07-22T16:32:00.000Z",
          direction: "outbound",
          subject: "Re: Question before training",
          snippet: "Here are the details.",
        });
      },
      inbound1645: async () => {
        await seedInboxEmailEvent(testRuntime.context, {
          id: `${input.contactId}-inbound-1645`,
          contactId: input.contactId,
          occurredAt: "2026-07-22T16:45:00.000Z",
          direction: "inbound",
          subject: "Thanks",
          snippet: "Thanks for the quick reply.",
        });
      },
      signedUp: async () => {
        await seedInboxLifecycleEvent(testRuntime.context, {
          id: `${input.contactId}-signed-up`,
          contactId: input.contactId,
          occurredAt: "2026-07-22T16:46:23.000Z",
          eventType: "lifecycle.signed_up",
          summary: "Signed up",
        });
      },
      automated1655: async () => {
        await seedInboxAutoEmailEvent(testRuntime.context, {
          id: `${input.contactId}-automated-1655`,
          contactId: input.contactId,
          occurredAt: "2026-07-22T16:55:00.000Z",
          subject: "Automated follow-up",
          snippet: "Automated follow-up",
        });
      },
    };

    for (const key of input.insertionOrder) {
      await seedByKey[key]();
    }

    await seedInboxProjection(testRuntime.context, {
      contactId: input.contactId,
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-07-22T16:45:00.000Z",
      lastOutboundAt: "2026-07-22T16:55:00.000Z",
      lastActivityAt: "2026-07-22T16:55:00.000Z",
      snippet: "Automated follow-up",
      lastCanonicalEventId: `event:${input.contactId}-automated-1655`,
      lastEventType: "communication.email.outbound",
    });
  }

  it("reads one row per contact from real projections with inbound-first sorting and activity fallback", async () => {
    const list = await getInboxList();

    expect(list.items.map((item) => item.contactId)).toEqual([
      "contact:sarah-martinez",
      "contact:alex-thompson",
      "contact:lisa-zhang",
    ]);
    expect(list.items[0]).toMatchObject({
      contactId: "contact:sarah-martinez",
      latestSubject: "Re: Amazon Basin equipment list",
      needsFollowUp: true,
      bucket: "new",
    });
    expect(list.items[2]).toMatchObject({
      contactId: "contact:lisa-zhang",
      latestSubject: "Safety protocols",
      bucket: "opened",
    });
  });

  it("uses project aliases in inbox project filter options", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:killer-whales",
      projectName: "Searching For Killer Whales 2025/2026",
      projectAlias: "Killer Whales",
      source: "salesforce",
      isActive: true,
    });

    const list = await getInboxList();
    const project = list.activeProjects.find(
      (option) => option.id === "project:killer-whales",
    );

    expect(project).toMatchObject({
      id: "project:killer-whales",
      name: "Killer Whales",
      alias: "Killer Whales",
    });
  });

  it("excludes connected sub-projects from the inbox project filter options", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:butternut",
      projectName: "Restoring Butternut Tree Health",
      projectAlias: "forests",
      source: "salesforce",
      isActive: true,
    });
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:beech",
      projectName: "Saving American Beech",
      projectAlias: null,
      connectedToProjectId: "project:butternut",
      source: "salesforce",
      isActive: true,
    });

    const list = await getInboxList();
    const ids = list.activeProjects.map((option) => option.id);

    expect(ids).toContain("project:butternut");
    expect(ids).not.toContain("project:beech");
  });

  it("keeps one-to-one SMS visible in the timeline regardless of SMS compose availability", async () => {
    const originalSmsEnabled = process.env.SMS_ENABLED;
    process.env.SMS_ENABLED = "false";

    try {
      const detail = await getInboxDetail("contact:alex-thompson");

      expect(detail?.timeline).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "outbound-sms",
            actorLabel: "Adventure Scientists",
            body: "We can shift the mountain research dates if weather stays rough.",
            channel: "sms",
          }),
          expect.objectContaining({
            kind: "inbound-sms",
            actorLabel: "Alex Thompson",
            body: "Had to postpone due to weather. Proposing new dates.",
            channel: "sms",
          }),
        ]),
      );
    } finally {
      if (originalSmsEnabled === undefined) {
        delete process.env.SMS_ENABLED;
      } else {
        process.env.SMS_ENABLED = originalSmsEnabled;
      }
    }
  });

  it("renders historical SimpleTexting SMS from canonical timeline details even without sms_messages rows", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const originalSmsEnabled = process.env.SMS_ENABLED;
    process.env.SMS_ENABLED = "false";

    try {
      await seedInboxContact(runtime.context, {
        contactId: "contact:keyla-chavarria",
        salesforceContactId: "003-keyla",
        displayName: "Keyla Chavarria",
        primaryEmail: null,
        primaryPhone: "+15550000007",
      });

      const sourceEvidenceId = "source:keyla-simpletexting-1";
      const canonicalEventId = "event:keyla-simpletexting-1";
      const occurredAt = "2026-04-06T16:33:00.000Z";
      const body =
        "Hi Keyla. We had an issue with this number and only now recovered it.";

      await runtime.context.repositories.sourceEvidence.append({
        id: sourceEvidenceId,
        provider: "simpletexting",
        providerRecordType: "message",
        providerRecordId: "export:keyla-simpletexting-1",
        receivedAt: occurredAt,
        occurredAt,
        payloadRef: "payloads/simpletexting/keyla-simpletexting-1.json",
        idempotencyKey: "simpletexting:keyla-simpletexting-1",
        checksum: "checksum:keyla-simpletexting-1",
      });
      await runtime.context.repositories.canonicalEvents.upsert({
        id: canonicalEventId,
        contactId: "contact:keyla-chavarria",
        eventType: "communication.sms.outbound",
        channel: "sms",
        occurredAt,
        sourceEvidenceId,
        idempotencyKey: "canonical:keyla-simpletexting-1",
        contentFingerprint: null,
        provenance: {
          primaryProvider: "simpletexting",
          primarySourceEvidenceId: sourceEvidenceId,
          supportingSourceEvidenceIds: [],
          winnerReason: "single_source",
          sourceRecordType: "message",
          sourceRecordId: "export:keyla-simpletexting-1",
          messageKind: "one_to_one",
          campaignRef: null,
          threadRef: {
            crossProviderCollapseKey: "sms-thread:keyla",
            providerThreadId: "st-thread:keyla",
          },
          direction: "outbound",
          notes: null,
        },
        reviewState: "clear",
      });
      await runtime.context.repositories.simpleTextingMessageDetails.upsert({
        sourceEvidenceId,
        providerRecordId: "export:keyla-simpletexting-1",
        direction: "outbound",
        messageKind: "one_to_one",
        messageTextPreview: body,
        normalizedPhone: "+15550000007",
        campaignId: null,
        campaignName: null,
        providerThreadId: "st-thread:keyla",
        threadKey: "sms-thread:keyla",
      });
      await runtime.context.repositories.timelineProjection.upsert({
        id: "timeline:keyla-simpletexting-1",
        contactId: "contact:keyla-chavarria",
        canonicalEventId,
        occurredAt,
        sortKey: `${occurredAt}::${canonicalEventId}`,
        eventType: "communication.sms.outbound",
        summary: body,
        channel: "sms",
        primaryProvider: "simpletexting",
        reviewState: "clear",
      });
      await seedInboxProjection(runtime.context, {
        contactId: "contact:keyla-chavarria",
        bucket: "Opened",
        needsFollowUp: false,
        hasUnresolved: false,
        lastInboundAt: null,
        lastOutboundAt: occurredAt,
        lastActivityAt: occurredAt,
        snippet: body,
        lastCanonicalEventId: canonicalEventId,
        lastEventType: "communication.sms.outbound",
      });

      const detail = await getInboxDetailTimeline("contact:keyla-chavarria");

      expect(detail?.timeline).toEqual([
        expect.objectContaining({
          kind: "outbound-sms",
          actorLabel: "Adventure Scientists",
          body,
          channel: "sms",
        }),
      ]);
    } finally {
      if (originalSmsEnabled === undefined) {
        delete process.env.SMS_ENABLED;
      } else {
        process.env.SMS_ENABLED = originalSmsEnabled;
      }
    }
  });

  it("renders future Twilio SMS from sms_messages rows even when SMS compose is disabled", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const originalSmsEnabled = process.env.SMS_ENABLED;
    process.env.SMS_ENABLED = "false";

    try {
      await seedInboxContact(runtime.context, {
        contactId: "contact:twilio-sms-thread",
        salesforceContactId: null,
        displayName: "Twilio Volunteer",
        primaryEmail: null,
        primaryPhone: "+15550000008",
      });
      await runtime.context.client.exec(`
        insert into sms_senders (
          id,
          phone_e164,
          display_name,
          monthly_cap,
          is_active,
          created_at,
          updated_at
        ) values (
          'sender:twilio-ui',
          '+15550000001',
          'Adventure Scientists SMS',
          null,
          true,
          '2026-05-03T12:00:00.000Z',
          '2026-05-03T12:00:00.000Z'
        );
      `);
      await runtime.context.repositories.sourceEvidence.append({
        id: "source:twilio-inbound-visible",
        provider: "twilio",
        providerRecordType: "message",
        providerRecordId: "SMinboundvisible",
        receivedAt: "2026-05-03T12:01:00.000Z",
        occurredAt: "2026-05-03T12:01:00.000Z",
        payloadRef: "twilio:webhooks/inbound:SMinboundvisible",
        idempotencyKey: "twilio:message:SMinboundvisible",
        checksum: "checksum:twilio-inbound-visible",
      });
      await runtime.context.repositories.canonicalEvents.upsert({
        id: "event:twilio-inbound-visible",
        contactId: "contact:twilio-sms-thread",
        eventType: "communication.sms.inbound",
        channel: "sms",
        occurredAt: "2026-05-03T12:01:00.000Z",
        sourceEvidenceId: "source:twilio-inbound-visible",
        idempotencyKey:
          "twilio:message:SMinboundvisible:communication.sms.inbound",
        contentFingerprint: null,
        provenance: {
          primaryProvider: "twilio",
          primarySourceEvidenceId: "source:twilio-inbound-visible",
          supportingSourceEvidenceIds: [],
          winnerReason: "single_source",
          sourceRecordType: "message",
          sourceRecordId: "SMinboundvisible",
          messageKind: "one_to_one",
          campaignRef: null,
          threadRef: {
            crossProviderCollapseKey: "+15550000008",
            providerThreadId: "+15550000008",
          },
          direction: "inbound",
          notes: null,
        },
        reviewState: "clear",
      });
      await runtime.context.repositories.sourceEvidence.append({
        id: "source:twilio-outbound-visible",
        provider: "twilio",
        providerRecordType: "message",
        providerRecordId: "SMoutboundvisible",
        receivedAt: "2026-05-03T12:03:00.000Z",
        occurredAt: "2026-05-03T12:03:00.000Z",
        payloadRef: "twilio:messages:SMoutboundvisible",
        idempotencyKey: "twilio:message:SMoutboundvisible",
        checksum: "checksum:twilio-outbound-visible",
      });
      await runtime.context.repositories.canonicalEvents.upsert({
        id: "event:twilio-outbound-visible",
        contactId: "contact:twilio-sms-thread",
        eventType: "communication.sms.outbound",
        channel: "sms",
        occurredAt: "2026-05-03T12:03:00.000Z",
        sourceEvidenceId: "source:twilio-outbound-visible",
        idempotencyKey:
          "twilio:message:SMoutboundvisible:communication.sms.outbound",
        contentFingerprint: null,
        provenance: {
          primaryProvider: "twilio",
          primarySourceEvidenceId: "source:twilio-outbound-visible",
          supportingSourceEvidenceIds: [],
          winnerReason: "single_source",
          sourceRecordType: "message",
          sourceRecordId: "SMoutboundvisible",
          messageKind: "one_to_one",
          campaignRef: null,
          threadRef: {
            crossProviderCollapseKey: "+15550000008",
            providerThreadId: "+15550000008",
          },
          direction: "outbound",
          notes: null,
        },
        reviewState: "clear",
      });
      await runtime.context.repositories.smsMessages.insert({
        id: "sms-message:twilio-inbound",
        twilioMessageSid: "SMinboundvisible",
        direction: "inbound",
        contactId: "contact:twilio-sms-thread",
        phoneE164: "+15550000008",
        senderId: "sender:twilio-ui",
        broadcastRunId: null,
        body: "Can you text me the pickup instructions?",
        segments: 1,
        encoding: "GSM-7",
        mediaUrls: null,
        sendStatus: "received",
        failedReason: null,
        failedDetail: null,
        sentAt: null,
        receivedAt: new Date("2026-05-03T12:01:00.000Z"),
        actorId: null,
        createdAt: new Date("2026-05-03T12:01:00.000Z"),
        updatedAt: new Date("2026-05-03T12:01:00.000Z"),
      });
      await runtime.context.repositories.smsMessages.insert({
        id: "sms-message:twilio-outbound",
        twilioMessageSid: "SMoutboundvisible",
        direction: "outbound",
        contactId: "contact:twilio-sms-thread",
        phoneE164: "+15550000008",
        senderId: "sender:twilio-ui",
        broadcastRunId: null,
        body: "Absolutely, I will send those pickup details now.",
        segments: 1,
        encoding: "GSM-7",
        mediaUrls: null,
        sendStatus: "delivered",
        failedReason: null,
        failedDetail: null,
        sentAt: new Date("2026-05-03T12:03:00.000Z"),
        receivedAt: null,
        actorId: null,
        createdAt: new Date("2026-05-03T12:03:00.000Z"),
        updatedAt: new Date("2026-05-03T12:03:00.000Z"),
      });
      await seedInboxProjection(runtime.context, {
        contactId: "contact:twilio-sms-thread",
        bucket: "Opened",
        needsFollowUp: false,
        hasUnresolved: false,
        lastInboundAt: "2026-05-03T12:01:00.000Z",
        lastOutboundAt: "2026-05-03T12:03:00.000Z",
        lastActivityAt: "2026-05-03T12:03:00.000Z",
        snippet: "Absolutely, I will send those pickup details now.",
        lastCanonicalEventId: "event:twilio-outbound-visible",
        lastEventType: "communication.sms.outbound",
      });

      const detail = await getInboxDetailTimeline("contact:twilio-sms-thread");

      expect(detail?.timeline).toEqual([
        expect.objectContaining({
          kind: "inbound-sms",
          actorLabel: "Twilio Volunteer",
          body: "Can you text me the pickup instructions?",
          channel: "sms",
        }),
        expect.objectContaining({
          kind: "outbound-sms",
          actorLabel: "Adventure Scientists",
          body: "Absolutely, I will send those pickup details now.",
          channel: "sms",
          sendStatus: "confirmed",
        }),
      ]);
    } finally {
      if (originalSmsEnabled === undefined) {
        delete process.env.SMS_ENABLED;
      } else {
        process.env.SMS_ENABLED = originalSmsEnabled;
      }
    }
  });

  it("shows the Twilio SMS text in the inbox row instead of the placeholder", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:twilio-row-preview",
      salesforceContactId: null,
      displayName: "Row Preview Volunteer",
      primaryEmail: null,
      primaryPhone: "+15550000009",
    });
    await runtime.context.client.exec(`
      insert into sms_senders (
        id, phone_e164, display_name, monthly_cap, is_active, created_at, updated_at
      ) values (
        'sender:twilio-row', '+15550000002', 'Adventure Scientists SMS', null, true,
        '2026-05-03T12:00:00.000Z', '2026-05-03T12:00:00.000Z'
      );
    `);
    await runtime.context.repositories.sourceEvidence.append({
      id: "source:twilio-row-inbound",
      provider: "twilio",
      providerRecordType: "message",
      providerRecordId: "SMrowpreview",
      receivedAt: "2026-12-17T12:01:00.000Z",
      occurredAt: "2026-12-17T12:01:00.000Z",
      payloadRef: "twilio:webhooks/inbound:SMrowpreview",
      idempotencyKey: "twilio:message:SMrowpreview",
      checksum: "checksum:twilio-row-inbound",
    });
    await runtime.context.repositories.canonicalEvents.upsert({
      id: "event:twilio-row-inbound",
      contactId: "contact:twilio-row-preview",
      eventType: "communication.sms.inbound",
      channel: "sms",
      occurredAt: "2026-12-17T12:01:00.000Z",
      sourceEvidenceId: "source:twilio-row-inbound",
      idempotencyKey: "twilio:message:SMrowpreview:communication.sms.inbound",
      contentFingerprint: null,
      provenance: {
        primaryProvider: "twilio",
        primarySourceEvidenceId: "source:twilio-row-inbound",
        supportingSourceEvidenceIds: [],
        winnerReason: "single_source",
        sourceRecordType: "message",
        sourceRecordId: "SMrowpreview",
        messageKind: "one_to_one",
        campaignRef: null,
        threadRef: {
          crossProviderCollapseKey: "+15550000009",
          providerThreadId: "+15550000009",
        },
        direction: "inbound",
        notes: null,
      },
      reviewState: "clear",
    });
    await runtime.context.repositories.smsMessages.insert({
      id: "sms-message:twilio-row",
      twilioMessageSid: "SMrowpreview",
      direction: "inbound",
      contactId: "contact:twilio-row-preview",
      phoneE164: "+15550000009",
      senderId: "sender:twilio-row",
      broadcastRunId: null,
      body: "Thank you",
      segments: 1,
      encoding: "GSM-7",
      mediaUrls: null,
      sendStatus: "received",
      failedReason: null,
      failedDetail: null,
      sentAt: null,
      receivedAt: new Date("2026-12-17T12:01:00.000Z"),
      actorId: null,
      createdAt: new Date("2026-12-17T12:01:00.000Z"),
      updatedAt: new Date("2026-12-17T12:01:00.000Z"),
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:twilio-row-preview",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-12-17T12:01:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-12-17T12:01:00.000Z",
      snippet: "",
      lastCanonicalEventId: "event:twilio-row-inbound",
      lastEventType: "communication.sms.inbound",
    });

    const row = (await getInboxList()).items.find(
      (item) => item.contactId === "contact:twilio-row-preview",
    );

    expect(row?.snippet).toBe("Thank you");
  });

  it("shows the inbox row preview as one line of plain text without HTML or quoted mail", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:html-row-preview",
      salesforceContactId: null,
      displayName: "Html Row Volunteer",
      primaryEmail: "html-row@example.org",
      primaryPhone: null,
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "html-row-inbound",
      contactId: "contact:html-row-preview",
      occurredAt: "2026-12-11T16:23:00.000Z",
      direction: "inbound",
      subject: "Re: You're in, Robin",
      snippet: "Ah, that's excellent.",
      bodyTextPreview: [
        "Ah, that's excellent. Thanks for accepting my application.",
        "",
        "________________________________",
        "From: Whitebark Pine Project",
        "Sent: Friday, December 11, 2026 8:24 AM",
        "To: volunteer@example.com",
        "Subject: You're in, Robin",
        "",
        "Your official Adventure Scientists Volunteer ID is 1234.",
      ].join("\n"),
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:html-row-preview",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-12-11T16:23:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-12-11T16:23:00.000Z",
      snippet:
        '<style>p {font-size: 14px;}</style><p><span style="font-size: 14px;">Ah, that is excellent.</span></p>',
      lastCanonicalEventId: "event:html-row-inbound",
      lastEventType: "communication.email.inbound",
    });

    const row = (await getInboxList()).items.find(
      (item) => item.contactId === "contact:html-row-preview",
    );

    expect(row?.snippet).toBe(
      "Ah, that's excellent. Thanks for accepting my application.",
    );

    const detail = await getInboxDetailTimeline("contact:html-row-preview");
    const entry = detail?.timeline.find(
      (item) => item.id.includes("html-row-inbound"),
    );

    expect(entry?.body).toBe(
      "Ah, that's excellent. Thanks for accepting my application.",
    );
    expect(entry?.fullBody).toContain(
      "Your official Adventure Scientists Volunteer ID is 1234.",
    );
  });

  it("renders a colleague's Gmail send as an AS team message with its body, not a generic event label (D-067)", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:darrel-robertson",
      salesforceContactId: null,
      displayName: "Darrel Robertson",
      primaryEmail: "darrel@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "darrel-scotty-gmail-1",
      contactId: "contact:darrel-robertson",
      occurredAt: "2026-04-16T16:00:00.000Z",
      direction: "outbound",
      subject: "Adventure Scientists follow-up",
      snippet: "Hi Darrel, looping back with the details we discussed.",
      bodyTextPreview: "Hi Darrel, looping back with the details we discussed.",
      fromHeader: "Scotty Stalp <scotty@adventurescientists.org>",
      toHeader: "Darrel Robertson <darrel@example.org>",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:darrel-robertson",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-16T16:00:00.000Z",
      lastActivityAt: "2026-04-16T16:00:00.000Z",
      snippet: "Outbound email sent",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:darrel-robertson");
    const entry = detail?.timeline.at(-1);

    // D-067: a staff address is a colleague writing, never an operator
    // reply, so it reads on the left with an "AS team" label.
    expect(entry).toMatchObject({
      kind: "inbound-email",
      sideOfBubble: "left",
      senderRole: "staff",
      actorLabel: "AS team · Scotty",
      subject: "Adventure Scientists follow-up",
      body: "Hi Darrel, looping back with the details we discussed.",
      fromHeader: "Scotty Stalp <scotty@adventurescientists.org>",
      toHeader: "Darrel Robertson <darrel@example.org>",
    });
  });

  it("prefers a known teammate identity over a project alias in outbound email headers", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:darrel-robertson",
      salesforceContactId: null,
      displayName: "Darrel Robertson",
      primaryEmail: "darrel@example.org",
      primaryPhone: null,
      projectId: "project:pnw-bio",
      projectName: "PNW Biodiversity",
      projectAlias: "PNW Biodiversity",
      membershipId: "membership:darrel:pnw-bio",
      membershipStatus: "active",
      membershipCreatedAt: "2026-04-01T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:scotty-stalp",
      salesforceContactId: null,
      displayName: "Scotty Stalp",
      primaryEmail: "or-rural-coordinator@adventurescientists.org",
      primaryPhone: null,
    });
    await runtime.context.repositories.contactIdentities.upsert({
      id: "identity:scotty-or-rural",
      contactId: "contact:scotty-stalp",
      kind: "email",
      normalizedValue: "or-rural-coordinator@adventurescientists.org",
      isPrimary: true,
      source: "gmail",
      verifiedAt: null,
    });
    await runtime.context.settings.aliases.create({
      id: "alias:or-rural-coordinator",
      alias: "or-rural-coordinator@adventurescientists.org",
      signature: "",
      projectId: "project:pnw-bio",
      createdAt: new Date("2026-05-03T12:00:00.000Z"),
      updatedAt: new Date("2026-05-03T12:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "darrel-scotty-alias-gmail-1",
      contactId: "contact:darrel-robertson",
      occurredAt: "2026-05-03T16:00:00.000Z",
      direction: "outbound",
      subject: "Re: Shipping ARUs",
      snippet: "Hey Darrel, I shipped 8 ARUs via FedEx today.",
      bodyTextPreview: "Hey Darrel, I shipped 8 ARUs via FedEx today.",
      fromHeader:
        "PNW Biodiversity <or-rural-coordinator@adventurescientists.org>",
      toHeader: "Darrel Robertson <darrel@example.org>",
      ccHeader: "Adventure Scientists <pnwbio@adventurescientists.org>",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:darrel-robertson",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-05-03T16:00:00.000Z",
      lastActivityAt: "2026-05-03T16:00:00.000Z",
      snippet: "Hey Darrel, I shipped 8 ARUs via FedEx today.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:darrel-robertson");
    const entry = detail?.timeline.at(-1);

    expect(entry).toMatchObject({
      kind: "outbound-email",
      actorLabel: "Scotty Stalp",
      headerProjectLabel: "PNW Biodiversity",
      body: "Hey Darrel, I shipped 8 ARUs via FedEx today.",
      participantRows: [
        {
          label: "From",
          name: "Scotty Stalp",
          email: "or-rural-coordinator@adventurescientists.org",
        },
        {
          label: "To",
          name: "Darrel Robertson",
          email: "darrel@example.org",
        },
        {
          label: "Cc",
          name: "Adventure Scientists <pnwbio@adventurescientists.org>",
          email: null,
        },
      ],
    });
  });

  it("batches list-side canonical event and audit reads per page load", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const canonicalBatchSpy = vi.spyOn(
      runtime.context.repositories.canonicalEvents,
      "listByContactIds",
    );
    const canonicalSingleSpy = vi.spyOn(
      runtime.context.repositories.canonicalEvents,
      "listByContactId",
    );
    const auditBatchSpy = vi.spyOn(
      runtime.context.repositories.auditEvidence,
      "listByEntities",
    );
    const auditSingleSpy = vi.spyOn(
      runtime.context.repositories.auditEvidence,
      "listByEntity",
    );

    const list = await getInboxList();

    expect(list.items.map((item) => item.contactId)).toEqual([
      "contact:sarah-martinez",
      "contact:alex-thompson",
      "contact:lisa-zhang",
    ]);
    expect(canonicalBatchSpy).toHaveBeenCalledTimes(1);
    expect(new Set(canonicalBatchSpy.mock.calls[0]?.[0] ?? [])).toEqual(
      new Set([
        "contact:sarah-martinez",
        "contact:alex-thompson",
        "contact:lisa-zhang",
      ]),
    );
    expect(canonicalSingleSpy).not.toHaveBeenCalled();
    expect(auditBatchSpy).toHaveBeenCalledTimes(1);
    expect(auditBatchSpy.mock.calls[0]?.[0]).toMatchObject({
      entityType: "contact",
    });
    expect(new Set(auditBatchSpy.mock.calls[0]?.[0].entityIds ?? [])).toEqual(
      new Set([
        "contact:sarah-martinez",
        "contact:alex-thompson",
        "contact:lisa-zhang",
      ]),
    );
    expect(auditSingleSpy).not.toHaveBeenCalled();
  });

  it("uses Inbox as the default scope and excludes outbound-only plus archived contacts", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:outbound-only",
      salesforceContactId: null,
      displayName: "Outbound Only",
      primaryEmail: "outbound-only@example.org",
      primaryPhone: null,
    });
    const outboundOnlyLatest = await seedInboxEmailEvent(runtime.context, {
      id: "outbound-only-email-1",
      contactId: "contact:outbound-only",
      occurredAt: "2026-04-21T10:00:00.000Z",
      direction: "outbound",
      subject: "Outbound-only touchpoint",
      snippet: "This contact has only outbound mail so far.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:outbound-only",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-21T10:00:00.000Z",
      lastActivityAt: "2026-04-21T10:00:00.000Z",
      snippet: "This contact has only outbound mail so far.",
      lastCanonicalEventId: outboundOnlyLatest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    await seedInboxContact(runtime.context, {
      contactId: "contact:archived-inbox",
      salesforceContactId: "003-archived-inbox",
      displayName: "Archived Inbox",
      primaryEmail: "archived-inbox@example.org",
      primaryPhone: null,
    });
    const archivedLatest = await seedInboxEmailEvent(runtime.context, {
      id: "archived-inbox-email-1",
      contactId: "contact:archived-inbox",
      occurredAt: "2026-04-22T10:00:00.000Z",
      direction: "inbound",
      subject: "Archived contact",
      snippet: "I wrote in, but this row is archived.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:archived-inbox",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-22T10:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-22T10:00:00.000Z",
      snippet: "I wrote in, but this row is archived.",
      archivedAt: "2026-04-23T10:00:00.000Z",
      lastCanonicalEventId: archivedLatest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const list = await getInboxList("inbox");

    expect(list.items.map((item) => item.contactId)).not.toContain(
      "contact:outbound-only",
    );
    expect(list.items.map((item) => item.contactId)).not.toContain(
      "contact:archived-inbox",
    );
  });

  it("dedupes archived rows by contactId when loading the archived filter", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:archived-dedupe",
      salesforceContactId: "003-archived-dedupe",
      displayName: "Archived Dedupe",
      primaryEmail: "archived-dedupe@example.org",
      primaryPhone: null,
    });
    const archivedLatest = await seedInboxEmailEvent(runtime.context, {
      id: "archived-dedupe-email-1",
      contactId: "contact:archived-dedupe",
      occurredAt: "2026-04-24T10:00:00.000Z",
      direction: "inbound",
      subject: "Archived dedupe check",
      snippet: "This archived row should only render once.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:archived-dedupe",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-24T10:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-24T10:00:00.000Z",
      snippet: "This archived row should only render once.",
      archivedAt: "2026-04-24T11:00:00.000Z",
      lastCanonicalEventId: archivedLatest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const list = await getInboxList("archived");

    expect(
      list.items.filter((item) => item.contactId === "contact:archived-dedupe"),
    ).toHaveLength(1);
  });

  it("emits count chips only for unread and pending", async () => {
    const list = await getInboxList("inbox");
    const filtersById = new Map(
      list.filters.map((filter) => [filter.id, filter]),
    );

    expect(filtersById.get("inbox")).toMatchObject({
      label: "Inbox",
      count: null,
    });
    expect(filtersById.get("unread")).toMatchObject({
      label: "Unread",
      count: 1,
    });
    expect(filtersById.get("follow-up")).toMatchObject({
      label: "Pending",
      count: 1,
    });
    expect(filtersById.get("archived")).toMatchObject({
      label: "Archived",
      count: null,
    });
    expect(filtersById.get("drafts")).toMatchObject({
      label: "Drafts",
      count: null,
    });
    expect(filtersById.get("sent")).toMatchObject({
      label: "Sent",
      count: null,
    });
  });

  it("prefers the short project alias for inbox row tags", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:amazon-basin",
      projectName: "Amazon Basin Research",
      projectAlias: "Amazon Basin",
      source: "salesforce",
      isActive: true,
    });

    const list = await getInboxList();

    expect(
      list.items.find((item) => item.contactId === "contact:sarah-martinez")
        ?.projectLabel,
    ).toBe("Amazon Basin");
  });

  // Regression for the row-vs-header divergence: when a contact has an
  // active membership in project A AND a lastInboundAlias mapping to a
  // *different* project B, the row's chip used to show B (alias-derived)
  // while the conversation header showed A (the only active membership).
  // After this fix, both surfaces share `resolvePrimaryProjectForContact`
  // and the row's chip equals the header's first chip. This test verifies
  // the contact:steve-herman fixture (one active project, inbound alias
  // mapped to a *third* unrelated project) renders the same label on the
  // inbox row as on the conversation header.
  it("matches conversation header when an inbound alias points to a non-membership project", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:steve-herman",
      salesforceContactId: "003-steve",
      displayName: "Steve Herman",
      primaryEmail: "steve@example.org",
      primaryPhone: null,
      projectId: "project:passive-acoustic",
      projectName: "Passive Acoustic Monitoring of Pacific Northwest Forests",
      projectAlias: "Passive Acoustic",
      membershipId: "membership:steve:passive-acoustic",
      membershipStatus: "active",
      membershipCreatedAt: "2026-04-03T10:00:00.000Z",
    });
    // A second alias mapped to a project Steve has NO membership in
    // (the bug scenario: lastInboundAlias points to project C, but
    // Steve only belongs to project A).
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:beech-butternut",
      projectName: "Beech & Butternut",
      projectAlias: "Beech & Butternut",
      source: "salesforce",
      isActive: true,
    });
    await runtime.context.settings.aliases.create({
      id: "alias:beechbutternut",
      alias: "beechbutternut@adventurescientists.org",
      signature: "",
      projectId: "project:beech-butternut",
      createdAt: new Date("2026-04-20T12:00:00.000Z"),
      updatedAt: new Date("2026-04-20T12:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "steve-inbound-cross-alias",
      contactId: "contact:steve-herman",
      occurredAt: "2026-04-20T12:30:00.000Z",
      direction: "inbound",
      subject: "Re: Field logistics",
      // The CRITICAL bit: lastInboundAlias resolves to a project Steve
      // is not a member of. Old `resolvePrimaryMembership` would key off
      // this alias, fall through (no matching membership), then pick the
      // most recent membership by createdAt — which happened to coincide
      // with the active one in many cases but not always. The new helper
      // ignores the alias entirely and goes straight to the active
      // membership set, matching the header.
      snippet: "Replying via the wrong project alias.",
      projectInboxAlias: "beechbutternut@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:steve-herman",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-20T12:30:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-20T12:30:00.000Z",
      snippet: "Replying via the wrong project alias.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const list = await getInboxList();
    const detail = await getInboxDetail("contact:steve-herman");

    const rowLabel = list.items.find(
      (item) => item.contactId === "contact:steve-herman",
    )?.projectLabel;
    // The conversation header's primary chip is the first entry in
    // `activeProjects` (same array `inbox-detail.tsx` renders), with the
    // `conversationProject` fallback when that array is empty.
    const headerLabel =
      detail?.contact.activeProjects[0]?.projectName ??
      detail?.conversationProject?.projectName ??
      null;

    expect(rowLabel).toBe("Passive Acoustic");
    expect(rowLabel).toBe(headerLabel);
  });

  // Second leg of the row-vs-header invariant: contact has no active
  // memberships, only project-tied Salesforce events. The header falls
  // back to `conversationProject`; the row must too.
  it("falls back to the conversation project when there is no active membership (matches header)", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:past-orcas",
      projectName: "Past Orcas Listening",
      projectAlias: "Past Orcas",
      source: "salesforce",
      isActive: true,
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:no-active-membership",
      salesforceContactId: "003-no-active",
      displayName: "Past Volunteer",
      primaryEmail: "past@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "no-active-outbound",
      contactId: "contact:no-active-membership",
      occurredAt: "2026-04-19T16:00:00.000Z",
      direction: "outbound",
      subject: "Project alias send",
      snippet: "Sent from the past-orcas alias.",
      bodyTextPreview: "Sent from the past-orcas alias.",
      fromHeader: "Past Orcas <past-orcas@adventurescientists.org>",
      toHeader: "Past Volunteer <past@example.org>",
      projectInboxAlias: "past-orcas@adventurescientists.org",
    });
    await runtime.context.repositories.salesforceEventContext.upsert({
      sourceEvidenceId: "source:no-active-outbound",
      salesforceContactId: null,
      projectId: "project:past-orcas",
      expeditionId: null,
      sourceField: null,
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:no-active-membership",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-19T16:00:00.000Z",
      lastActivityAt: "2026-04-19T16:00:00.000Z",
      snippet: "Sent from the past-orcas alias.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const list = await getInboxList("sent");
    const detail = await getInboxDetail("contact:no-active-membership");

    const rowLabel = list.items.find(
      (item) => item.contactId === "contact:no-active-membership",
    )?.projectLabel;
    const headerLabel =
      detail?.contact.activeProjects[0]?.projectName ??
      detail?.conversationProject?.projectName ??
      null;

    expect(detail?.contact.activeProjects).toHaveLength(0);
    // loadProjectMetadataById prefers projectAlias over projectName, same
    // contract the existing detail-side test ("falls back to a
    // conversation-derived project ...") relies on.
    expect(rowLabel).toBe("Past Orcas");
    expect(rowLabel).toBe(headerLabel);
  });

  it("counts only other active memberships for the inbox row +N indicator", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:matt-bromley",
      salesforceContactId: "003-matt",
      displayName: "Matt Bromley",
      primaryEmail: "matt@example.org",
      primaryPhone: null,
      projectId: "project:pnw-bio",
      projectName: "PNW Biodiversity",
      projectAlias: "PNW Biodiversity",
      membershipId: "membership:matt:pnw",
      membershipStatus: "lead",
      membershipCreatedAt: "2026-04-01T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:matt-bromley",
      salesforceContactId: "003-matt",
      displayName: "Matt Bromley",
      primaryEmail: "matt@example.org",
      primaryPhone: null,
      projectId: "project:whitebark-pine",
      projectName: "Tracking Whitebark Pine",
      projectAlias: "Whitebark Pine",
      membershipId: "membership:matt:whitebark",
      membershipStatus: "in_training",
      membershipCreatedAt: "2026-04-02T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:matt-bromley",
      salesforceContactId: "003-matt",
      displayName: "Matt Bromley",
      primaryEmail: "matt@example.org",
      primaryPhone: null,
      projectId: "project:wild-scenic-rivers",
      projectName: "Wild and Scenic Rivers",
      projectAlias: "Wild and Scenic Rivers",
      membershipId: "membership:matt:wsr",
      membershipStatus: "successful",
      membershipCreatedAt: "2026-04-03T10:00:00.000Z",
    });
    await runtime.context.settings.aliases.create({
      id: "alias:matt:whitebark",
      alias: "whitebark@adventurescientists.org",
      signature: "",
      projectId: "project:whitebark-pine",
      createdAt: new Date("2026-04-20T12:00:00.000Z"),
      updatedAt: new Date("2026-04-20T12:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "matt-inbound-1",
      contactId: "contact:matt-bromley",
      occurredAt: "2026-04-20T13:00:00.000Z",
      direction: "inbound",
      subject: "Re: Whitebark logistics",
      snippet: "Checking the latest whitebark plan.",
      projectInboxAlias: "whitebark@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:matt-bromley",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-20T13:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-20T13:00:00.000Z",
      snippet: "Checking the latest whitebark plan.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const matt = (await getInboxList()).items.find(
      (item) => item.contactId === "contact:matt-bromley",
    );

    // Three active memberships, no SF lifecycle events → all sort by
    // createdAt desc (no per-project activity index). The newest
    // createdAt (`2026-04-03`, Wild and Scenic Rivers) becomes the
    // primary chip — same value the conversation header surfaces as
    // `activeProjects[0]`. Two other active memberships remain, so the
    // +N indicator reads 2.
    expect(matt).toMatchObject({
      projectLabel: "Wild and Scenic Rivers",
      additionalActiveProjectsCount: 2,
    });
  });

  it("ignores inactive memberships when computing additional row project counts and filters", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:ryan-davis",
      salesforceContactId: "003-ryan",
      displayName: "Ryan Davis",
      primaryEmail: "ryan@example.org",
      primaryPhone: null,
      projectId: "project:pnw-bio",
      projectName: "PNW Biodiversity",
      projectAlias: "PNW Biodiversity",
      membershipId: "membership:ryan:pnw",
      membershipStatus: "applied",
      membershipCreatedAt: "2026-04-03T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:ryan-davis",
      salesforceContactId: "003-ryan",
      displayName: "Ryan Davis",
      primaryEmail: "ryan@example.org",
      primaryPhone: null,
      projectId: "project:whitebark-pine",
      projectName: "Tracking Whitebark Pine",
      projectAlias: "Whitebark Pine",
      membershipId: "membership:ryan:whitebark",
      membershipStatus: "successful",
      membershipCreatedAt: "2026-04-02T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:ryan-davis",
      salesforceContactId: "003-ryan",
      displayName: "Ryan Davis",
      primaryEmail: "ryan@example.org",
      primaryPhone: null,
      projectId: "project:wild-scenic-rivers",
      projectName: "Wild and Scenic Rivers",
      projectAlias: "Wild and Scenic Rivers",
      membershipId: "membership:ryan:wsr",
      membershipStatus: "in_training",
      membershipCreatedAt: "2026-04-01T10:00:00.000Z",
    });
    await runtime.context.settings.projects.setActive(
      "project:whitebark-pine",
      false,
    );
    await runtime.context.settings.projects.setActive(
      "project:wild-scenic-rivers",
      false,
    );
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "ryan-inbound-1",
      contactId: "contact:ryan-davis",
      occurredAt: "2026-04-20T14:00:00.000Z",
      direction: "inbound",
      subject: "Re: PNW timing",
      snippet: "Only the active project should count here.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:ryan-davis",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-20T14:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-20T14:00:00.000Z",
      snippet: "Only the active project should count here.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const list = await getInboxList();
    const activeProjectFilter = await getInboxList("inbox", {
      projectId: "project:pnw-bio",
    });
    const inactiveProjectFilter = await getInboxList("inbox", {
      projectId: "project:whitebark-pine",
    });
    const ryan = list.items.find(
      (item) => item.contactId === "contact:ryan-davis",
    );

    expect(ryan).toMatchObject({
      projectLabel: "PNW Biodiversity",
      additionalActiveProjectsCount: 0,
    });
    expect(
      activeProjectFilter.items.some(
        (item) => item.contactId === "contact:ryan-davis",
      ),
    ).toBe(true);
    expect(
      inactiveProjectFilter.items.some(
        (item) => item.contactId === "contact:ryan-davis",
      ),
    ).toBe(false);
  });

  it("counts one additional active project when a volunteer has two active memberships", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:steve-two-projects",
      salesforceContactId: "003-steve-two",
      displayName: "Steve Two Projects",
      primaryEmail: "steve.two@example.org",
      primaryPhone: null,
      projectId: "project:pnw-bio",
      projectName: "PNW Biodiversity",
      projectAlias: "PNW Biodiversity",
      membershipId: "membership:steve-two:pnw",
      membershipStatus: "lead",
      membershipCreatedAt: "2026-04-01T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:steve-two-projects",
      salesforceContactId: "003-steve-two",
      displayName: "Steve Two Projects",
      primaryEmail: "steve.two@example.org",
      primaryPhone: null,
      projectId: "project:whitebark-pine",
      projectName: "Tracking Whitebark Pine",
      projectAlias: "Whitebark Pine",
      membershipId: "membership:steve-two:whitebark",
      membershipStatus: "trip_planning",
      membershipCreatedAt: "2026-04-02T10:00:00.000Z",
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "steve-two-inbound-1",
      contactId: "contact:steve-two-projects",
      occurredAt: "2026-04-20T15:00:00.000Z",
      direction: "inbound",
      subject: "Re: Whitebark route",
      snippet: "Two active projects should yield +1.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:steve-two-projects",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-20T15:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-20T15:00:00.000Z",
      snippet: "Two active projects should yield +1.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const steve = (await getInboxList()).items.find(
      (item) => item.contactId === "contact:steve-two-projects",
    );

    expect(steve).toMatchObject({
      projectLabel: "Whitebark Pine",
      additionalActiveProjectsCount: 1,
    });
  });

  it("matches project filters against any active membership while keeping the primary chip unchanged", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:matt-filter",
      salesforceContactId: "003-matt-filter",
      displayName: "Matt Bromley",
      primaryEmail: "matt.filter@example.org",
      primaryPhone: null,
      projectId: "project:pnw-bio",
      projectName: "PNW Biodiversity",
      projectAlias: "PNW Biodiversity",
      membershipId: "membership:matt-filter:pnw",
      membershipStatus: "lead",
      membershipCreatedAt: "2026-04-01T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:matt-filter",
      salesforceContactId: "003-matt-filter",
      displayName: "Matt Bromley",
      primaryEmail: "matt.filter@example.org",
      primaryPhone: null,
      projectId: "project:whitebark-pine",
      projectName: "Tracking Whitebark Pine",
      projectAlias: "Whitebark Pine",
      membershipId: "membership:matt-filter:whitebark",
      membershipStatus: "in_training",
      membershipCreatedAt: "2026-04-02T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:matt-filter",
      salesforceContactId: "003-matt-filter",
      displayName: "Matt Bromley",
      primaryEmail: "matt.filter@example.org",
      primaryPhone: null,
      projectId: "project:wild-scenic-rivers",
      projectName: "Wild and Scenic Rivers",
      projectAlias: "Wild and Scenic Rivers",
      membershipId: "membership:matt-filter:wsr",
      membershipStatus: "successful",
      membershipCreatedAt: "2026-04-03T10:00:00.000Z",
    });
    await runtime.context.settings.aliases.create({
      id: "alias:matt-filter:whitebark",
      alias: "whitebark-filter@adventurescientists.org",
      signature: "",
      projectId: "project:whitebark-pine",
      createdAt: new Date("2026-04-20T12:00:00.000Z"),
      updatedAt: new Date("2026-04-20T12:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "matt-filter-inbound-1",
      contactId: "contact:matt-filter",
      occurredAt: "2026-04-20T16:00:00.000Z",
      direction: "inbound",
      subject: "Re: Whitebark logistics",
      snippet: "Project filters should match any active membership.",
      projectInboxAlias: "whitebark-filter@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:matt-filter",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-20T16:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-20T16:00:00.000Z",
      snippet: "Project filters should match any active membership.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const pnwFilter = await getInboxList("inbox", {
      projectId: "project:pnw-bio",
    });
    const whitebarkFilter = await getInboxList("inbox", {
      projectId: "project:whitebark-pine",
    });
    const mattInPnw = pnwFilter.items.find(
      (item) => item.contactId === "contact:matt-filter",
    );
    const mattInWhitebark = whitebarkFilter.items.find(
      (item) => item.contactId === "contact:matt-filter",
    );

    // Three active memberships, no SF lifecycle events → sort by
    // createdAt desc puts Wild and Scenic Rivers (2026-04-03) first;
    // both filtered views show that same primary chip plus the +2
    // indicator for the remaining active memberships. The chip stays
    // identical no matter which active-membership filter the operator
    // applies, matching the conversation header.
    expect(mattInPnw).toMatchObject({
      projectLabel: "Wild and Scenic Rivers",
      additionalActiveProjectsCount: 2,
    });
    expect(mattInWhitebark).toMatchObject({
      projectLabel: "Wild and Scenic Rivers",
      additionalActiveProjectsCount: 2,
    });
  });

  it("uses bucket, needsFollowUp, and hasUnresolved for the secondary filters", async () => {
    const unread = await getInboxList("unread");
    const followUp = await getInboxList("follow-up");
    expect(unread.items.map((item) => item.contactId)).toEqual([
      "contact:sarah-martinez",
    ]);
    expect(followUp.items.map((item) => item.contactId)).toEqual([
      "contact:sarah-martinez",
    ]);
  });

  it("treats non-alias teammate replies as inbox attention while preserving alias replies as handled", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:pnw-bio",
      projectName: "Passive Acoustic Monitoring of Pacific Northwest Forests",
      projectAlias: "PNW Bio",
      source: "salesforce",
      isActive: true,
    });
    await runtime.context.settings.aliases.create({
      id: "alias:pnw-primary",
      alias: "pnwbio@adventurescientists.org",
      signature: "",
      projectId: "project:pnw-bio",
      createdAt: new Date("2026-04-20T08:00:00.000Z"),
      updatedAt: new Date("2026-04-20T08:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });
    await runtime.context.settings.aliases.create({
      id: "alias:pnw-secondary",
      alias: "field-coordinator@adventurescientists.org",
      signature: "",
      projectId: "project:pnw-bio",
      createdAt: new Date("2026-04-20T08:01:00.000Z"),
      updatedAt: new Date("2026-04-20T08:01:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });

    await seedInboxContact(runtime.context, {
      contactId: "contact:primary-alias",
      salesforceContactId: "003-primary",
      displayName: "Primary Alias Reply",
      primaryEmail: "primary@example.org",
      primaryPhone: null,
      projectId: "project:pnw-bio",
      projectName: "Passive Acoustic Monitoring of Pacific Northwest Forests",
      projectAlias: "PNW Bio",
      membershipId: "membership:primary-alias",
      membershipStatus: "active",
    });
    const primaryOutbound = await seedInboxEmailEvent(runtime.context, {
      id: "primary-alias-outbound-1",
      contactId: "contact:primary-alias",
      occurredAt: "2026-04-26T11:00:00.000Z",
      direction: "outbound",
      subject: "Re: PNW logistics",
      snippet: "Replying from the primary project alias.",
      fromHeader: "PNW Bio <pnwbio@adventurescientists.org>",
      projectInboxAlias: "pnwbio@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:primary-alias",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-25T09:00:00.000Z",
      lastOutboundAt: "2026-04-26T11:00:00.000Z",
      lastActivityAt: "2026-04-26T11:00:00.000Z",
      snippet: "Replying from the primary project alias.",
      lastCanonicalEventId: primaryOutbound.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    await seedInboxContact(runtime.context, {
      contactId: "contact:cross-dept",
      salesforceContactId: "003-cross",
      displayName: "Cross Dept Reply",
      primaryEmail: "cross@example.org",
      primaryPhone: null,
      projectId: "project:pnw-bio",
      projectName: "Passive Acoustic Monitoring of Pacific Northwest Forests",
      projectAlias: "PNW Bio",
      membershipId: "membership:cross-dept",
      membershipStatus: "active",
    });
    const crossDeptOutbound = await seedInboxEmailEvent(runtime.context, {
      id: "cross-dept-outbound-1",
      contactId: "contact:cross-dept",
      occurredAt: "2026-04-27T12:00:00.000Z",
      direction: "outbound",
      subject: "Re: PNW logistics",
      snippet: "Jumping in from my org Gmail with field coordination details.",
      fromHeader: "Pat Jones <pj@adventurescientists.org>",
      projectInboxAlias: "pnwbio@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:cross-dept",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-25T10:00:00.000Z",
      lastOutboundAt: "2026-04-27T12:00:00.000Z",
      lastActivityAt: "2026-04-27T12:00:00.000Z",
      snippet: "Jumping in from my org Gmail with field coordination details.",
      lastCanonicalEventId: crossDeptOutbound.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    await seedInboxContact(runtime.context, {
      contactId: "contact:secondary-alias",
      salesforceContactId: "003-secondary",
      displayName: "Secondary Alias Reply",
      primaryEmail: "secondary@example.org",
      primaryPhone: null,
      projectId: "project:pnw-bio",
      projectName: "Passive Acoustic Monitoring of Pacific Northwest Forests",
      projectAlias: "PNW Bio",
      membershipId: "membership:secondary-alias",
      membershipStatus: "active",
    });
    const secondaryOutbound = await seedInboxEmailEvent(runtime.context, {
      id: "secondary-alias-outbound-1",
      contactId: "contact:secondary-alias",
      occurredAt: "2026-04-26T13:00:00.000Z",
      direction: "outbound",
      subject: "Re: PNW logistics",
      snippet: "Replying from the secondary project alias.",
      fromHeader:
        "Field Coordinator <field-coordinator@adventurescientists.org>",
      projectInboxAlias: "field-coordinator@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:secondary-alias",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-25T11:00:00.000Z",
      lastOutboundAt: "2026-04-26T13:00:00.000Z",
      lastActivityAt: "2026-04-26T13:00:00.000Z",
      snippet: "Replying from the secondary project alias.",
      lastCanonicalEventId: secondaryOutbound.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const list = await getInboxList();
    const unread = await getInboxList("unread");
    const primaryAlias = list.items.find(
      (item) => item.contactId === "contact:primary-alias",
    );
    const crossDept = list.items.find(
      (item) => item.contactId === "contact:cross-dept",
    );
    const secondaryAlias = list.items.find(
      (item) => item.contactId === "contact:secondary-alias",
    );
    const volunteerInbound = list.items.find(
      (item) => item.contactId === "contact:sarah-martinez",
    );
    const crossDeptDetail = await getInboxDetail("contact:cross-dept");

    expect(list.items[0]?.contactId).toBe("contact:cross-dept");
    expect(volunteerInbound?.isUnread).toBe(true);
    expect(primaryAlias?.isUnread).toBe(false);
    expect(crossDept?.isUnread).toBe(true);
    expect(secondaryAlias?.isUnread).toBe(false);
    expect(unread.items.map((item) => item.contactId)).toEqual([
      "contact:cross-dept",
      "contact:sarah-martinez",
    ]);
    expect(crossDeptDetail?.isUnread).toBe(true);
    expect(crossDeptDetail?.bucket).toBe("opened");
  });

  it("builds welcome workload counts from active project projections only", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:amazon-basin",
      projectName: "Amazon Basin Research",
      projectAlias: "Amazon Basin",
      source: "salesforce",
      isActive: true,
    });
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:whitebark-pine",
      projectName: "Tracking Whitebark Pine",
      projectAlias: "Whitebark Pine",
      source: "salesforce",
      isActive: true,
    });
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:river-cleanup",
      projectName: "River Cleanup",
      projectAlias: "River Cleanup",
      source: "salesforce",
      isActive: true,
    });
    // killer-whales was seeded by the fixture with isActive=true (default).
    // Use the Settings projects repo to flip it — upsert no longer toggles
    // isActive on conflict-update (PR #141 protects admin-managed state).
    await runtime.context.settings.projects.setActive(
      "project:killer-whales",
      false,
    );

    const workload = await getInboxWelcomeWorkload();

    expect(workload.projects).toEqual([
      {
        projectId: "project:amazon-basin",
        projectName: "Amazon Basin",
        unreadCount: 1,
        needsFollowUpCount: 1,
      },
      {
        projectId: "project:river-cleanup",
        projectName: "River Cleanup",
        unreadCount: 0,
        needsFollowUpCount: 0,
      },
      {
        projectId: "project:whitebark-pine",
        projectName: "Whitebark Pine",
        unreadCount: 0,
        needsFollowUpCount: 0,
      },
    ]);
    expect(
      workload.projects.some(
        (project) => project.projectId === "project:killer-whales",
      ),
    ).toBe(false);
    expect(workload.totals).toEqual({
      activeProjects: 3,
      unread: 1,
      needsFollowUp: 1,
    });
  });

  it("keeps per-project welcome counts while deduplicating top-level totals across active projects", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:amazon-basin",
      projectName: "Amazon Basin Research",
      projectAlias: "Amazon Basin",
      source: "salesforce",
      isActive: true,
    });
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:whitebark-pine",
      projectName: "Tracking Whitebark Pine",
      projectAlias: "Whitebark Pine",
      source: "salesforce",
      isActive: true,
    });
    // killer-whales is seeded by the fixture with isActive=true (default) but
    // this test only wants the two projects above as "active". Use setActive()
    // since upsert no longer toggles isActive on conflict-update (PR #141).
    await runtime.context.settings.projects.setActive(
      "project:killer-whales",
      false,
    );
    await runtime.context.repositories.contactMemberships.upsert({
      id: "membership:sarah:whitebark",
      contactId: "contact:sarah-martinez",
      projectId: "project:whitebark-pine",
      expeditionId: null,
      salesforceMembershipId: "membership:sarah:whitebark:sf",
      role: "volunteer",
      status: "trip_planning",
      source: "salesforce",
      createdAt: "2026-04-14T12:00:00.000Z",
    });

    const workload = await getInboxWelcomeWorkload();

    expect(workload.projects).toEqual([
      {
        projectId: "project:amazon-basin",
        projectName: "Amazon Basin",
        unreadCount: 1,
        needsFollowUpCount: 1,
      },
      {
        projectId: "project:whitebark-pine",
        projectName: "Whitebark Pine",
        unreadCount: 1,
        needsFollowUpCount: 1,
      },
    ]);
    expect(workload.totals).toEqual({
      activeProjects: 2,
      unread: 1,
      needsFollowUp: 1,
    });
  });

  it("returns an empty follow-up rail when no active workload row needs follow-up", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxProjection(runtime.context, {
      contactId: "contact:sarah-martinez",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-14T13:00:00.000Z",
      lastOutboundAt: "2026-04-13T12:00:00.000Z",
      lastActivityAt: "2026-04-14T13:00:00.000Z",
      snippet:
        "Following up on the field study logistics for the Amazon basin project.",
      lastCanonicalEventId: "event:sarah-inbound-1",
      lastEventType: "communication.email.inbound",
    });

    const workload = await getInboxWelcomeWorkload();

    expect(workload.followUpRail).toEqual({
      totalCount: 0,
      entries: [],
    });
  });

  it("excludes follow-up rows whose memberships only touch inactive projects", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.settings.projects.setActive(
      "project:killer-whales",
      false,
    );
    await seedInboxProjection(runtime.context, {
      contactId: "contact:sarah-martinez",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-14T13:00:00.000Z",
      lastOutboundAt: "2026-04-13T12:00:00.000Z",
      lastActivityAt: "2026-04-14T13:00:00.000Z",
      snippet:
        "Following up on the field study logistics for the Amazon basin project.",
      lastCanonicalEventId: "event:sarah-inbound-1",
      lastEventType: "communication.email.inbound",
    });

    await seedInboxContact(runtime.context, {
      contactId: "contact:hidden-follow-up",
      salesforceContactId: "003-hidden-follow-up",
      displayName: "Hidden Follow Up",
      primaryEmail: "hidden-follow-up@example.org",
      primaryPhone: null,
      projectId: "project:killer-whales",
      projectName: "Searching for Killer Whales",
      membershipId: "membership:hidden-follow-up",
      membershipStatus: "active",
      membershipCreatedAt: "2026-04-10T10:00:00.000Z",
    });
    const hiddenLatest = await seedInboxEmailEvent(runtime.context, {
      id: "hidden-follow-up-1",
      contactId: "contact:hidden-follow-up",
      occurredAt: "2026-04-10T10:00:00.000Z",
      direction: "inbound",
      subject: "Killer whales check-in",
      snippet: "Checking in from the inactive project.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:hidden-follow-up",
      bucket: "New",
      needsFollowUp: true,
      hasUnresolved: false,
      lastInboundAt: "2026-04-10T10:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-10T10:00:00.000Z",
      snippet: "Checking in from the inactive project.",
      lastCanonicalEventId: hiddenLatest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const workload = await getInboxWelcomeWorkload();

    expect(workload.followUpRail.totalCount).toBe(0);
    expect(workload.followUpRail.entries).toEqual([]);
  });

  it("caps the follow-up rail inline list at three rows while preserving the full count", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxProjection(runtime.context, {
      contactId: "contact:sarah-martinez",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-14T13:00:00.000Z",
      lastOutboundAt: "2026-04-13T12:00:00.000Z",
      lastActivityAt: "2026-04-14T13:00:00.000Z",
      snippet:
        "Following up on the field study logistics for the Amazon basin project.",
      lastCanonicalEventId: "event:sarah-inbound-1",
      lastEventType: "communication.email.inbound",
    });

    const contacts = [
      {
        contactId: "contact:follow-up-a",
        displayName: "Follow Up A",
        occurredAt: "2026-04-09T09:00:00.000Z",
      },
      {
        contactId: "contact:follow-up-b",
        displayName: "Follow Up B",
        occurredAt: "2026-04-10T09:00:00.000Z",
      },
      {
        contactId: "contact:follow-up-c",
        displayName: "Follow Up C",
        occurredAt: "2026-04-11T09:00:00.000Z",
      },
      {
        contactId: "contact:follow-up-d",
        displayName: "Follow Up D",
        occurredAt: "2026-04-12T09:00:00.000Z",
      },
      {
        contactId: "contact:follow-up-e",
        displayName: "Follow Up E",
        occurredAt: "2026-04-13T09:00:00.000Z",
      },
    ] as const;

    for (const contact of contacts) {
      await seedInboxContact(runtime.context, {
        contactId: contact.contactId,
        salesforceContactId: contact.contactId.replace("contact:", "003-"),
        displayName: contact.displayName,
        primaryEmail: `${contact.contactId}@example.org`,
        primaryPhone: null,
        projectId: "project:amazon-basin",
        projectName: "Amazon Basin Research",
        membershipId: `membership:${contact.contactId}`,
        membershipStatus: "active",
        membershipCreatedAt: contact.occurredAt,
      });
      const latest = await seedInboxEmailEvent(runtime.context, {
        id: `${contact.contactId}-follow-up`,
        contactId: contact.contactId,
        occurredAt: contact.occurredAt,
        direction: "inbound",
        subject: `${contact.displayName} subject`,
        snippet: `${contact.displayName} snippet`,
      });
      await seedInboxProjection(runtime.context, {
        contactId: contact.contactId,
        bucket: "New",
        needsFollowUp: true,
        hasUnresolved: false,
        lastInboundAt: contact.occurredAt,
        lastOutboundAt: null,
        lastActivityAt: contact.occurredAt,
        snippet: `${contact.displayName} snippet`,
        lastCanonicalEventId: latest.canonicalEventId,
        lastEventType: "communication.email.inbound",
      });
    }

    const workload = await getInboxWelcomeWorkload();

    expect(workload.followUpRail.totalCount).toBe(5);
    expect(workload.followUpRail.entries).toHaveLength(3);
    expect(
      workload.followUpRail.entries.map((entry) => entry.contactId),
    ).toEqual([
      "contact:follow-up-a",
      "contact:follow-up-b",
      "contact:follow-up-c",
    ]);
  });

  it("orders follow-up rail rows by oldest lastActivityAt first with contactId tiebreaks", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxProjection(runtime.context, {
      contactId: "contact:sarah-martinez",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-14T13:00:00.000Z",
      lastOutboundAt: "2026-04-13T12:00:00.000Z",
      lastActivityAt: "2026-04-14T13:00:00.000Z",
      snippet:
        "Following up on the field study logistics for the Amazon basin project.",
      lastCanonicalEventId: "event:sarah-inbound-1",
      lastEventType: "communication.email.inbound",
    });

    const contacts = [
      {
        contactId: "contact:zeta",
        displayName: "Zeta Contact",
        occurredAt: "2026-04-10T09:00:00.000Z",
      },
      {
        contactId: "contact:alpha",
        displayName: "Alpha Contact",
        occurredAt: "2026-04-10T09:00:00.000Z",
      },
      {
        contactId: "contact:middle",
        displayName: "Middle Contact",
        occurredAt: "2026-04-11T09:00:00.000Z",
      },
    ] as const;

    for (const contact of contacts) {
      await seedInboxContact(runtime.context, {
        contactId: contact.contactId,
        salesforceContactId: contact.contactId.replace("contact:", "003-"),
        displayName: contact.displayName,
        primaryEmail: `${contact.contactId}@example.org`,
        primaryPhone: null,
        projectId: "project:amazon-basin",
        projectName: "Amazon Basin Research",
        membershipId: `membership:${contact.contactId}`,
        membershipStatus: "active",
        membershipCreatedAt: contact.occurredAt,
      });
      const latest = await seedInboxEmailEvent(runtime.context, {
        id: `${contact.contactId}-order`,
        contactId: contact.contactId,
        occurredAt: contact.occurredAt,
        direction: "inbound",
        subject: `${contact.displayName} subject`,
        snippet: `${contact.displayName} snippet`,
      });
      await seedInboxProjection(runtime.context, {
        contactId: contact.contactId,
        bucket: "New",
        needsFollowUp: true,
        hasUnresolved: false,
        lastInboundAt: contact.occurredAt,
        lastOutboundAt: null,
        lastActivityAt: contact.occurredAt,
        snippet: `${contact.displayName} snippet`,
        lastCanonicalEventId: latest.canonicalEventId,
        lastEventType: "communication.email.inbound",
      });
    }

    const workload = await getInboxWelcomeWorkload();

    expect(
      workload.followUpRail.entries.map((entry) => entry.contactId),
    ).toEqual(["contact:alpha", "contact:zeta", "contact:middle"]);
  });

  it("uses one active project label per row based on the newest active membership", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxProjection(runtime.context, {
      contactId: "contact:sarah-martinez",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-14T13:00:00.000Z",
      lastOutboundAt: "2026-04-13T12:00:00.000Z",
      lastActivityAt: "2026-04-14T13:00:00.000Z",
      snippet:
        "Following up on the field study logistics for the Amazon basin project.",
      lastCanonicalEventId: "event:sarah-inbound-1",
      lastEventType: "communication.email.inbound",
    });
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:whitebark-pine",
      projectName: "Tracking Whitebark Pine",
      projectAlias: "Whitebark Pine",
      source: "salesforce",
      isActive: true,
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:multi-membership",
      salesforceContactId: "003-multi-membership",
      displayName: "Multi Membership",
      primaryEmail: "multi-membership@example.org",
      primaryPhone: null,
      projectId: "project:amazon-basin",
      projectName: "Amazon Basin Research",
      membershipId: "membership:multi-membership:amazon",
      membershipStatus: "lead",
      membershipCreatedAt: "2026-04-08T09:00:00.000Z",
    });
    await runtime.context.repositories.contactMemberships.upsert({
      id: "membership:multi-membership:whitebark",
      contactId: "contact:multi-membership",
      projectId: "project:whitebark-pine",
      expeditionId: null,
      salesforceMembershipId: "membership:multi-membership:whitebark:sf",
      role: "volunteer",
      status: "active",
      source: "salesforce",
      createdAt: "2026-04-12T09:00:00.000Z",
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "multi-membership-follow-up",
      contactId: "contact:multi-membership",
      occurredAt: "2026-04-12T09:00:00.000Z",
      direction: "inbound",
      subject: "Multi membership subject",
      snippet: "Multi membership snippet",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:multi-membership",
      bucket: "New",
      needsFollowUp: true,
      hasUnresolved: false,
      lastInboundAt: "2026-04-12T09:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-12T09:00:00.000Z",
      snippet: "Multi membership snippet",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const workload = await getInboxWelcomeWorkload();
    const entry = workload.followUpRail.entries.find(
      (item) => item.contactId === "contact:multi-membership",
    );

    expect(entry?.projectLabel).toBe("Whitebark Pine");
  });

  it("uses the event-type fallback subject for follow-up rows", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxProjection(runtime.context, {
      contactId: "contact:sarah-martinez",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-14T13:00:00.000Z",
      lastOutboundAt: "2026-04-13T12:00:00.000Z",
      lastActivityAt: "2026-04-14T13:00:00.000Z",
      snippet:
        "Following up on the field study logistics for the Amazon basin project.",
      lastCanonicalEventId: "event:sarah-inbound-1",
      lastEventType: "communication.email.inbound",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:fallback-follow-up",
      salesforceContactId: "003-fallback-follow-up",
      displayName: "Fallback Follow Up",
      primaryEmail: "fallback-follow-up@example.org",
      primaryPhone: null,
      projectId: "project:amazon-basin",
      projectName: "Amazon Basin Research",
      membershipId: "membership:fallback-follow-up",
      membershipStatus: "active",
      membershipCreatedAt: "2026-04-09T08:00:00.000Z",
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "fallback-follow-up",
      contactId: "contact:fallback-follow-up",
      occurredAt: "2026-04-09T08:00:00.000Z",
      direction: "outbound",
      subject: "Ignored explicit subject",
      snippet: "",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:fallback-follow-up",
      bucket: "Opened",
      needsFollowUp: true,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-09T08:00:00.000Z",
      lastActivityAt: "2026-04-09T08:00:00.000Z",
      snippet: "",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const workload = await getInboxWelcomeWorkload();
    const entry = workload.followUpRail.entries.find(
      (item) => item.contactId === "contact:fallback-follow-up",
    );

    expect(entry?.latestSubject).toBe("Outbound email sent");
  });

  it("assembles selected-contact detail from real contact, membership, timeline, and projection data", async () => {
    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      projectionAvailable: true,
      bucket: "new",
      needsFollowUp: true,
      smsEligible: true,
    });
    expect(detail?.contact).toMatchObject({
      contactId: "contact:sarah-martinez",
      displayName: "Sarah Martinez",
      volunteerId: "003-sarah",
      pinnedNote: null,
    });
    expect(detail?.contact.activeProjects[0]).toMatchObject({
      projectName: "Amazon Basin Research",
      status: "in-training",
      statusLabel: "In Training",
      crmUrl:
        "https://adventurescientists.lightning.force.com/lightning/r/Project__c/project%3Aamazon-basin/view",
      expeditionMemberUrl:
        "https://adventurescientists.lightning.force.com/lightning/r/Expedition_Members__c/a0B-sarah-membership/view",
    });
    expect(detail?.timeline.map((entry) => entry.kind)).toEqual([
      "outbound-email",
      "inbound-email",
    ]);
    expect(detail?.timeline.at(-1)).toMatchObject({
      subject: "Re: Amazon Basin equipment list",
      isUnread: true,
      isPreview: true,
    });
    expect(detail?.timelinePage).toEqual({
      hasMore: false,
      hasHiddenEarlierHistory: false,
      nextCursor: null,
      total: 2,
    });
    expect(detail?.composerReplyContext).toMatchObject({
      subject: "Re: Amazon Basin equipment list",
    });
  });

  it("enriches unresolved detail cases with labels, capped matches, and newest-first ordering", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-15T12:00:00.000Z"));

    await seedInboxContact(runtime.context, {
      contactId: "contact:duplicate-a",
      salesforceContactId: "003-duplicate-a",
      displayName: "Christine Very",
      primaryEmail: "cml4355@gmail.com",
      primaryPhone: null,
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:duplicate-b",
      salesforceContactId: "003-duplicate-b",
      displayName: "Erin Turner",
      primaryEmail: null,
      primaryPhone: null,
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:duplicate-c",
      salesforceContactId: "003-duplicate-c",
      displayName: "Morgan Lee",
      primaryEmail: "morgan@example.org",
      primaryPhone: null,
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:duplicate-d",
      salesforceContactId: "003-duplicate-d",
      displayName: "Theo Banks",
      primaryEmail: "theo@example.org",
      primaryPhone: null,
    });

    await runtime.context.repositories.inboxProjection.upsert({
      contactId: "contact:sarah-martinez",
      bucket: "New",
      needsFollowUp: true,
      hasUnresolved: true,
      lastInboundAt: "2026-04-14T13:00:00.000Z",
      lastOutboundAt: "2026-04-13T12:00:00.000Z",
      lastActivityAt: "2026-04-14T13:00:00.000Z",
      snippet: "Still waiting on routing and identity review.",
      lastCanonicalEventId: "event:sarah-inbound-1",
      lastEventType: "communication.email.inbound",
      archivedAt: null,
    });

    await runtime.context.repositories.sourceEvidence.append({
      id: "source:identity-case-sarah",
      provider: "gmail",
      providerRecordType: "message",
      providerRecordId: "identity-case-sarah",
      receivedAt: "2026-04-15T10:00:00.000Z",
      occurredAt: "2026-04-15T10:00:00.000Z",
      payloadRef: "payloads/gmail/identity-case-sarah.json",
      idempotencyKey: "gmail:identity-case-sarah",
      checksum: "checksum:identity-case-sarah",
    });
    await runtime.context.repositories.identityResolutionQueue.upsert({
      id: "identity-case-sarah",
      sourceEvidenceId: "source:identity-case-sarah",
      candidateContactIds: [
        "contact:sarah-martinez",
        "contact:duplicate-a",
        "contact:duplicate-b",
        "contact:duplicate-a",
        "contact:missing",
        "contact:duplicate-c",
        "contact:duplicate-d",
      ],
      reasonCode: "identity_anchor_mismatch",
      status: "open",
      openedAt: "2026-04-15T10:00:00.000Z",
      resolvedAt: null,
      lastAttemptedAt: null,
      normalizedIdentityValues: ["sarah@example.org"],
      anchoredContactId: "contact:sarah-martinez",
      explanation: "This email may already belong to another contact.",
    });

    await runtime.context.repositories.sourceEvidence.append({
      id: "source:routing-case-sarah",
      provider: "salesforce",
      providerRecordType: "task",
      providerRecordId: "routing-case-sarah",
      receivedAt: "2026-04-15T09:00:00.000Z",
      occurredAt: "2026-04-15T09:00:00.000Z",
      payloadRef: "payloads/salesforce/routing-case-sarah.json",
      idempotencyKey: "salesforce:routing-case-sarah",
      checksum: "checksum:routing-case-sarah",
    });
    await runtime.context.repositories.routingReviewQueue.upsert({
      id: "routing-case-sarah",
      contactId: "contact:sarah-martinez",
      sourceEvidenceId: "source:routing-case-sarah",
      reasonCode: "routing_context_conflict",
      status: "open",
      openedAt: "2026-04-15T09:00:00.000Z",
      resolvedAt: null,
      candidateMembershipIds: [],
      explanation: "Project routing could not be determined.",
    });

    const summary = await getInboxDetailSummary("contact:sarah-martinez");

    expect(summary).not.toBeNull();
    expect(summary?.contact.unresolvedCases).toHaveLength(2);
    expect(summary?.contact.unresolvedCases[0]).toMatchObject({
      kind: "identity",
      reasonLabel: "Possible duplicate contact",
      explanation: "This email may already belong to another contact.",
      otherContacts: [
        {
          displayName: "Christine Very",
          email: "cml4355@gmail.com",
        },
        {
          displayName: "Erin Turner",
          email: null,
        },
        {
          displayName: "Morgan Lee",
          email: "morgan@example.org",
        },
      ],
      moreCount: 1,
    });
    expect(
      summary?.contact.unresolvedCases[0]?.openedAtLabel.length,
    ).toBeGreaterThan(0);
    expect(summary?.contact.unresolvedCases[1]).toMatchObject({
      kind: "routing",
      reasonLabel: "Needs review",
      explanation: "Project routing could not be determined.",
      otherContacts: [],
      moreCount: 0,
    });
  });

  it("splits the summary and streamed timeline selectors into disjoint payloads", async () => {
    const summary = await getInboxDetailSummary("contact:sarah-martinez");
    const timeline = await getInboxDetailTimeline("contact:sarah-martinez", {
      limit: 1,
    });

    expect(summary).not.toBeNull();
    expect(summary).toMatchObject({
      projectionAvailable: true,
      bucket: "new",
      needsFollowUp: true,
      contact: {
        contactId: "contact:sarah-martinez",
        displayName: "Sarah Martinez",
      },
      composerReplyContext: {
        subject: "Re: Amazon Basin equipment list",
      },
    });
    expect("timeline" in (summary ?? {})).toBe(false);
    expect("timelinePage" in (summary ?? {})).toBe(false);

    expect(timeline).not.toBeNull();
    expect(timeline?.timeline).toHaveLength(1);
    expect(timeline?.timeline[0]).toMatchObject({
      kind: "inbound-email",
      subject: "Re: Amazon Basin equipment list",
    });
    expect(timeline?.timelinePage.hasMore).toBe(true);
    expect(timeline?.timelinePage.hasHiddenEarlierHistory).toBe(false);
    expect(typeof timeline?.timelinePage.nextCursor).toBe("string");
    expect(timeline?.timelinePage.total).toBe(2);
  });

  it("defaults the initial streamed timeline page size to twenty entries", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:timeline-page-size",
      salesforceContactId: "003-timeline-page-size",
      displayName: "Timeline Page Size",
      primaryEmail: "timeline-page-size@example.org",
      primaryPhone: null,
    });

    let newestEventId: string | null = null;

    for (let index = 0; index < 21; index += 1) {
      const occurredAt = new Date(
        Date.UTC(2026, 3, 1, 12, index, 0, 0),
      ).toISOString();
      const seeded = await seedInboxEmailEvent(runtime.context, {
        id: `timeline-page-size-${index.toString().padStart(2, "0")}`,
        contactId: "contact:timeline-page-size",
        occurredAt,
        direction: index % 2 === 0 ? "inbound" : "outbound",
        subject: `Timeline page size ${index.toString()}`,
        snippet: `Timeline page size ${index.toString()}`,
      });

      newestEventId = seeded.canonicalEventId;
    }

    if (newestEventId === null) {
      throw new Error("Expected newest timeline event id");
    }

    await seedInboxProjection(runtime.context, {
      contactId: "contact:timeline-page-size",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-01T12:20:00.000Z",
      lastOutboundAt: "2026-04-01T12:19:00.000Z",
      lastActivityAt: "2026-04-01T12:20:00.000Z",
      snippet: "Timeline page size 20",
      lastCanonicalEventId: newestEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:timeline-page-size");
    const timeline = await getInboxDetailTimeline("contact:timeline-page-size");

    expect(detail?.timeline).toHaveLength(20);
    expect(detail?.timelinePage.hasMore).toBe(true);
    expect(detail?.timelinePage.hasHiddenEarlierHistory).toBe(false);
    expect(typeof detail?.timelinePage.nextCursor).toBe("string");
    expect(detail?.timelinePage.total).toBe(21);
    expect(timeline?.timeline).toHaveLength(20);
    expect(timeline?.timelinePage.hasMore).toBe(true);
    expect(timeline?.timelinePage.hasHiddenEarlierHistory).toBe(false);
    expect(typeof timeline?.timelinePage.nextCursor).toBe("string");
    expect(timeline?.timelinePage.total).toBe(21);
  });

  it("synthesizes a degraded detail view when the projection row is missing but canonical events exist", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.inboxProjection.deleteByContactId(
      "contact:sarah-martinez",
    );

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      projectionAvailable: false,
      bucket: "opened",
      needsFollowUp: false,
      isArchived: false,
    });
    expect(detail?.freshness.inboxUpdatedAt).toBeNull();
    expect(detail?.timelinePage).toEqual({
      hasMore: false,
      hasHiddenEarlierHistory: false,
      nextCursor: null,
      total: 2,
    });
    expect(detail?.timeline.at(-1)).toMatchObject({
      occurredAt: "2026-04-14T13:00:00.000Z",
      isUnread: false,
    });
  });

  it("falls back to contact.updatedAt when the projection row and canonical events are both missing", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:no-projection-no-events",
      salesforceContactId: "003-no-projection-no-events",
      displayName: "No Projection No Events",
      primaryEmail: "no-projection-no-events@example.org",
      primaryPhone: null,
    });
    await runtime.context.repositories.contacts.upsert({
      id: "contact:no-projection-no-events",
      salesforceContactId: "003-no-projection-no-events",
      displayName: "No Projection No Events",
      primaryEmail: "no-projection-no-events@example.org",
      primaryPhone: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-04-22T09:45:00.000Z",
    });

    const detail = await getInboxDetail("contact:no-projection-no-events");

    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      projectionAvailable: false,
      bucket: "opened",
      needsFollowUp: false,
      isArchived: false,
    });
    expect(detail?.timeline).toEqual([]);
    expect(detail?.contact.unresolvedCases).toEqual([]);
    expect(detail?.timelinePage).toEqual({
      hasMore: false,
      hasHiddenEarlierHistory: false,
      nextCursor: null,
      total: 0,
    });
    expect(detail?.freshness).toEqual({
      inboxUpdatedAt: null,
      timelineUpdatedAt: null,
      timelineCount: 0,
    });
  });

  it("still returns null when the contact does not exist", async () => {
    await expect(getInboxDetail("contact:missing")).resolves.toBeNull();
  });

  it("sets conversationProject from membership when the contact has an active project membership", async () => {
    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail?.conversationProject).toEqual({
      projectId: "project:amazon-basin",
      projectName: "Amazon Basin Research",
      subProjectName: null,
      source: "membership",
    });
  });

  // Connected-projects host/sub label (PR for AI knowledge + rail): when
  // the contact's only active membership is on a connected sub-project,
  // both the contact rail's activeProjects entry AND the conversation
  // header's chip resolve to the host's display name with the sub as
  // secondary label. Same source of truth as the inbox row.
  it("renders host name as primary with sub as secondary when the membership is on a connected sub", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    // Host project owns the alias and (in production) the AI knowledge.
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "host:forests",
      projectName: "Forests",
      projectAlias: "Beech & Butternut",
      source: "salesforce",
      isActive: true,
    });
    // Connected sub: alias and AI knowledge cleared per PR #388 invariants.
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "sub:beech",
      projectName: "Saving American Beech",
      projectAlias: null,
      source: "salesforce",
      isActive: true,
      connectedToProjectId: "host:forests",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:beech-only",
      salesforceContactId: "sf:beech-only",
      displayName: "Beech Only Volunteer",
      primaryEmail: "beech-only@example.org",
      primaryPhone: null,
      projectId: "sub:beech",
      projectName: "Saving American Beech",
      projectAlias: null,
      membershipId: "membership:beech-only",
      membershipStatus: "active",
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "beech-only-thread-inbound",
      contactId: "contact:beech-only",
      occurredAt: "2026-05-08T10:00:00.000Z",
      direction: "inbound",
      subject: "Beech question",
      snippet: "Where do I record measurements?",
      bodyTextPreview: "Where do I record measurements?",
    });

    const detail = await getInboxDetail("contact:beech-only");

    expect(detail?.conversationProject).toEqual({
      projectId: "sub:beech",
      projectName: "Beech & Butternut",
      subProjectName: "Saving American Beech",
      source: "membership",
    });
    expect(detail?.contact.activeProjects).toHaveLength(1);
    expect(detail?.contact.activeProjects[0]).toMatchObject({
      projectId: "sub:beech",
      projectName: "Beech & Butternut",
      subDisplayName: "Saving American Beech",
      isConnectedSub: true,
    });
  });

  it("falls back to a conversation-derived project when there is no membership project", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:orcas",
      projectName: "Orca Listening Network",
      projectAlias: "Orcas",
      source: "salesforce",
      isActive: true,
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:external-orcas",
      salesforceContactId: null,
      displayName: "External Orcas",
      primaryEmail: "external-orcas@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "external-orcas-outbound",
      contactId: "contact:external-orcas",
      occurredAt: "2026-04-19T16:00:00.000Z",
      direction: "outbound",
      subject: "Project alias send",
      snippet: "Sent from the orcas alias.",
      bodyTextPreview: "Sent from the orcas alias.",
      fromHeader: "Orcas <orcas@adventurescientists.org>",
      toHeader: "External Orcas <external-orcas@example.org>",
      projectInboxAlias: "orcas@adventurescientists.org",
    });
    await runtime.context.repositories.salesforceEventContext.upsert({
      sourceEvidenceId: "source:external-orcas-outbound",
      salesforceContactId: null,
      projectId: "project:orcas",
      expeditionId: null,
      sourceField: null,
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:external-orcas",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-19T16:00:00.000Z",
      lastActivityAt: "2026-04-19T16:00:00.000Z",
      snippet: "Sent from the orcas alias.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:external-orcas");

    expect(detail?.contact.activeProjects).toHaveLength(0);
    // loadProjectMetadataById prefers projectAlias over projectName
    // (system convention — the alias is the operator-facing label).
    expect(detail?.conversationProject).toEqual({
      projectId: "project:orcas",
      projectName: "Orcas",
      subProjectName: null,
      source: "conversation",
    });
  });

  it("leaves conversationProject null when there is no membership or project-linked event context", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:no-project-context",
      salesforceContactId: null,
      displayName: "No Project Context",
      primaryEmail: "no-project-context@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "no-project-context-inbound",
      contactId: "contact:no-project-context",
      occurredAt: "2026-04-19T17:00:00.000Z",
      direction: "inbound",
      subject: "No project context",
      snippet: "No project-linked event context.",
      bodyTextPreview: "No project-linked event context.",
      fromHeader: "No Project Context <no-project-context@example.org>",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:no-project-context",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-19T17:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-19T17:00:00.000Z",
      snippet: "No project-linked event context.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:no-project-context");

    expect(detail?.contact.activeProjects).toHaveLength(0);
    expect(detail?.conversationProject).toBeNull();
  });

  it("filters pre-cutover timeline entries while keeping the cutover boundary inclusive", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:cutover-boundary",
      salesforceContactId: "003-cutover-boundary",
      displayName: "Cutover Boundary",
      primaryEmail: "cutover-boundary@example.org",
      primaryPhone: null,
      projectId: "project:cutover-boundary",
      projectName: "Cutover Boundary Project",
      membershipId: "membership:cutover-boundary",
      membershipStatus: "active",
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "cutover-pre-outbound",
      contactId: "contact:cutover-boundary",
      occurredAt: "2024-12-31T23:59:59.999Z",
      direction: "outbound",
      subject: "Older hidden email",
      snippet: "This email should be hidden from the timeline.",
    });
    const boundaryInbound = await seedInboxEmailEvent(runtime.context, {
      id: "cutover-boundary-inbound",
      contactId: "contact:cutover-boundary",
      occurredAt: "2025-01-01T00:00:00.000Z",
      direction: "inbound",
      subject: "Boundary inbound email",
      snippet: "This inbound message sits exactly on the cutover.",
    });
    const postCutoverOutbound = await seedInboxEmailEvent(runtime.context, {
      id: "cutover-post-outbound",
      contactId: "contact:cutover-boundary",
      occurredAt: "2025-01-02T12:00:00.000Z",
      direction: "outbound",
      subject: "Visible post-cutover email",
      snippet: "This email should remain visible.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:cutover-boundary",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2025-01-01T00:00:00.000Z",
      lastOutboundAt: "2025-01-02T12:00:00.000Z",
      lastActivityAt: "2025-01-02T12:00:00.000Z",
      snippet: "This email should remain visible.",
      lastCanonicalEventId: postCutoverOutbound.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:cutover-boundary");

    expect(detail?.timeline.map((entry) => entry.subject)).toEqual([
      "Boundary inbound email",
      "Visible post-cutover email",
    ]);
    expect(detail?.timeline.map((entry) => entry.occurredAt)).toEqual([
      "2025-01-01T00:00:00.000Z",
      "2025-01-02T12:00:00.000Z",
    ]);
    expect(detail?.timelinePage).toEqual({
      hasMore: false,
      hasHiddenEarlierHistory: true,
      nextCursor: null,
      total: 2,
    });
    expect(detail?.composerReplyContext).toMatchObject({
      threadCursor: boundaryInbound.canonicalEventId,
      subject: "Re: Boundary inbound email",
    });
  });

  it("shows only-pre-cutover contact history when there is no post-cutover activity", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:pre-cutover-only",
      salesforceContactId: "003-pre-cutover-only",
      displayName: "Pre Cutover Only",
      primaryEmail: "pre-cutover-only@example.org",
      primaryPhone: null,
      projectId: "project:pre-cutover-only",
      projectName: "Pre Cutover Only Project",
      membershipId: "membership:pre-cutover-only",
      membershipStatus: "active",
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "pre-cutover-only-inbound",
      contactId: "contact:pre-cutover-only",
      occurredAt: "2024-11-15T15:00:00.000Z",
      direction: "inbound",
      subject: "Older inbound email",
      snippet: "This pre-cutover history should remain visible.",
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "pre-cutover-only-outbound",
      contactId: "contact:pre-cutover-only",
      occurredAt: "2024-12-20T18:00:00.000Z",
      direction: "outbound",
      subject: "Older outbound email",
      snippet: "This outbound is still the latest activity before cutover.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:pre-cutover-only",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2024-11-15T15:00:00.000Z",
      lastOutboundAt: "2024-12-20T18:00:00.000Z",
      lastActivityAt: "2024-12-20T18:00:00.000Z",
      snippet: "This outbound is still the latest activity before cutover.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:pre-cutover-only");

    expect(detail?.timeline.map((entry) => entry.subject)).toEqual([
      "Older inbound email",
      "Older outbound email",
    ]);
    expect(detail?.timelinePage).toEqual({
      hasMore: false,
      hasHiddenEarlierHistory: false,
      nextCursor: null,
      total: 2,
    });
    expect(detail?.composerReplyContext).toMatchObject({
      subject: "Re: Older inbound email",
    });
  });

  it("shows only-post-cutover contact history without an earlier-history expander", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:post-cutover-only",
      salesforceContactId: "003-post-cutover-only",
      displayName: "Post Cutover Only",
      primaryEmail: "post-cutover-only@example.org",
      primaryPhone: null,
      projectId: "project:post-cutover-only",
      projectName: "Post Cutover Only Project",
      membershipId: "membership:post-cutover-only",
      membershipStatus: "active",
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "post-cutover-only-inbound",
      contactId: "contact:post-cutover-only",
      occurredAt: "2025-01-05T09:00:00.000Z",
      direction: "inbound",
      subject: "Visible inbound email",
      snippet: "This post-cutover history should stay visible.",
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "post-cutover-only-outbound",
      contactId: "contact:post-cutover-only",
      occurredAt: "2025-01-06T11:30:00.000Z",
      direction: "outbound",
      subject: "Visible outbound email",
      snippet: "This is the latest visible post-cutover activity.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:post-cutover-only",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2025-01-05T09:00:00.000Z",
      lastOutboundAt: "2025-01-06T11:30:00.000Z",
      lastActivityAt: "2025-01-06T11:30:00.000Z",
      snippet: "This is the latest visible post-cutover activity.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:post-cutover-only");

    expect(detail?.timeline.map((entry) => entry.subject)).toEqual([
      "Visible inbound email",
      "Visible outbound email",
    ]);
    expect(detail?.timelinePage).toEqual({
      hasMore: false,
      hasHiddenEarlierHistory: false,
      nextCursor: null,
      total: 2,
    });
  });

  it("filters pre-cutover message history out of the composer reply context", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:cutover-reply",
      salesforceContactId: "003-cutover-reply",
      displayName: "Cutover Reply",
      primaryEmail: "cutover-reply@example.org",
      primaryPhone: null,
      projectId: "project:cutover-reply",
      projectName: "Cutover Reply Project",
      membershipId: "membership:cutover-reply",
      membershipStatus: "active",
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "cutover-reply-pre-inbound",
      contactId: "contact:cutover-reply",
      occurredAt: "2024-12-15T15:00:00.000Z",
      direction: "inbound",
      subject: "Only older inbound",
      snippet: "This is the last inbound before full capture.",
    });
    const visibleOutbound = await seedInboxEmailEvent(runtime.context, {
      id: "cutover-reply-visible-outbound",
      contactId: "contact:cutover-reply",
      occurredAt: "2025-02-01T15:00:00.000Z",
      direction: "outbound",
      subject: "Visible outbound",
      snippet: "Visible outbound with no visible inbound to reply to.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:cutover-reply",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2024-12-15T15:00:00.000Z",
      lastOutboundAt: "2025-02-01T15:00:00.000Z",
      lastActivityAt: "2025-02-01T15:00:00.000Z",
      snippet: "Visible outbound with no visible inbound to reply to.",
      lastCanonicalEventId: visibleOutbound.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:cutover-reply");

    expect(detail?.timeline.map((entry) => entry.subject)).toEqual([
      "Visible outbound",
    ]);
    // Pre-cutover inbound is filtered out, but the bar still renders as a
    // fresh-draft entry — synthetic context with empty subject + null
    // threading is the signal the modal uses to title itself
    // "New message to ..." instead of "Re: ...".
    expect(detail?.composerReplyContext).toMatchObject({
      contactId: "contact:cutover-reply",
      subject: "",
      threadId: null,
      inReplyToRfc822: null,
    });
  });

  it("renders the contact rail project row as a single expedition-member anchor with a hover affordance", async () => {
    const detail = await getInboxDetail("contact:sarah-martinez");

    if (detail === null) {
      throw new Error("Expected inbox detail for Sarah Martinez");
    }
    const markup = renderToStaticMarkup(
      createElement(InboxContactRail, {
        contact: detail.contact,
      }),
    );

    expect(markup).toContain(
      'href="https://adventurescientists.lightning.force.com/lightning/r/Expedition_Members__c/a0B-sarah-membership/view"',
    );
    expect(markup).toContain("group-hover:opacity-100");
    expect(markup).not.toContain("↗ Project");
  });

  it("renders the expedition member link for Salesforce-backed past projects", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.settings.projects.setActive(
      "project:killer-whales",
      false,
    );
    const detail = await getInboxDetail("contact:lisa-zhang");

    if (detail === null) {
      throw new Error("Expected inbox detail for Lisa Zhang");
    }
    const markup = renderToStaticMarkup(
      createElement(InboxContactRail, {
        contact: detail.contact,
      }),
    );

    expect(markup).toContain(
      'href="https://adventurescientists.lightning.force.com/lightning/r/Expedition_Members__c/membership%3Alisa%3Asf/view"',
    );
    expect(markup).not.toContain("↗ Project");
  });

  it("keeps a successful membership on an active project in Active Projects", async () => {
    const detail = await getInboxDetail("contact:lisa-zhang");

    expect(detail).not.toBeNull();
    expect(detail?.contact.activeProjects).toHaveLength(1);
    expect(detail?.contact.activeProjects[0]).toMatchObject({
      projectName: "Searching for Killer Whales",
      projectIsActive: true,
      status: "successful",
      statusLabel: "Successful",
    });
    expect(detail?.contact.pastProjects).toHaveLength(0);
  });

  it("keeps all-time project memberships visible even when the membership predates the cutover", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:membership-all-time",
      salesforceContactId: "003-membership-all-time",
      displayName: "Membership All Time",
      primaryEmail: "membership-all-time@example.org",
      primaryPhone: null,
      contactCreatedAt: "2023-06-01T12:00:00.000Z",
      projectId: "project:all-time-membership",
      projectName: "All-Time Membership Project",
      membershipId: "membership:all-time-membership",
      membershipStatus: "successful",
      membershipCreatedAt: "2023-06-01T12:00:00.000Z",
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "membership-all-time-inbound",
      contactId: "contact:membership-all-time",
      occurredAt: "2025-03-01T12:00:00.000Z",
      direction: "inbound",
      subject: "Visible 2025 email",
      snippet: "The timeline should filter events, not memberships.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:membership-all-time",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2025-03-01T12:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2025-03-01T12:00:00.000Z",
      snippet: "The timeline should filter events, not memberships.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:membership-all-time");

    expect(detail?.contact.activeProjects[0]).toMatchObject({
      projectName: "All-Time Membership Project",
      status: "successful",
    });
  });

  it("places inactive memberships in Past Projects regardless of volunteer status", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:ryan-davis",
      salesforceContactId: "003-ryan",
      displayName: "Ryan Davis",
      primaryEmail: "ryan@example.org",
      primaryPhone: null,
      projectId: "project:plastic-free-parks",
      projectName: "Plastic Free Parks 2025",
      membershipId: "membership:ryan:parks",
      salesforceMembershipId: "a0B-ryan-parks",
      membershipStatus: "applied",
      membershipCreatedAt: "2024-02-01T12:00:00.000Z",
    });
    await runtime.context.settings.projects.setActive(
      "project:plastic-free-parks",
      false,
    );
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "ryan-inbound-1",
      contactId: "contact:ryan-davis",
      occurredAt: "2026-04-20T13:00:00.000Z",
      direction: "inbound",
      subject: "Checking project placement",
      snippet: "This project should now be in past projects.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:ryan-davis",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-20T13:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-20T13:00:00.000Z",
      snippet: "This project should now be in past projects.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:ryan-davis");

    expect(detail).not.toBeNull();
    expect(detail?.contact.activeProjects).toHaveLength(0);
    expect(detail?.contact.pastProjects[0]).toMatchObject({
      projectName: "Plastic Free Parks 2025",
      projectIsActive: false,
      status: "applied",
      statusLabel: "Applied",
      expeditionMemberUrl:
        "https://adventurescientists.lightning.force.com/lightning/r/Expedition_Members__c/a0B-ryan-parks/view",
    });
  });

  it("sorts Past Projects by membership createdAt descending", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:past-order",
      salesforceContactId: "003-past-order",
      displayName: "Past Order",
      primaryEmail: "past@example.org",
      primaryPhone: null,
      projectId: "project:older",
      projectName: "Older Project",
      membershipId: "membership:past:older",
      salesforceMembershipId: "a0B-past-older",
      membershipStatus: "lead",
      membershipCreatedAt: "2022-01-01T12:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:past-order",
      salesforceContactId: "003-past-order",
      displayName: "Past Order",
      primaryEmail: "past@example.org",
      primaryPhone: null,
      projectId: "project:newer",
      projectName: "Newer Project",
      membershipId: "membership:past:newer",
      salesforceMembershipId: "a0B-past-newer",
      membershipStatus: "successful",
      membershipCreatedAt: "2025-01-01T12:00:00.000Z",
    });
    await runtime.context.settings.projects.setActive("project:older", false);
    await runtime.context.settings.projects.setActive("project:newer", false);
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "past-order-inbound-1",
      contactId: "contact:past-order",
      occurredAt: "2026-04-22T13:00:00.000Z",
      direction: "inbound",
      subject: "Past sort",
      snippet: "Checking past project order.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:past-order",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-22T13:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-22T13:00:00.000Z",
      snippet: "Checking past project order.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:past-order");

    expect(
      detail?.contact.pastProjects.map((project) => project.projectName),
    ).toEqual(["Newer Project", "Older Project"]);
  });

  it("normalizes the full Salesforce membership-status label surface for rail badges", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const statuses = [
      ["lead", "Lead"],
      ["confirmed", "Confirmed"],
      ["applied", "Applied"],
      ["pending_acceptance", "Pending Acceptance"],
      ["accepted", "Accepted"],
      ["in_training", "In Training"],
      ["trip_planning", "Trip Planning"],
      ["in_the_field", "In the Field"],
      ["returning_gear", "Returning Gear"],
      ["successful", "Successful"],
      ["completed", "Completed"],
      ["denied", "Denied"],
      ["declined", "Declined"],
      ["aborted", "Aborted"],
      ["failed", "Failed"],
      ["waitlist", "Waitlist"],
    ] as const;

    for (const [index, [status]] of statuses.entries()) {
      const projectId = `project:status-${index.toString()}`;
      await seedInboxContact(runtime.context, {
        contactId: "contact:status-labels",
        salesforceContactId: "003-status-labels",
        displayName: "Status Labels",
        primaryEmail: "status@example.org",
        primaryPhone: null,
        projectId,
        projectName: `Status Project ${index.toString()}`,
        membershipId: `membership:status:${index.toString()}`,
        salesforceMembershipId: `a0B-status-${index.toString()}`,
        membershipStatus: status,
        membershipCreatedAt: `202${Math.min(index, 9).toString()}-01-01T00:00:00.000Z`,
      });
      await runtime.context.settings.projects.setActive(projectId, false);
    }

    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "status-labels-inbound-1",
      contactId: "contact:status-labels",
      occurredAt: "2026-04-24T13:00:00.000Z",
      direction: "inbound",
      subject: "Status labels",
      snippet: "Checking status labels.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:status-labels",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-24T13:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-24T13:00:00.000Z",
      snippet: "Checking status labels.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:status-labels");

    expect(detail).not.toBeNull();
    expect(
      new Set(
        detail?.contact.pastProjects.map((project) => project.statusLabel),
      ),
    ).toEqual(new Set(statuses.map(([, label]) => label)));
  });

  it("uses the most recent internal note as the pinned note proxy", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxInternalNoteEvent(runtime.context, {
      id: "sarah-note-older",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-15T09:00:00.000Z",
      body: "Older note body",
      authorDisplayName: "Jordan",
      authorId: "user:jordan",
    });
    await seedInboxInternalNoteEvent(runtime.context, {
      id: "sarah-note-latest",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-15T11:30:00.000Z",
      body: "Latest note body",
      authorDisplayName: "Sam Bowes",
      authorId: "user:sam",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    // The pinned-note timestamp is rendered as a relative label, so assert the
    // content and structure without pinning the exact phrasing.
    expect(detail?.contact.pinnedNote).toMatchObject({
      body: "Latest note body",
      authorLabel: "Sam Bowes",
    });
    expect(detail?.contact.pinnedNote?.createdAtLabel).toMatch(
      /^(?:Just now|\d+(?:[smhdw]|mo|y) ago)$/u,
    );
  });

  it("orders contact rail active projects by latest lifecycle activity and uses short aliases", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:steve-herman",
      salesforceContactId: "003-steve",
      displayName: "Steve Herman",
      primaryEmail: "steve@example.org",
      primaryPhone: null,
      projectId: "project:illegal-timber",
      projectName: "Illegal Timber Tracking",
      projectAlias: "Illegal Timber",
      membershipId: "membership:steve:illegal-timber",
      membershipStatus: "lead",
      membershipCreatedAt: "2026-04-01T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:steve-herman",
      salesforceContactId: "003-steve",
      displayName: "Steve Herman",
      primaryEmail: "steve@example.org",
      primaryPhone: null,
      projectId: "project:whitebark-pine",
      projectName: "WPEF Tracking Whitebark Pine OR WA 2025-2026 2026",
      projectAlias: "Whitebark Pine",
      membershipId: "membership:steve:whitebark",
      membershipStatus: "applied",
      membershipCreatedAt: "2026-04-02T10:00:00.000Z",
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:steve-herman",
      salesforceContactId: "003-steve",
      displayName: "Steve Herman",
      primaryEmail: "steve@example.org",
      primaryPhone: null,
      projectId: "project:passive-acoustic",
      projectName: "Passive Acoustic Monitoring of Pacific Northwest Forests",
      projectAlias: "Passive Acoustic",
      membershipId: "membership:steve:passive-acoustic",
      membershipStatus: "active",
      membershipCreatedAt: "2026-04-03T10:00:00.000Z",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "steve-whitebark-received-training",
      contactId: "contact:steve-herman",
      occurredAt: "2026-04-15T10:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
      projectId: "project:whitebark-pine",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "steve-illegal-signed-up",
      contactId: "contact:steve-herman",
      occurredAt: "2026-04-12T10:00:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
      projectId: "project:illegal-timber",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "steve-passive-submitted-data",
      contactId: "contact:steve-herman",
      occurredAt: "2026-04-20T10:00:00.000Z",
      eventType: "lifecycle.submitted_first_data",
      summary: "Submitted first data",
      projectId: "project:passive-acoustic",
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "steve-detail-inbound-1",
      contactId: "contact:steve-herman",
      occurredAt: "2026-04-20T13:00:00.000Z",
      direction: "inbound",
      subject: "Re: Project recap",
      snippet: "Here is the latest project update.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:steve-herman",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-20T13:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-20T13:00:00.000Z",
      snippet: "Here is the latest project update.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:steve-herman");

    if (detail === null) {
      throw new Error("Expected inbox detail for Steve Herman");
    }

    expect(
      detail.contact.activeProjects.map((project) => project.projectName),
    ).toEqual(["Passive Acoustic", "Whitebark Pine", "Illegal Timber"]);
    expect(
      renderToStaticMarkup(
        createElement(InboxContactRail, {
          contact: detail.contact,
        }),
      ),
    ).not.toContain("WPEF Tracking Whitebark Pine OR WA 2025-2026 2026");
  });

  it("keeps inactive memberships in past projects with their Salesforce membership link", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.settings.projects.setActive(
      "project:killer-whales",
      false,
    );
    const detail = await getInboxDetail("contact:lisa-zhang");

    expect(detail).not.toBeNull();
    expect(detail?.contact.pastProjects[0]).toMatchObject({
      projectIsActive: false,
      status: "successful",
      statusLabel: "Successful",
      crmUrl:
        "https://adventurescientists.lightning.force.com/lightning/r/Project__c/project%3Akiller-whales/view",
      expeditionMemberUrl:
        "https://adventurescientists.lightning.force.com/lightning/r/Expedition_Members__c/membership%3Alisa%3Asf/view",
    });
  });

  it("threads Gmail From, To, and Cc headers into the timeline detail view model", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:shaina-participants",
      salesforceContactId: "003-shaina-participants",
      displayName: "Shaina Dotson",
      primaryEmail: "shaina.dotson@gmail.com",
      primaryPhone: null,
    });
    const latestShainaEvent = await seedInboxEmailEvent(runtime.context, {
      id: "shaina-participants-latest",
      contactId: "contact:shaina-participants",
      occurredAt: "2026-04-22T01:41:44.000Z",
      direction: "outbound",
      subject: "Re: Update on Hex 43191",
      snippet: "Looping Samantha in here as well.",
      bodyTextPreview: "Looping Samantha in here as well.",
      fromHeader: "PNW Project <pnwbio@adventurescientists.org>",
      toHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
      ccHeader:
        "Ricky Jones <ricky@adventurescientists.org>, Samantha Doe <samantha@adventurescientists.org>",
      // The project inbox the send was captured under; it marks pnwbio@ as
      // a project address rather than a colleague's own (D-067).
      projectInboxAlias: "pnwbio@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:shaina-participants",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-22T01:41:44.000Z",
      lastActivityAt: "2026-04-22T01:41:44.000Z",
      snippet: "Looping Samantha in here as well.",
      lastCanonicalEventId: latestShainaEvent.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:shaina-participants");
    const latestEntry = detail?.timeline.at(-1);

    expect(latestEntry).toMatchObject({
      kind: "outbound-email",
      fromHeader: "PNW Project <pnwbio@adventurescientists.org>",
      toHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
      recipientLabel: "Shaina Dotson",
      ccHeader:
        "Ricky Jones <ricky@adventurescientists.org>, Samantha Doe <samantha@adventurescientists.org>",
    });
  });

  it("infers timeline recipient labels from display names, bare emails, and project aliases", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:recipient-labels",
      salesforceContactId: "003-recipient-labels",
      displayName: "Recipient Label",
      primaryEmail: "recipient@example.org",
      primaryPhone: null,
      projectId: "project:pnw-forest",
      projectName: "Pacific Northwest Forest Biodiversity",
      projectAlias: "PNW Forest Biodiversity",
      membershipId: "membership:recipient-labels",
      membershipStatus: "active",
    });
    await runtime.context.settings.aliases.create({
      id: "alias:pnw-forest",
      alias: "pnwbio@adventurescientists.org",
      signature: "",
      projectId: "project:pnw-forest",
      createdAt: new Date("2026-04-20T12:00:00.000Z"),
      updatedAt: new Date("2026-04-20T12:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });
    const displayNameEvent = await seedInboxEmailEvent(runtime.context, {
      id: "recipient-label-display",
      contactId: "contact:recipient-labels",
      occurredAt: "2026-04-22T01:00:00.000Z",
      direction: "outbound",
      subject: "Display recipient",
      snippet: "Display recipient body.",
      bodyTextPreview: "Display recipient body.",
      toHeader: "Display Name <email@example.com>",
    });
    const bareEmailEvent = await seedInboxEmailEvent(runtime.context, {
      id: "recipient-label-bare",
      contactId: "contact:recipient-labels",
      occurredAt: "2026-04-22T01:01:00.000Z",
      direction: "outbound",
      subject: "Bare recipient",
      snippet: "Bare recipient body.",
      bodyTextPreview: "Bare recipient body.",
      toHeader: "email@example.com",
    });
    const projectAliasEvent = await seedInboxEmailEvent(runtime.context, {
      id: "recipient-label-project",
      contactId: "contact:recipient-labels",
      occurredAt: "2026-04-22T01:02:00.000Z",
      direction: "inbound",
      subject: "Project recipient",
      snippet: "Project recipient body.",
      bodyTextPreview: "Project recipient body.",
      fromHeader: "Volunteer <recipient@example.org>",
      toHeader: "pnwbio@adventurescientists.org",
      projectInboxAlias: "pnwbio@adventurescientists.org",
    });
    const missingHeaderEvent = await seedInboxEmailEvent(runtime.context, {
      id: "recipient-label-missing",
      contactId: "contact:recipient-labels",
      occurredAt: "2026-04-22T01:03:00.000Z",
      direction: "inbound",
      subject: "Missing recipient",
      snippet: "Missing recipient body.",
      bodyTextPreview: "Missing recipient body.",
      fromHeader: "Volunteer <recipient@example.org>",
      toHeader: null,
      projectInboxAlias: "pnwbio@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:recipient-labels",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-22T01:03:00.000Z",
      lastOutboundAt: "2026-04-22T01:01:00.000Z",
      lastActivityAt: "2026-04-22T01:03:00.000Z",
      snippet: "Missing recipient body.",
      lastCanonicalEventId: missingHeaderEvent.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:recipient-labels");
    const labelBySubject = new Map(
      detail?.timeline.map((entry) => [entry.subject, entry.recipientLabel]),
    );

    expect(displayNameEvent.canonicalEventId).toBeTruthy();
    expect(bareEmailEvent.canonicalEventId).toBeTruthy();
    expect(projectAliasEvent.canonicalEventId).toBeTruthy();
    expect(labelBySubject.get("Display recipient")).toBe("Display Name");
    expect(labelBySubject.get("Bare recipient")).toBe("email@example.com");
    expect(labelBySubject.get("Project recipient")).toBe(
      "PNW Forest Biodiversity",
    );
    expect(labelBySubject.get("Missing recipient")).toBe(
      "PNW Forest Biodiversity",
    );
  });

  it("labels copied team email as AS team with the sender's first name (D-067)", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:shaina-ricky",
      salesforceContactId: "003-shaina-ricky",
      displayName: "Shaina Dotson",
      primaryEmail: "shaina.dotson@gmail.com",
      primaryPhone: null,
    });
    const latestEvent = await seedInboxEmailEvent(runtime.context, {
      id: "shaina-ricky-latest",
      contactId: "contact:shaina-ricky",
      occurredAt: "2026-04-21T15:47:27.000Z",
      direction: "inbound",
      subject: "Re: Update on Hex 43191",
      snippet: "Hi Shaina, Sorry for the delay.",
      bodyTextPreview: "Hi Shaina, Sorry for the delay.",
      fromHeader: "Ricky Jones <ricky@adventurescientists.org>",
      toHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
      ccHeader: "PNW Forest Biodiversity <pnwbio@adventurescientists.org>",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:shaina-ricky",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-21T15:47:27.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-21T15:47:27.000Z",
      snippet: "Hi Shaina, Sorry for the delay.",
      lastCanonicalEventId: latestEvent.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:shaina-ricky");
    const latestEntry = detail?.timeline.at(-1);

    expect(latestEntry).toMatchObject({
      kind: "inbound-email",
      sideOfBubble: "left",
      actorLabel: "AS team · Ricky",
      fromHeader: "Ricky Jones <ricky@adventurescientists.org>",
      toHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
      ccHeader: "PNW Forest Biodiversity <pnwbio@adventurescientists.org>",
    });
  });

  it("normalizes canonical inbound contact names instead of using inconsistent From headers", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const cases = [
      {
        contactId: "contact:normalized-last-first",
        displayName: "RUTLEDGE, JOE",
        primaryEmail: "last-first@example.org",
        fromHeader: "jrutle <last-first@example.org>",
        expected: "Joe Rutledge",
      },
      {
        contactId: "contact:normalized-all-caps",
        displayName: "JOE RUTLEDGE",
        primaryEmail: "all-caps@example.org",
        fromHeader: "Joe rutledge <all-caps@example.org>",
        expected: "Joe Rutledge",
      },
      {
        contactId: "contact:normalized-lowercase",
        displayName: "Joe rutledge",
        primaryEmail: "lowercase@example.org",
        fromHeader: "JOE RUTLEDGE <lowercase@example.org>",
        expected: "Joe Rutledge",
      },
      {
        contactId: "contact:normalized-username",
        displayName: "jrutle",
        primaryEmail: "username@example.org",
        fromHeader: "JOE RUTLEDGE <username@example.org>",
        expected: "jrutle",
      },
    ] as const;

    for (const entry of cases) {
      await seedInboxContact(runtime.context, {
        contactId: entry.contactId,
        salesforceContactId: null,
        displayName: entry.displayName,
        primaryEmail: entry.primaryEmail,
        primaryPhone: null,
      });
      const latest = await seedInboxEmailEvent(runtime.context, {
        id: `${entry.contactId}-latest`,
        contactId: entry.contactId,
        occurredAt: "2026-04-23T12:00:00.000Z",
        direction: "inbound",
        subject: "Author normalization",
        snippet: "Testing author normalization.",
        bodyTextPreview: "Testing author normalization.",
        fromHeader: entry.fromHeader,
      });
      await seedInboxProjection(runtime.context, {
        contactId: entry.contactId,
        bucket: "New",
        needsFollowUp: false,
        hasUnresolved: false,
        lastInboundAt: "2026-04-23T12:00:00.000Z",
        lastOutboundAt: null,
        lastActivityAt: "2026-04-23T12:00:00.000Z",
        snippet: "Testing author normalization.",
        lastCanonicalEventId: latest.canonicalEventId,
        lastEventType: "communication.email.inbound",
      });
    }

    const detailByContactId = new Map<
      string,
      Awaited<ReturnType<typeof getInboxDetail>>
    >(
      await Promise.all(
        cases.map(async (entry) => {
          const detail = await getInboxDetail(entry.contactId);
          return [entry.contactId, detail] as const;
        }),
      ),
    );

    expect(
      detailByContactId.get("contact:normalized-last-first")?.timeline.at(-1),
    ).toMatchObject({ actorLabel: "Joe Rutledge" });
    expect(
      detailByContactId.get("contact:normalized-all-caps")?.timeline.at(-1),
    ).toMatchObject({ actorLabel: "Joe Rutledge" });
    expect(
      detailByContactId.get("contact:normalized-lowercase")?.timeline.at(-1),
    ).toMatchObject({ actorLabel: "Joe Rutledge" });
    expect(
      detailByContactId.get("contact:normalized-username")?.timeline.at(-1),
    ).toMatchObject({ actorLabel: "jrutle" });
  });

  it("uses a known sender contact record for inbound actor labels when the sender already exists", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:primary-thread",
      salesforceContactId: null,
      displayName: "Primary Thread",
      primaryEmail: "primary-thread@example.org",
      primaryPhone: null,
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:known-sender",
      salesforceContactId: null,
      displayName: "RUTLEDGE, JOE",
      primaryEmail: "joe.sender@example.org",
      primaryPhone: null,
    });
    await runtime.context.repositories.contactIdentities.upsert({
      id: "identity:known-sender-email",
      contactId: "contact:known-sender",
      kind: "email",
      normalizedValue: "joe.sender@example.org",
      isPrimary: true,
      source: "gmail",
      verifiedAt: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "known-sender-inbound",
      contactId: "contact:primary-thread",
      occurredAt: "2026-04-23T13:00:00.000Z",
      direction: "inbound",
      subject: "Known sender",
      snippet: "Known sender body.",
      bodyTextPreview: "Known sender body.",
      fromHeader: "JOE RUTLEDGE <joe.sender@example.org>",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:primary-thread",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-23T13:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-23T13:00:00.000Z",
      snippet: "Known sender body.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:primary-thread");

    expect(detail?.timeline.at(-1)).toMatchObject({
      actorLabel: "Joe Rutledge",
    });
  });

  it("computes email bubble side from the all-time project alias set and leaves SMS unset", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    // Source of truth for bubble-side matching is `project_aliases.alias`
    // (admin-managed inbox emails), NOT `project_dimensions.project_alias`
    // (which is a project label like "PNW Biodiversity"). Seed both: the
    // project rows satisfy the FK from `project_aliases.project_id`, and the
    // alias rows are what `listAllProjectAliases()` reads.
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:active-alias",
      projectName: "Active Alias Project",
      projectAlias: "Active Alias Project",
      source: "salesforce",
      isActive: true,
    });
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:inactive-alias",
      projectName: "Inactive Alias Project",
      projectAlias: "Inactive Alias Project",
      source: "salesforce",
      isActive: false,
    });
    await runtime.context.settings.aliases.create({
      id: "alias:active-bubble",
      alias: "pnwbio@adventurescientists.org",
      signature: "",
      projectId: "project:active-alias",
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });
    await runtime.context.settings.aliases.create({
      id: "alias:inactive-bubble",
      alias: "past-orcas@adventurescientists.org",
      signature: "",
      projectId: "project:inactive-alias",
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });

    const cases = [
      {
        contactId: "contact:active-alias-side",
        displayName: "Active Alias Side",
        primaryEmail: "active-alias-side@example.org",
        direction: "inbound" as const,
        fromHeader: "PNW Bio <PNWBio@AdventureScientists.org>",
        expected: "right" as const,
      },
      {
        contactId: "contact:inactive-alias-side",
        displayName: "Inactive Alias Side",
        primaryEmail: "inactive-alias-side@example.org",
        direction: "outbound" as const,
        fromHeader: "Past Orcas <past-orcas@adventurescientists.org>",
        expected: "right" as const,
      },
      {
        contactId: "contact:staff-personal-side",
        displayName: "Staff Personal Side",
        primaryEmail: "staff-personal-side@example.org",
        direction: "inbound" as const,
        fromHeader: "Samantha <samantha@adventurescientists.org>",
        expected: "left" as const,
      },
      {
        contactId: "contact:external-side",
        displayName: "External Side",
        primaryEmail: "external-side@example.org",
        direction: "inbound" as const,
        fromHeader: "Volunteer <volunteer@example.org>",
        expected: "left" as const,
      },
      {
        contactId: "contact:missing-side",
        displayName: "Missing Side",
        primaryEmail: null,
        direction: "inbound" as const,
        fromHeader: null,
        expected: "left" as const,
      },
      {
        // Mbox-imported outbound: wire-level fromHeader is empty (the
        // mbox importer never preserved From), but project_inbox_alias
        // is populated with the project's alias. Without the
        // mailbox-alias fallback this row would silently render left.
        contactId: "contact:mbox-outbound-side",
        displayName: "Mbox Outbound Side",
        primaryEmail: "mbox-outbound-side@example.org",
        direction: "outbound" as const,
        fromHeader: null,
        projectInboxAlias: "pnwbio@adventurescientists.org",
        expected: "right" as const,
      },
      {
        // Mbox-imported inbound: project_inbox_alias is the *recipient*
        // mailbox, not a sender signal. The fallback MUST be
        // direction-gated; using the alias for an inbound row would
        // flip volunteer replies to the right side.
        contactId: "contact:mbox-inbound-side",
        displayName: "Mbox Inbound Side",
        primaryEmail: "mbox-inbound-side@example.org",
        direction: "inbound" as const,
        fromHeader: null,
        projectInboxAlias: "pnwbio@adventurescientists.org",
        expected: "left" as const,
      },
    ] as const;

    for (const entry of cases) {
      await seedInboxContact(runtime.context, {
        contactId: entry.contactId,
        salesforceContactId: null,
        displayName: entry.displayName,
        primaryEmail: entry.primaryEmail,
        primaryPhone: null,
      });
      const latest = await seedInboxEmailEvent(runtime.context, {
        id: `${entry.contactId}-latest`,
        contactId: entry.contactId,
        occurredAt: "2026-05-01T12:00:00.000Z",
        direction: entry.direction,
        subject: "Bubble side",
        snippet: "Bubble side body.",
        bodyTextPreview: "Bubble side body.",
        fromHeader: entry.fromHeader,
        ...("projectInboxAlias" in entry
          ? { projectInboxAlias: entry.projectInboxAlias }
          : {}),
      });
      await seedInboxProjection(runtime.context, {
        contactId: entry.contactId,
        bucket: entry.direction === "inbound" ? "New" : "Opened",
        needsFollowUp: false,
        hasUnresolved: false,
        lastInboundAt:
          entry.direction === "inbound" ? "2026-05-01T12:00:00.000Z" : null,
        lastOutboundAt:
          entry.direction === "outbound" ? "2026-05-01T12:00:00.000Z" : null,
        lastActivityAt: "2026-05-01T12:00:00.000Z",
        snippet: "Bubble side body.",
        lastCanonicalEventId: latest.canonicalEventId,
        lastEventType:
          entry.direction === "inbound"
            ? "communication.email.inbound"
            : "communication.email.outbound",
      });
    }

    for (const entry of cases) {
      const detail = await getInboxDetail(entry.contactId);
      expect(detail?.timeline.at(-1)).toMatchObject({
        sideOfBubble: entry.expected,
      });
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:sms-side",
      salesforceContactId: null,
      displayName: "SMS Side",
      primaryEmail: null,
      primaryPhone: "+15550000010",
    });
    await seedInboxSmsEvent(runtime.context, {
      id: "sms-side",
      contactId: "contact:sms-side",
      occurredAt: "2026-05-01T13:00:00.000Z",
      direction: "outbound",
      summary: "SMS body.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:sms-side",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-05-01T13:00:00.000Z",
      lastActivityAt: "2026-05-01T13:00:00.000Z",
      snippet: "SMS body.",
      lastCanonicalEventId: "event:sms-side",
      lastEventType: "communication.sms.outbound",
    });

    const smsDetail = await getInboxDetail("contact:sms-side");
    expect(smsDetail?.timeline.at(-1)).toMatchObject({
      kind: "outbound-sms",
      sideOfBubble: undefined,
    });
  });

  it("marks staff-sent email as AS team on the left and internal mail as Internal (D-067)", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:d067",
      projectName: "D-067 Project",
      projectAlias: "D-067 Project",
      source: "salesforce",
      isActive: true,
    });
    await runtime.context.settings.aliases.create({
      id: "alias:d067",
      alias: "pnwbio@adventurescientists.org",
      signature: "",
      projectId: "project:d067",
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });

    const cases = [
      {
        // Volunteer page: a colleague writes to the volunteer from their
        // own address. Captured as outbound, but it is not a reply.
        contactId: "contact:d067-staff-to-volunteer",
        primaryEmail: "maya.volunteer@example.org",
        direction: "outbound" as const,
        fromHeader: "Lila Sadler <lila@adventurescientists.org>",
        toHeader: "Maya <maya.volunteer@example.org>",
        ccHeader: null,
        expected: {
          kind: "inbound-email",
          sideOfBubble: "left",
          actorLabel: "AS team · Lila",
          senderRole: "staff",
        },
        internal: false,
      },
      {
        // Volunteer page: two colleagues talk with the volunteer cc'd.
        contactId: "contact:d067-volunteer-cc",
        primaryEmail: "ravi.volunteer@example.org",
        direction: "inbound" as const,
        fromHeader: "\"Sadler, Lila\" <lila@adventurescientists.org>",
        toHeader: "Chrissy <chrissy@adventurescientists.org>",
        ccHeader: "Ravi <ravi.volunteer@example.org>",
        expected: {
          kind: "inbound-email",
          sideOfBubble: "left",
          actorLabel: "AS team · Lila",
          senderRole: "staff",
        },
        internal: false,
      },
      {
        // Staff page: colleague to colleague, no outside participant.
        contactId: "contact:d067-staff-page",
        primaryEmail: "chrissy@adventurescientists.org",
        direction: "inbound" as const,
        fromHeader: "Lila Sadler <lila@adventurescientists.org>",
        toHeader: "Chrissy <chrissy@adventurescientists.org>",
        ccHeader: "PNW Bio <pnwbio@adventurescientists.org>",
        expected: {
          kind: "inbound-email",
          sideOfBubble: "left",
          actorLabel: "AS team · Lila",
          senderRole: "staff",
          isInternal: true,
        },
        internal: true,
      },
      {
        // A project alias is an operator reply: right side, no AS team.
        contactId: "contact:d067-alias-sender",
        primaryEmail: "noor.volunteer@example.org",
        direction: "outbound" as const,
        fromHeader: "PNW Bio <pnwbio@adventurescientists.org>",
        toHeader: "Noor <noor.volunteer@example.org>",
        ccHeader: null,
        expected: {
          kind: "outbound-email",
          sideOfBubble: "right",
          senderRole: "project",
        },
        internal: false,
      },
      {
        // A staff member's personal Gmail is an outside sender.
        contactId: "contact:d067-personal-gmail",
        primaryEmail: "lila.personal@gmail.com",
        direction: "inbound" as const,
        fromHeader: "Lila Sadler <lila.personal@gmail.com>",
        toHeader: "PNW Bio <pnwbio@adventurescientists.org>",
        ccHeader: null,
        expected: {
          kind: "inbound-email",
          sideOfBubble: "left",
          senderRole: "external",
        },
        internal: false,
      },
    ] as const;

    for (const entry of cases) {
      await seedInboxContact(runtime.context, {
        contactId: entry.contactId,
        salesforceContactId: null,
        displayName: entry.contactId,
        primaryEmail: entry.primaryEmail,
        primaryPhone: null,
      });
      const latest = await seedInboxEmailEvent(runtime.context, {
        id: `${entry.contactId}-latest`,
        contactId: entry.contactId,
        occurredAt: "2026-05-01T12:00:00.000Z",
        direction: entry.direction,
        subject: "Field kit",
        snippet: "Field kit body.",
        bodyTextPreview: "Field kit body.",
        fromHeader: entry.fromHeader,
        toHeader: entry.toHeader,
        ccHeader: entry.ccHeader,
      });
      await seedInboxProjection(runtime.context, {
        contactId: entry.contactId,
        bucket: entry.direction === "inbound" ? "New" : "Opened",
        needsFollowUp: false,
        hasUnresolved: false,
        lastInboundAt:
          entry.direction === "inbound" ? "2026-05-01T12:00:00.000Z" : null,
        lastOutboundAt:
          entry.direction === "outbound" ? "2026-05-01T12:00:00.000Z" : null,
        lastActivityAt: "2026-05-01T12:00:00.000Z",
        snippet: "Field kit body.",
        lastCanonicalEventId: latest.canonicalEventId,
        lastEventType:
          entry.direction === "inbound"
            ? "communication.email.inbound"
            : "communication.email.outbound",
      });
    }

    for (const entry of cases) {
      const detail = await getInboxDetail(entry.contactId);
      const last = detail?.timeline.at(-1);
      expect(last, entry.contactId).toMatchObject(entry.expected);
      expect(last?.isInternal === true, entry.contactId).toBe(entry.internal);
      if (entry.expected.senderRole !== "staff") {
        expect(last?.actorLabel.startsWith("AS team"), entry.contactId).toBe(
          false,
        );
      }
    }

    // B5: a volunteer row whose latest message came from a colleague says
    // so; staff rows and alias sends get no prefix.
    const rows = [
      ...(await getInboxList("inbox")).items,
      ...(await getInboxList("sent")).items,
    ];
    const snippetFor = (contactId: string) =>
      rows.find((row) => row.contactId === contactId)?.snippet;
    expect(snippetFor("contact:d067-staff-to-volunteer")).toBe(
      "AS team · Lila: Field kit body.",
    );
    expect(snippetFor("contact:d067-volunteer-cc")).toBe(
      "AS team · Lila: Field kit body.",
    );
    expect(snippetFor("contact:d067-staff-page")).toBe("Field kit body.");
    expect(snippetFor("contact:d067-alias-sender")).toBe("Field kit body.");
    expect(snippetFor("contact:d067-personal-gmail")).toBe("Field kit body.");

    const volunteerPage = await getInboxDetail(
      "contact:d067-staff-to-volunteer",
    );
    const participantRows = volunteerPage?.timeline.at(-1)?.participantRows;
    expect(participantRows?.find((row) => row.label === "To")).toMatchObject({
      email: "maya.volunteer@example.org",
    });
  });

  it("preserves Stage 1 timeline families instead of flattening them into generic system events", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-10T09:00:00.000Z",
      activityType: "sent",
      campaignName: "Spring Kickoff",
      snippet: "Welcome to the new field season.",
    });
    await seedInboxAutoEmailEvent(runtime.context, {
      id: "sarah-auto-email-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-11T09:00:00.000Z",
      subject: "Training confirmation",
      snippet: "You are confirmed for training.",
    });
    await seedInboxAutoSmsEvent(runtime.context, {
      id: "sarah-auto-sms-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-11T12:00:00.000Z",
      messageTextPreview: "Automated SMS reminder body",
    });
    await seedInboxCampaignSmsEvent(runtime.context, {
      id: "sarah-campaign-sms-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T09:00:00.000Z",
      campaignName: "Field Reminder",
      messageTextPreview: "Field reminder text",
    });
    await seedInboxInternalNoteEvent(runtime.context, {
      id: "sarah-note-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T12:00:00.000Z",
      body: "Prefers SMS check-ins before training.",
      authorDisplayName: "Jordan",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-lifecycle-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-09T09:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training materials",
      projectId: "project:amazon-basin",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail).not.toBeNull();
    expect(detail?.timeline.map((entry) => entry.kind)).toEqual([
      "system-event",
      "outbound-campaign-email",
      "outbound-auto-email",
      "outbound-auto-sms",
      "outbound-campaign-sms",
      "internal-note",
      "outbound-email",
      "inbound-email",
    ]);
    expect(detail?.timeline[1]).toMatchObject({
      kind: "outbound-campaign-email",
      subject: "Spring Kickoff",
      body: "Welcome to the new field season.",
    });
    expect(detail?.timeline[2]).toMatchObject({
      kind: "outbound-auto-email",
      subject: "Training confirmation",
      body: "You are confirmed for training.",
      isPreview: true,
    });
    expect(detail?.timeline[3]).toMatchObject({
      kind: "outbound-auto-sms",
      subject: null,
      body: "Automated SMS reminder body",
      isPreview: true,
    });
    expect(detail?.timeline[4]).toMatchObject({
      kind: "outbound-campaign-sms",
      subject: "Field reminder text",
      body: "Field reminder text",
      isPreview: true,
    });
    expect(detail?.timeline[5]).toMatchObject({
      kind: "internal-note",
      actorLabel: "Jordan",
      body: "Prefers SMS check-ins before training.",
    });
    expect(detail?.contact.recentActivity).toHaveLength(1);
    expect(detail?.contact.recentActivity[0]).toMatchObject({
      id: "timeline:sarah-lifecycle-1",
      label: "Received training - Amazon Basin Research",
      occurredAtLabel: "Apr 9",
    });
  });

  it("renders automated email ledger sends as automated timeline rows without changing inbox state", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxAutomatedEmailLedgerEvent(runtime.context, {
      id: "sarah-automated-ledger-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-13T09:00:00.000Z",
      subject: "Trip details",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(
      detail?.timeline.find(
        (entry) =>
          entry.id === "timeline:automated-email:sarah-automated-ledger-1",
      ),
    ).toMatchObject({
      kind: "outbound-auto-email",
      body: "Automated email sent",
      isUnread: false,
    });
    expect(detail?.bucket).toBe("new");
    expect(detail?.isUnread).toBe(true);
  });

  it("uses short project aliases in lifecycle timeline bodies and project activity labels", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:amazon-basin",
      projectName: "Amazon Basin Research",
      projectAlias: "Amazon Basin",
      source: "salesforce",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-lifecycle-alias",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-09T09:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training materials",
      projectId: "project:amazon-basin",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");
    const lifecycleEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-lifecycle-alias",
    );

    expect(lifecycleEntry).toMatchObject({
      kind: "system-event",
      body: "Received training for Amazon Basin",
    });
    expect(detail?.contact.recentActivity).toMatchObject([
      {
        label: "Received training - Amazon Basin",
      },
    ]);
  });

  it("builds right-rail lifecycle activity in visible lifecycle order within the active project", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-signed-up",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-08T09:00:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-received-training",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-09T09:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-completed-training",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-10T09:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-submitted-first-data",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-11T09:00:00.000Z",
      eventType: "lifecycle.submitted_first_data",
      summary: "Submitted first data",
      projectId: "project:amazon-basin",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail?.contact.recentActivity.map((entry) => entry.label)).toEqual([
      "Submitted first data - Amazon Basin Research",
      "Completed training - Amazon Basin Research",
      "Received training - Amazon Basin Research",
      "Signed up - Amazon Basin Research",
    ]);
    expect(
      detail?.contact.recentActivity.map((entry) => entry.occurredAtLabel),
    ).toEqual(["Apr 11", "Apr 10", "Apr 9", "Apr 8"]);
    expect(
      detail?.contact.recentActivity.map((entry) => entry.isMostRecent),
    ).toEqual([true, false, false, false]);
  });

  it("returns all lifecycle activity items and does not hard-cap the rail feed at five", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-activity-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-06T09:00:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-activity-2",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-07T09:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-activity-3",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-08T09:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-activity-4",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-09T09:00:00.000Z",
      eventType: "lifecycle.submitted_first_data",
      summary: "Submitted first data",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-activity-5",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-10T09:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-activity-6",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-11T09:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
      projectId: "project:amazon-basin",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail?.contact.recentActivity).toHaveLength(6);
    expect(detail?.contact.recentActivity.map((entry) => entry.label)).toEqual([
      "Completed training - Amazon Basin Research",
      "Received training - Amazon Basin Research",
      "Submitted first data - Amazon Basin Research",
      "Completed training - Amazon Basin Research",
      "Received training - Amazon Basin Research",
      "Signed up - Amazon Basin Research",
    ]);
  });

  it("shows only the lifecycle milestones that exist for a contact", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-partial-signed-up",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-08T09:00:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-partial-completed-training",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-10T09:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
      projectId: "project:amazon-basin",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail?.contact.recentActivity.map((entry) => entry.label)).toEqual([
      "Completed training - Amazon Basin Research",
      "Signed up - Amazon Basin Research",
    ]);
  });

  it("orders rail lifecycle events by calendar day asc + canonical ordinal asc within day", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxLifecycleEvent(runtime.context, {
      id: "heidi-received-training",
      contactId: "contact:sarah-martinez",
      occurredAt: "2025-10-27T12:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "heidi-completed-training",
      contactId: "contact:sarah-martinez",
      occurredAt: "2025-10-27T16:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "heidi-signed-up",
      contactId: "contact:sarah-martinez",
      occurredAt: "2025-10-28T00:00:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "heidi-first-data",
      contactId: "contact:sarah-martinez",
      occurredAt: "2025-11-21T12:00:00.000Z",
      eventType: "lifecycle.submitted_first_data",
      summary: "Submitted first data",
      projectId: "project:amazon-basin",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    // Rail renders newest-first. Underlying sort is by calendar day (the
    // Salesforce date for date-only milestones, the Mountain Time day for
    // timed ones) with a canonical-ordinal tiebreak, then reversed for
    // display. Sign-up at 2025-10-28T00:00Z is Oct 27, 6 PM MT: same day as
    // the training milestones, and first in the journey.
    expect(detail?.contact.recentActivity.map((entry) => entry.label)).toEqual([
      "Submitted first data - Amazon Basin Research",
      "Completed training - Amazon Basin Research",
      "Received training - Amazon Basin Research",
      "Signed up - Amazon Basin Research",
    ]);
  });

  it("uses canonical lifecycle order for milestones that share the same UTC day in both rail and timeline", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxLifecycleEvent(runtime.context, {
      id: "same-day-received-training",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-08T09:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "same-day-signed-up",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-08T17:00:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
      projectId: "project:amazon-basin",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "same-day-completed-training",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-09T08:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
      projectId: "project:amazon-basin",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail?.contact.recentActivity.map((entry) => entry.label)).toEqual([
      "Completed training - Amazon Basin Research",
      "Received training - Amazon Basin Research",
      "Signed up - Amazon Basin Research",
    ]);
    // Filter to lifecycle pills only — the shared runtime seeds non-lifecycle
    // sarah events that are unrelated to this same-day-canonical-order check.
    expect(
      detail?.timeline
        .filter((entry) => entry.kind === "system-event")
        .map((entry) => entry.id),
    ).toEqual([
      "timeline:same-day-signed-up",
      "timeline:same-day-received-training",
      "timeline:same-day-completed-training",
    ]);
  });

  it("keeps the incident timeline strictly chronological across fixed seed permutations", async () => {
    const permutations = [
      [
        "receivedTraining",
        "inbound1559",
        "outbound1632",
        "inbound1645",
        "signedUp",
        "automated1655",
      ],
      [
        "signedUp",
        "outbound1632",
        "receivedTraining",
        "automated1655",
        "inbound1559",
        "inbound1645",
      ],
      [
        "automated1655",
        "inbound1645",
        "inbound1559",
        "signedUp",
        "outbound1632",
        "receivedTraining",
      ],
      [
        "inbound1559",
        "signedUp",
        "inbound1645",
        "receivedTraining",
        "automated1655",
        "outbound1632",
      ],
    ] as const satisfies readonly (readonly TimelineOrderingIncidentEntryKey[])[];

    for (const [index, permutation] of permutations.entries()) {
      const contactId = `contact:timeline-order-${index.toString()}`;
      await seedTimelineOrderingContact({
        contactId,
        insertionOrder: permutation,
      });

      const detail = await getInboxDetail(contactId);

      // "Received training" only has a date (stored at 12:00Z). It opens its
      // day but never precedes a same-day sign-up, so it sits right after
      // the 16:46 sign-up.
      expect(detail?.timeline.map((entry) => entry.id)).toEqual([
        `timeline:${contactId}-inbound-1559`,
        `timeline:${contactId}-outbound-1632`,
        `timeline:${contactId}-inbound-1645`,
        `timeline:${contactId}-signed-up`,
        `timeline:${contactId}-received-training`,
        `timeline:${contactId}-automated-1655`,
      ]);
    }
  });

  it("reorders adjacent same-day lifecycle runs in journey order when their timestamps match", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const contactId = "contact:adjacent-lifecycle-run";
    await seedInboxContact(runtime.context, {
      contactId,
      salesforceContactId: null,
      displayName: "Adjacent Lifecycle Run",
      primaryEmail: "adjacent-lifecycle-run@example.org",
      primaryPhone: null,
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "adjacent-lifecycle-run-training",
      contactId,
      occurredAt: "2026-07-22T12:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "adjacent-lifecycle-run-signed-up",
      contactId,
      occurredAt: "2026-07-22T12:00:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "adjacent-lifecycle-run-completed",
      contactId,
      occurredAt: "2026-07-22T12:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
    });
    await seedInboxProjection(runtime.context, {
      contactId,
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: null,
      lastActivityAt: "2026-07-22T12:00:00.000Z",
      snippet: "Completed training",
      lastCanonicalEventId: "event:adjacent-lifecycle-run-completed",
      lastEventType: "lifecycle.completed_training",
    });

    const detail = await getInboxDetail(contactId);

    expect(detail?.timeline.map((entry) => entry.id)).toEqual([
      "timeline:adjacent-lifecycle-run-signed-up",
      "timeline:adjacent-lifecycle-run-training",
      "timeline:adjacent-lifecycle-run-completed",
    ]);
  });

  it("places a date-only training completion after the same-day training reminder it answered", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    // Zach-like case (QA audit 2026-12-18, pattern 4): Salesforce only knows
    // the completion DATE, stored at the 12:00Z placeholder. The reminder
    // really went out at 10:00 MT, before he finished.
    const contactId = "contact:date-only-reminder";
    await seedInboxContact(runtime.context, {
      contactId,
      salesforceContactId: null,
      displayName: "Date Only Reminder",
      primaryEmail: "date-only-reminder@example.org",
      primaryPhone: null,
    });
    await seedInboxAutoEmailEvent(runtime.context, {
      id: "date-only-reminder-email",
      contactId,
      occurredAt: "2026-12-14T17:00:32.000Z",
      subject: "Your Whitebark Pine Training Misses You!",
      snippet: "Pick up where you left off.",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "date-only-reminder-completed",
      contactId,
      occurredAt: "2026-12-14T12:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
    });
    await seedInboxProjection(runtime.context, {
      contactId,
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-12-14T17:00:32.000Z",
      lastActivityAt: "2026-12-14T17:00:32.000Z",
      snippet: "Completed training",
      lastCanonicalEventId: "event:date-only-reminder-email",
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail(contactId);

    expect(detail?.timeline.map((entry) => entry.id)).toEqual([
      "timeline:date-only-reminder-email",
      "timeline:date-only-reminder-completed",
    ]);
  });

  it("keeps a same-day sign-up before date-only training milestones and the email they triggered", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    // All on Oct 27 in Mountain Time. Sign-up has a real time (7:30 PM MT,
    // already Oct 28 in UTC); the training milestones only have dates, one
    // at each placeholder time used by capture (00:00Z and 12:00Z).
    const contactId = "contact:date-only-signup";
    await seedInboxContact(runtime.context, {
      contactId,
      salesforceContactId: null,
      displayName: "Date Only Signup",
      primaryEmail: "date-only-signup@example.org",
      primaryPhone: null,
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "date-only-signup-completed",
      contactId,
      occurredAt: "2025-10-27T00:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "date-only-signup-received",
      contactId,
      occurredAt: "2025-10-27T12:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "date-only-signup-signed-up",
      contactId,
      occurredAt: "2025-10-28T01:30:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
    });
    await seedInboxAutoEmailEvent(runtime.context, {
      id: "date-only-signup-training-email",
      contactId,
      occurredAt: "2025-10-28T01:31:00.000Z",
      subject: "Application Received — Start Your Training Now!",
      snippet: "Here is your training link.",
    });
    await seedInboxProjection(runtime.context, {
      contactId,
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2025-10-28T01:31:00.000Z",
      lastActivityAt: "2025-10-28T01:31:00.000Z",
      snippet: "Completed training",
      lastCanonicalEventId: "event:date-only-signup-training-email",
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail(contactId);

    expect(detail?.timeline.map((entry) => entry.id)).toEqual([
      "timeline:date-only-signup-signed-up",
      "timeline:date-only-signup-received",
      "timeline:date-only-signup-training-email",
      "timeline:date-only-signup-completed",
    ]);
    expect(detail?.contact.recentActivity.map((entry) => entry.label)).toEqual([
      "Completed training",
      "Received training",
      "Signed up",
    ]);
  });

  it("labels date-only lifecycle milestones with their Salesforce date and no time", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T18:00:00.000Z"));

    const contactId = "contact:date-only-label";
    await seedInboxContact(runtime.context, {
      contactId,
      salesforceContactId: null,
      displayName: "Date Only Label",
      primaryEmail: "date-only-label@example.org",
      primaryPhone: null,
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "date-only-label-noon",
      contactId,
      occurredAt: "2026-12-15T12:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
    });
    // 00:00Z is the previous evening in Mountain Time; the date must not
    // slip back to Oct 26.
    await seedInboxLifecycleEvent(runtime.context, {
      id: "date-only-label-midnight",
      contactId,
      occurredAt: "2025-10-27T00:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
    });
    await seedInboxProjection(runtime.context, {
      contactId,
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: null,
      lastActivityAt: "2026-12-15T12:00:00.000Z",
      snippet: "Completed training",
      lastCanonicalEventId: "event:date-only-label-noon",
      lastEventType: "lifecycle.completed_training",
    });

    const detail = await getInboxDetail(contactId);

    expect(
      detail?.timeline.map((entry) => ({
        id: entry.id,
        occurredAtLabel: entry.occurredAtLabel,
        isDateOnly: entry.isDateOnly,
      })),
    ).toEqual([
      {
        id: "timeline:date-only-label-midnight",
        occurredAtLabel: "Oct 27, 2025",
        isDateOnly: true,
      },
      {
        id: "timeline:date-only-label-noon",
        occurredAtLabel: "Dec 15",
        isDateOnly: true,
      },
    ]);
  });

  it("keeps date-only lifecycle chips after a same-day sign-up and does not reorder across days", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const emailGapContactId = "contact:lifecycle-email-gap";
    await seedInboxContact(runtime.context, {
      contactId: emailGapContactId,
      salesforceContactId: null,
      displayName: "Lifecycle Email Gap",
      primaryEmail: "lifecycle-email-gap@example.org",
      primaryPhone: null,
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "lifecycle-email-gap-training",
      contactId: emailGapContactId,
      occurredAt: "2026-07-22T12:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "lifecycle-email-gap-email",
      contactId: emailGapContactId,
      occurredAt: "2026-07-22T15:59:00.000Z",
      direction: "inbound",
      subject: "Checking timing",
      snippet: "Checking timing.",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "lifecycle-email-gap-signed-up",
      contactId: emailGapContactId,
      occurredAt: "2026-07-22T16:46:23.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
    });
    await seedInboxProjection(runtime.context, {
      contactId: emailGapContactId,
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-07-22T15:59:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-07-22T16:46:23.000Z",
      snippet: "Signed up",
      lastCanonicalEventId: "event:lifecycle-email-gap-signed-up",
      lastEventType: "lifecycle.signed_up",
    });

    const emailGapDetail = await getInboxDetail(emailGapContactId);

    // Date-only "Received training" follows the same-day sign-up.
    expect(emailGapDetail?.timeline.map((entry) => entry.id)).toEqual([
      "timeline:lifecycle-email-gap-email",
      "timeline:lifecycle-email-gap-signed-up",
      "timeline:lifecycle-email-gap-training",
    ]);

    const differentDayContactId = "contact:lifecycle-different-day";
    await seedInboxContact(runtime.context, {
      contactId: differentDayContactId,
      salesforceContactId: null,
      displayName: "Lifecycle Different Day",
      primaryEmail: "lifecycle-different-day@example.org",
      primaryPhone: null,
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "lifecycle-different-day-training",
      contactId: differentDayContactId,
      occurredAt: "2026-07-21T12:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "lifecycle-different-day-signed-up",
      contactId: differentDayContactId,
      occurredAt: "2026-07-22T12:00:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
    });
    await seedInboxProjection(runtime.context, {
      contactId: differentDayContactId,
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: null,
      lastActivityAt: "2026-07-22T12:00:00.000Z",
      snippet: "Signed up",
      lastCanonicalEventId: "event:lifecycle-different-day-signed-up",
      lastEventType: "lifecycle.signed_up",
    });

    const differentDayDetail = await getInboxDetail(differentDayContactId);

    expect(differentDayDetail?.timeline.map((entry) => entry.id)).toEqual([
      "timeline:lifecycle-different-day-training",
      "timeline:lifecycle-different-day-signed-up",
    ]);
  });

  it("formats lifecycle rail dates by UTC calendar day to avoid midnight drift", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-midnight-lifecycle",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-09T00:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Received training",
      projectId: "project:amazon-basin",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail?.contact.recentActivity).toMatchObject([
      {
        label: "Received training - Amazon Basin Research",
        occurredAtLabel: "Apr 9",
      },
    ]);
  });

  it("falls back to expeditionName when projectName is unavailable", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.context.repositories.expeditionDimensions.upsert({
      expeditionId: "expedition:amazon-fallback",
      projectId: null,
      expeditionName: "Amazon Basin Expedition",
      source: "salesforce",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-expedition-only",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-10T09:00:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Completed training",
      expeditionId: "expedition:amazon-fallback",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail?.contact.recentActivity).toMatchObject([
      {
        label: "Completed training - Amazon Basin Expedition",
      },
    ]);
  });

  it("renders the milestone alone when lifecycle activity has no project context", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxLifecycleEvent(runtime.context, {
      id: "sarah-no-context",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-10T09:00:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Signed up",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");

    expect(detail?.contact.recentActivity).toMatchObject([
      {
        label: "Signed up",
      },
    ]);
  });

  it("shows an empty project-activity state for non-volunteer contacts without lifecycle events", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxEmailOnlyContact(runtime, {
      contactId: "contact:morgan-sponsor",
      displayName: "Morgan Sponsor",
      salesforceContactId: null,
      subject: "Sponsorship follow-up",
      snippet: "Checking on the sponsorship paperwork timeline.",
      occurredAt: "2026-04-15T10:00:00.000Z",
    });

    const detail = await getInboxDetail("contact:morgan-sponsor");
    if (detail === null) {
      throw new Error("Expected inbox detail for non-volunteer contact");
    }

    expect(detail.contact.recentActivity).toEqual([]);
    expect(detail.contact.volunteerId).toEqual("contact:morgan-sponsor");
    expect(
      renderToStaticMarkup(
        createElement(InboxContactRail, {
          contact: detail.contact,
        }),
      ),
    ).toContain("No project activity recorded.");
  });

  it("highlights the most recent project-activity dot and date in the rail", async () => {
    const detail = await getInboxDetail("contact:sarah-martinez");

    if (detail === null) {
      throw new Error("Expected inbox detail for Sarah Martinez");
    }

    const markup = renderToStaticMarkup(
      createElement(InboxContactRail, {
        contact: {
          ...detail.contact,
          recentActivity: [
            {
              id: "recent-1",
              label: "Signed up - Amazon Basin",
              occurredAtLabel: "Apr 8",
            },
            {
              id: "recent-2",
              label: "Submitted first data - Amazon Basin",
              occurredAtLabel: "Apr 11",
              isMostRecent: true,
            },
          ],
        },
      }),
    );

    expect(markup).toContain("border-sky-500 bg-sky-500");
    expect(markup).toContain("text-[11px] text-slate-700");
    expect(markup).toContain("text-[11px] text-slate-400");
  });

  it("does not borrow email or broadcast timeline entries when no lifecycle activity exists", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "lisa-campaign-email-1",
      contactId: "contact:lisa-zhang",
      occurredAt: "2026-04-15T09:00:00.000Z",
      activityType: "opened",
      campaignName: "Spring Kickoff",
      snippet: "Opened the kickoff broadcast.",
    });

    const detail = await getInboxDetail("contact:lisa-zhang");

    expect(
      detail?.timeline.some(
        (entry) => entry.kind === "outbound-campaign-email",
      ),
    ).toBe(true);
    expect(
      detail?.timeline.some((entry) => entry.kind === "outbound-email"),
    ).toBe(true);
    expect(detail?.contact.recentActivity).toEqual([]);
  });

  it("keeps Salesforce outbound email in the 1:1 contract unless canon explicitly marks it auto", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxSalesforceOutboundEmailEvent(runtime.context, {
      id: "sarah-salesforce-null-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-10T06:00:00.000Z",
      subject: "Logged Salesforce follow-up",
      snippet: "Logged Salesforce follow-up body.",
      messageKind: null,
    });
    await seedInboxSalesforceOutboundEmailEvent(runtime.context, {
      id: "sarah-salesforce-one-to-one-1",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-10T07:00:00.000Z",
      subject: "Explicit Salesforce one-to-one",
      snippet: "Explicit Salesforce one-to-one body.",
      messageKind: "one_to_one",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");
    const nullClassifiedEntry = detail?.timeline.find(
      (entry) => entry.subject === "Logged Salesforce follow-up",
    );
    const explicitOneToOneEntry = detail?.timeline.find(
      (entry) => entry.subject === "Explicit Salesforce one-to-one",
    );

    expect(nullClassifiedEntry).toMatchObject({
      kind: "outbound-email",
      actorLabel: "Adventure Scientists",
      channel: "email",
      body: "Logged Salesforce follow-up body.",
    });
    expect(explicitOneToOneEntry).toMatchObject({
      kind: "outbound-email",
      actorLabel: "Adventure Scientists",
      channel: "email",
      body: "Explicit Salesforce one-to-one body.",
    });
    expect(
      detail?.timeline
        .filter((entry) => entry.kind === "outbound-auto-email")
        .map((entry) => entry.subject),
    ).not.toEqual(
      expect.arrayContaining([
        "Logged Salesforce follow-up",
        "Explicit Salesforce one-to-one",
      ]),
    );
  });

  it("keeps Salesforce-backed list subjects aligned with detail entries", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const latestSalesforceEvent = await seedInboxSalesforceOutboundEmailEvent(
      runtime.context,
      {
        id: "sarah-salesforce-latest",
        contactId: "contact:sarah-martinez",
        occurredAt: "2026-04-15T08:00:00.000Z",
        subject: "Logged Salesforce follow-up",
        snippet: "Logged Salesforce follow-up body.",
        messageKind: "one_to_one",
      },
    );

    await seedInboxProjection(runtime.context, {
      contactId: "contact:sarah-martinez",
      bucket: "Opened",
      needsFollowUp: true,
      hasUnresolved: false,
      lastInboundAt: "2026-04-14T13:00:00.000Z",
      lastOutboundAt: "2026-04-15T08:00:00.000Z",
      lastActivityAt: "2026-04-15T08:00:00.000Z",
      snippet: "Logged Salesforce follow-up body.",
      lastCanonicalEventId: latestSalesforceEvent.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const list = await getInboxList();
    const detail = await getInboxDetail("contact:sarah-martinez");
    const row = list.items.find(
      (item) => item.contactId === "contact:sarah-martinez",
    );
    const entry = detail?.timeline.find(
      (timelineEntry) =>
        timelineEntry.subject === "Logged Salesforce follow-up",
    );

    expect(row).toMatchObject({
      latestSubject: "Logged Salesforce follow-up",
      snippet: "Logged Salesforce follow-up body.",
    });
    expect(entry).toMatchObject({
      kind: "outbound-email",
      body: "Logged Salesforce follow-up body.",
      isPreview: true,
    });
  });

  it("sanitizes legacy Salesforce email previews and uses the inbox projection as the newest-entry fallback", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const latestLegacyEvent = await seedInboxLegacySalesforceOutboundEmailEvent(
      runtime.context,
      {
        id: "sarah-salesforce-legacy-latest",
        contactId: "contact:sarah-martinez",
        occurredAt: "2026-04-15T09:00:00.000Z",
        messageKind: null,
      },
    );
    await seedInboxLegacySalesforceOutboundEmailEvent(runtime.context, {
      id: "sarah-salesforce-legacy-older",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-15T08:00:00.000Z",
      messageKind: null,
    });

    await seedInboxProjection(runtime.context, {
      contactId: "contact:sarah-martinez",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-14T13:00:00.000Z",
      lastOutboundAt: "2026-04-15T09:00:00.000Z",
      lastActivityAt: "2026-04-15T09:00:00.000Z",
      snippet: [
        "From: sarah@example.org",
        "Recipients: alison@example.org",
        "",
        "Subject: Re: Field schedule",
        "Body:",
        "Here is the updated field schedule.",
        "",
        "On Tue, Apr 15, 2026 at 7:00 AM Alison Example wrote:",
        "> Prior thread content",
      ].join("\n"),
      lastCanonicalEventId: latestLegacyEvent.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const list = await getInboxList();
    const detail = await getInboxDetail("contact:sarah-martinez");
    const row = list.items.find(
      (item) => item.contactId === "contact:sarah-martinez",
    );
    const latestLegacyEntry = detail?.timeline.find(
      (entry) => entry.subject === "Re: Field schedule",
    );
    const activityEntries =
      detail?.timeline.filter((entry) => entry.kind === "email-activity") ?? [];

    expect(row).toMatchObject({
      latestSubject: "Re: Field schedule",
      snippet: "Here is the updated field schedule.",
    });
    expect(latestLegacyEntry).toMatchObject({
      kind: "inbound-email",
      subject: "Re: Field schedule",
      body: "Here is the updated field schedule.",
    });
    expect(activityEntries.at(-1)).toMatchObject({
      kind: "email-activity",
      subject: null,
      body: "Email body not cached - open in Salesforce",
    });
  });

  it("strips html-heavy projection snippets instead of rendering raw tags in the inbox list", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:alice-preview",
      salesforceContactId: "003-alice-preview",
      displayName: "Alice Preview",
      primaryEmail: "alice@example.org",
      primaryPhone: null,
    });
    const latestLegacyEvent = await seedInboxLegacySalesforceOutboundEmailEvent(
      runtime.context,
      {
        id: "alice-salesforce-legacy-html",
        contactId: "contact:alice-preview",
        occurredAt: "2026-04-16T09:00:00.000Z",
        messageKind: null,
      },
    );
    await seedInboxProjection(runtime.context, {
      contactId: "contact:alice-preview",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      // PR #329: Inbox default scope requires lastInboundAt IS NOT NULL.
      // Synthesize an older inbound timestamp so this snippet-rendering
      // fixture appears in the inbox list. The outbound stays the latest.
      lastInboundAt: "2026-04-15T00:00:00.000Z",
      lastOutboundAt: "2026-04-16T09:00:00.000Z",
      lastActivityAt: "2026-04-16T09:00:00.000Z",
      snippet:
        '<p><span style="font-size: 14px;">Hi Alice,</span></p><p><span style="font-size: 14px;">Thanks for jumping in to help with training.</span></p>',
      lastCanonicalEventId: latestLegacyEvent.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const list = await getInboxList();
    const detail = await getInboxDetail("contact:alice-preview");
    const row = list.items.find(
      (item) => item.contactId === "contact:alice-preview",
    );
    const latestEntry = detail?.timeline.at(-1);

    expect(row).toMatchObject({
      latestSubject: "Outbound email sent",
      snippet: "Hi Alice, Thanks for jumping in to help with training.",
    });
    expect(latestEntry).toMatchObject({
      kind: "email-activity",
      body: "Hi Alice,\nThanks for jumping in to help with training.",
    });
  });

  it("strips multi-dash MIME boundaries from projection snippet fallbacks", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:alice-mime-boundary",
      salesforceContactId: "003-alice-mime-boundary",
      displayName: "Alice Mime Boundary",
      primaryEmail: "alice.mime@example.org",
      primaryPhone: null,
    });
    const latestLegacyEvent = await seedInboxLegacySalesforceOutboundEmailEvent(
      runtime.context,
      {
        id: "alice-salesforce-legacy-mime-boundary",
        contactId: "contact:alice-mime-boundary",
        occurredAt: "2026-04-16T10:00:00.000Z",
        messageKind: null,
      },
    );
    await seedInboxProjection(runtime.context, {
      contactId: "contact:alice-mime-boundary",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      // PR #329: see lisa-zhang note above.
      lastInboundAt: "2026-04-15T00:00:00.000Z",
      lastOutboundAt: "2026-04-16T10:00:00.000Z",
      lastActivityAt: "2026-04-16T10:00:00.000Z",
      snippet: [
        "------=_Part_2324998_585856288.1775021416555",
        "rest of body",
      ].join("\n"),
      lastCanonicalEventId: latestLegacyEvent.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const list = await getInboxList();
    const detail = await getInboxDetail("contact:alice-mime-boundary");
    const row = list.items.find(
      (item) => item.contactId === "contact:alice-mime-boundary",
    );
    const latestEntry = detail?.timeline.at(-1);

    expect(row).toMatchObject({
      snippet: "rest of body",
    });
    expect(latestEntry).toMatchObject({
      kind: "email-activity",
      body: "rest of body",
    });
  });

  it("prefers Gmail clean body previews over noisier projection snippets so Maria stays aligned between list and detail", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:maria-gmail",
      salesforceContactId: "003-maria-gmail",
      displayName: "Maria Ortega",
      primaryEmail: "maria@example.org",
      primaryPhone: null,
    });
    const latestMariaEvent = await seedInboxEmailEvent(runtime.context, {
      id: "maria-gmail-latest",
      contactId: "contact:maria-gmail",
      occurredAt: "2026-04-16T11:00:00.000Z",
      direction: "inbound",
      subject: "Re: Glacier field training",
      snippet: "Projection fallback should not win.",
      snippetClean: "Projection fallback should not win.",
      bodyTextPreview: "Hi team,\nI can make the glacier training after all.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:maria-gmail",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-16T11:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-16T11:00:00.000Z",
      snippet: [
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "Hi Maria=2C older projection fallback",
        "",
        "On Tue, Apr 16, 2026 at 9:00 AM Alison Example wrote:",
        "> Earlier thread",
      ].join("\n"),
      lastCanonicalEventId: latestMariaEvent.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const list = await getInboxList();
    const detail = await getInboxDetail("contact:maria-gmail");
    const row = list.items.find(
      (item) => item.contactId === "contact:maria-gmail",
    );
    const latestEntry = detail?.timeline.at(-1);

    expect(row).toMatchObject({
      latestSubject: "Re: Glacier field training",
      snippet: "Hi team, I can make the glacier training after all.",
    });
    expect(latestEntry).toMatchObject({
      kind: "inbound-email",
      subject: "Re: Glacier field training",
      body: "Hi team,\nI can make the glacier training after all.",
      isUnread: true,
    });
  });

  it("consistently crops inline quoted-reply markers in timeline email bodies", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:inline-quote",
      salesforceContactId: "003-inline-quote",
      displayName: "Inline Quote",
      primaryEmail: "inline.quote@example.org",
      primaryPhone: null,
    });
    const latestEvent = await seedInboxEmailEvent(runtime.context, {
      id: "inline-quote-latest",
      contactId: "contact:inline-quote",
      occurredAt: "2026-04-25T16:30:00.000Z",
      direction: "inbound",
      subject: "Re: Field packet",
      snippet: "Thanks for sending this.",
      bodyTextPreview: [
        "Thanks for sending this.",
        "",
        "On 2026-04-25 at 10:00 AM, Alison Example wrote:",
        "> Original field packet details",
      ].join("\n"),
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:inline-quote",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-25T16:30:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-25T16:30:00.000Z",
      snippet: "Thanks for sending this.",
      lastCanonicalEventId: latestEvent.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:inline-quote");
    const latestEntry = detail?.timeline.at(-1);

    expect(latestEntry).toMatchObject({
      kind: "inbound-email",
      body: "Thanks for sending this.",
    });
  });

  it("skips encrypted placeholder bodies when deriving composer reply context", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:encrypted-reply",
      salesforceContactId: "003-encrypted-reply",
      displayName: "Steve Negri",
      primaryEmail: "steve.negri@tetratech.com",
      primaryPhone: null,
    });

    await seedInboxEmailEvent(runtime.context, {
      id: "encrypted-reply-older",
      contactId: "contact:encrypted-reply",
      occurredAt: "2026-04-16T10:00:00.000Z",
      direction: "inbound",
      subject: "Re: Project check-in",
      snippet: "Older plaintext inbound",
      bodyTextPreview: "Here are the field updates you asked for.",
    });
    const latestEncryptedEvent = await seedInboxEmailEvent(runtime.context, {
      id: "encrypted-reply-latest",
      contactId: "contact:encrypted-reply",
      occurredAt: "2026-04-16T11:00:00.000Z",
      direction: "inbound",
      subject: "Re: Project check-in",
      snippet: "[Encrypted message — open in Gmail to read]",
      bodyTextPreview: "[Encrypted message — open in Gmail to read]",
      bodyKind: "encrypted_placeholder",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:encrypted-reply",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-16T11:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-16T11:00:00.000Z",
      snippet: "[Encrypted message — open in Gmail to read]",
      lastCanonicalEventId: latestEncryptedEvent.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:encrypted-reply");

    expect(detail?.timeline.at(-1)).toMatchObject({
      kind: "inbound-email",
      body: "[Encrypted message — open in Gmail to read]",
    });
    expect(detail?.composerReplyContext).toMatchObject({
      subject: "Re: Project check-in",
      threadCursor: "event:encrypted-reply-older",
      inReplyToRfc822: "<encrypted-reply-latest@example.org>",
    });
  });

  it("skips short garbled Gmail bodies and renders the readable snippet instead", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:short-garbled",
      salesforceContactId: "003-short-garbled",
      displayName: "Joe Rutledge",
      primaryEmail: "joe@example.org",
      primaryPhone: null,
    });

    const latestEvent = await seedInboxEmailEvent(runtime.context, {
      id: "short-garbled-latest",
      contactId: "contact:short-garbled",
      occurredAt: "2026-04-30T16:31:58.000Z",
      direction: "inbound",
      subject: "Re: Placement completed 28 April",
      snippet: "Thanks. Will work on this. May take a day or two",
      snippetClean: "Thanks. Will work on this. May take a day or two",
      bodyTextPreview: "�٥�杙�Z��iz�����w/�i",
      bodyKind: "plaintext",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:short-garbled",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-30T16:31:58.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-30T16:31:58.000Z",
      snippet: "Thanks. Will work on this. May take a day or two",
      lastCanonicalEventId: latestEvent.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:short-garbled");

    expect(detail?.timeline.at(-1)).toMatchObject({
      kind: "inbound-email",
      body: "Thanks. Will work on this. May take a day or two",
    });
  });

  it("skips the proton.me PGP-signed 7-char body pattern and renders the snippet instead", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:proton-garbled",
      salesforceContactId: "003-proton-garbled",
      displayName: "Nicole Beyler",
      primaryEmail: "nicole@proton.me",
      primaryPhone: null,
    });

    const latestEvent = await seedInboxEmailEvent(runtime.context, {
      id: "proton-garbled-latest",
      contactId: "contact:proton-garbled",
      occurredAt: "2026-05-09T21:59:00.000Z",
      direction: "inbound",
      subject: "Re: Hex 45802 (Date Pending)",
      snippet:
        "Hi there, The coordinates of my HEXs are 48.7687950, -120.6502200",
      snippetClean:
        "Hi there, The coordinates of my HEXs are 48.7687950, -120.6502200",
      bodyTextPreview: "v+�)^�د",
      bodyKind: "plaintext",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:proton-garbled",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-09T21:59:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-09T21:59:00.000Z",
      snippet:
        "Hi there, The coordinates of my HEXs are 48.7687950, -120.6502200",
      lastCanonicalEventId: latestEvent.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:proton-garbled");

    expect(detail?.timeline.at(-1)).toMatchObject({
      kind: "inbound-email",
      body: "Hi there, The coordinates of my HEXs are 48.7687950, -120.6502200",
    });
  });

  it("falls back to provider communication details before projection snippets for Salesforce-backed latest rows", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:maria-salesforce",
      salesforceContactId: "003-maria-salesforce",
      displayName: "Maria Santos",
      primaryEmail: "maria.santos@example.org",
      primaryPhone: null,
    });
    const latestSalesforceEvent = await seedInboxSalesforceOutboundEmailEvent(
      runtime.context,
      {
        id: "maria-salesforce-latest",
        contactId: "contact:maria-salesforce",
        occurredAt: "2026-04-16T12:00:00.000Z",
        subject: "Field schedule update",
        snippet: "Here is the clean Salesforce body for Maria.",
        messageKind: "one_to_one",
      },
    );
    await seedInboxProjection(runtime.context, {
      contactId: "contact:maria-salesforce",
      bucket: "Opened",
      needsFollowUp: true,
      hasUnresolved: false,
      // PR #329: see lisa-zhang note above.
      lastInboundAt: "2026-04-15T00:00:00.000Z",
      lastOutboundAt: "2026-04-16T12:00:00.000Z",
      lastActivityAt: "2026-04-16T12:00:00.000Z",
      snippet: [
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: quoted-printable",
      ].join("\n"),
      lastCanonicalEventId: latestSalesforceEvent.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const list = await getInboxList();
    const detail = await getInboxDetail("contact:maria-salesforce");
    const row = list.items.find(
      (item) => item.contactId === "contact:maria-salesforce",
    );
    const latestEntry = detail?.timeline.at(-1);

    expect(row).toMatchObject({
      latestSubject: "Field schedule update",
      snippet: "Here is the clean Salesforce body for Maria.",
    });
    expect(latestEntry).toMatchObject({
      kind: "outbound-email",
      subject: "Field schedule update",
      body: "Here is the clean Salesforce body for Maria.",
    });
  });

  it("shows an informative fallback when a Salesforce 1:1 email has no cached body", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:maria-no-body",
      salesforceContactId: "003-maria-no-body",
      displayName: "Maria No Body",
      primaryEmail: "maria.nobody@example.org",
      primaryPhone: null,
    });
    const latestSalesforceEvent = await seedInboxSalesforceOutboundEmailEvent(
      runtime.context,
      {
        id: "maria-no-body-latest",
        contactId: "contact:maria-no-body",
        occurredAt: "2026-04-16T12:30:00.000Z",
        subject: "Volunteer onboarding details",
        snippet: "",
        messageKind: "one_to_one",
      },
    );
    await runtime.context.repositories.timelineProjection.upsert({
      id: "timeline:maria-no-body-latest",
      contactId: "contact:maria-no-body",
      canonicalEventId: latestSalesforceEvent.canonicalEventId,
      occurredAt: "2026-04-16T12:30:00.000Z",
      sortKey: "2026-04-16T12:30:00.000Z::event:maria-no-body-latest",
      eventType: "communication.email.outbound",
      summary: "Outbound Email Sent",
      channel: "email",
      primaryProvider: "salesforce",
      reviewState: "clear",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:maria-no-body",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-16T12:30:00.000Z",
      lastActivityAt: "2026-04-16T12:30:00.000Z",
      snippet: "",
      lastCanonicalEventId: latestSalesforceEvent.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:maria-no-body");
    const latestEntry = detail?.timeline.at(-1);

    expect(latestEntry).toMatchObject({
      kind: "outbound-email",
      subject: "Volunteer onboarding details",
      body: "Email body not cached - open in Salesforce",
    });
  });

  it("strips quoted-printable junk and forwarded header blocks from legacy projection fallbacks without trying to recover the forwarded chain", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:maria-legacy",
      salesforceContactId: "003-maria-legacy",
      displayName: "Maria Legacy",
      primaryEmail: "maria.legacy@example.org",
      primaryPhone: null,
    });
    const latestLegacyEvent = await seedInboxLegacySalesforceOutboundEmailEvent(
      runtime.context,
      {
        id: "maria-legacy-latest",
        contactId: "contact:maria-legacy",
        occurredAt: "2026-04-16T13:00:00.000Z",
        messageKind: null,
      },
    );
    await seedInboxProjection(runtime.context, {
      contactId: "contact:maria-legacy",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      // PR #329: see lisa-zhang note above.
      lastInboundAt: "2026-04-15T00:00:00.000Z",
      lastOutboundAt: "2026-04-16T13:00:00.000Z",
      lastActivityAt: "2026-04-16T13:00:00.000Z",
      snippet: [
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: quoted-printable",
        "",
        "Hi Maria=2C thanks for jumping in.=0AI'll follow up tomorrow.=0A=0AFrom: Alison Example <alison@example.org>",
        "To: Maria Legacy <maria.legacy@example.org>",
        "Subject: Re: Desert field plan",
      ].join("\n"),
      lastCanonicalEventId: latestLegacyEvent.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const list = await getInboxList();
    const detail = await getInboxDetail("contact:maria-legacy");
    const row = list.items.find(
      (item) => item.contactId === "contact:maria-legacy",
    );
    const latestEntry = detail?.timeline.at(-1);

    expect(row).toMatchObject({
      latestSubject: "Re: Desert field plan",
      snippet: "Hi Maria, thanks for jumping in. I'll follow up tomorrow.",
    });
    expect(latestEntry).toMatchObject({
      kind: "email-activity",
      subject: "Re: Desert field plan",
      body: "Hi Maria, thanks for jumping in.\nI'll follow up tomorrow.",
    });
  });

  it("prefers broadcast name for broadcast email headlines while keeping the expanded body", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-structured",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T15:00:00.000Z",
      activityType: "sent",
      campaignName: "April Volunteer Update",
      snippet: [
        "From: volunteers@example.org",
        "To: sarah@example.org",
        "",
        "Subject: April field update",
        "Body:",
        "Hi Sarah,",
        "Please bring your field notebook.",
        "",
        "Forwarded message:",
        "From: Older broadcast thread",
      ].join("\n"),
    });

    const detail = await getInboxDetail("contact:sarah-martinez");
    const campaignEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-campaign-email-structured",
    );

    expect(campaignEntry).toMatchObject({
      kind: "outbound-campaign-email",
      subject: "April Volunteer Update",
      body: "Hi Sarah,\nPlease bring your field notebook.",
      isPreview: true,
      campaignActivity: [],
    });
  });

  it("surfaces opened and clicked metadata on consolidated broadcast email rows while keeping the sent body", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-consolidated-sent",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T15:00:00.000Z",
      activityType: "sent",
      campaignId: "campaign:april-field-update",
      campaignName: "April Volunteer Update",
      snippet: [
        "From: volunteers@example.org",
        "To: sarah@example.org",
        "",
        "Subject: April field update",
        "Body:",
        "Hi Sarah,",
        "Please bring your field notebook.",
      ].join("\n"),
    });
    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-consolidated-opened",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T16:00:00.000Z",
      activityType: "opened",
      campaignId: "campaign:april-field-update",
      campaignName: "April Volunteer Update",
      snippet: "Broadcast opened",
    });
    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-consolidated-clicked",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T16:30:00.000Z",
      activityType: "clicked",
      campaignId: "campaign:april-field-update",
      campaignName: "April Volunteer Update",
      snippet: "https://example.org/register",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");
    const campaignEntries =
      detail?.timeline.filter(
        (entry) =>
          entry.kind === "outbound-campaign-email" &&
          entry.subject === "April Volunteer Update",
      ) ?? [];

    expect(campaignEntries).toHaveLength(1);
    expect(campaignEntries[0]).toMatchObject({
      kind: "outbound-campaign-email",
      subject: "April Volunteer Update",
      body: "Hi Sarah,\nPlease bring your field notebook.",
    });
    expect(
      campaignEntries[0]?.campaignActivity.map(
        (activity) => activity.activityType,
      ),
    ).toEqual(["opened", "clicked"]);
  });

  it("falls back to stripped broadcast subjects when no broadcast name exists", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxAutoEmailEvent(runtime.context, {
      id: "sarah-auto-email-prefixed",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T15:30:00.000Z",
      subject: "→ Email: Re: still time to get involved?",
      snippet: "Checking in before the training window closes.",
    });
    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-arrow-ascii",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T15:45:00.000Z",
      activityType: "sent",
      campaignName: null,
      snippet: [
        "From: volunteers@example.org",
        "To: sarah@example.org",
        "",
        "Subject: -> Email: Last Call: PNW Training",
        "Body:",
        "Please confirm your attendance today.",
      ].join("\n"),
    });
    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-arrow-entity",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T15:50:00.000Z",
      activityType: "sent",
      campaignName: null,
      snippet: [
        "From: volunteers@example.org",
        "To: sarah@example.org",
        "",
        "Subject: &rarr; Email: Weekly Digest",
        "Body:",
        "A quick recap from this week.",
      ].join("\n"),
    });
    await seedInboxAutoEmailEvent(runtime.context, {
      id: "sarah-auto-email-bare-prefix",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T15:55:00.000Z",
      subject:
        "Email: Aplicacion en Revision: Monitoreo y Restauracion de Arrecifes de Coral",
      snippet: "Coral project review workflow.",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");
    const autoEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-auto-email-prefixed",
    );
    const asciiCampaignEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-campaign-email-arrow-ascii",
    );
    const entityCampaignEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-campaign-email-arrow-entity",
    );
    const barePrefixAutoEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-auto-email-bare-prefix",
    );

    expect(autoEntry).toMatchObject({
      kind: "outbound-auto-email",
      subject: "Re: still time to get involved?",
    });
    expect(asciiCampaignEntry).toMatchObject({
      kind: "outbound-campaign-email",
      subject: "Last Call: PNW Training",
    });
    expect(entityCampaignEntry).toMatchObject({
      kind: "outbound-campaign-email",
      subject: "Weekly Digest",
    });
    expect(barePrefixAutoEntry).toMatchObject({
      kind: "outbound-auto-email",
      subject:
        "Aplicacion en Revision: Monitoreo y Restauracion de Arrecifes de Coral",
    });
  });

  it("hides unusable automated and broadcast email fallback subjects while keeping meaningful body and embedded URLs", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    const zoomUrl =
      "https://us02web.zoom.us/webinar/register/WN_BrC0DjiqS36ei74Vhtg7sw";

    await seedInboxAutoEmailEvent(runtime.context, {
      id: "sarah-auto-email-url-subject",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T16:05:00.000Z",
      subject: zoomUrl,
      snippet: `Body:\n${zoomUrl}`,
    });
    await seedInboxAutoEmailEvent(runtime.context, {
      id: "sarah-auto-email-embedded-url",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T16:10:00.000Z",
      subject: `Register here: ${zoomUrl}`,
      snippet: "Sharing the registration link for next week's webinar.",
    });
    await seedInboxAutoEmailEvent(runtime.context, {
      id: "sarah-auto-email-empty-after-prefix",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T16:15:00.000Z",
      subject: "→ Email:    ",
      snippet: "The automation body still needs to render.",
    });
    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-url-subject",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T16:20:00.000Z",
      activityType: "sent",
      campaignName: null,
      snippet: [
        "From: volunteers@example.org",
        "To: sarah@example.org",
        "",
        `Subject: ${zoomUrl}`,
        "Body:",
        zoomUrl,
      ].join("\n"),
    });
    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-no-subject",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T16:25:00.000Z",
      activityType: "sent",
      campaignName: null,
      snippet: "Welcome to the new field season.",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");
    const autoUrlEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-auto-email-url-subject",
    );
    const autoEmbeddedUrlEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-auto-email-embedded-url",
    );
    const autoEmptyEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-auto-email-empty-after-prefix",
    );
    const campaignUrlEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-campaign-email-url-subject",
    );
    const campaignNoSubjectEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-campaign-email-no-subject",
    );

    expect(autoUrlEntry).toMatchObject({
      kind: "outbound-auto-email",
      subject: null,
      body: zoomUrl,
    });
    expect(autoEmbeddedUrlEntry).toMatchObject({
      kind: "outbound-auto-email",
      subject: `Register here: ${zoomUrl}`,
    });
    expect(autoEmptyEntry).toMatchObject({
      kind: "outbound-auto-email",
      subject: null,
      body: "The automation body still needs to render.",
    });
    expect(campaignUrlEntry).toMatchObject({
      kind: "outbound-campaign-email",
      subject: null,
      body: zoomUrl,
    });
    expect(campaignNoSubjectEntry).toMatchObject({
      kind: "outbound-campaign-email",
      subject: null,
      body: "Welcome to the new field season.",
    });
  });

  it("does not duplicate the broadcast subject as the expanded body when no body content is cached", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-subject-only",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T16:00:00.000Z",
      activityType: "sent",
      campaignName: "April Volunteer Update",
      snippet: [
        "From: volunteers@example.org",
        "To: sarah@example.org",
        "",
        "Subject: April field update",
      ].join("\n"),
    });

    const detail = await getInboxDetail("contact:sarah-martinez");
    const campaignEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-campaign-email-subject-only",
    );

    expect(campaignEntry).toMatchObject({
      kind: "outbound-campaign-email",
      subject: "April Volunteer Update",
      body: "",
      isPreview: true,
    });
  });

  it("returns null for broadcast email headlines when both broadcast name and usable subject are missing", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "sarah-campaign-email-empty-fallback",
      contactId: "contact:sarah-martinez",
      occurredAt: "2026-04-12T16:30:00.000Z",
      activityType: "sent",
      campaignName: null,
      snippet: "Body:\nNo explicit subject here, only body copy.",
    });

    const detail = await getInboxDetail("contact:sarah-martinez");
    const campaignEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:sarah-campaign-email-empty-fallback",
    );

    expect(campaignEntry).toMatchObject({
      kind: "outbound-campaign-email",
      subject: null,
      body: "No explicit subject here, only body copy.",
    });
  });

  it("pages inbox rows and timeline history instead of loading full history by default", async () => {
    const firstPage = await getInboxList("inbox", {
      limit: 2,
    });

    expect(firstPage.items.map((item) => item.contactId)).toEqual([
      "contact:sarah-martinez",
      "contact:alex-thompson",
    ]);
    expect(firstPage.page.hasMore).toBe(true);
    expect(firstPage.page.nextCursor).not.toBeNull();

    const secondPage = await getInboxList("inbox", {
      limit: 2,
      cursor: firstPage.page.nextCursor,
    });

    expect(secondPage.items.map((item) => item.contactId)).toEqual([
      "contact:lisa-zhang",
    ]);
    expect(secondPage.page.hasMore).toBe(false);

    const detail = await getInboxDetail("contact:sarah-martinez", {
      timelineLimit: 1,
    });

    expect(detail?.timeline).toHaveLength(1);
    expect(detail?.timelinePage.hasMore).toBe(true);

    const olderPage = await getInboxTimelinePage("contact:sarah-martinez", {
      limit: 1,
      ...(detail?.timelinePage.nextCursor === undefined
        ? {}
        : { cursor: detail.timelinePage.nextCursor }),
    });

    expect(olderPage?.entries).toHaveLength(1);
    expect(olderPage?.entries[0]).toMatchObject({
      kind: "outbound-email",
      subject: "Amazon Basin equipment list",
    });
  });

  it("supports server-backed search beyond the initially loaded page", async () => {
    const searched = await getInboxList("inbox", {
      limit: 1,
      query: "Alex Thompson",
    });

    expect(searched.items).toHaveLength(1);
    expect(searched.items[0]).toMatchObject({
      contactId: "contact:alex-thompson",
      displayName: "Alex Thompson",
    });
    expect(searched.page.total).toBe(1);
    expect(searched.page.hasMore).toBe(false);
  });

  it("bypasses the inbox inbound-only scope while searching", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:search-only-outbound",
      salesforceContactId: null,
      displayName: "Search Only Outbound",
      primaryEmail: "search-only-outbound@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "search-only-outbound-email-1",
      contactId: "contact:search-only-outbound",
      occurredAt: "2026-04-28T12:00:00.000Z",
      direction: "outbound",
      subject: "Outbound-only profile",
      snippet: "This contact should only appear through search.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:search-only-outbound",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-28T12:00:00.000Z",
      lastActivityAt: "2026-04-28T12:00:00.000Z",
      snippet: "This contact should only appear through search.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const defaultList = await getInboxList("inbox");
    const searched = await getInboxList("inbox", {
      query: "Search Only Outbound",
    });

    expect(defaultList.items.map((item) => item.contactId)).not.toContain(
      "contact:search-only-outbound",
    );
    expect(searched.items.map((item) => item.contactId)).toContain(
      "contact:search-only-outbound",
    );
  });

  it("matches query terms across display name, email, project label, subject, and snippet", async () => {
    const byDisplayName = await getInboxList("inbox", {
      query: "Alex Thompson",
    });
    const byEmail = await getInboxList("inbox", {
      query: "sarah@example.org",
    });
    const bySubject = await getInboxList("inbox", {
      query: "Safety protocols",
    });
    const byProject = await getInboxList("inbox", {
      query: "Searching for Killer Whales",
    });
    const bySnippet = await getInboxList("inbox", {
      query: "weather",
    });
    const noMatch = await getInboxList("inbox", {
      query: "Michelle Neitzey",
    });

    expect(byDisplayName.items.map((item) => item.contactId)).toEqual([
      "contact:alex-thompson",
    ]);
    expect(byEmail.items.map((item) => item.contactId)).toEqual([
      "contact:sarah-martinez",
    ]);
    expect(bySubject.items.map((item) => item.contactId)).toEqual([
      "contact:lisa-zhang",
    ]);
    expect(byProject.items.map((item) => item.contactId)).toEqual([
      "contact:lisa-zhang",
    ]);
    expect(bySnippet.items.map((item) => item.contactId)).toEqual([
      "contact:alex-thompson",
    ]);
    expect(noMatch.items).toEqual([]);
    expect(noMatch.page.total).toBe(0);
    expect(noMatch.page.hasMore).toBe(false);
  });

  it("falls back to expedition names when project names are unavailable during search", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:expedition-only",
      salesforceContactId: "003-expedition-only",
      displayName: "Expedition Only",
      primaryEmail: "expedition-only@example.org",
      primaryPhone: null,
    });
    await runtime.context.repositories.expeditionDimensions.upsert({
      expeditionId: "expedition:amazon-fallback",
      projectId: null,
      expeditionName: "Amazon Basin Expedition",
      source: "salesforce",
    });
    await runtime.context.repositories.contactMemberships.upsert({
      id: "membership:expedition-only",
      contactId: "contact:expedition-only",
      projectId: null,
      expeditionId: "expedition:amazon-fallback",
      salesforceMembershipId: "membership:expedition-only:sf",
      role: "volunteer",
      status: "active",
      source: "salesforce",
      createdAt: "2026-04-15T12:00:00.000Z",
    });

    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "expedition-only-email-1",
      contactId: "contact:expedition-only",
      occurredAt: "2026-04-15T16:00:00.000Z",
      direction: "inbound",
      subject: "Expedition-only routing",
      snippet: "I only have expedition context on this contact.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:expedition-only",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-15T16:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-15T16:00:00.000Z",
      snippet: "I only have expedition context on this contact.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const searched = await getInboxList("inbox", {
      query: "Amazon Basin Expedition",
    });

    expect(searched.items.map((item) => item.contactId)).toEqual([
      "contact:expedition-only",
    ]);
  });

  it("ignores state and project facets while searching", async () => {
    const unread = await getInboxList("unread", {
      query: "Alex Thompson",
    });
    const followUp = await getInboxList("follow-up", {
      query: "Alex Thompson",
    });
    const projectFiltered = await getInboxList("inbox", {
      query: "Alex Thompson",
      projectId: "project:amazon-basin",
    });

    expect(unread.items.map((item) => item.contactId)).toEqual([
      "contact:alex-thompson",
    ]);
    expect(followUp.items.map((item) => item.contactId)).toEqual([
      "contact:alex-thompson",
    ]);
    expect(projectFiltered.items.map((item) => item.contactId)).toEqual([
      "contact:alex-thompson",
    ]);
  });

  it("restores paragraph breaks for flattened structured Salesforce email bodies", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:mylee-marques",
      salesforceContactId: "003-mylee-marques",
      displayName: "Mylee Marques",
      primaryEmail: "mylee@example.org",
      primaryPhone: null,
    });
    const latestSalesforceEvent = await seedInboxSalesforceOutboundEmailEvent(
      runtime.context,
      {
        id: "mylee-flattened-salesforce-body",
        contactId: "contact:mylee-marques",
        occurredAt: "2026-04-16T14:00:00.000Z",
        subject:
          "Email: Aplicacion en Revision: Monitoreo y Restauracion de Arrecifes de Coral",
        snippet: [
          "To: mylee@example.org",
          "",
          "Subject: Aplicacion en Revision: Monitoreo y Restauracion de Arrecifes de Coral",
          "Body:",
          "Hola Mylee,Gracias por aplicar al Proyecto de Monitoreo y Restauracion de Arrecifes de Coral. ¡Estamos emocionados de tenerte a bordo en esta aventura unica!Esta iniciativa multinacional es la primera de su tipo en America Latina en emplear ciencia ciudadana y protocolos de monitoreo globales para generar datos estandarizados y de alta calidad sobre arrecifes de coral. El coordinador del proyecto en tu area estara revisando tu solicitud y, si es aprobada, se pondra en contacto contigo pronto para informarte sobre los siguientes pasos.en:Thank you for applying to the Coral Reef Monitoring and Restoration Project. We are excited for your interest in participating in this one of a kind adventure!This multi-country initiative is the first of its kind in Latin America to employ citizen science and global monitoring protocols to generate high-quality, standardized coral reef data. The project coordinator for your area will be reviewing your application, and if approved, they will be in touch soon about next steps.Saludos,Adventure Scientists",
        ].join("\n"),
        messageKind: "one_to_one",
      },
    );
    await seedInboxProjection(runtime.context, {
      contactId: "contact:mylee-marques",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-16T14:00:00.000Z",
      lastActivityAt: "2026-04-16T14:00:00.000Z",
      snippet: "Flattened Salesforce fallback should not win.",
      lastCanonicalEventId: latestSalesforceEvent.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:mylee-marques");
    const latestEntry = detail?.timeline.at(-1);

    expect(latestEntry).toMatchObject({
      kind: "outbound-email",
      body: [
        "Hola Mylee,",
        "",
        "Gracias por aplicar al Proyecto de Monitoreo y Restauracion de Arrecifes de Coral.",
        "",
        "¡Estamos emocionados de tenerte a bordo en esta aventura unica!",
        "",
        "Esta iniciativa multinacional es la primera de su tipo en America Latina en emplear ciencia ciudadana y protocolos de monitoreo globales para generar datos estandarizados y de alta calidad sobre arrecifes de coral.",
        "",
        "El coordinador del proyecto en tu area estara revisando tu solicitud y, si es aprobada, se pondra en contacto contigo pronto para informarte sobre los siguientes pasos.",
        "",
        "en:Thank you for applying to the Coral Reef Monitoring and Restoration Project.",
        "",
        "We are excited for your interest in participating in this one of a kind adventure!",
        "",
        "This multi-country initiative is the first of its kind in Latin America to employ citizen science and global monitoring protocols to generate high-quality, standardized coral reef data.",
        "",
        "The project coordinator for your area will be reviewing your application, and if approved, they will be in touch soon about next steps.",
      ].join("\n"),
    });
  });

  it("preserves inbound Salesforce bodies that begin with 'Thanks,'", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:shaina-dotson",
      salesforceContactId: "003-shaina-dotson",
      displayName: "Shaina Dotson",
      primaryEmail: "shaina.dotson@gmail.com",
      primaryPhone: null,
    });
    const latestSalesforceEvent = await seedInboxSalesforceOutboundEmailEvent(
      runtime.context,
      {
        id: "shaina-thanks-body",
        contactId: "contact:shaina-dotson",
        occurredAt: "2026-04-21T00:38:00.000Z",
        direction: "inbound",
        subject: "Re: Update on Hex 43191",
        snippet: [
          "Thanks, Ricky & Samantha! I didn't realize that all ARUs need to be placed by the end of June! Glad I'll still be able to claim a hex to retrieve later this summer. Thanks for all your help!",
          "",
          "Shaina",
        ].join("\n"),
        messageKind: "one_to_one",
      },
    );
    await seedInboxProjection(runtime.context, {
      contactId: "contact:shaina-dotson",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-21T00:38:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-21T00:38:00.000Z",
      snippet: "Shaina thanks-body preview",
      lastCanonicalEventId: latestSalesforceEvent.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:shaina-dotson");
    const latestEntry = detail?.timeline.at(-1);

    expect(latestEntry).toMatchObject({
      kind: "inbound-email",
      body: [
        "Thanks, Ricky & Samantha! I didn't realize that all ARUs need to be placed by the end of June! Glad I'll still be able to claim a hex to retrieve later this summer. Thanks for all your help!",
        "",
        "Shaina",
      ].join("\n"),
    });
  });

  it("strips signature fixtures without stripping inline closing phrases", () => {
    expect(
      stripSignature(
        [
          "Please review the attached scope update.",
          "---",
          "Adventure Scientists",
        ].join("\n"),
      ),
    ).toBe("Please review the attached scope update.");

    expect(
      stripSignature(
        [
          "Your document is ready for signature.",
          "Sent with DocuSeal Pro",
          "https://docuseal.com/e/example",
        ].join("\n"),
      ),
    ).toBe("Your document is ready for signature.");

    expect(
      stripSignature(
        [
          "We work with Seaside High School, Neah-kah-nie High School, and Northwest Academy.",
          "",
          "Best, Elise",
        ].join("\n"),
      ),
    ).toBe(
      "We work with Seaside High School, Neah-kah-nie High School, and Northwest Academy.",
    );

    expect(
      stripSignature(
        [
          "We are thrilled to have you in our pod and look forward to seeing where this project takes us, together.",
          "The Adventure Scientists Team",
        ].join("\n"),
      ),
    ).toBe(
      "We are thrilled to have you in our pod and look forward to seeing where this project takes us, together.",
    );

    expect(
      stripSignature(
        [
          "Got this point moved last week but did not email you that I did.",
          "",
          "Thanks,",
          "John",
        ].join("\n"),
      ),
    ).toBe("Got this point moved last week but did not email you that I did.");

    expect(
      stripSignature(
        "Best regards, Samantha mentioned the confirmation timing in the paragraph above.",
      ),
    ).toBe(
      "Best regards, Samantha mentioned the confirmation timing in the paragraph above.",
    );

    expect(
      stripSignature(
        [
          "Thanks, Ricky & Samantha! I didn't realize that all ARUs need to be placed by the end of June! Glad I'll still be able to claim a hex to retrieve later this summer. Thanks for all your help!",
          "",
          "Shaina",
        ].join("\n"),
      ),
    ).toBe(
      [
        "Thanks, Ricky & Samantha! I didn't realize that all ARUs need to be placed by the end of June! Glad I'll still be able to claim a hex to retrieve later this summer. Thanks for all your help!",
        "",
        "Shaina",
      ].join("\n"),
    );
  });

  it("treats an empty query as the default ordered inbox list", async () => {
    const defaultList = await getInboxList("inbox");
    const emptyQueryList = await getInboxList("inbox", {
      query: "   ",
    });

    expect(emptyQueryList.items.map((item) => item.contactId)).toEqual(
      defaultList.items.map((item) => item.contactId),
    );
    expect(emptyQueryList.page).toEqual(defaultList.page);
  });

  it("paginates search results while preserving recency order", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxEmailOnlyContact(runtime, {
      contactId: "contact:ridge-alpha",
      displayName: "Ridge Alpha",
      salesforceContactId: "003-ridge-alpha",
      subject: "Ridge weather update",
      snippet: "The ridge weather shifted again overnight.",
      occurredAt: "2026-04-15T18:00:00.000Z",
    });
    await seedInboxEmailOnlyContact(runtime, {
      contactId: "contact:ridge-beta",
      displayName: "Ridge Beta",
      salesforceContactId: "003-ridge-beta",
      subject: "Ridge transport note",
      snippet: "Sharing the ridge transport plan for tomorrow.",
      occurredAt: "2026-04-15T17:00:00.000Z",
    });
    await seedInboxEmailOnlyContact(runtime, {
      contactId: "contact:ridge-gamma",
      displayName: "Ridge Gamma",
      salesforceContactId: "003-ridge-gamma",
      subject: "Ridge camping logistics",
      snippet: "The ridge camping checklist is attached.",
      occurredAt: "2026-04-15T16:00:00.000Z",
    });

    const firstPage = await getInboxList("inbox", {
      query: "ridge",
      limit: 2,
    });

    expect(firstPage.items.map((item) => item.contactId)).toEqual([
      "contact:ridge-alpha",
      "contact:ridge-beta",
    ]);
    expect(firstPage.page.total).toBe(3);
    expect(firstPage.page.hasMore).toBe(true);
    expect(firstPage.page.nextCursor).not.toBeNull();

    const secondPage = await getInboxList("inbox", {
      query: "ridge",
      limit: 2,
      cursor: firstPage.page.nextCursor,
    });

    expect(secondPage.items.map((item) => item.contactId)).toEqual([
      "contact:ridge-gamma",
    ]);
    expect(secondPage.page.total).toBe(3);
    expect(secondPage.page.hasMore).toBe(false);
  });

  it("paginates cleanly through inbound-only inbox rows", async () => {
    // PR #329: the new "inbox" filter excludes contacts with
    // lastInboundAt IS NULL, so the original "across the null-inbound
    // boundary" premise is moot. The recency fixture has 4 inbound rows
    // at indices 0-3 and 2 outbound-only rows at 4-5; under the new
    // scope only the 4 inbound rows show up.
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.dispose();
    runtime = await createInboxTestRuntime();
    await seedSharedInboxRecencyFixture(runtime);

    const firstPage = await getInboxList("inbox", {
      limit: 3,
    });

    expect(firstPage.items.map((item) => item.contactId)).toEqual(
      inboxRecencyExpectedOrder.slice(0, 3),
    );
    expect(firstPage.page.hasMore).toBe(true);
    expect(firstPage.page.nextCursor).not.toBeNull();

    const secondPage = await getInboxList("inbox", {
      limit: 3,
      cursor: firstPage.page.nextCursor,
    });

    expect(secondPage.items.map((item) => item.contactId)).toEqual(
      inboxRecencyExpectedOrder.slice(3, 4),
    );
    // Only 4 inbound rows pass the new lastInboundAt IS NOT NULL filter.
    expect(
      new Set(
        [...firstPage.items, ...secondPage.items].map((item) => item.contactId),
      ).size,
    ).toBe(4);
    expect(secondPage.page.hasMore).toBe(false);
    expect(secondPage.page.nextCursor).toBeNull();
  });

  it("loads unread rows from the unread slice instead of filtering the first inbox page", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.dispose();
    runtime = await createInboxTestRuntime();

    for (let index = 0; index < 6; index += 1) {
      const contactId = `contact:opened-recent-${index.toString()}`;
      const occurredAt = `2026-04-20T1${index.toString()}:00:00.000Z`;

      await seedInboxContact(runtime.context, {
        contactId,
        salesforceContactId: `003-opened-recent-${index.toString()}`,
        displayName: `Opened Recent ${index.toString()}`,
        primaryEmail: `${contactId}@example.org`,
        primaryPhone: null,
      });
      const latest = await seedInboxEmailEvent(runtime.context, {
        id: `${contactId}-email-1`,
        contactId,
        occurredAt,
        direction: "inbound",
        subject: "Already opened",
        snippet: "This row should stay out of unread.",
      });
      await seedInboxProjection(runtime.context, {
        contactId,
        bucket: "Opened",
        needsFollowUp: false,
        hasUnresolved: false,
        lastInboundAt: occurredAt,
        lastOutboundAt: null,
        lastActivityAt: occurredAt,
        snippet: "This row should stay out of unread.",
        lastCanonicalEventId: latest.canonicalEventId,
        lastEventType: "communication.email.inbound",
      });
    }

    for (let index = 0; index < 4; index += 1) {
      await seedInboxEmailOnlyContact(runtime, {
        contactId: `contact:unread-older-${index.toString()}`,
        displayName: `Unread Older ${index.toString()}`,
        salesforceContactId: `003-unread-older-${index.toString()}`,
        subject: "Unread older",
        snippet: "This row should appear in unread.",
        occurredAt: `2026-04-19T1${index.toString()}:00:00.000Z`,
      });
    }

    const firstPage = await getInboxList("unread", {
      limit: 3,
    });

    expect(firstPage.items.map((item) => item.contactId)).toEqual([
      "contact:unread-older-3",
      "contact:unread-older-2",
      "contact:unread-older-1",
    ]);
    expect(firstPage.page.hasMore).toBe(true);
    expect(firstPage.page.nextCursor).not.toBeNull();

    const secondPage = await getInboxList("unread", {
      limit: 3,
      cursor: firstPage.page.nextCursor,
    });

    expect(secondPage.items.map((item) => item.contactId)).toEqual([
      "contact:unread-older-0",
    ]);
    expect(secondPage.page.hasMore).toBe(false);
  });

  it("orders and paginates sent mode by last outbound 1:1 message", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await runtime.dispose();
    runtime = await createInboxTestRuntime();
    await seedSharedInboxRecencyFixture(runtime);

    const firstPage = await getInboxList("sent", {
      limit: 2,
    });

    expect(firstPage.items.map((item) => item.contactId)).toEqual(
      inboxSentExpectedOrder.slice(0, 2),
    );
    expect(firstPage.page.total).toBe(inboxSentExpectedOrder.length);
    expect(firstPage.page.hasMore).toBe(true);
    expect(firstPage.page.nextCursor).not.toBeNull();

    const secondPage = await getInboxList("sent", {
      limit: 2,
      cursor: firstPage.page.nextCursor,
    });

    expect(secondPage.items.map((item) => item.contactId)).toEqual(
      inboxSentExpectedOrder.slice(2),
    );
    expect(secondPage.page.hasMore).toBe(false);
    expect(secondPage.page.nextCursor).toBeNull();
  });

  it("excludes broadcast and automated outbound activity from sent mode", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:campaign-only-outbound",
      salesforceContactId: "003-campaign-only-outbound",
      displayName: "Broadcast Only Outbound",
      primaryEmail: "campaign-only@example.org",
      primaryPhone: null,
    });

    const inbound = await seedInboxEmailEvent(runtime.context, {
      id: "campaign-only-inbound",
      contactId: "contact:campaign-only-outbound",
      occurredAt: "2026-04-16T09:00:00.000Z",
      direction: "inbound",
      subject: "Checking in",
      snippet: "I had one inbound note before broadcast activity.",
    });

    await seedInboxProjection(runtime.context, {
      contactId: "contact:campaign-only-outbound",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-16T09:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-16T09:00:00.000Z",
      snippet: "I had one inbound note before broadcast activity.",
      lastCanonicalEventId: inbound.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    await seedInboxCampaignEmailEvent(runtime.context, {
      id: "campaign-only-campaign",
      contactId: "contact:campaign-only-outbound",
      occurredAt: "2026-04-16T12:00:00.000Z",
      activityType: "sent",
      campaignName: "Spring Check-In",
      snippet: "Broadcast send should not make this contact appear in Sent.",
    });

    await seedInboxAutoEmailEvent(runtime.context, {
      id: "campaign-only-auto",
      contactId: "contact:campaign-only-outbound",
      occurredAt: "2026-04-16T13:00:00.000Z",
      subject: "Automated follow-up",
      snippet: "Automated outreach should not count as sent mode activity.",
    });

    const sentList = await getInboxList("sent");

    expect(sentList.items.map((item) => item.contactId)).not.toContain(
      "contact:campaign-only-outbound",
    );
  });

  it("orders same-day lifecycle milestones by product lifecycle order in timeline and rail", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:lifecycle-order",
      salesforceContactId: "003-lifecycle-order",
      displayName: "Lifecycle Order",
      primaryEmail: "lifecycle.order@example.org",
      primaryPhone: null,
      projectId: "project:pnw-biodiversity",
      projectName: "PNW Biodiversity",
      projectAlias: "PNW Biodiversity",
      membershipId: "membership:lifecycle-order",
      membershipStatus: "in_training",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "lifecycle-order-completed",
      contactId: "contact:lifecycle-order",
      occurredAt: "2026-04-18T08:30:00.000Z",
      eventType: "lifecycle.completed_training",
      summary: "Volunteer completed training",
      projectId: "project:pnw-biodiversity",
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "lifecycle-order-email",
      contactId: "contact:lifecycle-order",
      occurredAt: "2026-04-18T12:00:00.000Z",
      direction: "inbound",
      subject: "Training question",
      snippet: "Can you confirm the training status?",
    });
    await seedInboxLifecycleEvent(runtime.context, {
      id: "lifecycle-order-signed",
      contactId: "contact:lifecycle-order",
      occurredAt: "2026-04-18T18:45:00.000Z",
      eventType: "lifecycle.signed_up",
      summary: "Volunteer signed up",
      projectId: "project:pnw-biodiversity",
    });
    const latest = await seedInboxLifecycleEvent(runtime.context, {
      id: "lifecycle-order-received",
      contactId: "contact:lifecycle-order",
      occurredAt: "2026-04-18T23:00:00.000Z",
      eventType: "lifecycle.received_training",
      summary: "Volunteer received training",
      projectId: "project:pnw-biodiversity",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:lifecycle-order",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-18T12:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-18T23:00:00.000Z",
      snippet: "Volunteer received training",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "lifecycle.received_training",
    });

    const detail = await getInboxDetail("contact:lifecycle-order");
    const lifecycleTimelineLabels =
      detail?.timeline
        .filter((entry) => entry.kind === "system-event")
        .map((entry) => entry.body) ?? [];

    // Training milestones only carry a date, so they follow the same-day
    // sign-up in journey order instead of their placeholder times.
    expect(lifecycleTimelineLabels).toEqual([
      "Signed up for PNW Biodiversity",
      "Received training for PNW Biodiversity",
      "Completed training for PNW Biodiversity",
    ]);
    expect(detail?.contact.recentActivity.map((entry) => entry.label)).toEqual([
      "Completed training - PNW Biodiversity",
      "Received training - PNW Biodiversity",
      "Signed up - PNW Biodiversity",
    ]);
  });

  it("renders project-inbox team copies as AS team unread attention (D-067)", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:team-copy",
      salesforceContactId: "003-team-copy",
      displayName: "Shaina Dotson",
      primaryEmail: "shaina.dotson@gmail.com",
      primaryPhone: null,
      projectId: "project:pnw-biodiversity",
      projectName: "Passive Acoustic Monitoring of Pacific Northwest Forests",
      projectAlias: "PNW Biodiversity",
      membershipId: "membership:team-copy",
      membershipStatus: "active",
    });
    await runtime.context.settings.aliases.create({
      id: "alias:pnw-biodiversity",
      alias: "pnwbio@adventurescientists.org",
      signature: "",
      projectId: "project:pnw-biodiversity",
      createdAt: new Date("2026-04-18T00:00:00.000Z"),
      updatedAt: new Date("2026-04-18T00:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });
    const copiedMessage = await seedInboxEmailEvent(runtime.context, {
      id: "team-copy-latest",
      contactId: "contact:team-copy",
      occurredAt: "2026-04-18T15:00:00.000Z",
      direction: "inbound",
      subject: "Re: Update on Hex 43191",
      snippet: "Scotty copied the project inbox on this volunteer thread.",
      bodyTextPreview:
        "Scotty copied the project inbox on this volunteer thread.",
      fromHeader: "Scotty <scotty@adventurescientists.org>",
      toHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
      ccHeader: "PNW Biodiversity <pnwbio@adventurescientists.org>",
      projectInboxAlias: "pnwbio@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:team-copy",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-18T15:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-18T15:00:00.000Z",
      snippet: "Scotty copied the project inbox on this volunteer thread.",
      lastCanonicalEventId: copiedMessage.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const list = await getInboxList();
    const detail = await getInboxDetail("contact:team-copy");
    const entry = detail?.timeline.at(-1);

    expect(list.items[0]).toMatchObject({
      contactId: "contact:team-copy",
      bucket: "new",
      isUnread: true,
    });
    expect(entry).toMatchObject({
      kind: "inbound-email",
      sideOfBubble: "left",
      actorLabel: "AS team · Scotty",
      isUnread: true,
      headerProjectLabel: "PNW Biodiversity",
      participantRows: [
        {
          label: "From",
          name: "Scotty",
          email: "scotty@adventurescientists.org",
        },
        {
          label: "To",
          name: "Shaina Dotson",
          email: "shaina.dotson@gmail.com",
        },
        {
          label: "Cc",
          name: "PNW Biodiversity <pnwbio@adventurescientists.org>",
          email: null,
        },
      ],
    });
  });

  it("batch-loads timeline attachments once and groups them by source evidence id", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:attachment-test",
      salesforceContactId: "003-attachment",
      displayName: "Attachment Test",
      primaryEmail: "attachment@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "attachment-email-1",
      contactId: "contact:attachment-test",
      occurredAt: "2026-04-20T12:00:00.000Z",
      direction: "inbound",
      subject: "Photo update",
      snippet: "Two files attached.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:attachment-test",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-20T12:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-04-20T12:00:00.000Z",
      snippet: "Two files attached.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:attachment-email-1",
      id: "att:gmail:attachment-email-1:0/1",
      mimeType: "image/jpeg",
      filename: "field-photo.jpg",
      sizeBytes: 1234,
      storageKey: "gmail/ab/att:gmail:attachment-email-1:0/1",
      isDecoration: true,
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:attachment-email-1",
      id: "att:gmail:attachment-email-1:0/2",
      mimeType: "application/pdf",
      filename: "packet.pdf",
      sizeBytes: 4567,
      storageKey: "gmail/cd/att:gmail:attachment-email-1:0/2",
    });
    const findByMessageIds = vi.spyOn(
      runtime.context.repositories.messageAttachments,
      "findByMessageIds",
    );

    const detail = await getInboxDetail("contact:attachment-test");

    expect(findByMessageIds).toHaveBeenCalledTimes(1);
    expect(findByMessageIds).toHaveBeenCalledWith([
      "source:attachment-email-1",
    ]);
    // attachmentCount derivation moved here from the domain presenter
    // (see packages/domain/src/timeline.ts loadTimelinePresentationContext)
    // so the selector — which already loads attachments — is the canonical
    // home for this assertion.
    expect(detail?.timeline[0]?.attachmentCount).toBe(1);
    expect(detail?.timeline[0]?.attachments).toEqual([
      {
        id: "att:gmail:attachment-email-1:0/2",
        provider: "gmail",
        mimeType: "application/pdf",
        filename: "packet.pdf",
        sizeBytes: 4567,
        proxyUrl: "/api/attachments/att%3Agmail%3Aattachment-email-1%3A0%2F2",
        externalUrl: null,
      },
    ]);
  });

  it("falls back to captured mailbox when inbound To matches inbound From", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:captured-mailbox-fallback",
      salesforceContactId: "003-captured-mailbox-fallback",
      displayName: "Captured Mailbox Fallback",
      primaryEmail: "fallback@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "captured-mailbox-fallback-1",
      contactId: "contact:captured-mailbox-fallback",
      occurredAt: "2026-05-28T11:00:00.000Z",
      direction: "inbound",
      subject: "Newsletter",
      snippet: "Mailing list test.",
      fromHeader: "Foo <a@b.com>",
      toHeader: "Adventure Scientists <a@b.com>",
    });
    await runtime.context.repositories.gmailMessageDetails.upsert({
      sourceEvidenceId: "source:captured-mailbox-fallback-1",
      providerRecordId: "captured-mailbox-fallback-1",
      gmailThreadId: "thread:contact:captured-mailbox-fallback",
      rfc822MessageId: "<captured-mailbox-fallback-1@example.org>",
      direction: "inbound",
      subject: "Newsletter",
      fromHeader: "Foo <a@b.com>",
      toHeader: "Adventure Scientists <a@b.com>",
      ccHeader: null,
      fromEmails: [],
      toEmails: [],
      ccEmails: [],
      bccEmails: [],
      snippetClean: "Mailing list test.",
      bodyTextPreview: "Mailing list test.",
      bodyKind: "plaintext",
      capturedMailbox: "orcas@adventurescientists.org",
      projectInboxAlias: "orcas@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:captured-mailbox-fallback",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T11:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-28T11:00:00.000Z",
      snippet: "Mailing list test.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:captured-mailbox-fallback");
    const entry = detail?.timeline[0];

    expect(entry?.participantRows).toEqual([
      {
        label: "From",
        name: "Foo",
        email: "a@b.com",
      },
      {
        label: "To",
        name: "Adventure Scientists",
        email: "orcas@adventurescientists.org",
      },
    ]);
  });

  it("strips standalone inline-image placeholders from rendered email bodies", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:inline-image-placeholder",
      salesforceContactId: "003-inline-image-placeholder",
      displayName: "Inline Image Placeholder",
      primaryEmail: "inline-image@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "inline-image-placeholder-1",
      contactId: "contact:inline-image-placeholder",
      occurredAt: "2026-05-28T12:00:00.000Z",
      direction: "inbound",
      subject: "Winter check-in",
      snippet: "Hi there, see attached.",
      bodyTextPreview: [
        "Hi",
        "",
        "[image: Image]",
        "",
        "IMG_1234.jpeg",
        "",
        "[image: Image]",
        "",
        "Trees were leafing up last week.",
      ].join("\n"),
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:inline-image-placeholder",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T12:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-28T12:00:00.000Z",
      snippet: "Hi there, see attached.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:inline-image-placeholder");

    expect(detail?.timeline[0]?.body).toBe(
      "Hi\n\nIMG_1234.jpeg\n\nTrees were leafing up last week.",
    );
  });

  it("shows non-decoration image attachments as chips with a proxy URL", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:karen-attachment",
      salesforceContactId: "003-karen-attachment",
      displayName: "Karen Attachment Test",
      primaryEmail: "karen@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "karen-attachment-email-1",
      contactId: "contact:karen-attachment",
      occurredAt: "2026-05-27T18:26:38.000Z",
      direction: "inbound",
      subject: "Trail photo",
      snippet: "See attached.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:karen-attachment",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-27T18:26:38.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-27T18:26:38.000Z",
      snippet: "See attached.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:karen-attachment-email-1",
      id: "att:gmail:karen-attachment-email-1:0/1",
      mimeType: "image/png",
      filename: "trail distance.png",
      sizeBytes: 4_321,
      storageKey: "gmail/ka/att:gmail:karen-attachment-email-1:0/1",
      isDecoration: false,
    });

    const detail = await getInboxDetail("contact:karen-attachment");

    expect(detail?.timeline[0]?.attachments).toEqual([
      {
        id: "att:gmail:karen-attachment-email-1:0/1",
        provider: "gmail",
        mimeType: "image/png",
        filename: "trail distance.png",
        sizeBytes: 4321,
        proxyUrl:
          "/api/attachments/att%3Agmail%3Akaren-attachment-email-1%3A0%2F1",
        externalUrl: null,
      },
    ]);
  });

  it("hides outbound attachments that are quoted duplicates of an inbound on the same thread", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:quoted-dupe",
      salesforceContactId: "003-quoted-dupe",
      displayName: "Quoted Dupe Test",
      primaryEmail: "qd@example.org",
      primaryPhone: null,
    });
    // Inbound from volunteer with a screenshot attached. The seed helper
    // groups events by contactId into one Gmail thread, so the outbound
    // below sits on the same `threadId` automatically.
    await seedInboxEmailEvent(runtime.context, {
      id: "qd-inbound-1",
      contactId: "contact:quoted-dupe",
      occurredAt: "2026-05-28T07:44:00.000Z",
      direction: "inbound",
      subject: "Re: Claim Your Adventure Today",
      snippet: "Hi Samantha, I tried to claim a zone…",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:qd-inbound-1",
      id: "att:gmail:qd-inbound-1:1",
      mimeType: "image/png",
      filename: "Screenshot 2026-05-28 at 10.21.54 AM.png",
      sizeBytes: 45_817,
      storageKey: "gmail/qd/att:gmail:qd-inbound-1:1",
    });
    // Operator's reply quotes the inbound. Gmail re-attaches the
    // screenshot byte-for-byte with the same filename, but as a fresh
    // MIME part with Content-Disposition: attachment (so the
    // capture-time inline classifier can't tell it's a dupe). Plus a
    // unique outbound-only attachment to confirm it survives the filter.
    const outbound = await seedInboxEmailEvent(runtime.context, {
      id: "qd-outbound-1",
      contactId: "contact:quoted-dupe",
      occurredAt: "2026-05-28T09:12:00.000Z",
      direction: "outbound",
      subject: "Re: Claim Your Adventure Today",
      snippet: "Hey Michael! I will look into why this message is popping up…",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:qd-outbound-1",
      id: "att:gmail:qd-outbound-1:1",
      mimeType: "image/png",
      filename: "Screenshot 2026-05-28 at 10.21.54 AM.png",
      sizeBytes: 45_817,
      storageKey: "gmail/qd/att:gmail:qd-outbound-1:1",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:qd-outbound-1",
      id: "att:gmail:qd-outbound-1:2",
      mimeType: "application/pdf",
      filename: "instructions.pdf",
      sizeBytes: 12_345,
      storageKey: "gmail/qd/att:gmail:qd-outbound-1:2",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:quoted-dupe",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T07:44:00.000Z",
      lastOutboundAt: "2026-05-28T09:12:00.000Z",
      lastActivityAt: "2026-05-28T09:12:00.000Z",
      snippet: "Hey Michael! I will look into why this message is popping up…",
      lastCanonicalEventId: outbound.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });

    const detail = await getInboxDetail("contact:quoted-dupe");

    const inboundEntry = detail?.timeline.find(
      (entry) => entry.kind === "inbound-email",
    );
    const outboundEntry = detail?.timeline.find(
      (entry) => entry.kind === "outbound-email",
    );

    // Inbound original screenshot stays visible (it's the real file
    // the volunteer attached; this is the only copy the operator
    // should see).
    expect(inboundEntry?.attachments).toHaveLength(1);
    expect(inboundEntry?.attachments[0]?.filename).toBe(
      "Screenshot 2026-05-28 at 10.21.54 AM.png",
    );

    // Outbound's quoted copy of the screenshot is filtered (same
    // filename + sizeBytes as the inbound on the same thread).
    // The genuinely-new outbound attachment (instructions.pdf)
    // survives.
    expect(outboundEntry?.attachments).toHaveLength(1);
    expect(outboundEntry?.attachments[0]?.filename).toBe("instructions.pdf");
  });

  it("hides inbound attachments that duplicate a strictly earlier inbound on the same thread", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:inbound-dupe",
      salesforceContactId: "003-inbound-dupe",
      displayName: "Inbound Dupe Test",
      primaryEmail: "inbound-dupe@example.org",
      primaryPhone: null,
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "inbound-dupe-1",
      contactId: "contact:inbound-dupe",
      occurredAt: "2026-05-28T07:44:00.000Z",
      direction: "inbound",
      subject: "Re: Trail update",
      snippet: "First reply with attachment.",
    });
    await seedInboxEmailEvent(runtime.context, {
      id: "inbound-dupe-2",
      contactId: "contact:inbound-dupe",
      occurredAt: "2026-05-28T08:10:00.000Z",
      direction: "inbound",
      subject: "Re: Trail update",
      snippet: "Quoted reply with the same screenshot.",
    });
    const thirdInbound = await seedInboxEmailEvent(runtime.context, {
      id: "inbound-dupe-3",
      contactId: "contact:inbound-dupe",
      occurredAt: "2026-05-28T08:30:00.000Z",
      direction: "inbound",
      subject: "Re: Trail update",
      snippet: "Fresh attachment in a later reply.",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:inbound-dupe-1",
      id: "att:gmail:inbound-dupe-1:1",
      mimeType: "image/jpeg",
      filename: "photo.jpg",
      sizeBytes: 45_817,
      storageKey: "gmail/dupe/att:gmail:inbound-dupe-1:1",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:inbound-dupe-2",
      id: "att:gmail:inbound-dupe-2:1",
      mimeType: "image/jpeg",
      filename: "photo.jpg",
      sizeBytes: 45_817,
      storageKey: "gmail/dupe/att:gmail:inbound-dupe-2:1",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:inbound-dupe-3",
      id: "att:gmail:inbound-dupe-3:1",
      mimeType: "image/jpeg",
      filename: "different.jpg",
      sizeBytes: 22_222,
      storageKey: "gmail/dupe/att:gmail:inbound-dupe-3:1",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:inbound-dupe",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T08:30:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-28T08:30:00.000Z",
      snippet: "Fresh attachment in a later reply.",
      lastCanonicalEventId: thirdInbound.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:inbound-dupe");

    const firstEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:inbound-dupe-1",
    );
    const secondEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:inbound-dupe-2",
    );
    const thirdEntry = detail?.timeline.find(
      (entry) => entry.id === "timeline:inbound-dupe-3",
    );

    expect(
      firstEntry?.attachments.map((attachment) => attachment.filename),
    ).toEqual(["photo.jpg"]);
    expect(secondEntry?.attachments).toEqual([]);
    expect(
      thirdEntry?.attachments.map((attachment) => attachment.filename),
    ).toEqual(["different.jpg"]);
  });

  it("falls back to pending attachment metadata when pending outbounds have no canonical attachments yet", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedOperatorUser(runtime);
    await seedInboxContact(runtime.context, {
      contactId: "contact:pending-attachment-test",
      salesforceContactId: null,
      displayName: "Pending Attachment Test",
      primaryEmail: "pending@example.org",
      primaryPhone: null,
    });
    const priorInbound = await seedInboxEmailEvent(runtime.context, {
      id: "pending-attachment-inbound-1",
      contactId: "contact:pending-attachment-test",
      occurredAt: "2026-04-20T11:00:00.000Z",
      direction: "inbound",
      subject: "Question about volunteering",
      snippet: "Hi, I would like to know more.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:pending-attachment-test",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-04-20T11:00:00.000Z",
      lastOutboundAt: "2026-04-20T12:05:00.000Z",
      lastActivityAt: "2026-04-20T12:05:00.000Z",
      snippet: "Pending outbound with attachment.",
      lastCanonicalEventId: priorInbound.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });
    await runtime.context.repositories.pendingOutbounds.insert({
      id: "pending-attachment-1",
      fingerprint: "fp:pending-attachment-1",
      actorId: "user:operator",
      canonicalContactId: "contact:pending-attachment-test",
      projectId: null,
      fromAlias: "field@adventuresci.org",
      toEmailNormalized: "pending@example.org",
      subject: "Packet attached",
      bodyPlaintext: "See attached.",
      bodyHtml: "<p>See attached.</p>",
      bodySha256: "sha256:pending-attachment-1",
      attachmentMetadata: [
        {
          filename: "x.zip",
          contentType: "application/zip",
          size: 1234,
        },
      ],
      gmailThreadId: null,
      inReplyToRfc822: null,
      attemptedAt: "2026-04-20T12:05:00.000Z",
    });

    const detail = await getInboxDetail("contact:pending-attachment-test");

    const pendingEntry = detail?.timeline.find((entry) =>
      entry.attachments.some((attachment) => attachment.proxyUrl === null),
    );
    expect(pendingEntry?.attachmentCount).toBe(1);
    expect(pendingEntry?.attachments).toEqual([
      {
        id: null,
        provider: "pending",
        mimeType: "application/zip",
        filename: "x.zip",
        sizeBytes: 1234,
        proxyUrl: null,
        externalUrl: null,
      },
    ]);
  });

  it("renders a pending composer reply on the right side with its body before capture reconciles it", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    // Regression: Aeryle Kuehn, 2026-12-17. A reply sent from the Whitebark
    // Pine alias rendered on the LEFT with an EMPTY body while "sending" and
    // until Gmail capture reconciled it. The pending row carries no From
    // header, so the bubble-side resolver could not see the sending alias.
    await seedOperatorUser(runtime);
    await runtime.context.repositories.projectDimensions.upsert({
      projectId: "project:whitebark",
      projectName: "Whitebark Pine",
      projectAlias: "Whitebark Pine",
      source: "salesforce",
      isActive: true,
    });
    await runtime.context.settings.aliases.create({
      id: "alias:whitebark",
      alias: "whitebark@adventurescientists.org",
      signature: "",
      projectId: "project:whitebark",
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      updatedAt: new Date("2026-04-01T00:00:00.000Z"),
      createdBy: null,
      updatedBy: null,
    });
    await seedInboxContact(runtime.context, {
      contactId: "contact:pending-reply-side",
      salesforceContactId: null,
      displayName: "Pending Reply Side",
      primaryEmail: "pending-reply-side@example.org",
      primaryPhone: null,
    });
    const priorInbound = await seedInboxEmailEvent(runtime.context, {
      id: "pending-reply-side-inbound-1",
      contactId: "contact:pending-reply-side",
      occurredAt: "2026-12-17T15:00:00.000Z",
      direction: "inbound",
      subject: "Seed collection question",
      snippet: "Where do I mail the cones?",
      fromHeader: "Pending Reply Side <pending-reply-side@example.org>",
      toHeader: "whitebark@adventurescientists.org",
      projectInboxAlias: "whitebark@adventurescientists.org",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:pending-reply-side",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-12-17T15:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-12-17T15:00:00.000Z",
      snippet: "Where do I mail the cones?",
      lastCanonicalEventId: priorInbound.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });
    await runtime.context.repositories.pendingOutbounds.insert({
      id: "pending-reply-side-1",
      fingerprint: "fp:pending-reply-side-1",
      actorId: "user:operator",
      canonicalContactId: "contact:pending-reply-side",
      projectId: "project:whitebark",
      fromAlias: "whitebark@adventurescientists.org",
      toEmailNormalized: "pending-reply-side@example.org",
      subject: "Re: Seed collection question",
      bodyPlaintext:
        "Hi Aeryle,\n\nThank you for letting us know, and I'm sorry about the blank page. Please mail the cones to the Bozeman office.\n\nBest,\nNico\nTracking Whitebark Pine Team",
      bodyHtml: null,
      bodySha256: "sha256:pending-reply-side-1",
      attachmentMetadata: [],
      gmailThreadId: "thread:contact:pending-reply-side",
      inReplyToRfc822: "<inbound-1@mail.gmail.com>",
      attemptedAt: "2026-12-17T15:30:00.000Z",
    });

    const detail = await getInboxDetail("contact:pending-reply-side");
    const pendingEntry = detail?.timeline.find(
      (entry) => entry.id === "pending-outbound:pending-reply-side-1",
    );

    expect(pendingEntry).toMatchObject({
      kind: "outbound-email",
      sendStatus: "pending",
      sideOfBubble: "right",
    });
    expect(pendingEntry?.body).toContain(
      "Please mail the cones to the Bozeman office.",
    );
  });

  it("prefers canonical attachments over pending metadata after reconciliation", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedOperatorUser(runtime);
    await seedInboxContact(runtime.context, {
      contactId: "contact:canonical-attachment-preferred",
      salesforceContactId: "003-canonical-attachment",
      displayName: "Canonical Attachment Preferred",
      primaryEmail: "canonical@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "canonical-attachment-email-1",
      contactId: "contact:canonical-attachment-preferred",
      occurredAt: "2026-04-20T13:00:00.000Z",
      direction: "outbound",
      subject: "Canonical packet",
      snippet: "See canonical attachment.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:canonical-attachment-preferred",
      bucket: "Opened",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: null,
      lastOutboundAt: "2026-04-20T13:00:00.000Z",
      lastActivityAt: "2026-04-20T13:00:00.000Z",
      snippet: "See canonical attachment.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.outbound",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:canonical-attachment-email-1",
      id: "att:gmail:canonical-attachment-email-1:0/1",
      mimeType: "application/pdf",
      filename: "canonical.pdf",
      sizeBytes: 4567,
      storageKey: "gmail/ef/att:gmail:canonical-attachment-email-1:0/1",
    });
    await runtime.context.repositories.pendingOutbounds.insert({
      id: "pending-canonical-attachment-1",
      fingerprint: "fp:pending-canonical-attachment-1",
      actorId: "user:operator",
      canonicalContactId: "contact:canonical-attachment-preferred",
      projectId: null,
      fromAlias: "field@adventuresci.org",
      toEmailNormalized: "canonical@example.org",
      subject: "Canonical packet",
      bodyPlaintext: "See canonical attachment.",
      bodyHtml: "<p>See canonical attachment.</p>",
      bodySha256: "sha256:pending-canonical-attachment-1",
      attachmentMetadata: [
        {
          filename: "pending.zip",
          contentType: "application/zip",
          size: 1234,
        },
      ],
      gmailThreadId: null,
      inReplyToRfc822: null,
      attemptedAt: "2026-04-20T12:59:00.000Z",
    });

    const detail = await getInboxDetail(
      "contact:canonical-attachment-preferred",
    );

    const canonicalEntry = detail?.timeline.find((entry) =>
      entry.attachments.some((attachment) => attachment.proxyUrl !== null),
    );
    expect(canonicalEntry?.attachments).toEqual([
      {
        id: "att:gmail:canonical-attachment-email-1:0/1",
        provider: "gmail",
        mimeType: "application/pdf",
        filename: "canonical.pdf",
        sizeBytes: 4567,
        proxyUrl:
          "/api/attachments/att%3Agmail%3Acanonical-attachment-email-1%3A0%2F1",
        externalUrl: null,
      },
    ]);
  });

  it("surfaces Drive attachments with an external URL instead of a proxy URL", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:drive-attachment",
      salesforceContactId: "003-drive-attachment",
      displayName: "Drive Attachment Test",
      primaryEmail: "drive@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "drive-attachment-email-1",
      contactId: "contact:drive-attachment",
      occurredAt: "2026-05-28T15:00:00.000Z",
      direction: "inbound",
      subject: "Photo update",
      snippet: "See the Drive attachment.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:drive-attachment",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T15:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-28T15:00:00.000Z",
      snippet: "See the Drive attachment.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:drive-attachment-email-1",
      id: "att:drive:drive-attachment-email-1:0/1",
      provider: "drive",
      mimeType: "image/jpeg",
      filename: "IMG_2634.jpeg",
      sizeBytes: 0,
      storageKey: null,
      externalUrl: "https://drive.google.com/file/d/abc/view",
    });

    const detail = await getInboxDetail("contact:drive-attachment");

    expect(detail?.timeline[0]?.attachments).toEqual([
      {
        id: "att:drive:drive-attachment-email-1:0/1",
        provider: "drive",
        mimeType: "image/jpeg",
        filename: "IMG_2634.jpeg",
        sizeBytes: 0,
        proxyUrl: null,
        externalUrl: "https://drive.google.com/file/d/abc/view",
      },
    ]);
  });

  it("keeps Drive and Gmail attachments distinct in the same entry", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:mixed-attachments",
      salesforceContactId: "003-mixed-attachments",
      displayName: "Mixed Attachment Test",
      primaryEmail: "mixed@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "mixed-attachment-email-1",
      contactId: "contact:mixed-attachments",
      occurredAt: "2026-05-28T16:00:00.000Z",
      direction: "inbound",
      subject: "Mixed files",
      snippet: "One Gmail file and one Drive file.",
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:mixed-attachments",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T16:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-28T16:00:00.000Z",
      snippet: "One Gmail file and one Drive file.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:mixed-attachment-email-1",
      id: "att:gmail:mixed-attachment-email-1:0/1",
      mimeType: "application/pdf",
      filename: "packet.pdf",
      sizeBytes: 4567,
      storageKey: "gmail/mixed/att:gmail:mixed-attachment-email-1:0/1",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:mixed-attachment-email-1",
      id: "att:drive:mixed-attachment-email-1:0/2",
      provider: "drive",
      mimeType: "image/jpeg",
      filename: "IMG_2634.jpeg",
      sizeBytes: 0,
      storageKey: null,
      externalUrl: "https://drive.google.com/file/d/mixed/view",
    });

    const detail = await getInboxDetail("contact:mixed-attachments");

    // Selector orders attachments by id ascending; "att:drive:..." sorts
    // before "att:gmail:..." alphabetically.
    expect(detail?.timeline[0]?.attachments).toEqual([
      {
        id: "att:drive:mixed-attachment-email-1:0/2",
        provider: "drive",
        mimeType: "image/jpeg",
        filename: "IMG_2634.jpeg",
        sizeBytes: 0,
        proxyUrl: null,
        externalUrl: "https://drive.google.com/file/d/mixed/view",
      },
      {
        id: "att:gmail:mixed-attachment-email-1:0/1",
        provider: "gmail",
        mimeType: "application/pdf",
        filename: "packet.pdf",
        sizeBytes: 4567,
        proxyUrl:
          "/api/attachments/att%3Agmail%3Amixed-attachment-email-1%3A0%2F1",
        externalUrl: null,
      },
    ]);
  });

  it("strips bare Drive filenames from rendered email bodies", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:drive-body-strip",
      salesforceContactId: "003-drive-body-strip",
      displayName: "Drive Body Strip Test",
      primaryEmail: "drive-body@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "drive-body-strip-1",
      contactId: "contact:drive-body-strip",
      occurredAt: "2026-05-28T17:00:00.000Z",
      direction: "inbound",
      subject: "Drive photo",
      snippet: "Hi!",
      // Trailing line is a substantive sentence so the existing signature
      // stripper (which strips a bare "thanks" suffix) doesn't remove it
      // before the Drive bare-filename strip runs.
      bodyTextPreview: [
        "Hi!",
        "",
        "IMG_2634.jpeg",
        "",
        "Photo from yesterday's survey.",
      ].join("\n"),
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:drive-body-strip",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T17:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-28T17:00:00.000Z",
      snippet: "Hi!",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:drive-body-strip-1",
      id: "att:drive:drive-body-strip-1:0/1",
      provider: "drive",
      mimeType: "image/jpeg",
      filename: "IMG_2634.jpeg",
      sizeBytes: 0,
      storageKey: null,
      externalUrl: "https://drive.google.com/file/d/body-strip/view",
    });

    const detail = await getInboxDetail("contact:drive-body-strip");

    expect(detail?.timeline[0]?.body).toBe(
      "Hi!\n\nPhoto from yesterday's survey.",
    );
  });

  it("leaves unrelated bare filenames alone when there is no matching Drive attachment", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:drive-body-unrelated",
      salesforceContactId: "003-drive-body-unrelated",
      displayName: "Drive Body Unrelated Test",
      primaryEmail: "drive-unrelated@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "drive-body-unrelated-1",
      contactId: "contact:drive-body-unrelated",
      occurredAt: "2026-05-28T18:00:00.000Z",
      direction: "inbound",
      subject: "No Drive match",
      snippet: "Hi!",
      bodyTextPreview: [
        "Hi!",
        "",
        "IMG_2634.jpeg",
        "",
        "Photo from yesterday's survey.",
      ].join("\n"),
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:drive-body-unrelated",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T18:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-28T18:00:00.000Z",
      snippet: "Hi!",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });

    const detail = await getInboxDetail("contact:drive-body-unrelated");

    expect(detail?.timeline[0]?.body).toBe(
      "Hi!\n\nIMG_2634.jpeg\n\nPhoto from yesterday's survey.",
    );
  });

  it("treats bare Drive filename stripping as case-sensitive", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:drive-body-case",
      salesforceContactId: "003-drive-body-case",
      displayName: "Drive Body Case Test",
      primaryEmail: "drive-case@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "drive-body-case-1",
      contactId: "contact:drive-body-case",
      occurredAt: "2026-05-28T19:00:00.000Z",
      direction: "inbound",
      subject: "Case-sensitive",
      snippet: "Hi!",
      bodyTextPreview: [
        "Hi!",
        "",
        "img_2634.jpeg",
        "",
        "Photo from yesterday's survey.",
      ].join("\n"),
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:drive-body-case",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T19:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-28T19:00:00.000Z",
      snippet: "Hi!",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });
    await seedInboxMessageAttachment(runtime.context, {
      sourceEvidenceId: "source:drive-body-case-1",
      id: "att:drive:drive-body-case-1:0/1",
      provider: "drive",
      mimeType: "image/jpeg",
      filename: "IMG_2634.jpeg",
      sizeBytes: 0,
      storageKey: null,
      externalUrl: "https://drive.google.com/file/d/case/view",
    });

    const detail = await getInboxDetail("contact:drive-body-case");

    expect(detail?.timeline[0]?.body).toBe(
      "Hi!\n\nimg_2634.jpeg\n\nPhoto from yesterday's survey.",
    );
  });

  it("strips multiple matching Drive filenames from the rendered body", async () => {
    if (runtime === null) {
      throw new Error("Expected inbox test runtime");
    }

    await seedInboxContact(runtime.context, {
      contactId: "contact:drive-body-multiple",
      salesforceContactId: "003-drive-body-multiple",
      displayName: "Drive Body Multiple Test",
      primaryEmail: "drive-multiple@example.org",
      primaryPhone: null,
    });
    const latest = await seedInboxEmailEvent(runtime.context, {
      id: "drive-body-multiple-1",
      contactId: "contact:drive-body-multiple",
      occurredAt: "2026-05-28T20:00:00.000Z",
      direction: "inbound",
      subject: "Multiple Drive files",
      snippet: "Files attached.",
      bodyTextPreview: [
        "file-1.pdf",
        "file-2.pdf",
        "",
        "Notes",
        "",
        "file-3.pdf",
        "file-4.pdf",
        "file-5.pdf",
      ].join("\n"),
    });
    await seedInboxProjection(runtime.context, {
      contactId: "contact:drive-body-multiple",
      bucket: "New",
      needsFollowUp: false,
      hasUnresolved: false,
      lastInboundAt: "2026-05-28T20:00:00.000Z",
      lastOutboundAt: null,
      lastActivityAt: "2026-05-28T20:00:00.000Z",
      snippet: "Files attached.",
      lastCanonicalEventId: latest.canonicalEventId,
      lastEventType: "communication.email.inbound",
    });
    for (const filename of [
      "file-1.pdf",
      "file-2.pdf",
      "file-3.pdf",
      "file-4.pdf",
      "file-5.pdf",
    ]) {
      await seedInboxMessageAttachment(runtime.context, {
        sourceEvidenceId: "source:drive-body-multiple-1",
        id: `att:drive:drive-body-multiple-1:${filename}`,
        provider: "drive",
        mimeType: "application/pdf",
        filename,
        sizeBytes: 0,
        storageKey: null,
        externalUrl: `https://drive.google.com/file/d/${filename}/view`,
      });
    }

    const detail = await getInboxDetail("contact:drive-body-multiple");

    expect(detail?.timeline[0]?.body).toBe("Notes");
  });

  it("keeps stripDriveAttachmentBareFilenames idempotent", () => {
    const value = ["Hi!", "", "IMG_2634.jpeg", "", "thanks"].join("\n");
    const filenames = ["IMG_2634.jpeg"] as const;

    const strippedOnce = stripDriveAttachmentBareFilenames(value, filenames);
    const strippedTwice = stripDriveAttachmentBareFilenames(
      strippedOnce,
      filenames,
    );

    expect(strippedOnce).toBe("Hi!\n\nthanks");
    expect(strippedTwice).toBe(strippedOnce);
  });
});
