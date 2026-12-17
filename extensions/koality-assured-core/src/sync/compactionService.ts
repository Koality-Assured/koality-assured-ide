import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  CompactionCheckpoint,
  CompactionSplit,
  CompactionSummaryOptions,
  HarnessMessage,
  HarnessSession,
} from "./sessionStoreTypes.ts";

const DEFAULT_KEEP_LAST_MESSAGES = 4;
const DEFAULT_MAX_EXCERPT_CHARS = 1200;
const DEFAULT_MAX_PRIOR_SUMMARY_CHARS = 16_384;
const CANONICAL_ROLE_ORDER = ["system", "user", "assistant", "tool"] as const;
const CITATION_PATTERN =
  /\[[^\]]+\]\([^)]+\)|https?:\/\/[^\s)>\]"']+|file:\/\/[^\s)>\]"']+|\[(?:\d+|\^[^\]]+)\]/g;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

interface TokenTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolResultMessage(message: HarnessMessage): boolean {
  if (message.role === "tool" || message.role === "tool_result") {
    return true;
  }
  if (isRecord(message.providerData) && typeof message.providerData.tool_call_id === "string") {
    return true;
  }
  return false;
}

function describeToolBoundary(message: HarnessMessage): string {
  const tags: string[] = [];
  const data = isRecord(message.providerData) ? message.providerData : null;

  if (data && Array.isArray(data.tool_calls) && data.tool_calls.length > 0) {
    const names = data.tool_calls
      .map((call) => {
        if (isRecord(call)) {
          if (typeof call.name === "string") {
            return call.name;
          }
          if (isRecord(call.function) && typeof call.function.name === "string") {
            return call.function.name;
          }
        }
        return "tool";
      })
      .join(", ");
    tags.push(`tool-call:${names}`);
  }

  if (message.role === "tool" || message.role === "tool_result") {
    const toolName =
      data && typeof data.tool_name === "string"
        ? data.tool_name
        : data && typeof data.name === "string"
          ? data.name
          : null;
    const callId = data && typeof data.tool_call_id === "string" ? data.tool_call_id : null;
    const detail = [toolName, callId].filter((part): part is string => part !== null).join("#");
    tags.push(detail.length > 0 ? `tool-result:${detail}` : "tool-result");
  }

  return tags.length > 0 ? ` [${tags.join("; ")}]` : "";
}

function sumTokens(messages: readonly HarnessMessage[]): TokenTotals {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const msg of messages) {
    inputTokens += msg.inputTokens ?? 0;
    outputTokens += msg.outputTokens ?? 0;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function extractRawCitations(text: string): string[] {
  const matches = text.match(CITATION_PATTERN);
  if (!matches) {
    return [];
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const match of matches) {
    if (!seen.has(match)) {
      seen.add(match);
      unique.push(match);
    }
  }
  return unique;
}

function formatPreservedContent(content: string, maxExcerptChars: number): string {
  const limit = Math.max(0, Math.floor(maxExcerptChars));
  if (content.length <= limit) {
    return content;
  }
  if (limit <= 3) {
    return content.slice(0, limit);
  }

  const headBudget = limit - 3;
  const initialHead = content.slice(0, headBudget);
  const allCitations = extractRawCitations(content);
  const missingCitations = allCitations.filter(
    (citation) => !initialHead.includes(citation)
  );
  if (missingCitations.length === 0) {
    return `${initialHead}...`;
  }

  const suffixPrefix = "... [preserved citations: ";
  const suffixClose = "]";
  const minHeadChars = limit >= 200 ? Math.floor(limit / 3) : 0;
  const maxCitationPayloadChars =
    limit - minHeadChars - suffixPrefix.length - suffixClose.length;

  if (maxCitationPayloadChars <= 0) {
    return `${initialHead}...`;
  }

  const kept: string[] = [];
  let payloadLength = 0;
  for (const citation of missingCitations) {
    const nextLength =
      payloadLength === 0
        ? citation.length
        : payloadLength + 1 + citation.length;
    if (nextLength > maxCitationPayloadChars) {
      continue;
    }
    kept.push(citation);
    payloadLength = nextLength;
  }

  if (kept.length === 0) {
    return `${initialHead}...`;
  }

  const suffix = `${suffixPrefix}${kept.join(" ")}${suffixClose}`;
  const headLimit = Math.max(0, limit - suffix.length);
  return `${content.slice(0, headLimit)}${suffix}`;
}

function formatRoleCounts(messages: readonly HarnessMessage[]): string[] {
  const counts = new Map<string, number>();
  for (const message of messages) {
    counts.set(message.role, (counts.get(message.role) ?? 0) + 1);
  }

  const lines: string[] = [];
  for (const role of CANONICAL_ROLE_ORDER) {
    const count = counts.get(role);
    if (count !== undefined) {
      lines.push(`- \`${role}\`: ${count}`);
      counts.delete(role);
    }
  }

  const remainingRoles = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  for (const role of remainingRoles) {
    lines.push(`- \`${role}\`: ${counts.get(role) ?? 0}`);
  }

  return lines.length > 0 ? lines : ["- _(none)_"];
}

function formatMessageEntries(
  messages: readonly HarnessMessage[],
  maxExcerptChars: number
): string[] {
  if (messages.length === 0) {
    return ["- _(none)_"];
  }
  return messages.map((message) => {
    const inTokens = message.inputTokens ?? 0;
    const outTokens = message.outputTokens ?? 0;
    const boundaryTag = describeToolBoundary(message);
    const body = formatPreservedContent(message.content, maxExcerptChars);
    return `- **[#${message.messageOrder} ${message.role}]**${boundaryTag} (tokens: in=${inTokens}, out=${outTokens}): ${body}`;
  });
}

function extractMarkdownSection(markdown: string, heading: string): string {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|\\r?\\n)## ${escaped}\\r?\\n([\\s\\S]*?)(?=\\r?\\n## |\\s*$)`);
  const match = markdown.match(pattern);
  return match ? match[1].trim() : "";
}

