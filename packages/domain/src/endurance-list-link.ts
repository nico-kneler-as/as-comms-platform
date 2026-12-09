import { createHmac } from "node:crypto";

// Endurance's email list link (Endurance D-074): a per-recipient link that
// puts its reader on one Endurance email list with no account. Endurance
// verifies it at {ENDURANCE_SITE_URL}/lists/{token}; Houston only signs it.
//
//   l1.{list}.{email}.{sig}
//   email = the address trimmed and lowercased, base64url (no padding)
//   sig   = base64url (no padding) HMAC-SHA256 of "l1.{list}.{email}" with LIST_LINK_SECRET
//
// Both apps share LIST_LINK_SECRET. The scheme must match Endurance's
// src/lib/list-link.ts exactly; the test pins it to a vector Endurance made.

export const ENDURANCE_EMAIL_LISTS = ["wbp-summer"] as const;
export type EnduranceEmailList = (typeof ENDURANCE_EMAIL_LISTS)[number];

export const DEFAULT_ENDURANCE_SITE_URL = "https://volunteer.adventurescientists.org";

const MIN_SECRET = 32;
const MAX_EMAIL = 254;
const EMAIL = /^[^\s@]+@[^\s@]+$/u;

export interface EnduranceListLinkConfig {
  readonly secret: string;
  readonly baseUrl: string;
}

/**
 * The config from the environment, or null when LIST_LINK_SECRET is unset or
 * under 32 characters (then {{summerListLink}} renders empty). The base URL
 * is ENDURANCE_SITE_URL, else Endurance's production address.
 */
export function readEnduranceListLinkConfig(
  env: Readonly<Record<string, string | undefined>>,
): EnduranceListLinkConfig | null {
  const secret = env.LIST_LINK_SECRET?.trim() ?? "";
  if (secret.length < MIN_SECRET) return null;
  const siteUrl = env.ENDURANCE_SITE_URL?.trim() ?? "";
  const baseUrl = (siteUrl.length > 0 ? siteUrl : DEFAULT_ENDURANCE_SITE_URL).replace(/\/+$/u, "");
  return { secret, baseUrl };
}

/** The signed token for one address on one list, or null for an address that isn't one. */
export function createEnduranceListLinkToken(input: {
  readonly list: EnduranceEmailList;
  readonly email: string;
  readonly secret: string;
}): string | null {
  const address = input.email.trim().toLowerCase();
  if (address.length > MAX_EMAIL || !EMAIL.test(address)) return null;
  if (input.secret.length < MIN_SECRET) return null;
  const payload = `l1.${input.list}.${Buffer.from(address, "utf8").toString("base64url")}`;
  const sig = createHmac("sha256", input.secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

/** The full link, or null with no config or for an address that isn't one. */
export function buildEnduranceListLinkUrl(input: {
  readonly list: EnduranceEmailList;
  readonly email: string;
  readonly config: EnduranceListLinkConfig | null;
}): string | null {
  if (input.config === null) return null;
  const token = createEnduranceListLinkToken({
    list: input.list,
    email: input.email,
    secret: input.config.secret,
  });
  return token === null ? null : `${input.config.baseUrl}/lists/${token}`;
}
