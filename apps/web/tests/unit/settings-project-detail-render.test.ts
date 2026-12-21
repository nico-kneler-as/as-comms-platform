import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock(
  "@/app/settings/projects/[projectId]/automated-emails/_components/template-list",
  () => ({
    AutomatedEmailTemplateList: () => null,
  }),
);

vi.mock("next/link", () => ({
  default: ({ children }: { readonly children: unknown }) => children,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    refresh: vi.fn(),
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

vi.mock("lucide-react", () => ({
  AlertTriangle: () => null,
  ArrowLeft: () => null,
  BookOpen: () => null,
  Check: () => null,
  ChevronRight: () => null,
  Circle: () => null,
  Flag: () => null,
  FolderOpen: () => null,
  Inbox: () => null,
  Link2: () => null,
  Link2Off: () => null,
  Loader2: () => null,
  Mail: () => null,
  MailOpen: () => null,
  Pencil: () => null,
  Plus: () => null,
  RefreshCw: () => null,
  RotateCw: () => null,
  Search: () => null,
  Send: () => null,
  SlidersHorizontal: () => null,
  Sparkle: () => null,
  Sparkles: () => null,
  Trash2: () => null,
  UserPlus: () => null,
  X: () => null,
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children }: { readonly children: unknown }) => children,
}));

vi.mock("@/components/ui/input", () => ({
  Input: () => null,
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { readonly children: unknown }) => children,
  DialogContent: ({ children }: { readonly children: unknown }) => children,
  DialogDescription: ({ children }: { readonly children: unknown }) => children,
  DialogFooter: ({ children }: { readonly children: unknown }) => children,
  DialogHeader: ({ children }: { readonly children: unknown }) => children,
  DialogTitle: ({ children }: { readonly children: unknown }) => children,
  DialogTrigger: ({ children }: { readonly children: unknown }) => children,
}));

vi.mock("@/components/ui/status-badge", () => ({
  StatusBadge: ({ label }: { readonly label: string }) => label,
}));

vi.mock("../../app/settings/actions", () => ({
  activateProjectAction: vi.fn(),
  addAiKnowledgeSourceAction: vi.fn(),
  deactivateProjectAction: vi.fn(),
  disconnectProjectAction: vi.fn(),
  removeAiKnowledgeSourceAction: vi.fn(),
  setProjectConnectedProjectsAction: vi.fn(),
  syncOneAiKnowledgeSourceAction: vi.fn(),
  submitWizardAiKnowledgeSourcesAction: vi.fn(),
  triggerProjectKnowledgeSynthesisAction: vi.fn(),
  updateAiAutoSyncScheduleAction: vi.fn(),
  updateProjectAliasAction: vi.fn(),
  updateProjectAliasSignatureAction: vi.fn(),
  updateAiKnowledgeSourceAction: vi.fn(),
  updateProjectEmailsAction: vi.fn(),
  updateOperatingContextAction: vi.fn(),
}));

import { ProjectDetail } from "../../app/settings/_components/project-detail";
import type { ProjectSettingsDetailViewModel } from "../../src/server/settings/selectors";

const inactiveProject: ProjectSettingsDetailViewModel = {
  projectId: "project:inactive",
  projectName: "Inactive Project",
  suggestedAlias: "Inactive Project",
  projectAlias: null,
  postmarkSenderStatus: "unverified",
  connectedToProjectId: null,
  isActive: false,
  primaryEmail: "inactive@asc.internal",
  emailAliases: ["inactive@asc.internal"],
  additionalEmailCount: 0,
  aiKnowledgeUrl: null,
  aiKnowledgeSyncedAt: null,
  hasCachedAiKnowledge: false,
  aiKnowledgeSources: [],
  aiOperatingContext: "",
  aiAutoSyncSchedule: "never",
  aiOptimizedSynthesizedAt: null,
  aiOptimizedLastCheckedAt: null,
  aiOptimizedInputHash: null,
  aiKnowledgeSynthesisStale: false,
  memberCount: 0,
  activationRequirementsMet: false,
  isAdmin: false,
  automatedEmailSummary: {
    templateCount: 0,
    activeCount: 0,
  },
  emails: [
    {
      id: "alias:inactive",
      address: "inactive@asc.internal",
      isPrimary: true,
      signature: "",
    },
  ],
  salesforceProjectId: "project:inactive",
  connectedProjects: [],
  connectedToHost: null,
  availableConnectionCandidates: [],
};

describe("ProjectDetail role-aware rendering", () => {
  it("does not render mutation controls for non-admin users", () => {
    const html = renderToStaticMarkup(
      createElement(ProjectDetail, {
        project: inactiveProject,
      }),
    );

    expect(html).toContain("Inbox aliases");
    expect(html).not.toContain("Activate project");
    expect(html).not.toContain("Deactivate project");
    expect(html).not.toContain("Add alias");
    expect(html).not.toContain("Save alias");
    expect(html).not.toContain("Save URL");
    expect(html).not.toContain("Sync");
    expect(html).not.toContain("Make primary");
    expect(html).not.toContain("Save signature");
  });

  it("shows the Automated emails tab by default", () => {
    const html = renderToStaticMarkup(
      createElement(ProjectDetail, { project: inactiveProject }),
    );
    expect(html).toContain("Automated emails");
  });

  it("hides the Automated emails tab while the editor is paused (D-069)", () => {
    const html = renderToStaticMarkup(
      createElement(ProjectDetail, {
        project: inactiveProject,
        automatedEmailsEnabled: false,
      }),
    );
    expect(html).not.toContain("Automated emails");
    expect(html).not.toContain('id="project-tab-automated-emails"');
  });
});