function formatPriorCompactedContext(previousSummary: string): string[] {
  const trimmed = previousSummary.trim();
  if (trimmed.length === 0) {
    return [];
  }

  let contextBody: string;
  if (trimmed.startsWith("# Compaction Checkpoint:")) {
    const priorBlock = extractMarkdownSection(trimmed, "Prior Compacted Summary");
    const historyBlock = extractMarkdownSection(trimmed, "Compacted History");
    const parts = [priorBlock, historyBlock].filter(
      (part) => part.length > 0 && part !== "- _(none)_"
    );
    contextBody = parts.length > 0 ? parts.join("\n") : trimmed;
  } else {
    contextBody = trimmed;
  }

  const bounded =
    contextBody.length > DEFAULT_MAX_PRIOR_SUMMARY_CHARS
      ? formatPreservedContent(contextBody, DEFAULT_MAX_PRIOR_SUMMARY_CHARS)
      : contextBody;

  return [
    "",
    "## Prior Compacted Summary",
    bounded,
  ];
}

export function buildCanonicalCheckpointPayload(
  sessionId: string,
  compactedUpToOrder: number,
  messageIds: readonly string[],
  summary: string
): string {
  return JSON.stringify({
    compactedUpToOrder,
    messageIds: [...messageIds],
    sessionId,
    summary,
  });
}

export function computeCheckpointDigest(
  sessionId: string,
  compactedUpToOrder: number,
  messageIds: readonly string[],
  summary: string
): string {
  const canonicalPayload = buildCanonicalCheckpointPayload(
    sessionId,
    compactedUpToOrder,
    messageIds,
    summary
  );
  return createHash("sha256").update(canonicalPayload, "utf8").digest("hex");
}

export class CompactionService {
  selectCompactionSplit(
    messages: readonly HarnessMessage[],
    options: CompactionSummaryOptions = {}
  ): CompactionSplit {
    const afterOrder =
      typeof options.afterOrder === "number" && Number.isFinite(options.afterOrder)
        ? options.afterOrder
        : undefined;
    const eligible =
      afterOrder !== undefined
        ? messages.filter((message) => message.messageOrder > afterOrder)
        : messages;
    const sorted = [...eligible].sort(
      (a, b) => a.messageOrder - b.messageOrder || a.id.localeCompare(b.id)
    );
    const keepLastMessages =
      typeof options.keepLastMessages === "number" && Number.isFinite(options.keepLastMessages)
        ? Math.max(0, Math.floor(options.keepLastMessages))
        : DEFAULT_KEEP_LAST_MESSAGES;
    const includeToolBoundaries = options.includeToolBoundaries ?? true;

    let splitIndex = Math.max(0, sorted.length - keepLastMessages);

    if (includeToolBoundaries && splitIndex > 0 && splitIndex < sorted.length) {
      while (splitIndex > 0 && isToolResultMessage(sorted[splitIndex])) {
        splitIndex -= 1;
      }
    }

    const compacted = sorted.slice(0, splitIndex);
    const retained = sorted.slice(splitIndex);
    const compactedUpToOrder =
      compacted.length > 0 ? compacted[compacted.length - 1].messageOrder : 0;

    return {
      compacted,
      retained,
      compactedUpToOrder,
    };
  }

