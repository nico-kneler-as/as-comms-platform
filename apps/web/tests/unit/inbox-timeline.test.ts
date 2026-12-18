import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot, type Root } from "react-dom/client";

Object.assign(globalThis, { React });

vi.mock("../../app/inbox/actions", () => ({
  updateNoteAction: vi.fn(),
  deleteNoteAction: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/inbox",
  useRouter: () => ({
    refresh: vi.fn(),
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    prefetch: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { readonly children?: React.ReactNode }) =>
    createElement("div", null, children),
  Tooltip: ({ children }: { readonly children?: React.ReactNode }) =>
    createElement("div", null, children),
  TooltipTrigger: ({ children }: { readonly children?: React.ReactNode }) =>
    createElement("div", null, children),
  TooltipContent: ({ children }: { readonly children?: React.ReactNode }) =>
    createElement("div", null, children),
}));

vi.mock("@/components/ui/divider-label", () => ({
  DividerLabel: ({ children }: { readonly children?: React.ReactNode }) =>
    createElement("span", null, children),
}));

vi.mock("@/app/_lib/design-tokens-v2", () => ({
  FOCUS_RING:
    "focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-300",
  RADIUS: {
    sm: "rounded-sm",
    md: "rounded-md",
    lg: "rounded-lg",
    xl: "rounded-xl",
  },
  SPACING: {
    section: "px-5 py-4",
  },
  SHADOW: {
    sm: "shadow-sm",
  },
  TYPE: {
    bodySerifSm: "text-[13.5px]",
    micro: "text-xs",
    label: "text-[10px]",
  },
  TRANSITION: {
    fast: "transition-colors",
    reduceMotion: "motion-reduce:transition-none",
  },
  TONE_CLASSES: {
    amber: {
      subtle: "bg-amber-50",
      text: "text-amber-700",
    },
    emerald: {
      subtle: "bg-emerald-50",
      text: "text-emerald-700",
    },
    sky: {
      subtle: "bg-sky-50",
      text: "text-sky-700",
    },
    slate: {
      subtle: "bg-slate-50",
      text: "text-slate-700",
    },
    violet: {
      subtle: "bg-violet-50",
      text: "text-violet-700",
    },
  },
}));

import {
  InboxTimeline,
  shouldHideAutomatedRowBody,
} from "../../app/inbox/_components/inbox-timeline";
import type { InboxTimelineEntryViewModel } from "../../app/inbox/_lib/view-models";
import {
  classifySystemDivider,
  SystemDivider,
} from "../../app/inbox/_components/inbox-timeline-system-divider";
import {
  BookOpenIcon,
  CheckCircleIcon,
  HandIcon,
  StarIcon,
} from "../../app/inbox/_components/icons";

const workerRequire = createRequire(
  new URL("../../../worker/package.json", import.meta.url),
);
const { JSDOM } = workerRequire("jsdom") as {
  readonly JSDOM: new (
    html: string,
    options: { readonly url: string },
  ) => {
    readonly window: Window &
      typeof globalThis & {
        close: () => void;
      };
  };
};

const baseEntry = {
  id: "timeline:auto-email-1",
  kind: "outbound-auto-email" as const,
  occurredAt: "2026-04-16T12:30:00.000Z",
  occurredAtLabel: "2h ago",
  actorLabel: "Salesforce Flow",
  subject: "Training details",
  body: "Thanks for signing up. Bring your field notebook.",
  channel: "email" as const,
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
};

interface RenderSession {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly cleanup: () => Promise<void>;
}

type DomGlobalKey =
  | "window"
  | "document"
  | "HTMLElement"
  | "Node"
  | "Event"
  | "MouseEvent"
  | "navigator"
  | "IS_REACT_ACT_ENVIRONMENT";

interface DomGlobalSnapshotEntry {
  readonly exists: boolean;
  readonly value: unknown;
}

type DomGlobalSnapshot = Record<DomGlobalKey, DomGlobalSnapshotEntry>;

let activeSession: RenderSession | null = null;

function captureDomGlobals(): DomGlobalSnapshot {
  const globalKeys = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "Event",
    "MouseEvent",
    "navigator",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const satisfies readonly DomGlobalKey[];

  return Object.fromEntries(
    globalKeys.map((key) => [
      key,
      {
        exists: key in globalThis,
        value: (globalThis as Record<string, unknown>)[key],
      },
    ]),
  ) as DomGlobalSnapshot;
}

function clearDomGlobal(key: DomGlobalKey) {
  switch (key) {
    case "window":
      delete (globalThis as { window?: Window }).window;
      return;
    case "document":
      delete (globalThis as { document?: Document }).document;
      return;
    case "HTMLElement":
      delete (globalThis as { HTMLElement?: typeof HTMLElement }).HTMLElement;
      return;
    case "Node":
      delete (globalThis as { Node?: typeof Node }).Node;
      return;
    case "Event":
      delete (globalThis as { Event?: typeof Event }).Event;
      return;
    case "MouseEvent":
      delete (globalThis as { MouseEvent?: typeof MouseEvent }).MouseEvent;
      return;
    case "navigator":
      delete (globalThis as { navigator?: Navigator }).navigator;
      return;
    case "IS_REACT_ACT_ENVIRONMENT":
      delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
        .IS_REACT_ACT_ENVIRONMENT;
  }
}

function restoreDomGlobals(snapshot: DomGlobalSnapshot) {
  for (const [key, entry] of Object.entries(snapshot) as [
    DomGlobalKey,
    DomGlobalSnapshotEntry,
  ][]) {
    if (!entry.exists) {
      clearDomGlobal(key);
      continue;
    }

    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: entry.value,
    });
  }
}

