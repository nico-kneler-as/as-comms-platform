import {
  buildGmailMessageRecord,
  normalizeGmailSubject,
  readGmailHeader,
  sha256Text,
  toSafeIsoTimestamp,
  type GmailProviderCloseMessageInput
} from "./gmail-record-builder.js";
import {
  extractGmailBodyPreviewFromMimeMessageResult
} from "./gmail-body.js";
import { gmailRecordSchema, type GmailRecord } from "./gmail.js";

import { z } from "zod";

const emailSchema = z.string().email();

const gmailMboxImportSchema = z.object({
  mboxText: z.string().min(1),
  mboxPath: z.string().min(1),
  capturedMailbox: emailSchema,
  liveAccount: emailSchema,
  projectInboxAliases: z.array(emailSchema).default([]),
  projectInboxAliasOverride: emailSchema.nullable().default(null),
  receivedAt: z.string().datetime(),
  limit: z.number().int().positive().nullable().default(null)
});

export type GmailMboxImportInput = z.input<typeof gmailMboxImportSchema>;

interface ParsedMboxMessage {
  readonly index: number;
  readonly rawMessage: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

function normalizeRecordIdEmail(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function uniqueNormalizedStrings(values: readonly (string | null | undefined)[]): string[] {
  return Array.from(
    new Set(
      values
        .map((value) => normalizeRecordIdEmail(value))
        .filter((value): value is string => value !== null)
    )
  ).sort((left, right) => left.localeCompare(right));
}

function splitMboxMessages(mboxText: string): ParsedMboxMessage[] {
  const normalized = normalizeLineEndings(mboxText);
  const lines = normalized.split("\n");
  const messages: string[] = [];
  let currentLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith("From ")) {
      if (currentLines.length > 0) {
        messages.push(currentLines.join("\n").trim());
        currentLines = [];
      }

      continue;
    }

    currentLines.push(line);
  }

  if (currentLines.length > 0) {
    messages.push(currentLines.join("\n").trim());
  }

  return messages
    .filter((message) => message.length > 0)
    .map((rawMessage, index) => {
      const separatorIndex = rawMessage.indexOf("\n\n");
      const headerSection =
        separatorIndex >= 0 ? rawMessage.slice(0, separatorIndex) : rawMessage;
      const bodyText =
        separatorIndex >= 0 ? rawMessage.slice(separatorIndex + 2) : "";
      const headers = parseHeaders(headerSection);

      return {
        index,
        rawMessage,
        headers,
        bodyText
      };
    });
}

function parseHeaders(headerSection: string): Readonly<Record<string, string>> {
  const headers = new Map<string, string>();
  let currentName: string | null = null;
  let currentValue = "";

  function flushCurrentHeader(): void {
    if (currentName === null) {
      return;
    }

    headers.set(currentName, currentValue.trim());
  }

  for (const line of headerSection.split("\n")) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      currentValue = `${currentValue} ${line.trim()}`.trim();
      continue;
    }

    flushCurrentHeader();
    const separatorIndex = line.indexOf(":");

    if (separatorIndex <= 0) {
      currentName = null;
      currentValue = "";
      continue;
    }

    currentName = line.slice(0, separatorIndex).trim();
    currentValue = line.slice(separatorIndex + 1).trim();
  }

  flushCurrentHeader();
  return Object.fromEntries(headers.entries());
}

function buildSnippet(cleanBodyPreview: string, subject: string | undefined): string {
  if (cleanBodyPreview.length > 0) {
    return cleanBodyPreview.slice(0, 280);
  }

  return normalizeGmailSubject(subject) ?? "";
}

function buildThreadId(headers: Readonly<Record<string, string>>): string | null {
  const explicitThreadId = readGmailHeader(headers, "X-GM-THRID")?.trim() ?? null;

  if (explicitThreadId !== null && explicitThreadId.length > 0) {
    return explicitThreadId;
  }

  const references = readGmailHeader(headers, "References")?.trim() ?? null;

  if (references !== null && references.length > 0) {
    return references;
  }

  const inReplyTo = readGmailHeader(headers, "In-Reply-To")?.trim() ?? null;
  return inReplyTo !== null && inReplyTo.length > 0 ? inReplyTo : null;
}

