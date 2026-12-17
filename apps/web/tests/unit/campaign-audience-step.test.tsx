import { createRequire } from "node:module";

import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { React });

vi.mock("lucide-react", () => ({
  AlertTriangle: () => null,
  ArrowLeft: () => null,
  ArrowRight: () => null,
  Check: () => null,
  CheckCircle2: () => null,
  Eye: () => null,
  Filter: () => null,
  LoaderCircle: () => null,
  Lock: () => null,
  Plus: () => null,
  Search: () => null,
  Sparkles: () => null,
  User: () => null,
  Users: () => null,
  X: () => null,
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, ...props }: { readonly children: React.ReactNode }) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock("@/components/ui/input", () => ({
  Input: (props: React.ComponentProps<"input">) => <input {...props} />,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    refresh: vi.fn(),
  }),
}));

import { AudienceBuilderStep } from "../../app/broadcasts/new/_components/audience-builder-step";
import type {
  AudienceBuilderBootstrap,
  CampaignWizardDraftData,
} from "../../app/broadcasts/_lib/audience-data-source";

const workerRequire = createRequire(import.meta.url);
const { JSDOM } = workerRequire("jsdom") as {
  readonly JSDOM: new (
    html?: string,
    options?: {
      readonly url?: string;
      readonly pretendToBeVisual?: boolean;
    },
  ) => {
    readonly window: Window & typeof globalThis;
  };
};

let root: Root | null = null;

function setupDom() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/broadcasts/new",
    pretendToBeVisual: true,
  });

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLButtonElement = dom.window.HTMLButtonElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.MouseEvent = dom.window.MouseEvent;
  globalThis.Event = dom.window.Event;
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;

  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
}

async function settleAsyncWork() {
  await act(async () => {
    await Promise.resolve();
  });
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  if (typeof document !== "undefined") {
    document.body.innerHTML = "";
  }
  root = null;
  vi.resetModules();
  vi.clearAllMocks();
});

const baseProps: React.ComponentProps<typeof AudienceBuilderStep> = {
  launchType: "normal_email",
  availableModes: ["project_status", "specific"],
  hasPickedMode: false,
  selectedSenderType: "project",
  criteria: {
    projectId: null,
    projectIds: [],
    statuses: [],
    contactIds: [],
    expeditionIds: [],
    lastActivityWindow: "all_time",
    hasReplied: "either",
    hasClicked: "either",
  },
  countState: {
    count: 0,
    hasAppliedFilters: false,
  },
  previewRows: [],
  countLoading: false,
  previewLoading: false,
  previewErrorMessage: null,
  volunteerSearchQuery: "",
  volunteerSearchRows: [],
  volunteerSearchLoading: false,
  volunteerSearchErrorMessage: null,
  csvUploadSummary: null,
  csvUploadPending: false,
  csvUploadErrorMessage: null,
  smsCsvAudienceSummary: null,
  smsCsvAudienceSummaryLoading: false,
  smsCsvAudienceSummaryErrorMessage: null,
  projectOptions: [],
  statusOptions: ["Waitlist"],
  statusCounts: {},
  statusCountsLoading: false,
  statusCountsErrorMessage: null,
  stateCounts: {
    byState: [],
    noStateOnFile: 0,
    total: 0,
    lastSyncedAt: "2026-11-06T00:00:00.000Z",
  },
  stateCountsLoading: false,
  stateCountsErrorMessage: null,
  onInitialFilterChange: () => undefined,
  onProjectChange: () => undefined,
  onToggleAllStatuses: () => undefined,
  onStatusToggle: () => undefined,
  onStateToggle: () => undefined,
  onClearStates: () => undefined,
  onVolunteerSearchQueryChange: () => undefined,
  onVolunteerToggle: () => undefined,
  onCsvUpload: () => Promise.resolve(),
  onBack: () => undefined,
  onContinue: () => undefined,
};

