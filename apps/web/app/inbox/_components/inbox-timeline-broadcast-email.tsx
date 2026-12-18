"use client";

import { useEffect, useState } from "react";

import { cn } from "@/lib/utils";

interface BroadcastEmailCopy {
  readonly subject: string;
  readonly html: string | null;
  readonly text: string;
}

type LoadState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly copy: BroadcastEmailCopy };

function isBroadcastEmailCopy(value: unknown): value is BroadcastEmailCopy {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.subject === "string" &&
    typeof record.text === "string" &&
    (record.html === null || typeof record.html === "string")
  );
}

/**
 * The Houston broadcast email this contact was sent, loaded when the row is
 * expanded. HTML renders in a fully sandboxed frame (no scripts, no same-
 * origin access, no navigation of this page); the copy's unsubscribe links
 * are inert, so reading it can never unsubscribe the volunteer.
 */
export function BroadcastEmailContent({ url }: { readonly url: string }) {
  const [state, setState] = useState<LoadState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;

    setState({ status: "loading" });
    fetch(url, { cache: "no-store" })
      .then(async (response) => {
        const body: unknown = response.ok ? await response.json() : null;
        if (cancelled) {
          return;
        }
        setState(
          isBroadcastEmailCopy(body)
            ? { status: "ready", copy: body }
            : { status: "error" },
        );
      })
      .catch(() => {
        if (!cancelled) {
          setState({ status: "error" });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [url]);

  if (state.status === "loading") {
    return (
      <p className="text-[12.5px] text-slate-500" role="status">
        Loading email…
      </p>
    );
  }

  if (state.status === "error") {
    return (
      <p className="text-[12.5px] text-slate-500" role="status">
        This email could not be loaded.
      </p>
    );
  }

  const { copy } = state;

  return (
    <div className="space-y-2" data-testid="broadcast-email-content">
      {copy.html !== null ? (
        <iframe
          title={`Email: ${copy.subject}`}
          srcDoc={copy.html}
          sandbox=""
          referrerPolicy="no-referrer"
          className="block w-full rounded-lg border border-slate-200 bg-white"
          style={{ height: 560 }}
        />
      ) : (
        <p
          className={cn(
            "whitespace-pre-wrap text-pretty text-[13.5px] leading-relaxed text-slate-700",
            "break-words [overflow-wrap:anywhere]",
          )}
        >
          {copy.text}
        </p>
      )}
      <p className="text-[11px] text-slate-400">
        As sent to this contact. Unsubscribe links are turned off in this copy.
      </p>
    </div>
  );
}
