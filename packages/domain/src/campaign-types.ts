export type MergeToken =
  | "firstName"
  | "projectName"
  | "aliasEmail"
  | "viewInBrowser"
  | "summerListLink";

export interface AudienceMember {
  readonly contactId: string | null;
  readonly newsletterSubscriberId: string | null;
  readonly frozenEmail: string;
  readonly frozenFirstName: string | null;
  readonly frozenProjectName: string | null;
  readonly frozenProjectId: string | null;
  readonly frozenAliasEmail: string | null;
}

export interface ExcludedMember extends AudienceMember {
  readonly reason:
    | "suppressed"
    | "bounced_repeatedly"
    | "opted_out_project"
    | "opted_out_newsletter"
    | "opted_out_all"
    | "opted_out_list"
    | "opted_out_salesforce";
}

export interface MergeContext {
  readonly firstName: string | null;
  readonly projectName: string | null;
  readonly aliasEmail: string | null;
  readonly viewInBrowserUrl: string | null;
  /** The recipient's own Endurance link onto the Whitebark Pine summer list (Endurance D-074); null when not configured. */
  readonly summerListUrl?: string | null;
}

export type MissingTokensByContact = Readonly<Record<string, readonly string[]>>;