  buildCompactionSummary(
    session: HarnessSession,
    messages: readonly HarnessMessage[],
    options: CompactionSummaryOptions = {}
  ): string {
    const maxExcerptChars =
      typeof options.maxExcerptChars === "number" && Number.isFinite(options.maxExcerptChars)
        ? Math.max(1, Math.floor(options.maxExcerptChars))
        : DEFAULT_MAX_EXCERPT_CHARS;

    const { compacted, retained, compactedUpToOrder } = this.selectCompactionSplit(
      messages,
      options
    );
    const compactedTokens = sumTokens(compacted);
    const retainedTokens = sumTokens(retained);
    const originalTotalTokens = compactedTokens.totalTokens + retainedTokens.totalTokens;

    const orderRange =
      compacted.length > 0
        ? `${compacted[0].messageOrder}..${compacted[compacted.length - 1].messageOrder}`
        : "none";
    const sessionLabel = session.title.length > 0 ? session.title : session.id;

    const priorSummaryLines =
      typeof options.previousSummary === "string"
        ? formatPriorCompactedContext(options.previousSummary)
        : [];

    const lines: string[] = [
      `# Compaction Checkpoint: ${sessionLabel}`,
      "",
      `- **Session ID:** \`${session.id}\``,
      `- **Provider / Model:** \`${session.provider || "unknown"}\` / \`${session.model || "unknown"}\``,
      `- **Working Directory:** \`${session.cwd}\``,
      `- **Compacted Messages:** ${compacted.length} (orders: ${orderRange}, upToOrder=${compactedUpToOrder})`,
      `- **Retained Tail Messages:** ${retained.length}`,
      `- **Token Accounting:** compacted_in=${compactedTokens.inputTokens}, compacted_out=${compactedTokens.outputTokens}, compacted_total=${compactedTokens.totalTokens}, retained_in=${retainedTokens.inputTokens}, retained_out=${retainedTokens.outputTokens}, retained_total=${retainedTokens.totalTokens}, original_total=${originalTotalTokens}`,
      ...priorSummaryLines,
      "",
      "## Role Distribution (Compacted)",
      ...formatRoleCounts(compacted),
      "",
      "## Compacted History",
      ...formatMessageEntries(compacted, maxExcerptChars),
      "",
      "## Retained Tail Messages",
      ...formatMessageEntries(retained, maxExcerptChars),
    ];

    return lines.join("\n");
  }

  createCheckpoint(
    session: HarnessSession,
    messages: readonly HarnessMessage[],
    options: CompactionSummaryOptions = {}
  ): CompactionCheckpoint {
    const { compacted, retained, compactedUpToOrder } = this.selectCompactionSplit(
      messages,
      options
    );
    const summary = this.buildCompactionSummary(session, messages, options);
    const compactedMessageIds = compacted.map((message) => message.id);
    const originalTokens = sumTokens([...compacted, ...retained]).totalTokens;
    const digestSha256 = computeCheckpointDigest(
      session.id,
      compactedUpToOrder,
      compactedMessageIds,
      summary
    );

    return {
      checkpointId: randomUUID(),
      sessionId: session.id,
      compactedMessageCount: compacted.length,
      retainedMessageCount: retained.length,
      compactedUpToOrder,
      originalTokens,
      summary,
      digestSha256,
      createdAt: new Date().toISOString(),
    };
  }

  verifyCheckpointDigest(
    checkpoint: CompactionCheckpoint,
    compactedMessageIds: readonly string[]
  ): boolean {
    if (!SHA256_HEX_PATTERN.test(checkpoint.digestSha256)) {
      return false;
    }
    const expectedHex = computeCheckpointDigest(
      checkpoint.sessionId,
      checkpoint.compactedUpToOrder,
      compactedMessageIds,
      checkpoint.summary
    );
    const actualBytes = Buffer.from(checkpoint.digestSha256.toLowerCase(), "hex");
    const expectedBytes = Buffer.from(expectedHex, "hex");
    if (actualBytes.length !== expectedBytes.length) {
      return false;
    }
    return timingSafeEqual(actualBytes, expectedBytes);
  }
}
