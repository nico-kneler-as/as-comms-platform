import { redirect } from "next/navigation";

import { isAutomatedEmailEditorEnabled } from "@/src/server/automated-email/editor-switch";

interface PageProps {
  readonly params: Promise<{ readonly projectId: string }>;
}

export default async function AutomatedEmailsPage({ params }: PageProps) {
  const { projectId } = await params;
  const projectUrl = `/settings/projects/${encodeURIComponent(decodeURIComponent(projectId))}`;
  // Paused (D-069): back to the project, without the hidden tab.
  redirect(
    isAutomatedEmailEditorEnabled()
      ? `${projectUrl}?tab=automated-emails`
      : projectUrl,
  );
}
