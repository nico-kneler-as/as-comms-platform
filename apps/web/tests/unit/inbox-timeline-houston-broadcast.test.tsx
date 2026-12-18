import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";

Object.assign(globalThis, { React });

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { readonly children?: React.ReactNode }) =>
    createElement("div", null, children),
  TooltipTrigger: ({ children }: { readonly children?: React.ReactNode }) =>
    createElement("div", null, children),
  TooltipContent: ({ children }: { readonly children?: React.ReactNode }) =>
    createElement("div", null, children),
}));

vi.mock("@/app/_lib/design-tokens-v2", () => ({
  TRANSITION: { reduceMotion: "motion-reduce:transition-none" },
}));

import { TimelineAutomatedRow } from "../../app/inbox/_components/inbox-timeline-automated-row";
import { BroadcastEmailContent } from "../../app/inbox/_components/inbox-timeline-broadcast-email";
import type {
  InboxTimelineCampaignActivityViewModel,
  InboxTimelineEntryViewModel,
} from "../../app/inbox/_lib/view-models";

const workerRequire = createRequire(
  new URL("../../../worker/package.json", import.meta.url),
);
const { JSDOM } = workerRequire("jsdom") as {
  readonly JSDOM: new (
    html: string,
    options: { readonly url: string },
  ) => { readonly window: Window & typeof globalThis & { close(): void } };
};

function activity(
  activityType: InboxTimelineCampaignActivityViewModel["activityType"],
  label: string,
): InboxTimelineCampaignActivityViewModel {
  return {
    activityType,
    occurredAt: "2026-12-01T16:00:05.000Z",
    occurredAtLabel: "2w ago",
    label,
  };
}

const houstonEntry: InboxTimelineEntryViewModel = {
  id: "timeline:evt_delivered",
  kind: "outbound-campaign-email",
  occurredAt: "2026-12-01T16:00:05.000Z",
  occurredAtLabel: "2w ago",
  actorLabel: "Broadcast",
  subject: "Your December field notes, Julie",
  body: "",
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
  campaignActivity: [
    activity("delivered", "Delivered 2w ago"),
    activity("opened", "Opened 2w ago"),
  ],
  broadcastEmailUrl: "/api/inbox/contact/contact_1/broadcasts/run_dec",
};

function renderRow(
  entry: InboxTimelineEntryViewModel,
  isExpanded: boolean,
): string {
  return renderToStaticMarkup(
    createElement(TimelineAutomatedRow, {
      entry,
      role: "campaign",
      isExpanded,
      onToggle: () => undefined,
    }),
  );
}

describe("Houston broadcast row", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the subject and the furthest status the send reached", () => {
    const markup = renderRow(houstonEntry, false);

    expect(markup).toContain("Your December field notes, Julie");
    expect(markup).toContain('data-campaign-state="opened"');
    expect(markup).toContain(">Opened<");
    expect(markup).not.toContain("Campaign email delivered");
  });

  it("labels a delivered-only send Delivered and a bounce Bounced", () => {
    expect(
      renderRow(
        {
          ...houstonEntry,
          campaignActivity: [activity("delivered", "Delivered 2w ago")],
        },
        false,
      ),
    ).toContain(">Delivered<");
    expect(
      renderRow(
        {
          ...houstonEntry,
          campaignActivity: [activity("bounced", "Bounced 2w ago")],
        },
        false,
      ),
    ).toContain(">Bounced<");
  });

  it("expands into the status line and the email as sent", () => {
    const markup = renderRow(houstonEntry, true);

    expect(markup).toContain("Delivered 2w ago · Opened 2w ago");
    expect(markup).toContain("Loading email…");
  });
});

describe("BroadcastEmailContent", () => {
  it("loads the copy and renders its HTML in a fully sandboxed frame", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            subject: "Your December field notes, Julie",
            html: "<p>Hi Julie</p><script>alert(1)</script>",
            text: "Hi Julie",
          }),
          { status: 200 },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "http://localhost/inbox",
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = dom.window.document.createElement("div");
    dom.window.document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(BroadcastEmailContent, {
          url: "/api/inbox/contact/contact_1/broadcasts/run_dec",
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/inbox/contact/contact_1/broadcasts/run_dec",
      { cache: "no-store" },
    );
    const frame = container.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("");
    expect(frame?.getAttribute("srcdoc")).toContain("<p>Hi Julie</p>");
    expect(frame?.getAttribute("title")).toBe(
      "Email: Your December field notes, Julie",
    );

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    dom.window.close();
  });
});