describe("AudienceBuilderStep initial filter gate", () => {
  it("renders the pre-choice mode chooser without the downstream panels", () => {
    const markup = renderToStaticMarkup(<AudienceBuilderStep {...baseProps} />);

    expect(markup).toContain("Project / status");
    expect(markup).toContain("Individual volunteers");
    expect(markup).not.toContain("Audience filters");
    expect(markup).not.toContain("Find volunteers");
    expect(markup).not.toContain("Audience preview");
  });

  it("renders the org-sender specific-individuals surface when only that mode is allowed", () => {
    const markup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        availableModes={["specific"]}
        selectedSenderType="org"
        criteria={{
          ...baseProps.criteria,
          initialFilter: "specific",
        }}
      />,
    );

    expect(markup).toContain("Individual volunteers");
    expect(markup).toContain("Find newsletter subscribers");
    expect(markup).toContain(
      "Type at least 2 characters to search newsletter subscribers.",
    );
    expect(markup).not.toContain("Project / status");
    expect(markup).not.toContain("All approved contacts");
  });

  it("shows Common audiences only for org email senders and marks Insiders selected", () => {
    const props = {
      ...baseProps,
      hasPickedMode: true,
      selectedSenderType: "org" as const,
      availableModes: ["specific", "all_available", "csv_upload"] as const,
      commonAudiences: [
        {
          id: "insiders",
          title: "Insiders",
          memberCount: 206,
          membersReplacedAt: "2026-11-10T12:00:00.000Z",
        },
      ],
      criteria: {
        ...baseProps.criteria,
        initialFilter: "audience_list" as const,
        audienceListId: "insiders",
      },
    };

    const orgMarkup = renderToStaticMarkup(<AudienceBuilderStep {...props} />);
    const projectMarkup = renderToStaticMarkup(
      <AudienceBuilderStep {...props} selectedSenderType="project" />,
    );
    const smsMarkup = renderToStaticMarkup(
      <AudienceBuilderStep {...props} launchType="sms" />,
    );

    expect(orgMarkup).toContain("Common audiences");
    expect(orgMarkup).toContain("Insiders");
    expect(orgMarkup).toContain("Update list (CSV)");
    expect(orgMarkup).toContain("Uploading replaces the whole list");
    expect(orgMarkup).toContain('aria-pressed="true"');
    expect(projectMarkup).not.toContain("Common audiences");
    expect(smsMarkup).not.toContain("Common audiences");
  });

  it("shows standing audiences as one Common audiences tab with a card per audience", () => {
    const props = {
      ...baseProps,
      hasPickedMode: true,
      selectedSenderType: "org" as const,
      availableModes: ["specific", "all_available", "csv_upload"] as const,
      commonAudiences: [
        { id: "insiders", title: "Insiders", memberCount: 436, membersReplacedAt: null },
      ],
    };

    const newsletterMarkup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...props}
        criteria={{ ...baseProps.criteria, initialFilter: "all_available" as const }}
      />,
    );
    const csvMarkup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...props}
        criteria={{ ...baseProps.criteria, initialFilter: "csv_upload" as const }}
      />,
    );

    // The tab replaces the "All newsletter subscribers" mode for org senders.
    expect(newsletterMarkup).toContain("Common audiences");
    expect(newsletterMarkup).toMatch(
      /role="tab" aria-selected="true"[^>]*>.*?Common audiences/,
    );
    // Inside it: the newsletter card (selected) and the Insiders card.
    expect(newsletterMarkup).toContain("All newsletter subscribers");
    expect(newsletterMarkup).toContain("Insiders");
    expect(newsletterMarkup).toContain("Update list (CSV)");
    // Another tab hides the cards.
    expect(csvMarkup).toContain("Common audiences");
    expect(csvMarkup).not.toContain("Update list (CSV)");
  });

  it("renders the newsletter all-available surface without project filters", () => {
    const markup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        availableModes={["specific", "all_available"]}
        criteria={{
          ...baseProps.criteria,
          initialFilter: "all_available",
        }}
        countState={{
          count: 12,
          hasAppliedFilters: true,
        }}
      />,
    );

    expect(markup).toContain("All newsletter subscribers");
    expect(markup).toContain(
      "This broadcast goes to every subscribed newsletter recipient, minus suppressions.",
    );
    expect(markup).toContain("Audience filters");
    expect(markup).toContain("State");
    expect(markup).not.toContain("Find volunteers");
  });

  it("shows State only for supported email audience modes", () => {
    const allApproved = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        availableModes={["all_approved"]}
        criteria={{ ...baseProps.criteria, initialFilter: "all_approved" }}
        countState={{ count: 12, hasAppliedFilters: true }}
      />,
    );
    const smsProject = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        launchType="sms"
        hasPickedMode={true}
        criteria={{
          ...baseProps.criteria,
          projectId: "project-1",
          projectIds: ["project-1"],
          statuses: ["Waitlist"],
          initialFilter: "project_status",
        }}
        countState={{ count: 12, hasAppliedFilters: true }}
      />,
    );
    const specific = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        criteria={{ ...baseProps.criteria, initialFilter: "specific" }}
      />,
    );
    const csvUpload = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        criteria={{ ...baseProps.criteria, initialFilter: "csv_upload" }}
      />,
    );

    expect(allApproved).toContain("Audience filters");
    expect(allApproved).toContain(">State<");
    expect(smsProject).not.toContain(">State<");
    expect(specific).not.toContain(">State<");
    expect(csvUpload).not.toContain(">State<");
  });

  it("renders the CSV upload surface for project email audiences", () => {
    const markup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        availableModes={["project_status", "specific", "csv_upload"]}
        criteria={{
          ...baseProps.criteria,
          initialFilter: "csv_upload",
        }}
        countState={{
          count: 2,
          hasAppliedFilters: true,
        }}
        csvUploadSummary={{
          importedCount: 2,
          invalidSkippedCount: 1,
          duplicatesRemovedCount: 1,
          sample: [],
        }}
      />,
    );

    expect(markup).toContain("Import CSV");
    expect(markup).toContain(
      "CSV with `email` and optional `firstName` / `lastName` columns. Up to 5,000 rows.",
    );
    expect(markup).toContain("Imported");
    expect(markup).toContain("Duplicates removed");
    expect(markup).not.toContain("Find volunteers");
    expect(markup).not.toContain("Audience filters");
  });

  it("says who the CSV leaves out, and lets only project senders include them", () => {
    const render = (
      props: Partial<React.ComponentProps<typeof AudienceBuilderStep>>,
    ) =>
      renderToStaticMarkup(
        <AudienceBuilderStep
          {...baseProps}
          hasPickedMode={true}
          availableModes={["project_status", "specific", "csv_upload"]}
          criteria={{ ...baseProps.criteria, initialFilter: "csv_upload" }}
          countState={{ count: 783, hasAppliedFilters: true }}
          csvNewsletterLeavers={327}
          onIncludeNewsletterLeaversChange={() => undefined}
          {...props}
        />,
      );

    const project = render({});
    expect(project).toContain(
      "327 people in this file already unsubscribed from the newsletter",
    );
    expect(project).toContain("They won&#x27;t get this email.");
    expect(project).toContain("Send to them anyway");
    expect(project).toContain(">456<");

    const included = render({
      criteria: {
        ...baseProps.criteria,
        initialFilter: "csv_upload",
        includeNewsletterLeavers: true,
      },
    });
    expect(included).toContain("They will get this email.");
    expect(included).toContain(">783<");

    const org = render({ selectedSenderType: "org" });
    expect(org).toContain("They won&#x27;t get this email.");
    expect(org).not.toContain("Send to them anyway");

    expect(render({ csvNewsletterLeavers: 0 })).not.toContain(
      "already unsubscribed",
    );
    expect(render({ launchType: "sms" })).not.toContain("already unsubscribed");
  });

  it("renders the SMS CSV reachability summary and dropped-row download", () => {
    const markup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        launchType="sms"
        hasPickedMode={true}
        availableModes={["project_status", "specific", "csv_upload"]}
        criteria={{
          ...baseProps.criteria,
          initialFilter: "csv_upload",
        }}
        countState={{
          count: 3,
          hasAppliedFilters: true,
        }}
        csvUploadSummary={{
          importedCount: 4,
          invalidSkippedCount: 0,
          duplicatesRemovedCount: 0,
          sample: [],
        }}
        smsCsvAudienceSummary={{
          importedCount: 4,
          matchedCount: 3,
          reachableCount: 2,
          droppedCount: 2,
          deduplicatedByPhone: 1,
          droppedByReason: {
            no_contact_match: 1,
            ambiguous_match: 0,
            no_consent: 0,
            revoked: 1,
            no_phone: 0,
          },
          droppedRows: [
            { email: "missing@example.org", reason: "no_contact_match" },
            { email: "revoked@example.org", reason: "revoked" },
          ],
        }}
      />,
    );

    expect(markup).toContain(
      "The CSV alone defines this SMS audience. Any attached project is stored as metadata only and does not filter the recipients.",
    );
    expect(markup).toContain("Matched");
    expect(markup).toContain("Reachable");
    expect(markup).toContain("Dropped");
    expect(markup).toContain("No contact match");
    expect(markup).toContain("Consent revoked");
    expect(markup).toContain("Download dropped rows CSV");
  });

  it("enables Continue for an SMS CSV audience with no project selected", () => {
    const csvMarkup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        launchType="sms"
        hasPickedMode={true}
        singleSelectProjects={true}
        availableModes={["project_status", "specific", "csv_upload"]}
        criteria={{
          ...baseProps.criteria,
          projectId: null,
          projectIds: [],
          initialFilter: "csv_upload",
        }}
        countState={{
          count: 62,
          hasAppliedFilters: true,
        }}
      />,
    );
    const projectModeMarkup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        launchType="sms"
        hasPickedMode={true}
        singleSelectProjects={true}
        availableModes={["project_status", "specific", "csv_upload"]}
        criteria={{
          ...baseProps.criteria,
          projectId: null,
          projectIds: [],
          statuses: ["In the Field"],
          initialFilter: "project_status",
        }}
        countState={{
          count: 62,
          hasAppliedFilters: true,
        }}
      />,
    );

    // The CSV defines its own recipients, so a missing project must not block.
    expect(csvMarkup).not.toMatch(
      /<button[^>]*aria-disabled="true"[^>]*>Continue<\/button>/,
    );
    // Project-status mode still requires a project.
    expect(projectModeMarkup).toMatch(
      /<button[^>]*aria-disabled="true"[^>]*>Continue<\/button>/,
    );
  });

  it("renders only the project and status surface in project mode", () => {
    const markup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        projectOptions={[
          {
            id: "project-1",
            name: "Restoring Butternut Forest Health",
            alias: null,
            projectAlias: "Beech & Butternut",
            aliasHint: "forests@",
            connectedToProjectId: "host-project",
            isSubProject: true,
          },
          {
            id: "project-2",
            name: "Saving American Beech",
            alias: null,
            projectAlias: "Beech & Butternut",
            aliasHint: "forests@",
            connectedToProjectId: "host-project",
            isSubProject: true,
          },
        ]}
        criteria={{
          ...baseProps.criteria,
          projectId: "project-1",
          projectIds: ["project-1", "project-2"],
          statuses: ["Waitlist"],
          initialFilter: "project_status",
        }}
        countState={{
          count: 42,
          hasAppliedFilters: true,
        }}
        statusCounts={{
          Waitlist: 42,
        }}
      />,
    );

    expect(markup).toContain("Audience filters");
    expect(markup).toContain("Inherited from forests@");
    expect(markup).toContain("Member status");
    expect(markup).toContain("State");
    expect(markup).toContain("Waitlist");
    expect(markup).not.toContain("TOP-FUNNEL");
    expect(markup).not.toContain("Search by name or email");
    expect(markup).not.toContain("Find volunteers");
  });

  it("renders only the volunteer search surface in individual mode", () => {
    const markup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        criteria={{
          ...baseProps.criteria,
          projectId: "project-1",
          projectIds: ["project-1", "project-2"],
          contactIds: [],
          initialFilter: "specific",
        }}
      />,
    );

    expect(markup).toContain("Find volunteers");
    expect(markup).toContain("Search by name or email");
    expect(markup).not.toContain("Audience filters");
    expect(markup).not.toContain("Member status");
    expect(markup).not.toContain("State");
    expect(markup).not.toContain("Toggle expedition-member status");
  });

  it("renders the SMS project picker in individual mode and blocks continue until a project is chosen", () => {
    const invalidMarkup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        singleSelectProjects={true}
        projectOptions={[
          {
            id: "project-1",
            name: "Restoring Butternut Forest Health",
            alias: null,
            projectAlias: "Beech & Butternut",
            aliasHint: "forests@",
            connectedToProjectId: null,
            isSubProject: false,
          },
          {
            id: "project-2",
            name: "Saving American Beech",
            alias: null,
            projectAlias: "Beech & Butternut",
            aliasHint: "forests@",
            connectedToProjectId: null,
            isSubProject: false,
          },
        ]}
        criteria={{
          ...baseProps.criteria,
          contactIds: ["contact-1"],
          initialFilter: "specific",
        }}
        countState={{
          count: 1,
          hasAppliedFilters: true,
        }}
      />,
    );
    const validMarkup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        singleSelectProjects={true}
        projectOptions={[
          {
            id: "project-1",
            name: "Restoring Butternut Forest Health",
            alias: null,
            projectAlias: "Beech & Butternut",
            aliasHint: "forests@",
            connectedToProjectId: null,
            isSubProject: false,
          },
          {
            id: "project-2",
            name: "Saving American Beech",
            alias: null,
            projectAlias: "Beech & Butternut",
            aliasHint: "forests@",
            connectedToProjectId: null,
            isSubProject: false,
          },
        ]}
        criteria={{
          ...baseProps.criteria,
          projectId: "project-1",
          projectIds: ["project-1"],
          contactIds: ["contact-1"],
          initialFilter: "specific",
        }}
        countState={{
          count: 1,
          hasAppliedFilters: true,
        }}
      />,
    );

    expect(invalidMarkup).toContain("Audience filters");
    expect(invalidMarkup).toContain("Restoring Butternut Forest Health");
    expect(invalidMarkup).toContain("Saving American Beech");
    expect(invalidMarkup).toMatch(
      /<button[^>]*aria-disabled="true"[^>]*>Continue<\/button>/,
    );
    expect(validMarkup).not.toMatch(
      /<button[^>]*aria-disabled="true"[^>]*>Continue<\/button>/,
    );
  });

  it("renders human project aliases for volunteer search results and preview rows", () => {
    const longProjectName =
      "Passive Acoustic Monitoring of Pacific Northwest Forests";
    const markup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        criteria={{
          ...baseProps.criteria,
          projectId: "project-1",
          projectIds: ["project-1"],
          contactIds: ["contact-1"],
          initialFilter: "specific",
        }}
        volunteerSearchQuery="nic"
        volunteerSearchRows={[
          {
            contactId: "contact-1",
            name: "Nicole Moss",
            email: "nic@example.org",
            project: longProjectName,
            projectAlias: "PNW Biodiversity",
            projectAliasHint: "pnwbio@",
          },
        ]}
        previewRows={[
          {
            contactId: "contact-1",
            name: "Nicole Moss",
            email: "nic@example.org",
            project: longProjectName,
            projectAlias: "PNW Biodiversity",
            projectAliasHint: "pnwbio@",
          },
        ]}
      />,
    );

    expect(markup).toContain("PNW Biodiversity");
    expect(markup).not.toContain("pnwbio@");
    expect(markup).not.toContain(longProjectName);
  });

  it("disables continue when the live audience is zero", () => {
    const invalidMarkup = renderToStaticMarkup(
      <AudienceBuilderStep {...baseProps} />,
    );
    const validMarkup = renderToStaticMarkup(
      <AudienceBuilderStep
        {...baseProps}
        hasPickedMode={true}
        criteria={{
          ...baseProps.criteria,
          projectId: "project-1",
          projectIds: ["project-1"],
          statuses: ["Waitlist"],
          initialFilter: "project_status",
        }}
        countState={{
          count: 12,
          hasAppliedFilters: true,
        }}
      />,
    );

    expect(invalidMarkup).toMatch(
      /<button[^>]*aria-disabled="true"[^>]*>Continue<\/button>/,
    );
    expect(validMarkup).not.toMatch(
      /<button[^>]*aria-disabled="true"[^>]*>Continue<\/button>/,
    );
  });

  it("collapses into the segmented control after the operator picks a mode", () => {
    setupDom();

    function Harness() {
      const [criteria, setCriteria] = React.useState(baseProps.criteria);
      const [hasPickedMode, setHasPickedMode] = React.useState(false);

      return (
        <AudienceBuilderStep
          {...baseProps}
          hasPickedMode={hasPickedMode}
          criteria={criteria}
          onInitialFilterChange={(value) => {
            setHasPickedMode(true);
            setCriteria((current) => ({
              ...current,
              initialFilter: value,
            }));
          }}
        />
      );
    }

    act(() => {
      root?.render(<Harness />);
    });

    expect(document.body.textContent).toContain("Project / status");
    expect(document.body.textContent).not.toContain("Audience filters");
    expect(document.body.textContent).not.toContain("Find volunteers");

    const projectStatusButton = Array.from(
      document.querySelectorAll("button"),
    ).find((button) => button.textContent.includes("Project / status"));
    if (!(projectStatusButton instanceof HTMLButtonElement)) {
      throw new Error("Project / status chooser button not found");
    }

    act(() => {
      projectStatusButton.click();
    });

    const tablist = document.querySelector(
      '[role="tablist"][aria-label="Audience mode"]',
    );
    if (!(tablist instanceof HTMLElement)) {
      throw new Error("Audience mode segmented control not found");
    }

    expect(tablist.className).toContain("rounded-md");
    expect(document.body.textContent).toContain("Audience filters");
    expect(document.body.textContent).not.toContain("Find volunteers");
  });

  it("does not retrigger the member-status-counts fetch when only statuses change", async () => {
    setupDom();

    const loadMemberStatusCountsForProjects = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: { Waitlist: 5 },
      }),
    );
    const resolveAudienceCountAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: { count: 5, hasAppliedFilters: true },
      }),
    );
    const previewAudienceAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: [],
      }),
    );
    const searchProjectVolunteersAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: [],
      }),
    );
    const loadComposePreviewAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: {
          audienceSize: 0,
          sampleIndex: 0,
          sampleCount: 0,
          sample: null,
          warningCount: 0,
          affectedContacts: [],
          footerAddress: null,
        },
      }),
    );
    const saveCampaignWizardDraftAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: {
          runId: "run-1",
          launchType: "normal_email",
          kind: "project",
          name: null,
          fromEmail: "forests@adventurescientists.org",
          replyToEmail: "forests@adventurescientists.org",
          subjectTemplate: null,
          bodyHtmlTemplate: null,
          bodyTextTemplate: null,
          preheader: null,
          audienceCriteria: {
            projectId: null,
            projectIds: [],
            statuses: [],
            contactIds: [],
            expeditionIds: [],
            lastActivityWindow: "all_time",
            hasReplied: "either",
            hasClicked: "either",
          },
          audienceSize: null,
          state: "draft",
          scheduledAt: null,
          updatedAt: "2026-05-20T12:00:00.000Z",
          operatorEmail: "operator@example.com",
        },
      }),
    );

    vi.doMock("../../app/broadcasts/_lib/audience-data-source", () => ({
      loadAudienceStateCountsAction: vi.fn(() =>
        Promise.resolve({
          ok: true as const,
          data: {
            byState: [],
            noStateOnFile: 0,
            total: 5,
            lastSyncedAt: "2026-11-06T00:00:00.000Z",
          },
        }),
      ),
      loadMemberStatusCountsForProjects,
      loadComposePreviewAction,
      loadSelectedAliasSignatureAction: vi.fn(() =>
        Promise.resolve({ ok: true as const, data: "" }),
      ),
      loadSmsCsvAudienceSummaryAction: vi.fn(() =>
        Promise.resolve({
          ok: true as const,
          data: {
            importedCount: 0,
            matchedCount: 0,
            reachableCount: 0,
            droppedCount: 0,
            deduplicatedByPhone: 0,
            droppedByReason: {
              no_contact_match: 0,
              ambiguous_match: 0,
              no_consent: 0,
              revoked: 0,
              no_phone: 0,
            },
            droppedRows: [],
          },
        }),
      ),
      previewAudienceAction,
      resolveAudienceCountAction,
      saveCampaignWizardDraftAction,
      searchProjectVolunteersAction,
    }));
    vi.doMock("../../app/broadcasts/actions", () => ({
      schedule: vi.fn(),
      sendNow: vi.fn(),
      testSend: vi.fn(),
    }));
    vi.doMock("../../app/broadcasts/new/_components/launch-type-step", () => ({
      LaunchTypeStep: ({ onContinue }: { readonly onContinue: () => void }) => (
        <button onClick={onContinue}>Launch continue</button>
      ),
    }));
    vi.doMock(
      "../../app/broadcasts/new/_components/name-and-sender-step",
      () => ({
        NameAndSenderStep: ({
          onContinue,
        }: {
          readonly onContinue: () => void;
        }) => <button onClick={onContinue}>Sender continue</button>,
      }),
    );
    vi.doMock(
      "../../app/broadcasts/new/_components/audience-builder-step",
      () => ({
        AudienceBuilderStep: ({
          onStatusToggle,
        }: {
          readonly onStatusToggle: (status: string) => void;
        }) => (
          <button
            onClick={() => {
              onStatusToggle("Waitlist");
            }}
          >
            Toggle Waitlist
          </button>
        ),
      }),
    );
    vi.doMock("../../app/broadcasts/new/_components/compose-step", () => ({
      ComposeStep: () => <div>Compose</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/preview-step", () => ({
      PreviewStep: () => <div>Preview</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/review-step", () => ({
      ReviewStep: () => <div>Review</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/wizard-rail", () => ({
      WizardRail: () => null,
    }));

    const { NewCampaignWizard } =
      await import("../../app/broadcasts/new/_components/new-campaign-wizard");

    const bootstrap: AudienceBuilderBootstrap = {
      projects: [
        {
          host: {
            id: "host-project",
            name: "Saving American Beech",
            alias: null,
            projectAlias: "Beech & Butternut",
            aliasHint: "forests@",
            connectedToProjectId: null,
            isSubProject: false,
          },
          connectedSubs: [
            {
              id: "sub-project",
              name: "Restoring Butternut Forest Health",
              alias: null,
              projectAlias: "Beech & Butternut",
              aliasHint: "forests@",
              connectedToProjectId: "host-project",
              isSubProject: true,
            },
          ],
        },
      ],
      expeditions: [],
      statuses: ["Waitlist", "Denied"],
      senderOptions: [
        {
          projectId: "host-project",
          projectName: "Saving American Beech",
          projectAliasLabel: "forests@",
          email: "forests@adventurescientists.org",
          connectedToProjectId: null,
          status: "verified",
          senderType: "project",
        },
      ],
      activeSmsSender: {
        id: "sms-sender-1",
        displayName: "Adventure Scientists",
        phoneE164: "+14065550199",
      },
    };
    const draft: CampaignWizardDraftData = {
      runId: "run-1",
      launchType: "normal_email",
      kind: "project",
      name: null,
      fromEmail: "forests@adventurescientists.org",
      replyToEmail: "forests@adventurescientists.org",
      subjectTemplate: null,
      bodyDesignJson: null,
      bodyHtmlTemplate: null,
      bodyTextTemplate: null,
      preheader: null,
      audienceCriteria: {
        projectId: "host-project",
        projectIds: ["host-project", "sub-project"],
        statuses: [],
        contactIds: [],
        expeditionIds: [],
        lastActivityWindow: "all_time",
        hasReplied: "either",
        hasClicked: "either",
      },
      audienceSize: null,
      state: "draft",
      scheduledAt: null,
      updatedAt: "2026-05-20T12:00:00.000Z",
      operatorEmail: "operator@example.com",
    };

    act(() => {
      root?.render(
        <NewCampaignWizard
          bootstrap={bootstrap}
          draft={draft}
          isAdmin={true}
        />,
      );
    });
    await settleAsyncWork();

    // The wizard now opens a draft with a sender but no name at the
    // name & sender step (land-on-last-step), so step 0 isn't shown; advance
    // from there via "Sender continue".
    const senderContinueButton = Array.from(
      document.querySelectorAll("button"),
    ).find((button) => button.textContent === "Sender continue");
    if (!(senderContinueButton instanceof HTMLButtonElement)) {
      throw new Error("Sender continue button not found");
    }

    act(() => {
      senderContinueButton.click();
    });
    await settleAsyncWork();
    await settleAsyncWork();
    await settleAsyncWork();

    expect(loadMemberStatusCountsForProjects).toHaveBeenCalledTimes(1);
    const initialAudienceCountCalls =
      resolveAudienceCountAction.mock.calls.length;

    const toggleWaitlistButton = Array.from(
      document.querySelectorAll("button"),
    ).find((button) => button.textContent === "Toggle Waitlist");
    if (!(toggleWaitlistButton instanceof HTMLButtonElement)) {
      throw new Error("Toggle Waitlist button not found");
    }

    act(() => {
      toggleWaitlistButton.click();
    });
    await settleAsyncWork();

    act(() => {
      toggleWaitlistButton.click();
    });
    await settleAsyncWork();

    expect(loadMemberStatusCountsForProjects).toHaveBeenCalledTimes(1);
    expect(resolveAudienceCountAction.mock.calls.length).toBeGreaterThan(
      initialAudienceCountCalls,
    );
  });

  it("shows a default zero audience and skips the count action until a status is selected", async () => {
    setupDom();

    const loadMemberStatusCountsForProjects = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: { Waitlist: 5 },
      }),
    );
    const resolveAudienceCountAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: { count: 5, hasAppliedFilters: true },
      }),
    );
    const previewAudienceAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: [],
      }),
    );
    const searchProjectVolunteersAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: [],
      }),
    );
    const loadComposePreviewAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: {
          audienceSize: 0,
          sampleIndex: 0,
          sampleCount: 0,
          sample: null,
          warningCount: 0,
          affectedContacts: [],
          footerAddress: null,
        },
      }),
    );
    const saveCampaignWizardDraftAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: {
          runId: "run-1",
          launchType: "normal_email",
          kind: "project",
          name: null,
          fromEmail: "pnwbio@adventurescientists.org",
          replyToEmail: "pnwbio@adventurescientists.org",
          subjectTemplate: null,
          bodyHtmlTemplate: null,
          bodyTextTemplate: null,
          preheader: null,
          audienceCriteria: {
            projectId: null,
            projectIds: [],
            statuses: [],
            contactIds: [],
            expeditionIds: [],
            lastActivityWindow: "all_time",
            hasReplied: "either",
            hasClicked: "either",
          },
          audienceSize: null,
          state: "draft",
          scheduledAt: null,
          updatedAt: "2026-05-20T12:00:00.000Z",
          operatorEmail: "operator@example.com",
        },
      }),
    );

    vi.doMock("../../app/broadcasts/_lib/audience-data-source", () => ({
      loadAudienceStateCountsAction: vi.fn(() =>
        Promise.resolve({
          ok: true as const,
          data: {
            byState: [],
            noStateOnFile: 0,
            total: 5,
            lastSyncedAt: "2026-11-06T00:00:00.000Z",
          },
        }),
      ),
      loadMemberStatusCountsForProjects,
      loadComposePreviewAction,
      loadSelectedAliasSignatureAction: vi.fn(() =>
        Promise.resolve({ ok: true as const, data: "" }),
      ),
      previewAudienceAction,
      resolveAudienceCountAction,
      saveCampaignWizardDraftAction,
      searchProjectVolunteersAction,
    }));
    vi.doMock("../../app/broadcasts/actions", () => ({
      schedule: vi.fn(),
      sendNow: vi.fn(),
      testSend: vi.fn(),
    }));
    vi.doMock("../../app/broadcasts/new/_components/launch-type-step", () => ({
      LaunchTypeStep: ({ onContinue }: { readonly onContinue: () => void }) => (
        <button onClick={onContinue}>Launch continue</button>
      ),
    }));
    vi.doMock(
      "../../app/broadcasts/new/_components/name-and-sender-step",
      () => ({
        NameAndSenderStep: ({
          onContinue,
        }: {
          readonly onContinue: () => void;
        }) => <button onClick={onContinue}>Sender continue</button>,
      }),
    );
    vi.doMock("../../app/broadcasts/new/_components/compose-step", () => ({
      ComposeStep: () => <div>Compose</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/preview-step", () => ({
      PreviewStep: () => <div>Preview</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/review-step", () => ({
      ReviewStep: () => <div>Review</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/wizard-rail", () => ({
      WizardRail: () => null,
    }));
    vi.doUnmock("../../app/broadcasts/new/_components/audience-builder-step");

    const { NewCampaignWizard } =
      await import("../../app/broadcasts/new/_components/new-campaign-wizard");

    const bootstrap: AudienceBuilderBootstrap = {
      projects: [
        {
          host: {
            id: "project-1",
            name: "Pacific Northwest Bio",
            alias: null,
            projectAlias: "PNW Biodiversity",
            aliasHint: "pnwbio@",
            connectedToProjectId: null,
            isSubProject: false,
          },
          connectedSubs: [],
        },
      ],
      expeditions: [],
      statuses: ["Waitlist"],
      senderOptions: [
        {
          projectId: "project-1",
          projectName: "Pacific Northwest Bio",
          projectAliasLabel: "pnwbio@",
          email: "pnwbio@adventurescientists.org",
          connectedToProjectId: null,
          status: "verified",
          senderType: "project",
        },
      ],
      activeSmsSender: {
        id: "sms-sender-1",
        displayName: "Adventure Scientists",
        phoneE164: "+14065550199",
      },
    };
    const draft: CampaignWizardDraftData = {
      runId: "run-1",
      launchType: "normal_email",
      kind: "project",
      name: null,
      fromEmail: "pnwbio@adventurescientists.org",
      replyToEmail: "pnwbio@adventurescientists.org",
      subjectTemplate: null,
      bodyDesignJson: null,
      bodyHtmlTemplate: null,
      bodyTextTemplate: null,
      preheader: null,
      audienceCriteria: {
        projectId: "project-1",
        projectIds: ["project-1"],
        statuses: [],
        contactIds: [],
        expeditionIds: [],
        lastActivityWindow: "all_time",
        hasReplied: "either",
        hasClicked: "either",
      },
      audienceSize: null,
      state: "draft",
      scheduledAt: null,
      updatedAt: "2026-05-20T12:00:00.000Z",
      operatorEmail: "operator@example.com",
    };

    act(() => {
      root?.render(
        <NewCampaignWizard
          bootstrap={bootstrap}
          draft={draft}
          isAdmin={true}
        />,
      );
    });
    await settleAsyncWork();

    // The wizard now opens a draft with a sender but no name at the
    // name & sender step (land-on-last-step), so step 0 isn't shown; advance
    // from there via "Sender continue".
    const senderContinueButton = Array.from(
      document.querySelectorAll("button"),
    ).find((button) => button.textContent === "Sender continue");
    if (!(senderContinueButton instanceof HTMLButtonElement)) {
      throw new Error("Sender continue button not found");
    }

    act(() => {
      senderContinueButton.click();
    });
    await settleAsyncWork();
    await settleAsyncWork();
    await settleAsyncWork();

    expect(resolveAudienceCountAction).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      "No recipients match the current filters.",
    );

    const continueButton = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "Continue",
    );
    if (!(continueButton instanceof HTMLButtonElement)) {
      throw new Error("Continue button not found");
    }

    expect(continueButton.disabled).toBe(true);
    expect(continueButton.getAttribute("aria-disabled")).toBe("true");
    expect(document.body.textContent).toContain("0");
  });

  it("renders both forests host and connected sub-projects as toggleable project rows", async () => {
    setupDom();

    const loadMemberStatusCountsForProjects = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: { Waitlist: 8 },
      }),
    );
    const resolveAudienceCountAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: { count: 8, hasAppliedFilters: true },
      }),
    );
    const previewAudienceAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: [],
      }),
    );
    const searchProjectVolunteersAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: [],
      }),
    );
    const loadComposePreviewAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: {
          audienceSize: 0,
          sampleIndex: 0,
          sampleCount: 0,
          sample: null,
          warningCount: 0,
          affectedContacts: [],
          footerAddress: null,
        },
      }),
    );
    const saveCampaignWizardDraftAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: {
          runId: "run-1",
          launchType: "normal_email",
          kind: "project",
          name: null,
          fromEmail: "forests@adventurescientists.org",
          replyToEmail: "forests@adventurescientists.org",
          subjectTemplate: null,
          bodyHtmlTemplate: null,
          bodyTextTemplate: null,
          preheader: null,
          audienceCriteria: {
            projectId: null,
            projectIds: [],
            statuses: [],
            contactIds: [],
            expeditionIds: [],
            lastActivityWindow: "all_time",
            hasReplied: "either",
            hasClicked: "either",
          },
          audienceSize: null,
          state: "draft",
          scheduledAt: null,
          updatedAt: "2026-05-20T12:00:00.000Z",
          operatorEmail: "operator@example.com",
        },
      }),
    );

    vi.doMock("../../app/broadcasts/_lib/audience-data-source", () => ({
      loadAudienceStateCountsAction: vi.fn(() =>
        Promise.resolve({
          ok: true as const,
          data: {
            byState: [],
            noStateOnFile: 0,
            total: 5,
            lastSyncedAt: "2026-11-06T00:00:00.000Z",
          },
        }),
      ),
      loadMemberStatusCountsForProjects,
      loadComposePreviewAction,
      loadSelectedAliasSignatureAction: vi.fn(() =>
        Promise.resolve({ ok: true as const, data: "" }),
      ),
      previewAudienceAction,
      resolveAudienceCountAction,
      saveCampaignWizardDraftAction,
      searchProjectVolunteersAction,
    }));
    vi.doMock("../../app/broadcasts/actions", () => ({
      schedule: vi.fn(),
      sendNow: vi.fn(),
      testSend: vi.fn(),
    }));
    vi.doMock("../../app/broadcasts/new/_components/launch-type-step", () => ({
      LaunchTypeStep: ({ onContinue }: { readonly onContinue: () => void }) => (
        <button onClick={onContinue}>Launch continue</button>
      ),
    }));
    vi.doMock(
      "../../app/broadcasts/new/_components/name-and-sender-step",
      () => ({
        NameAndSenderStep: ({
          onContinue,
        }: {
          readonly onContinue: () => void;
        }) => <button onClick={onContinue}>Sender continue</button>,
      }),
    );
    vi.doMock("../../app/broadcasts/new/_components/compose-step", () => ({
      ComposeStep: () => <div>Compose</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/preview-step", () => ({
      PreviewStep: () => <div>Preview</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/review-step", () => ({
      ReviewStep: () => <div>Review</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/wizard-rail", () => ({
      WizardRail: () => null,
    }));

    const { NewCampaignWizard } =
      await import("../../app/broadcasts/new/_components/new-campaign-wizard");

    const bootstrap: AudienceBuilderBootstrap = {
      projects: [
        {
          host: {
            id: "project-butternut",
            name: "Restoring Butternut Forest Health",
            alias: null,
            projectAlias: "Beech & Butternut",
            aliasHint: "forests@",
            connectedToProjectId: null,
            isSubProject: false,
          },
          connectedSubs: [
            {
              id: "project-beech",
              name: "Saving American Beech",
              alias: null,
              projectAlias: "Beech & Butternut",
              aliasHint: "forests@",
              connectedToProjectId: "project-butternut",
              isSubProject: true,
            },
          ],
        },
      ],
      expeditions: [],
      statuses: ["Waitlist"],
      senderOptions: [
        {
          projectId: "project-butternut",
          projectName: "Restoring Butternut Forest Health",
          projectAliasLabel: "forests@",
          email: "forests@adventurescientists.org",
          connectedToProjectId: null,
          status: "verified",
          senderType: "project",
        },
      ],
      activeSmsSender: {
        id: "sms-sender-1",
        displayName: "Adventure Scientists",
        phoneE164: "+14065550199",
      },
    };
    const draft: CampaignWizardDraftData = {
      runId: "run-1",
      launchType: "normal_email",
      kind: "project",
      name: null,
      fromEmail: "forests@adventurescientists.org",
      replyToEmail: "forests@adventurescientists.org",
      subjectTemplate: null,
      bodyDesignJson: null,
      bodyHtmlTemplate: null,
      bodyTextTemplate: null,
      preheader: null,
      audienceCriteria: {
        projectId: "project-butternut",
        projectIds: ["project-butternut", "project-beech"],
        statuses: [],
        contactIds: [],
        expeditionIds: [],
        lastActivityWindow: "all_time",
        hasReplied: "either",
        hasClicked: "either",
      },
      audienceSize: null,
      state: "draft",
      scheduledAt: null,
      updatedAt: "2026-05-20T12:00:00.000Z",
      operatorEmail: "operator@example.com",
    };

    act(() => {
      root?.render(
        <NewCampaignWizard
          bootstrap={bootstrap}
          draft={draft}
          isAdmin={true}
        />,
      );
    });
    await settleAsyncWork();

    // The wizard now opens a draft with a sender but no name at the
    // name & sender step (land-on-last-step), so step 0 isn't shown; advance
    // from there via "Sender continue".
    const senderContinueButton = Array.from(
      document.querySelectorAll("button"),
    ).find((button) => button.textContent === "Sender continue");
    if (!(senderContinueButton instanceof HTMLButtonElement)) {
      throw new Error("Sender continue button not found");
    }

    act(() => {
      senderContinueButton.click();
    });
    await settleAsyncWork();
    await settleAsyncWork();
    await settleAsyncWork();

    const projectButtons = Array.from(
      document.querySelectorAll("button"),
    ).filter((button) =>
      button.getAttribute("aria-label")?.startsWith("Choose project "),
    );

    expect(projectButtons).toHaveLength(2);
    expect(
      document.querySelector(
        '[aria-label="Project Restoring Butternut Forest Health is locked to this sender alias"]',
      ),
    ).toBeNull();
    expect(
      document.querySelector(
        '[aria-label="Project Saving American Beech is locked to this sender alias"]',
      ),
    ).toBeNull();
  });

  it("lists active projects and uses single-select reachable status counts on the SMS path", async () => {
    setupDom();

    const loadMemberStatusCountsForProjects = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: { Waitlist: 4 },
      }),
    );
    const resolveAudienceCountAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: { count: 4, hasAppliedFilters: true },
      }),
    );
    const previewAudienceAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: [],
      }),
    );
    const searchProjectVolunteersAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: [],
      }),
    );
    const loadComposePreviewAction = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        data: {
          audienceSize: 0,
          sampleIndex: 0,
          sampleCount: 0,
          sample: null,
          warningCount: 0,
          affectedContacts: [],
          footerAddress: null,
        },
      }),
    );
    const saveCampaignWizardDraftAction = vi.fn(
      (
        input: {
          readonly runId: string;
          readonly launchType: "normal_email" | "html_email" | "sms";
          readonly kind: "project" | "newsletter";
          readonly name: string | null;
          readonly fromEmail: string | null;
          readonly replyToEmail: string | null;
          readonly subjectTemplate: string | null;
          readonly bodyHtmlTemplate: string | null;
          readonly bodyTextTemplate: string | null;
          readonly preheader: string | null;
          readonly audienceCriteria: CampaignWizardDraftData["audienceCriteria"];
          readonly audienceSize: number | null;
        },
      ) => ({
        ok: true as const,
        data: {
          runId: input.runId,
          launchType: input.launchType,
          kind: input.kind,
          name: input.name,
          fromEmail: input.fromEmail,
          replyToEmail: input.replyToEmail,
          subjectTemplate: input.subjectTemplate,
          bodyDesignJson: null,
          bodyHtmlTemplate: input.bodyHtmlTemplate,
          bodyTextTemplate: input.bodyTextTemplate,
          preheader: input.preheader,
          audienceCriteria: input.audienceCriteria,
          audienceSize: input.audienceSize,
          state: "draft" as const,
          scheduledAt: null,
          updatedAt: "2026-05-20T12:00:00.000Z",
          operatorEmail: "operator@example.com",
        },
      }),
    );

    vi.doMock("../../app/broadcasts/_lib/audience-data-source", () => ({
      loadAudienceStateCountsAction: vi.fn(() =>
        Promise.resolve({
          ok: true as const,
          data: {
            byState: [],
            noStateOnFile: 0,
            total: 5,
            lastSyncedAt: "2026-11-06T00:00:00.000Z",
          },
        }),
      ),
      loadMemberStatusCountsForProjects,
      loadComposePreviewAction,
      loadSelectedAliasSignatureAction: vi.fn(() =>
        Promise.resolve({ ok: true as const, data: "" }),
      ),
      previewAudienceAction,
      resolveAudienceCountAction,
      saveCampaignWizardDraftAction,
      searchProjectVolunteersAction,
    }));
    vi.doMock("../../app/broadcasts/actions", () => ({
      previewSmsBroadcast: vi.fn(),
      schedule: vi.fn(),
      sendNow: vi.fn(),
      sendSmsBroadcastNow: vi.fn(),
      sendSmsBroadcastTest: vi.fn(),
      testSend: vi.fn(),
    }));
    vi.doMock("../../app/broadcasts/new/_components/launch-type-step", () => ({
      LaunchTypeStep: ({ onContinue }: { readonly onContinue: () => void }) => (
        <button onClick={onContinue}>Launch continue</button>
      ),
    }));
    vi.doMock(
      "../../app/broadcasts/new/_components/name-and-sender-step",
      () => ({
        NameAndSenderStep: ({
          onContinue,
        }: {
          readonly onContinue: () => void;
        }) => <button onClick={onContinue}>Sender continue</button>,
      }),
    );
    vi.doMock("../../app/broadcasts/new/_components/compose-step", () => ({
      ComposeStep: () => <div>Compose</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/preview-step", () => ({
      PreviewStep: () => <div>Preview</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/review-step", () => ({
      ReviewStep: () => <div>Review</div>,
    }));
    vi.doMock("../../app/broadcasts/new/_components/wizard-rail", () => ({
      WizardRail: () => null,
    }));
    vi.doUnmock("../../app/broadcasts/new/_components/audience-builder-step");

    const { NewCampaignWizard } =
      await import("../../app/broadcasts/new/_components/new-campaign-wizard");

    const bootstrap: AudienceBuilderBootstrap = {
      projects: [
        {
          host: {
            id: "project-1",
            name: "Restoring Butternut Forest Health",
            alias: null,
            projectAlias: "Butternut",
            aliasHint: "forests@",
            connectedToProjectId: null,
            isSubProject: false,
          },
          connectedSubs: [],
        },
        {
          host: {
            id: "project-2",
            name: "Saving American Beech",
            alias: null,
            projectAlias: "Beech",
            aliasHint: "beech@",
            connectedToProjectId: null,
            isSubProject: false,
          },
          connectedSubs: [],
        },
      ],
      expeditions: [],
      statuses: ["Waitlist"],
      senderOptions: [],
      activeSmsSender: {
        id: "sms-sender-1",
        displayName: "Adventure Scientists",
        phoneE164: "+14065550199",
      },
    };
    const draft: CampaignWizardDraftData = {
      runId: "run-1",
      launchType: "sms",
      kind: "project",
      name: null,
      fromEmail: null,
      replyToEmail: null,
      subjectTemplate: null,
      bodyDesignJson: null,
      bodyHtmlTemplate: null,
      bodyTextTemplate: null,
      preheader: null,
      audienceCriteria: {
        projectId: null,
        projectIds: [],
        statuses: [],
        contactIds: [],
        expeditionIds: [],
        lastActivityWindow: "all_time",
        hasReplied: "either",
        hasClicked: "either",
      },
      audienceSize: null,
      state: "draft",
      scheduledAt: null,
      updatedAt: "2026-05-20T12:00:00.000Z",
      operatorEmail: "operator@example.com",
    };

    act(() => {
      root?.render(
        <NewCampaignWizard
          bootstrap={bootstrap}
          draft={draft}
          isAdmin={true}
        />,
      );
    });
    await settleAsyncWork();

    // The wizard now opens a draft with a sender but no name at the
    // name & sender step (land-on-last-step), so step 0 isn't shown; advance
    // from there via "Sender continue".
    const senderContinueButton = Array.from(
      document.querySelectorAll("button"),
    ).find((button) => button.textContent === "Sender continue");
    if (!(senderContinueButton instanceof HTMLButtonElement)) {
      throw new Error("Sender continue button not found");
    }

    act(() => {
      senderContinueButton.click();
    });
    await settleAsyncWork();

    const projectStatusButton = Array.from(
      document.querySelectorAll("button"),
    ).find((button) => button.textContent.includes("Project / status"));
    if (!(projectStatusButton instanceof HTMLButtonElement)) {
      throw new Error("Project / status chooser button not found");
    }

    act(() => {
      projectStatusButton.click();
    });
    await settleAsyncWork();

    const continueButtonBeforeProject = Array.from(
      document.querySelectorAll("button"),
    ).find((button) => button.textContent === "Continue");
    if (!(continueButtonBeforeProject instanceof HTMLButtonElement)) {
      throw new Error("Continue button not found");
    }

    expect(continueButtonBeforeProject.disabled).toBe(true);

    let projectButtons = Array.from(document.querySelectorAll("button")).filter(
      (button) =>
        button.getAttribute("aria-label")?.startsWith("Choose project "),
    );
    expect(projectButtons).toHaveLength(2);

    const firstProjectButton = projectButtons[0];
    if (!(firstProjectButton instanceof HTMLButtonElement)) {
      throw new Error("First SMS project button not found");
    }

    act(() => {
      firstProjectButton.click();
    });
    await settleAsyncWork();
    await settleAsyncWork();

    expect(loadMemberStatusCountsForProjects).toHaveBeenLastCalledWith(
      ["project-1"],
      "sms",
    );

    projectButtons = Array.from(document.querySelectorAll("button")).filter(
      (button) =>
        button.getAttribute("aria-label")?.startsWith("Choose project "),
    );
    expect(projectButtons[0]?.getAttribute("aria-pressed")).toBe("true");

    const secondProjectButton = projectButtons[1];
    if (!(secondProjectButton instanceof HTMLButtonElement)) {
      throw new Error("Second SMS project button not found");
    }

    act(() => {
      secondProjectButton.click();
    });
    await settleAsyncWork();
    await settleAsyncWork();

    projectButtons = Array.from(document.querySelectorAll("button")).filter(
      (button) =>
        button.getAttribute("aria-label")?.startsWith("Choose project "),
    );
    expect(loadMemberStatusCountsForProjects).toHaveBeenLastCalledWith(
      ["project-2"],
      "sms",
    );
    expect(projectButtons[0]?.getAttribute("aria-pressed")).toBe("false");
    expect(projectButtons[1]?.getAttribute("aria-pressed")).toBe("true");
  });
});