function setDomGlobals(window: Window & typeof globalThis) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: window.document,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: window.HTMLElement,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: window.Node,
  });
  Object.defineProperty(globalThis, "Event", {
    configurable: true,
    value: window.Event,
  });
  Object.defineProperty(globalThis, "MouseEvent", {
    configurable: true,
    value: window.MouseEvent,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: window.navigator,
  });
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
}

async function mountTimeline(
  entries: readonly InboxTimelineEntryViewModel[],
): Promise<RenderSession> {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/inbox",
  });
  const globalSnapshot = captureDomGlobals();
  setDomGlobals(dom.window);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(
      createElement(InboxTimeline, {
        entries,
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );
    await Promise.resolve();
  });

  const cleanup = async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    container.remove();
    dom.window.close();
    restoreDomGlobals(globalSnapshot);
  };

  activeSession = { container, root, cleanup };
  return activeSession;
}

describe("InboxTimeline", () => {
  afterEach(async () => {
    await activeSession?.cleanup();
    activeSession = null;
    vi.restoreAllMocks();
  });

  it("uses a shared three-column grid instead of padded timeline rows", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [baseEntry],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("max-w-[1024px]");
    expect(markup).toContain("grid-cols-[2.75rem_minmax(0,1fr)_2.75rem]");
    expect(markup).not.toContain("pl-16");
    expect(markup).not.toContain("pr-16");
  });

  it("keeps auto-email rows collapsed to the subject line by default", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [baseEntry],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("Training details");
    expect(markup).not.toContain(
      "Thanks for signing up. Bring your field notebook.",
    );
  });

  it("keeps broadcast email rows collapsed to the resolved headline only", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:campaign-email-1",
            kind: "outbound-campaign-email" as const,
            subject: "Your Adventure Awaits",
            body: "Please review the latest field update.",
          },
        ],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("Broadcast");
    expect(markup).toContain("Your Adventure Awaits");
    expect(markup).not.toContain("Please review the latest field update.");
    expect(markup).not.toContain("rounded-full border px-2 py-1");
  });

  it("collapses consecutive automated and broadcast rows into a count summary", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          baseEntry,
          {
            ...baseEntry,
            id: "timeline:auto-email-2",
            occurredAtLabel: "90m ago",
            subject: "Reminder details",
          },
          {
            ...baseEntry,
            id: "timeline:campaign-email-1",
            kind: "outbound-campaign-email" as const,
            occurredAtLabel: "1h ago",
            subject: "April field update",
          },
        ],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("2 automated · 1 broadcast");
    expect(markup).not.toContain("Training details");
    expect(markup).not.toContain("Reminder details");
    expect(markup).not.toContain("April field update");
  });

  it("renders the collapsed group pill as a violet card with one broadcast icon", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          baseEntry,
          {
            ...baseEntry,
            id: "timeline:auto-email-2",
            occurredAtLabel: "90m ago",
            subject: "Reminder details",
          },
          {
            ...baseEntry,
            id: "timeline:campaign-email-1",
            kind: "outbound-campaign-email" as const,
            occurredAtLabel: "1h ago",
            subject: "April field update",
          },
        ],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain('data-group-icon="campaign"');
    expect(markup).toContain("border-violet-200/70 bg-violet-50/40");
    expect(markup).toContain("Click to expand");
    expect(markup).not.toContain("-space-x-1");
    expect(markup).not.toContain("ring-2 ring-white");
  });

  it("uses the automated icon for automated-only group pills", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          baseEntry,
          {
            ...baseEntry,
            id: "timeline:auto-email-2",
            occurredAtLabel: "90m ago",
            subject: "Reminder details",
          },
        ],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain('data-group-icon="automated"');
    expect(markup).toContain("2 automated sends");
  });

  it("does not collapse a single automated row", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [baseEntry],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("Training details");
    expect(markup).not.toContain("1 automated");
  });

  it("renders sms rows with the shared 560px bubble width and quieter outbound styling", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:outbound-sms-1",
            kind: "outbound-sms" as const,
            channel: "sms" as const,
            actorLabel: "You",
            subject: null,
            fromHeader: null,
            toHeader: null,
            mailbox: null,
            body: "See you at 9: https://example.org/field-brief",
          },
        ],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("w-full max-w-[560px]");
    expect(markup).toContain(
      "rounded-br-md border-sky-200 bg-sky-50 text-slate-800",
    );
    expect(markup).toContain(
      "font-medium text-sky-800 underline decoration-sky-300",
    );
    expect(markup).toContain('href="https://example.org/field-brief"');
    expect(markup).not.toContain("w-fit max-w-[480px]");
    expect(markup).not.toContain("border-sky-600 bg-sky-600 text-white");
  });

  it("renders note rows at the shared 560px width instead of fit-content", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:note-1",
            kind: "internal-note" as const,
            actorLabel: "Alex Operator",
            subject: null,
            body: "Check prior field history before replying.",
            channel: null,
            noteId: "note-1",
            authorId: "user:operator",
          },
        ],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("w-full max-w-[560px]");
    expect(markup).not.toContain("w-fit max-w-[560px]");
  });

  it("renders the earlier-history divider when pre-cutover events exist", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [baseEntry],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
        showEarlierHistoryDivider: true,
      }),
    );

    expect(markup).toContain(
      "Earlier history not shown - full capture began Jan 1, 2025",
    );
  });

  it("omits the earlier-history divider when no pre-cutover events exist", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [baseEntry],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).not.toContain(
      "Earlier history not shown - full capture began Jan 1, 2025",
    );
  });

  it("shows one consolidated broadcast state while keeping the row in the purple broadcast treatment", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:campaign-email-activity",
            kind: "outbound-campaign-email" as const,
            subject: "April field update",
            body: "Please bring your field notebook.",
            campaignActivity: [
              {
                activityType: "opened" as const,
                occurredAt: "2026-04-16T13:30:00.000Z",
                occurredAtLabel: "1h ago",
                label: "Opened 1h ago",
              },
              {
                activityType: "clicked" as const,
                occurredAt: "2026-04-16T13:45:00.000Z",
                occurredAtLabel: "45m ago",
                label: "Clicked 45m ago",
              },
            ],
          },
        ],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain('data-campaign-state="clicked"');
    expect(markup).toContain("border-violet-200/70 bg-violet-50/30");
    expect(markup).not.toContain("Opened 1h ago");
    expect(markup).not.toContain("45m ago");
    expect(markup).not.toContain(">Sent<");
    expect(markup).toContain(">Clicked<");
  });

  it("renders expanded system-group children as sibling timeline rows instead of nested cards", async () => {
    const session = await mountTimeline([
      baseEntry,
      {
        ...baseEntry,
        id: "timeline:auto-email-2",
        occurredAtLabel: "90m ago",
        subject: "Reminder details",
      },
      {
        ...baseEntry,
        id: "timeline:campaign-email-1",
        kind: "outbound-campaign-email" as const,
        occurredAtLabel: "1h ago",
        subject: "April field update",
      },
    ]);

    const button = session.container.querySelector("button");
    expect(button?.textContent).toContain("2 automated · 1 broadcast");

    await act(async () => {
      button?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(button?.getAttribute("aria-expanded")).toBe("true");
    expect(session.container.textContent).toContain("Reminder details");
    expect(session.container.textContent).toContain("April field update");
    expect(session.container.querySelectorAll("ol > li")).toHaveLength(4);
    expect(session.container.querySelectorAll("ol ol")).toHaveLength(0);
    expect(session.container.innerHTML).not.toContain(
      "space-y-2 border-t border-slate-100 bg-slate-50/30 p-2",
    );
    expect(
      session.container.innerHTML.match(/max-w-\[560px\]/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(4);
    expect(session.container.innerHTML).not.toContain("pl-16");
  });

  it("renders lifecycle events as left-aligned achievement markers without category text", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:lifecycle-applied",
            kind: "system-event" as const,
            actorLabel: "System",
            subject: null,
            body: "Applied to the Pacific Northwest expedition.",
            channel: null,
          },
        ],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("col-span-3 grid");
    expect(markup).toContain(
      "Alice applied to the Pacific Northwest expedition.",
    );
    expect(markup).not.toContain(">APPLIED<");
  });

  it("only hides automated email body text while a subject-bearing row is collapsed", () => {
    expect(
      shouldHideAutomatedRowBody({
        isExpanded: false,
        kind: "outbound-auto-email",
        headline: "Training details",
      }),
    ).toBe(true);
    expect(
      shouldHideAutomatedRowBody({
        isExpanded: true,
        kind: "outbound-auto-email",
        headline: "Training details",
      }),
    ).toBe(false);
    expect(
      shouldHideAutomatedRowBody({
        isExpanded: false,
        kind: "outbound-campaign-email",
        headline: "April field update",
      }),
    ).toBe(true);
    expect(
      shouldHideAutomatedRowBody({
        isExpanded: false,
        kind: "outbound-auto-email",
        headline: null,
      }),
    ).toBe(false);
  });

  it("reveals an exact timestamp while keeping the relative label visible", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [baseEntry],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain(">2h ago<");
    expect(markup).toContain('title="Apr 16, 2026, 6:30 AM MDT"');
  });

  it("adds wrap-anywhere behavior to expanded timeline copy", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            kind: "outbound-email" as const,
            body: "https://example.org/really-long-link-without-natural-breakpoints",
            sendStatus: null,
            mailbox: "volunteers@example.org",
          },
        ],
        volunteerFirstName: "Alice",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("[overflow-wrap:anywhere]");
  });

  it("renders the compact participant header for one-to-one email entries", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:email-with-participants",
            kind: "outbound-email" as const,
            actorLabel: "You",
            subject: "Re: Update on Hex 43191",
            body: "Looping Samantha in here for coverage.",
            fromHeader: "PNW Project <pnwbio@adventurescientists.org>",
            toHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
            ccHeader:
              "Ricky Jones <ricky@adventurescientists.org>, Samantha Doe <samantha@adventurescientists.org>",
          },
        ],
        volunteerFirstName: "Shaina",
        currentOperatorUserId: "user:operator",
        // Reply button only renders when onReply is provided; supply a no-op
        // so the markup contains it for the assertion below.
        onReply: vi.fn(),
      }),
    );

    expect(markup).toContain("PNW Project");
    expect(markup).toContain("Shaina Dotson");
    expect(markup).toContain("+cc");
    expect(markup).toContain("Reply");
  });

  it("uses sideOfBubble for email alignment while leaving the underlying kind unchanged", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:staff-personal-left",
            kind: "outbound-email" as const,
            actorLabel: "Samantha",
            subject: "Needs attention",
            fromHeader: "Samantha <samantha@adventurescientists.org>",
            toHeader: "Volunteer <volunteer@example.org>",
            sideOfBubble: "left" as const,
          },
          {
            ...baseEntry,
            id: "timeline:project-alias-right",
            kind: "inbound-email" as const,
            actorLabel: "PNW Project",
            subject: "Project alias reply",
            fromHeader: "PNW Project <pnwbio@adventurescientists.org>",
            toHeader: "Volunteer <volunteer@example.org>",
            sideOfBubble: "right" as const,
          },
        ],
        volunteerFirstName: "Volunteer",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("justify-start");
    expect(markup).toContain("justify-end");
  });

  it("renders sanitized rich html bodies for email timeline entries", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:rich-email",
            kind: "inbound-email" as const,
            actorLabel: "Shaina Dotson",
            subject: "Rich update",
            body: '<h2>Heading</h2><p>Hello <strong>bold</strong> 🎉 <a href="https://example.org">link</a></p><blockquote>quoted</blockquote><img src="x" onerror="alert(1)"><script>alert(1)</script>',
            fromHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
            toHeader: "pnwbio@adventurescientists.org",
          },
        ],
        volunteerFirstName: "Shaina",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("<h2>Heading</h2>");
    expect(markup).toContain("<strong>bold</strong>");
    expect(markup).toContain("🎉");
    expect(markup).toContain("<blockquote>quoted</blockquote>");
    expect(markup).toContain('href="https://example.org"');
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<img");
    expect(markup).not.toContain("alert(1)");
  });

  it("uses recipient labels without falling back to unknown recipient", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:display-recipient",
            kind: "outbound-email" as const,
            actorLabel: "You",
            subject: "Display recipient",
            fromHeader: "PNW Project <pnwbio@adventurescientists.org>",
            toHeader: "Display Name <email@example.com>",
          },
          {
            ...baseEntry,
            id: "timeline:bare-recipient",
            kind: "outbound-email" as const,
            actorLabel: "You",
            subject: "Bare recipient",
            fromHeader: "PNW Project <pnwbio@adventurescientists.org>",
            toHeader: "email@example.com",
          },
          {
            ...baseEntry,
            id: "timeline:project-recipient",
            kind: "inbound-email" as const,
            actorLabel: "Volunteer",
            subject: "Project recipient",
            fromHeader: "Volunteer <volunteer@example.com>",
            toHeader: "",
            recipientLabel: "PNW Forest Biodiversity",
          },
          {
            ...baseEntry,
            id: "timeline:no-recipient",
            kind: "inbound-email" as const,
            actorLabel: "Volunteer",
            subject: "No recipient",
            fromHeader: "Volunteer <volunteer@example.com>",
            toHeader: null,
          },
        ],
        volunteerFirstName: "Volunteer",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain("Display Name");
    expect(markup).toContain("email@example.com");
    expect(markup).toContain("PNW Forest Biodiversity");
    expect(markup).not.toContain("Unknown recipient");
  });

  it("renders a header toggle for every one-to-one email bubble", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            id: "timeline:older-email",
            kind: "inbound-email" as const,
            actorLabel: "Shaina Dotson",
            subject: "Older message",
            body: "Older body.",
            fromHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
            toHeader: "PNW Project <pnwbio@adventurescientists.org>",
          },
          {
            ...baseEntry,
            id: "timeline:newer-email",
            kind: "outbound-email" as const,
            actorLabel: "You",
            subject: "Newer message",
            body: "Newer body.",
            fromHeader: "PNW Project <pnwbio@adventurescientists.org>",
            toHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
          },
        ],
        volunteerFirstName: "Shaina",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup.match(/Show full email headers/g)).toHaveLength(2);
    expect(markup).toContain("Older message");
    expect(markup).toContain("Newer message");
  });

  it("uses the Adventure Scientists mark for outbound message avatars", () => {
    const markup = renderToStaticMarkup(
      createElement(InboxTimeline, {
        entries: [
          {
            ...baseEntry,
            kind: "outbound-email" as const,
            actorLabel: "Your Operator",
            fromHeader: "PNW Project <pnwbio@adventurescientists.org>",
            toHeader: "Shaina Dotson <shaina.dotson@gmail.com>",
            sideOfBubble: "right" as const,
          },
        ],
        volunteerFirstName: "Shaina",
        currentOperatorUserId: "user:operator",
      }),
    );

    expect(markup).toContain('aria-label="Adventure Scientists"');
    expect(markup).not.toContain(">YO<");
  });

  it("classifies signup system dividers into the violet hand achievement category", () => {
    expect(
      classifySystemDivider("Signed up for the Pacific Northwest expedition."),
    ).toMatchObject({
      tone: "violet",
      Icon: HandIcon,
    });
  });

  it("classifies training system dividers into the sky book achievement category", () => {
    expect(
      classifySystemDivider(
        "Received training for Pacific Northwest expedition.",
      ),
    ).toMatchObject({
      tone: "sky",
      Icon: BookOpenIcon,
    });
  });

  it("shows a date-only lifecycle milestone with its date and no clock time", () => {
    const markup = renderToStaticMarkup(
      createElement(SystemDivider, {
        entry: {
          ...baseEntry,
          id: "timeline:completed-training",
          kind: "system-event" as const,
          occurredAt: "2025-10-27T00:00:00.000Z",
          occurredAtLabel: "Oct 27, 2025",
          isDateOnly: true,
          body: "Completed training",
        },
        volunteerFirstName: "Zach",
      }),
    );

    expect(markup).toContain('dateTime="2025-10-27"');
    expect(markup).toContain(
      'title="Oct 27, 2025 (date only, no time recorded)"',
    );
    expect(markup).toContain(">Oct 27, 2025</time>");
    expect(markup).not.toMatch(/\d{1,2}:\d{2}/u);
  });

  it("classifies completed training before the generic training branch", () => {
    expect(
      classifySystemDivider(
        "Completed training for Pacific Northwest expedition.",
      ),
    ).toMatchObject({
      tone: "emerald",
      Icon: CheckCircleIcon,
    });
  });

  it("classifies first-data system dividers into the emerald star achievement category", () => {
    expect(
      classifySystemDivider("Submitted first batch from the field."),
    ).toMatchObject({
      tone: "emerald",
      Icon: StarIcon,
    });
  });
});
