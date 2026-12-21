/**
 * Who is speaking on an email address (D-067).
 *
 * - `project`: a project inbox alias (`project_aliases.alias`), the monitored
 *   mailbox, or another configured internal address. "The project speaking"
 *   (D-049). Checked first, so an alias on the AS domain is never staff.
 * - `staff`: any other address on the Adventure Scientists domain, including
 *   people who have left and role addresses such as info@ or admin@.
 * - `external`: everything else, including a staff member's personal Gmail.
 *
 * Houston is single-tenant, so the domain is a code constant rather than an
 * env var: one fewer way to misconfigure identity.
 */
export const STAFF_EMAIL_DOMAIN = "adventurescientists.org";

/** `LIKE` pattern for SQL filters on lower-cased email columns. */
export const STAFF_EMAIL_SQL_LIKE_PATTERN = `%@${STAFF_EMAIL_DOMAIN}`;

export type AddressRole = "project" | "staff" | "external";

const STAFF_EMAIL_SUFFIX = `@${STAFF_EMAIL_DOMAIN}`;
const EMPTY_ADDRESS_SET: ReadonlySet<string> = new Set<string>();

function normalizeAddress(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * True when the address is on the Adventure Scientists domain, whatever its
 * role (alias, mailbox or personal staff address).
 */
export function isAdventureScientistsDomainEmail(email: string): boolean {
  return normalizeAddress(email).endsWith(STAFF_EMAIL_SUFFIX);
}

function hasProjectAddress(
  projectAddresses: ReadonlySet<string>,
  normalized: string,
): boolean {
  if (projectAddresses.has(normalized)) {
    return true;
  }

  for (const address of projectAddresses) {
    if (normalizeAddress(address) === normalized) {
      return true;
    }
  }

  return false;
}

/**
 * Classify one email address. `projectAddresses` holds the project inbox
 * aliases plus the monitored mailbox / configured internal addresses; lookups
 * ignore case and surrounding whitespace.
 */
export function classifyEmailAddress(
  email: string,
  projectAddresses: ReadonlySet<string>,
): AddressRole {
  const normalized = normalizeAddress(email);

  if (normalized.length === 0) {
    return "external";
  }

  if (hasProjectAddress(projectAddresses, normalized)) {
    return "project";
  }

  return normalized.endsWith(STAFF_EMAIL_SUFFIX) ? "staff" : "external";
}

export function isStaffEmailAddress(
  email: string,
  projectAddresses: ReadonlySet<string> = EMPTY_ADDRESS_SET,
): boolean {
  return classifyEmailAddress(email, projectAddresses) === "staff";
}

/**
 * A staff contact is a contact whose primary email or any email identity is a
 * staff address. Pass `projectAddresses` so an alias contact is not counted
 * as staff.
 */
export function isStaffContact(
  contact: { readonly primaryEmail: string | null },
  emailIdentities: readonly string[],
  projectAddresses: ReadonlySet<string> = EMPTY_ADDRESS_SET,
): boolean {
  const candidates =
    contact.primaryEmail === null
      ? emailIdentities
      : [contact.primaryEmail, ...emailIdentities];

  return candidates.some((email) =>
    isStaffEmailAddress(email, projectAddresses),
  );
}
