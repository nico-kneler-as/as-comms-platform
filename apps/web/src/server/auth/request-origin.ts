import { NextRequest } from "next/server";

/**
 * Behind Railway's proxy, `next start` builds `request.url` from the address
 * the server listens on (`https://localhost:8080/...`), not from the domain
 * the browser used. Auth.js derives the OAuth `redirect_uri` from that URL in
 * the `/api/auth/*` route handler, so without `AUTH_URL` the Google callback
 * points at localhost, and with `AUTH_URL` every sign-in is forced onto one
 * domain (the PKCE cookie set on the other domain is then missing).
 *
 * This rewrites the request's origin to the public domain from
 * `x-forwarded-host` / `x-forwarded-proto`, but only for hosts we serve. Any
 * other host leaves the request untouched, so a forged header cannot steer
 * the redirect_uri. When `AUTH_URL` is set, next-auth still overrides the
 * origin with it, so this is a no-op until that variable is removed.
 */
export function readAllowedAuthHosts(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlySet<string> {
  const hosts = new Set<string>();

  for (const key of ["NEXT_PUBLIC_APP_URL", "MCP_PUBLIC_URL", "AUTH_URL"]) {
    const value = env[key];
    if (!value) continue;
    try {
      hosts.add(new URL(value).host.toLowerCase());
    } catch {
      // Ignore malformed values; they simply don't widen the allowlist.
    }
  }

  for (const entry of (env.AUTH_ALLOWED_HOSTS ?? "").split(",")) {
    const host = entry.trim().toLowerCase();
    if (host.length > 0) hosts.add(host);
  }

  return hosts;
}

function firstHeaderValue(value: string | null): string | null {
  const first = value?.split(",")[0]?.trim();
  return first && first.length > 0 ? first : null;
}

export function withPublicOrigin(
  request: NextRequest,
  allowedHosts: ReadonlySet<string> = readAllowedAuthHosts(),
): NextRequest {
  const host = firstHeaderValue(
    request.headers.get("x-forwarded-host") ?? request.headers.get("host"),
  )?.toLowerCase();

  if (!host || !allowedHosts.has(host)) {
    return request;
  }

  const forwardedProto = firstHeaderValue(
    request.headers.get("x-forwarded-proto"),
  );
  const protocol =
    forwardedProto === "http" || forwardedProto === "https"
      ? forwardedProto
      : request.nextUrl.protocol.replace(":", "");

  const publicOrigin = `${protocol}://${host}`;
  const { href, origin } = request.nextUrl;
  if (origin === publicOrigin) {
    return request;
  }

  return new NextRequest(href.replace(origin, publicOrigin), request);
}
