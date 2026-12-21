import {
  classifyEmailAddress,
  type AddressRole,
} from "@as-comms/domain/staff-address";

/**
 * D-067 wording for staff mail. Pending Chrissy's brand review (PRD #807,
 * decision 5): change it here and every surface follows.
 */
export const AS_TEAM_LABEL = "AS team";
export const INTERNAL_MARKER_LABEL = "Internal";

const HEADER_EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;

export function headerEmails(header: string | null | undefined): string[] {
  if (typeof header !== "string" || header.trim().length === 0) {
    return [];
  }

  return Array.from(
    new Set(
      Array.from(header.matchAll(HEADER_EMAIL_PATTERN), (match) =>
        match[0].trim().toLowerCase(),
      ),
    ),
  );
}

function firstHeaderDisplayName(
  header: string | null | undefined,
): string | null {
  if (typeof header !== "string") {
    return null;
  }

  const firstEntry = header.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/u)[0] ?? "";
  const angleIndex = firstEntry.indexOf("<");

  if (angleIndex <= 0) {
    return null;
  }

  const name = firstEntry
    .slice(0, angleIndex)
    .trim()
    .replace(/^"+|"+$/gu, "")
    .trim();

  return name.length > 0 ? name : null;
}

/**
 * First name from a display name: "Lila Sadler" → "Lila";
 * "Sadler, Lila" → "Lila". Email-like or empty names give null.
 */
export function firstNameFromDisplayName(
  displayName: string | null | undefined,
): string | null {
  if (typeof displayName !== "string") {
    return null;
  }

  const trimmed = displayName.trim();

  if (trimmed.length === 0 || trimmed.includes("@")) {
    return null;
  }

  const commaParts = trimmed.split(",");
  const givenPart =
    commaParts.length === 2 ? (commaParts[1] ?? "").trim() : trimmed;
  const first = givenPart.split(/\s+/u)[0]?.replace(/[^\p{L}\p{M}'-]/gu, "");

  return first !== undefined && first.length > 0 ? first : null;
}

export function asTeamLabel(firstName: string | null): string {
  return firstName === null ? AS_TEAM_LABEL : `${AS_TEAM_LABEL} · ${firstName}`;
}

export interface StaffEmailMarkers {
  readonly senderRole: AddressRole;
  /** Staff-sent with no external participant on From/To/Cc (D-067 point 3). */
  readonly isInternal: boolean;
  /** "AS team · <first name>" for staff-sent mail, else null. */
  readonly staffActorLabel: string | null;
}

/**
 * Who sent an email and whether it is internal, from its headers (D-067).
 * `projectAddresses` holds the project aliases and the captured mailbox.
 * `staffDisplayNameByEmail` is the fallback for the first name when the From
 * header has no display name.
 */
export function resolveStaffEmailMarkers(input: {
  readonly fromHeader: string | null | undefined;
  readonly fromEmails?: readonly string[];
  readonly toHeader: string | null | undefined;
  readonly ccHeader: string | null | undefined;
  readonly recipientEmails?: readonly string[];
  readonly projectAddresses: ReadonlySet<string>;
  readonly staffDisplayNameByEmail?: ReadonlyMap<string, string>;
}): StaffEmailMarkers {
  const fromEmails = [
    ...headerEmails(input.fromHeader),
    ...(input.fromEmails ?? []).map((email) => email.trim().toLowerCase()),
  ];
  const senderEmail = fromEmails[0] ?? null;
  const senderRole: AddressRole =
    senderEmail === null
      ? "external"
      : classifyEmailAddress(senderEmail, input.projectAddresses);

  if (senderRole !== "staff" || senderEmail === null) {
    return { senderRole, isInternal: false, staffActorLabel: null };
  }

  const participants = new Set([
    ...fromEmails,
    ...headerEmails(input.toHeader),
    ...headerEmails(input.ccHeader),
    ...(input.recipientEmails ?? []).map((email) => email.trim().toLowerCase()),
  ]);
  const hasExternalParticipant = [...participants].some(
    (email) =>
      classifyEmailAddress(email, input.projectAddresses) === "external",
  );
  const firstName =
    firstNameFromDisplayName(firstHeaderDisplayName(input.fromHeader)) ??
    firstNameFromDisplayName(
      input.staffDisplayNameByEmail?.get(senderEmail) ?? null,
    );

  return {
    senderRole,
    isInternal: !hasExternalParticipant,
    staffActorLabel: asTeamLabel(firstName),
  };
}