function normalizeRfc822MessageId(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

export function buildMboxRecordId(input: {
  readonly rawMessage: string;
  readonly rfc822MessageId: string | null | undefined;
}): string {
  const normalizedRfc822MessageId = normalizeRfc822MessageId(input.rfc822MessageId);

  if (normalizedRfc822MessageId !== null) {
    return `mbox:${sha256Text(normalizedRfc822MessageId)}`;
  }

  return `mbox:${sha256Text(normalizeLineEndings(input.rawMessage))}`;
}

export function buildLegacyMboxRecordId(input: {
  readonly rawMessage: string;
  readonly capturedMailbox: string;
}): string {
  return `mbox:${sha256Text(
    `${input.capturedMailbox.toLowerCase()}\n${normalizeLineEndings(input.rawMessage)}`
  )}`;
}

export function buildLegacyMboxRecordIdCandidates(input: {
  readonly rawMessage: string;
  readonly capturedMailbox: string;
  readonly liveAccount: string;
  readonly projectInboxAliases: readonly string[];
  readonly projectInboxAliasOverride: string | null;
}): string[] {
  return uniqueNormalizedStrings([
    input.capturedMailbox,
    input.liveAccount,
    input.projectInboxAliasOverride,
    ...input.projectInboxAliases
  ]).map((capturedMailbox) =>
    buildLegacyMboxRecordId({
      rawMessage: input.rawMessage,
      capturedMailbox
    })
  );
}

export interface GmailMboxRecordIdResolutionInput {
  readonly messageIndex: number;
  readonly rawMessage: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly checksum: string;
  readonly preferredRecordId: string;
  readonly legacyRecordIds: readonly string[];
  readonly rfc822MessageId: string | null;
  readonly capturedMailbox: string;
  readonly payloadRef: string;
}

export interface GmailMboxImportOptions {
  readonly resolveRecordId?: (
    input: GmailMboxRecordIdResolutionInput
  ) => Promise<string> | string;
}

export async function importGmailMboxRecords(
  input: GmailMboxImportInput,
  options?: GmailMboxImportOptions
): Promise<GmailRecord[]> {
  const parsedInput = gmailMboxImportSchema.parse(input);
  const messages = splitMboxMessages(parsedInput.mboxText);
  const selectedMessages =
    parsedInput.limit === null ? messages : messages.slice(0, parsedInput.limit);

  return Promise.all(selectedMessages.map(async (message) => {
    const rfc822MessageId =
      readGmailHeader(message.headers, "Message-ID")?.trim() ?? null;
    // The record id is the message's identity in source evidence, so it keeps
    // the exact-case `Message-ID` read it was first built with: switching a
    // `Message-Id` message to a message-id hash would give a re-import a new
    // id and a duplicate timeline entry. Only the record id keeps this read.
    const preferredRecordId = buildMboxRecordId({
      rawMessage: message.rawMessage,
      rfc822MessageId: message.headers["Message-ID"]?.trim() ?? null
    });
    const payloadRef = `mbox://${encodeURIComponent(parsedInput.mboxPath)}#message=${String(
      message.index + 1
    )}`;
    const checksum = sha256Text(normalizeLineEndings(message.rawMessage));
    const legacyRecordIds = buildLegacyMboxRecordIdCandidates({
      rawMessage: message.rawMessage,
      capturedMailbox: parsedInput.capturedMailbox,
      liveAccount: parsedInput.liveAccount,
      projectInboxAliases: parsedInput.projectInboxAliases,
      projectInboxAliasOverride: parsedInput.projectInboxAliasOverride
    });
    const recordId =
      (await options?.resolveRecordId?.({
        messageIndex: message.index + 1,
        rawMessage: message.rawMessage,
        headers: message.headers,
        checksum,
        preferredRecordId,
        legacyRecordIds,
        rfc822MessageId,
        capturedMailbox: parsedInput.capturedMailbox,
        payloadRef
      })) ?? preferredRecordId;
    const internalDate =
      toSafeIsoTimestamp(readGmailHeader(message.headers, "Date")) ??
      parsedInput.receivedAt;
    const extractedBody = await extractGmailBodyPreviewFromMimeMessageResult({
      rawMessage: message.rawMessage,
      fallbackBodyText: message.bodyText,
      messageIdentifier: payloadRef
    });
    const bodyTextPreview = extractedBody.bodyTextPreview;
    const snippetClean = buildSnippet(
      bodyTextPreview,
      readGmailHeader(message.headers, "Subject")
    );
    const recordInput: GmailProviderCloseMessageInput = {
      recordId,
      threadId: buildThreadId(message.headers),
      snippet: snippetClean,
      snippetClean,
      bodyTextPreview,
      bodyKind: extractedBody.bodyKind,
      internalDate,
      headers: message.headers,
      payloadRef,
      checksum,
      capturedMailbox: parsedInput.capturedMailbox,
      receivedAt: parsedInput.receivedAt,
      internalAddresses: [
        parsedInput.liveAccount,
        parsedInput.capturedMailbox,
        ...parsedInput.projectInboxAliases
      ],
      projectInboxAliases: parsedInput.projectInboxAliases,
      projectInboxAliasOverride: parsedInput.projectInboxAliasOverride,
      treatCapturedMailboxAsProjectInbox: true
    };

    return gmailRecordSchema.parse(buildGmailMessageRecord(recordInput));
  }));
}
