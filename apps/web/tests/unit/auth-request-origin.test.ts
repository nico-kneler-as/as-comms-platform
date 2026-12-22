import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import {
  readAllowedAuthHosts,
  withPublicOrigin,
} from "../../src/server/auth/request-origin";

const ALLOWED = new Set([
  "comms.example.org",
  "app-production.up.railway.app",
]);

function internalRequest(headers: Record<string, string>): NextRequest {
  return new NextRequest(
    "https://localhost:8080/api/auth/callback/google?code=abc&state=xyz",
    { headers },
  );
}

describe("withPublicOrigin", () => {
  it("rewrites the internal origin to the forwarded public domain", () => {
    const result = withPublicOrigin(
      internalRequest({
        "x-forwarded-host": "comms.example.org",
        "x-forwarded-proto": "https",
      }),
      ALLOWED,
    );

    expect(result.nextUrl.href).toBe(
      "https://comms.example.org/api/auth/callback/google?code=abc&state=xyz",
    );
  });

  it("keeps each allowed domain on its own origin", () => {
    const result = withPublicOrigin(
      internalRequest({
        "x-forwarded-host": "app-production.up.railway.app",
        "x-forwarded-proto": "https",
      }),
      ALLOWED,
    );

    expect(result.nextUrl.origin).toBe("https://app-production.up.railway.app");
  });

  it("falls back to the Host header and takes the first forwarded value", () => {
    const fromHost = withPublicOrigin(
      internalRequest({ host: "comms.example.org" }),
      ALLOWED,
    );
    expect(fromHost.nextUrl.origin).toBe("https://comms.example.org");

    const chained = withPublicOrigin(
      internalRequest({
        "x-forwarded-host": "Comms.Example.org, proxy.internal",
        "x-forwarded-proto": "https, http",
      }),
      ALLOWED,
    );
    expect(chained.nextUrl.origin).toBe("https://comms.example.org");
  });

  it("ignores hosts that are not on the allowlist", () => {
    const request = internalRequest({
      "x-forwarded-host": "attacker.example.com",
      "x-forwarded-proto": "https",
    });

    expect(withPublicOrigin(request, ALLOWED)).toBe(request);
  });

  it("keeps cookies and method when rewriting", () => {
    const request = new NextRequest(
      "https://localhost:8080/api/auth/signin/google",
      {
        method: "POST",
        headers: {
          "x-forwarded-host": "comms.example.org",
          cookie: "authjs.pkce.code_verifier=v1",
        },
      },
    );

    const result = withPublicOrigin(request, ALLOWED);
    expect(result.method).toBe("POST");
    expect(result.cookies.get("authjs.pkce.code_verifier")?.value).toBe("v1");
  });
});

describe("readAllowedAuthHosts", () => {
  it("collects hosts from the public URL variables and the extra list", () => {
    const hosts = readAllowedAuthHosts({
      NEXT_PUBLIC_APP_URL: "https://comms.example.org",
      MCP_PUBLIC_URL: "https://app-production.up.railway.app/api/mcp",
      AUTH_URL: "not a url",
      AUTH_ALLOWED_HOSTS: " Extra.Example.org , ",
    });

    expect([...hosts].sort()).toEqual([
      "app-production.up.railway.app",
      "comms.example.org",
      "extra.example.org",
    ]);
  });
});
