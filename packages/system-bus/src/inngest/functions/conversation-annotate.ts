import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type Redis from "ioredis";
import { infer } from "../../lib/inference";
import { createRedisClient } from "../../lib/redis";
import { emitOtelEvent } from "../../observability/emit";
import { inngest } from "../client";
import { pushGatewayEvent } from "./agent-loop/utils";
import { FRONT_API } from "./front-reader";

const COMPONENT = "conversation-annotate";
const OTEL_SOURCE = "system-bus";
const GATEWAY_SOURCE = "inngest/conversation/annotate";
const DEDUP_TTL_SECONDS = 4 * 60 * 60;
const VAULT_CONVERSATIONS_DIR = join(homedir(), "Vault", "Resources", "conversations");
const FRONT_CONVERSATION_URL = "https://app.frontapp.com/open";
const JOEL_OWNER_RE = /\b(joel|panda)\b/i;

type ConversationSource = "webhook" | "pattern" | "explicit";

type ReadAttachment = {
  id: string;
  name: string;
  content_type: string | null;
  size: number | null;
  source_url: string | null;
};

type ReadMessage = {
  id: string;
  from: {
    name: string;
    email: string;
  };
  date: string;
  is_inbound: boolean;
  body: string;
  attachments: ReadAttachment[];
};

export type ReadConversationPayload = {
  conversation: {
    id: string;
    subject: string;
    status: string;
    from: {
      name: string;
      email: string;
    };
    date: string;
    tags: string[];
  };
  messages: ReadMessage[];
  attachment_summary?: {
    total: number;
    cached: number;
    metadata_only: number;
    cache_errors: number;
  };
  fetched_at: string;
  cache?: {
    hit?: boolean;
    source?: string;
    cache_path?: string | null;
    age_seconds?: number;
    ttl_seconds?: number;
    refresh_requested?: boolean;
  };
};

type ConversationParticipant = {
  name: string;
  email?: string;
  role?: string;
};

type ConversationLink = {
  url: string;
  label?: string;
  context?: string;
};

type ConversationActionItem = {
  owner: string;
  task: string;
  dueDate?: string;
  status?: string;
  reason?: string;
};

type ConversationJoelInput = {
  required: boolean;
  reason: string;
  questions: string[];
};

type ConversationAnnotationSummary = {
  participants: ConversationParticipant[];
  topic: string;
  summary: string;
  keyDecisions: string[];
  actionItems: ConversationActionItem[];
  links: ConversationLink[];
  urgency: "low" | "medium" | "high" | "critical";
  needsJoelsInput: ConversationJoelInput;
  joelActionItems: ConversationActionItem[];
  datesMentioned: string[];
};

type FetchConversationResult = {
  payload: ReadConversationPayload;
  subject: string;
  messageCount: number;
  participants: ConversationParticipant[];
  extractedLinks: ConversationLink[];
};

type ConversationAnnotateEvent = {
  data: {
    conversationId: string;
    source: ConversationSource;
    sourceContext?: string;
    threadId?: string;
  };
};

let redisClient: Redis | null = null;

function extractConversationEventData(value: unknown): ConversationAnnotateEvent["data"] | null {
  if (!isRecord(value)) return null;

  const conversationId = asOptionalString(value.conversationId);
  const source = asOptionalString(value.source) as ConversationSource | undefined;
  if (conversationId && source) {
    return {
      conversationId,
      source,
      ...(asOptionalString(value.sourceContext) ? { sourceContext: asOptionalString(value.sourceContext) } : {}),
      ...(asOptionalString(value.threadId) ? { threadId: asOptionalString(value.threadId) } : {}),
    };
  }

  if (isRecord(value.event)) {
    return extractConversationEventData(value.event.data);
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function asString(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function asOptionalString(value: unknown): string | undefined {
  const normalized = asString(value);
  return normalized.length > 0 ? normalized : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(asString).filter(Boolean);
}

function normalizeUrgency(value: unknown): ConversationAnnotationSummary["urgency"] {
  const normalized = asString(value).toLowerCase();
  if (normalized === "critical") return "critical";
  if (normalized === "high") return "high";
  if (normalized === "low") return "low";
  return "medium";
}

function getRedis(): Redis {
  if (redisClient) return redisClient;
  const isTest = process.env.NODE_ENV === "test" || process.env.BUN_TEST === "1";
  redisClient = createRedisClient({
    lazyConnect: true,
    retryStrategy: isTest ? () => null : undefined,
  });
  redisClient.on("error", () => {});
  return redisClient;
}

function getDedupKey(conversationId: string): string {
  return `conversation:annotate:${conversationId}:last_count`;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 80);

  return slug || "conversation";
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clip(value: string, max = 240): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function dedupeParticipants(participants: ConversationParticipant[]): ConversationParticipant[] {
  const seen = new Set<string>();
  const normalized: ConversationParticipant[] = [];

  for (const participant of participants) {
    const name = participant.name.trim();
    const email = participant.email?.trim();
    const role = participant.role?.trim();
    if (!name && !email) continue;

    const key = `${(email ?? "").toLowerCase()}::${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    normalized.push({
      ...(name ? { name } : { name: email ?? "Unknown" }),
      ...(email ? { email } : {}),
      ...(role ? { role } : {}),
    });
  }

  return normalized;
}

function dedupeLinks(links: ConversationLink[]): ConversationLink[] {
  const seen = new Set<string>();
  const normalized: ConversationLink[] = [];

  for (const link of links) {
    const url = asString(link.url);
    if (!url) continue;
    if (seen.has(url)) continue;
    seen.add(url);

    normalized.push({
      url,
      ...(link.label ? { label: clip(link.label, 120) } : {}),
      ...(link.context ? { context: clip(link.context, 180) } : {}),
    });
  }

  return normalized;
}

function dedupeActionItems(items: ConversationActionItem[]): ConversationActionItem[] {
  const seen = new Set<string>();
  const normalized: ConversationActionItem[] = [];

  for (const item of items) {
    const owner = clip(asString(item.owner) || "Unknown", 120);
    const task = clip(asString(item.task), 400);
    if (!task) continue;

    const dueDate = asOptionalString(item.dueDate);
    const status = asOptionalString(item.status);
    const reason = asOptionalString(item.reason);
    const key = `${owner.toLowerCase()}::${task.toLowerCase()}::${(dueDate ?? "").toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    normalized.push({
      owner,
      task,
      ...(dueDate ? { dueDate } : {}),
      ...(status ? { status } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  return normalized;
}

function extractLinks(messages: ReadMessage[]): ConversationLink[] {
  const urlPattern = /https?:\/\/[^\s)]+/giu;
  const links: ConversationLink[] = [];

  for (const message of messages) {
    const body = message.body ?? "";
    for (const match of body.matchAll(urlPattern)) {
      const rawUrl = match[0]?.replace(/[.,;!?]+$/u, "").trim();
      if (!rawUrl) continue;
      try {
        const parsed = new URL(rawUrl);
        links.push({
          url: parsed.toString(),
          label: parsed.hostname,
          context: clip(body.replace(/\s+/g, " "), 180),
        });
      } catch {
        continue;
      }
    }
  }

  return dedupeLinks(links);
}

function collectParticipants(payload: ReadConversationPayload): ConversationParticipant[] {
  const participants: ConversationParticipant[] = [];
  const starterName = payload.conversation.from?.name?.trim();
  const starterEmail = payload.conversation.from?.email?.trim();

  if (starterName || starterEmail) {
    participants.push({
      name: starterName || starterEmail || "Unknown",
      ...(starterEmail ? { email: starterEmail } : {}),
      role: "thread-starter",
    });
  }

  for (const message of payload.messages) {
    const name = message.from?.name?.trim();
    const email = message.from?.email?.trim();
    if (!name && !email) continue;
    participants.push({
      name: name || email || "Unknown",
      ...(email ? { email } : {}),
      role: message.is_inbound ? "sender" : "teammate",
    });
  }

  return dedupeParticipants(participants);
}

function commandErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const commandError = error as Error & {
      status?: number | null;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
    };
    const stderr = typeof commandError.stderr === "string"
      ? commandError.stderr.trim()
      : commandError.stderr instanceof Buffer
        ? commandError.stderr.toString("utf8").trim()
        : "";
    const stdout = typeof commandError.stdout === "string"
      ? commandError.stdout.trim()
      : commandError.stdout instanceof Buffer
        ? commandError.stdout.toString("utf8").trim()
        : "";
    const status = typeof commandError.status === "number" ? ` (exit ${commandError.status})` : "";
    return clip(`${commandError.message}${status}${stderr ? `: ${stderr}` : stdout ? `: ${stdout}` : ""}`.trim(), 500);
  }

  return clip(String(error), 500);
}

const FRONT_READ_TIMEOUT_MS = 30_000;

function attachmentSourceUrl(attachment: Record<string, unknown>): string | null {
  const links = isRecord(attachment._links) ? attachment._links : {};
  const related = links.related;
  return asOptionalString(attachment.download_url)
    ?? asOptionalString(attachment.url)
    ?? (typeof related === "string" ? asOptionalString(related) : isRecord(related) ? asOptionalString(related.href) : undefined)
    ?? null;
}

function frontMessageSender(message: Record<string, unknown>): { name: string; email: string } {
  const author = isRecord(message.author) ? message.author : null;
  const recipients = Array.isArray(message.recipients) ? message.recipients.filter(isRecord) : [];
  const fromRecipient = recipients.find((recipient) => recipient.role === "from");
  const firstName = author ? asString(author.first_name) : "";
  const name = firstName
    ? `${firstName} ${author ? asString(author.last_name) : ""}`.trim()
    : asString(fromRecipient?.name) || "unknown";
  const email = (author ? asString(author.email) : "") || asString(fromRecipient?.handle) || "unknown";
  return { name, email };
}

function unixSecondsToIso(value: unknown): string {
  const seconds = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return new Date(seconds * 1000).toISOString();
}

/**
 * Map Front's conversation + messages resources to the payload shape
 * `joelclaw email read` produces. Attachments are metadata only: this path
 * never downloads them.
 */
export type FrontConversationSummary = ReadConversationPayload["conversation"];

/** Map one Front conversation resource the way `joelclaw email inbox` and `read` do. */
export function mapFrontConversationSummary(conversation: Record<string, unknown>): FrontConversationSummary {
  const recipient = isRecord(conversation.recipient) ? conversation.recipient : {};
  const lastMessageAt = conversation.last_message_at ?? conversation.created_at ?? 0;
  const tags = Array.isArray(conversation.tags)
    ? conversation.tags.filter(isRecord).map((tag) => asString(tag.name)).filter(Boolean)
    : [];
  return {
    id: asString(conversation.id),
    subject: asOptionalString(conversation.subject) ?? "(no subject)",
    status: asOptionalString(conversation.status) ?? "unknown",
    from: {
      name: asString(recipient.name).slice(0, 40),
      email: asOptionalString(recipient.handle) ?? "unknown",
    },
    date: unixSecondsToIso(lastMessageAt).slice(0, 10),
    tags,
  };
}

export function mapFrontConversationPayload(
  conversation: Record<string, unknown>,
  rawMessages: Record<string, unknown>[],
  fetchedAt: string = new Date().toISOString(),
): ReadConversationPayload {
  let totalAttachments = 0;
  const messages: ReadMessage[] = rawMessages.map((message) => {
    const messageId = asOptionalString(message.id) ?? "msg_unknown";
    const attachments: ReadAttachment[] = (Array.isArray(message.attachments) ? message.attachments : [])
      .filter(isRecord)
      .map((attachment, index) => {
        totalAttachments += 1;
        return {
          id: asOptionalString(attachment.id) ?? `${messageId}-att-${index}`,
          name: asOptionalString(attachment.filename) ?? asOptionalString(attachment.name) ?? `attachment-${index}.bin`,
          content_type: asOptionalString(attachment.content_type) ?? asOptionalString(attachment.mimetype) ?? null,
          size: typeof attachment.size === "number"
            ? attachment.size
            : typeof attachment.file_size === "number" ? attachment.file_size : null,
          source_url: attachmentSourceUrl(attachment),
        };
      });

    return {
      id: messageId,
      from: frontMessageSender(message),
      date: unixSecondsToIso(message.created_at),
      is_inbound: Boolean(message.is_inbound),
      body: String(message.text ?? message.body ?? "").slice(0, 500),
      attachments,
    };
  });

  return {
    conversation: mapFrontConversationSummary(conversation),
    messages,
    attachment_summary: {
      total: totalAttachments,
      cached: 0,
      metadata_only: totalAttachments,
      cache_errors: 0,
    },
    fetched_at: fetchedAt,
    cache: { hit: false, source: "front" },
  };
}

function requireFrontReadToken(token: string | undefined, caller: string): string {
  const normalized = token?.trim();
  if (!normalized) {
    throw new Error(`FRONT_API_TOKEN missing: ${caller} cannot read Front conversations`);
  }
  return normalized;
}

class FrontReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrontReadError";
  }
}

/**
 * One read-only GET against the Front API. Errors carry only the endpoint and
 * HTTP status: never the token, and never the upstream response body, so
 * nothing Front echoes back can reach logs, OTEL or task warnings.
 */
async function frontReadJson(input: {
  endpoint: string;
  url: string;
  token: string;
  fetchImpl: typeof fetch;
}): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FRONT_READ_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await input.fetchImpl(input.url, {
        method: "GET",
        headers: { Authorization: `Bearer ${input.token}`, Accept: "application/json" },
        signal: controller.signal,
      });
    } catch (error) {
      const kind = error instanceof Error && error.name === "AbortError" ? "timed out" : "request failed";
      throw new FrontReadError(`front ${input.endpoint} ${kind}`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new FrontReadError(`front ${input.endpoint} HTTP ${response.status}`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new FrontReadError(`front ${input.endpoint} returned invalid JSON`);
    }
    if (!isRecord(body)) throw new FrontReadError(`front ${input.endpoint} returned a non-object body`);
    return body;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read one Front conversation and its messages. Read-only: GET requests only.
 * The token never appears in thrown errors.
 */
export async function readFrontConversation(input: {
  conversationId: string;
  token: string | undefined;
  fetchImpl?: typeof fetch;
  caller?: string;
}): Promise<ReadConversationPayload> {
  const token = requireFrontReadToken(input.token, input.caller ?? COMPONENT);
  const fetchImpl = input.fetchImpl ?? fetch;

  const conversation = await frontReadJson({
    endpoint: `conversations/${input.conversationId}`,
    url: `${FRONT_API}/conversations/${encodeURIComponent(input.conversationId)}`,
    token,
    fetchImpl,
  });

  // Same request `joelclaw email read` makes: no limit, no paging, so Front's
  // default first page (newest messages) is the window, exactly as before.
  const messagesBody = await frontReadJson({
    endpoint: `conversations/${input.conversationId}/messages`,
    url: `${FRONT_API}/conversations/${encodeURIComponent(input.conversationId)}/messages`,
    token,
    fetchImpl,
  });
  const messages = Array.isArray(messagesBody._results) ? messagesBody._results.filter(isRecord) : [];

  return mapFrontConversationPayload(conversation, messages);
}

/**
 * Search Front conversations with Front's query syntax (e.g. `is:open is:unreplied`).
 * Uses GET /conversations/search/{query}, the endpoint `joelclaw email inbox` uses;
 * the plain GET /conversations list cannot filter on `is:unreplied`. Read-only.
 */
export async function searchFrontConversations(input: {
  query: string;
  limit: number;
  token: string | undefined;
  fetchImpl?: typeof fetch;
  caller?: string;
}): Promise<FrontConversationSummary[]> {
  const token = requireFrontReadToken(input.token, input.caller ?? COMPONENT);
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit)));
  const body = await frontReadJson({
    endpoint: "conversations/search",
    url: `${FRONT_API}/conversations/search/${encodeURIComponent(input.query)}?limit=${limit}`,
    token,
    fetchImpl: input.fetchImpl ?? fetch,
  });
  const results = Array.isArray(body._results) ? body._results.filter(isRecord) : [];
  return results.map(mapFrontConversationSummary);
}

function buildSummarySystemPrompt(): string {
  return [
    "You annotate Front email conversations for Joel Hooks.",
    "Extract operational context with conservative judgment.",
    "Respond ONLY with valid JSON using this exact shape:",
    "{",
    '  "participants": [{ "name": "string", "email": "string optional", "role": "string optional" }],',
    '  "topic": "short topic string",',
    '  "summary": "2-4 sentence summary",',
    '  "keyDecisions": ["decision"],',
    '  "actionItems": [{ "owner": "string", "task": "string", "dueDate": "ISO date or natural language optional", "status": "open|blocked|done optional", "reason": "optional why this matters" }],',
    '  "links": [{ "url": "https://...", "label": "optional label", "context": "optional why it matters" }],',
    '  "urgency": "low|medium|high|critical",',
    '  "needsJoelsInput": { "required": true, "reason": "string", "questions": ["string"] },',
    '  "joelActionItems": [{ "owner": "Joel", "task": "string", "dueDate": "optional", "status": "optional", "reason": "optional" }],',
    '  "datesMentioned": ["date or time reference"]',
    "}",
    "If a field has no data, return an empty array or an empty string. Never omit keys.",
    "Be faithful to the thread. Do not invent people, decisions, deadlines, or urgency.",
    "Only mark needsJoelsInput.required true when Joel explicitly needs to reply, decide, approve, or unblock something.",
  ].join("\n");
}

function buildSummaryPrompt(input: {
  conversationId: string;
  source: ConversationSource;
  sourceContext?: string;
  subject: string;
  participants: ConversationParticipant[];
  messages: ReadMessage[];
  extractedLinks: ConversationLink[];
}): string {
  const participantLines = input.participants.length > 0
    ? input.participants.map((participant) => {
        const identity = participant.email ? `${participant.name} <${participant.email}>` : participant.name;
        return `- ${identity}${participant.role ? ` (${participant.role})` : ""}`;
      })
    : ["- none identified"];

  const linkLines = input.extractedLinks.length > 0
    ? input.extractedLinks.map((link) => `- ${link.url}${link.context ? ` — ${link.context}` : ""}`)
    : ["- none detected in message text"];

  const messageLines = input.messages
    .slice()
    .sort((left, right) => left.date.localeCompare(right.date))
    .map((message, index) => {
      const author = message.from.email
        ? `${message.from.name || message.from.email} <${message.from.email}>`
        : message.from.name || "Unknown";
      const direction = message.is_inbound ? "inbound" : "outbound";
      const attachments = message.attachments.length > 0
        ? ` | attachments: ${message.attachments.map((attachment) => attachment.name || attachment.id).filter(Boolean).join(", ")}`
        : "";
      const body = clip(message.body.replace(/\s+/g, " "), 450);
      return `${index + 1}. [${message.date || "unknown-date"}] ${direction} — ${author}${attachments}\n${body}`;
    });

  return [
    `Conversation ID: ${input.conversationId}`,
    `Source: ${input.source}${input.sourceContext ? ` (${input.sourceContext})` : ""}`,
    `Subject: ${input.subject || "(no subject)"}`,
    "",
    "Participants:",
    ...participantLines,
    "",
    "Links already detected:",
    ...linkLines,
    "",
    "Messages:",
    ...messageLines,
  ].join("\n");
}

function normalizeParticipantsFromSummary(value: unknown, fallback: ConversationParticipant[]): ConversationParticipant[] {
  if (!Array.isArray(value)) return fallback;

  const participants = value
    .filter(isRecord)
    .map((participant) => ({
      name: asString(participant.name),
      ...(asOptionalString(participant.email) ? { email: asOptionalString(participant.email) } : {}),
      ...(asOptionalString(participant.role) ? { role: asOptionalString(participant.role) } : {}),
    }));

  const deduped = dedupeParticipants(participants);
  return deduped.length > 0 ? deduped : fallback;
}

function normalizeActionItems(value: unknown): ConversationActionItem[] {
  if (!Array.isArray(value)) return [];
  return dedupeActionItems(
    value
      .filter(isRecord)
      .map((item) => ({
        owner: asString(item.owner) || "Unknown",
        task: asString(item.task),
        ...(asOptionalString(item.dueDate) ? { dueDate: asOptionalString(item.dueDate) } : {}),
        ...(asOptionalString(item.status) ? { status: asOptionalString(item.status) } : {}),
        ...(asOptionalString(item.reason) ? { reason: asOptionalString(item.reason) } : {}),
      }))
  );
}

function normalizeLinks(value: unknown): ConversationLink[] {
  if (!Array.isArray(value)) return [];
  return dedupeLinks(
    value
      .filter(isRecord)
      .map((link) => ({
        url: asString(link.url),
        ...(asOptionalString(link.label) ? { label: asOptionalString(link.label) } : {}),
        ...(asOptionalString(link.context) ? { context: asOptionalString(link.context) } : {}),
      }))
  );
}

function normalizeNeedsJoelsInput(value: unknown): ConversationJoelInput {
  if (!isRecord(value)) {
    return { required: false, reason: "", questions: [] };
  }

  return {
    required: Boolean(value.required),
    reason: clip(asString(value.reason), 400),
    questions: uniqueStrings(asStringArray(value.questions).map((question) => clip(question, 300))),
  };
}

function normalizeAnnotationSummary(input: {
  raw: unknown;
  subject: string;
  participants: ConversationParticipant[];
  extractedLinks: ConversationLink[];
}): ConversationAnnotationSummary {
  const record = isRecord(input.raw) ? input.raw : {};
  const actionItems = normalizeActionItems(record.actionItems);
  const joelActionItems = normalizeActionItems(record.joelActionItems);
  const summaryLinks = dedupeLinks([...normalizeLinks(record.links), ...input.extractedLinks]);
  const needsJoelsInput = normalizeNeedsJoelsInput(record.needsJoelsInput);

  return {
    participants: normalizeParticipantsFromSummary(record.participants, input.participants),
    topic: clip(asString(record.topic) || input.subject || "Conversation", 160),
    summary: clip(asString(record.summary), 1200),
    keyDecisions: uniqueStrings(asStringArray(record.keyDecisions).map((decision) => clip(decision, 300))),
    actionItems,
    links: summaryLinks,
    urgency: normalizeUrgency(record.urgency),
    needsJoelsInput,
    joelActionItems: joelActionItems.length > 0
      ? joelActionItems
      : actionItems.filter((item) => JOEL_OWNER_RE.test(item.owner)),
    datesMentioned: uniqueStrings(asStringArray(record.datesMentioned).map((date) => clip(date, 120))),
  };
}

function formatParticipantPlain(participant: ConversationParticipant): string {
  const identity = participant.email ? `${participant.name} <${participant.email}>` : participant.name;
  return participant.role ? `${identity} (${participant.role})` : identity;
}

function formatParticipantHtml(participant: ConversationParticipant): string {
  const identity = participant.email
    ? `${escapeHtml(participant.name)} &lt;${escapeHtml(participant.email)}&gt;`
    : escapeHtml(participant.name);
  return participant.role ? `${identity} (${escapeHtml(participant.role)})` : identity;
}

function formatActionPlain(item: ConversationActionItem): string {
  const due = item.dueDate ? ` — due ${item.dueDate}` : "";
  const status = item.status ? ` [${item.status}]` : "";
  return `${item.owner}: ${item.task}${status}${due}`;
}

function formatActionHtml(item: ConversationActionItem): string {
  const due = item.dueDate ? ` — due ${escapeHtml(item.dueDate)}` : "";
  const status = item.status ? ` [${escapeHtml(item.status)}]` : "";
  return `${escapeHtml(item.owner)}: ${escapeHtml(item.task)}${status}${due}`;
}

function frontConversationUrl(conversationId: string): string {
  return `${FRONT_CONVERSATION_URL}/${conversationId}`;
}

function buildGatewayStartPrompt(input: {
  conversationId: string;
  source: ConversationSource;
  sourceContext?: string;
  threadId?: string;
}): string {
  return [
    "## 📧 Conversation annotation started",
    "",
    `Conversation: ${input.conversationId}`,
    `Source: ${input.source}${input.sourceContext ? ` (${input.sourceContext})` : ""}`,
    ...(input.threadId ? [`Telegram thread: ${input.threadId}`] : []),
  ].join("\n");
}

function buildGatewaySummaryPrompt(input: {
  conversationId: string;
  subject: string;
  source: ConversationSource;
  sourceContext?: string;
  threadId?: string;
  summary: ConversationAnnotationSummary;
}): string {
  const lines: string[] = [
    "## 📧 Conversation annotated",
    "",
    `Subject: ${input.subject || "(no subject)"}`,
    `Conversation: ${input.conversationId}`,
    `Source: ${input.source}${input.sourceContext ? ` (${input.sourceContext})` : ""}`,
    ...(input.threadId ? [`Telegram thread: ${input.threadId}`] : []),
    `Urgency: ${input.summary.urgency}`,
    "",
    input.summary.summary || "No summary available.",
  ];

  if (input.summary.participants.length > 0) {
    lines.push("", "Participants:");
    for (const participant of input.summary.participants.slice(0, 8)) {
      lines.push(`- ${formatParticipantPlain(participant)}`);
    }
  }

  if (input.summary.keyDecisions.length > 0) {
    lines.push("", "Key decisions:");
    for (const decision of input.summary.keyDecisions.slice(0, 6)) {
      lines.push(`- ${decision}`);
    }
  }

  if (input.summary.actionItems.length > 0) {
    lines.push("", "Action items:");
    for (const item of input.summary.actionItems.slice(0, 8)) {
      lines.push(`- ${formatActionPlain(item)}`);
    }
  }

  if (input.summary.links.length > 0) {
    lines.push("", "Links:");
    for (const link of input.summary.links.slice(0, 6)) {
      lines.push(`- ${link.label ? `${link.label}: ` : ""}${link.url}`);
    }
  }

  if (input.summary.needsJoelsInput.required || input.summary.joelActionItems.length > 0) {
    lines.push(
      "",
      `Needs Joel's input: ${input.summary.needsJoelsInput.required ? "yes" : "not explicitly"}`,
    );
    if (input.summary.needsJoelsInput.reason) {
      lines.push(`Reason: ${input.summary.needsJoelsInput.reason}`);
    }
    for (const question of input.summary.needsJoelsInput.questions.slice(0, 4)) {
      lines.push(`- ${question}`);
    }
  }

  lines.push("", `Front: ${frontConversationUrl(input.conversationId)}`);
  return lines.join("\n");
}

function buildTelegramSummaryHtml(input: {
  conversationId: string;
  subject: string;
  source: ConversationSource;
  sourceContext?: string;
  summary: ConversationAnnotationSummary;
}): string {
  const lines: string[] = [
    "<b>📧 Conversation annotated</b>",
    "",
    `<b>Subject:</b> ${escapeHtml(input.subject || "(no subject)")}`,
    `<b>Conversation:</b> <code>${escapeHtml(input.conversationId)}</code>`,
    `<b>Source:</b> ${escapeHtml(input.source)}${input.sourceContext ? ` (${escapeHtml(input.sourceContext)})` : ""}`,
    `<b>Urgency:</b> ${escapeHtml(input.summary.urgency)}`,
    "",
    escapeHtml(input.summary.summary || "No summary available."),
  ];

  if (input.summary.participants.length > 0) {
    lines.push("", "<b>Participants</b>");
    for (const participant of input.summary.participants.slice(0, 8)) {
      lines.push(`• ${formatParticipantHtml(participant)}`);
    }
  }

  if (input.summary.actionItems.length > 0) {
    lines.push("", "<b>Action items</b>");
    for (const item of input.summary.actionItems.slice(0, 6)) {
      lines.push(`• ${formatActionHtml(item)}`);
    }
  }

  if (input.summary.links.length > 0) {
    lines.push("", "<b>Links</b>");
    for (const link of input.summary.links.slice(0, 6)) {
      const href = escapeHtml(link.url);
      const label = escapeHtml(link.label || link.url);
      lines.push(`• <a href="${href}">${label}</a>`);
    }
  }

  if (input.summary.needsJoelsInput.required) {
    lines.push("", `<b>Joel input needed:</b> ${escapeHtml(input.summary.needsJoelsInput.reason || "Yes")}`);
  }

  lines.push("", `<a href="${escapeHtml(frontConversationUrl(input.conversationId))}">Open in Front</a>`);
  return lines.join("\n");
}

function buildActionsPrompt(input: {
  conversationId: string;
  subject: string;
  joelActionItems: ConversationActionItem[];
  needsJoelsInput: ConversationJoelInput;
}): string {
  const lines: string[] = [
    "## ⚠️ Conversation needs Joel",
    "",
    `Subject: ${input.subject || "(no subject)"}`,
    `Conversation: ${input.conversationId}`,
  ];

  if (input.joelActionItems.length > 0) {
    lines.push("", "Joel action items:");
    for (const item of input.joelActionItems.slice(0, 8)) {
      lines.push(`- ${formatActionPlain(item)}`);
    }
  }

  if (input.needsJoelsInput.reason) {
    lines.push("", `Why Joel is needed: ${input.needsJoelsInput.reason}`);
  }

  if (input.needsJoelsInput.questions.length > 0) {
    lines.push("", "Questions:");
    for (const question of input.needsJoelsInput.questions.slice(0, 6)) {
      lines.push(`- ${question}`);
    }
  }

  return lines.join("\n");
}

function buildActionsHtml(input: {
  conversationId: string;
  subject: string;
  joelActionItems: ConversationActionItem[];
  needsJoelsInput: ConversationJoelInput;
}): string {
  const lines: string[] = [
    "<b>⚠️ Conversation needs Joel</b>",
    "",
    `<b>Subject:</b> ${escapeHtml(input.subject || "(no subject)")}`,
    `<b>Conversation:</b> <code>${escapeHtml(input.conversationId)}</code>`,
  ];

  if (input.joelActionItems.length > 0) {
    lines.push("", "<b>Joel action items</b>");
    for (const item of input.joelActionItems.slice(0, 8)) {
      lines.push(`• ${formatActionHtml(item)}`);
    }
  }

  if (input.needsJoelsInput.reason) {
    lines.push("", `<b>Why Joel is needed:</b> ${escapeHtml(input.needsJoelsInput.reason)}`);
  }

  if (input.needsJoelsInput.questions.length > 0) {
    lines.push("", "<b>Questions</b>");
    for (const question of input.needsJoelsInput.questions.slice(0, 6)) {
      lines.push(`• ${escapeHtml(question)}`);
    }
  }

  lines.push("", `<a href="${escapeHtml(frontConversationUrl(input.conversationId))}">Open in Front</a>`);
  return lines.join("\n");
}

function buildVaultMarkdown(input: {
  conversationId: string;
  subject: string;
  source: ConversationSource;
  sourceContext?: string;
  threadId?: string;
  fetchedAt: string;
  annotatedAt: string;
  messageCount: number;
  summary: ConversationAnnotationSummary;
  messages: ReadMessage[];
  notePath: string;
}): string {
  const lines: string[] = [
    "---",
    `conversation_id: ${JSON.stringify(input.conversationId)}`,
    `subject: ${JSON.stringify(input.subject || "(no subject)")}`,
    `source: ${JSON.stringify(input.source)}`,
    ...(input.sourceContext ? [`source_context: ${JSON.stringify(input.sourceContext)}`] : []),
    ...(input.threadId ? [`thread_id: ${JSON.stringify(input.threadId)}`] : []),
    `message_count: ${input.messageCount}`,
    `fetched_at: ${JSON.stringify(input.fetchedAt)}`,
    `annotated_at: ${JSON.stringify(input.annotatedAt)}`,
    `topic: ${JSON.stringify(input.summary.topic)}`,
    `urgency: ${JSON.stringify(input.summary.urgency)}`,
    `needs_joels_input: ${input.summary.needsJoelsInput.required}`,
    `front_url: ${JSON.stringify(frontConversationUrl(input.conversationId))}`,
    `vault_path: ${JSON.stringify(input.notePath)}`,
    "---",
    "",
    `# ${input.subject || "Conversation"}`,
    "",
    `- Conversation ID: \`${input.conversationId}\``,
    `- Source: ${input.source}${input.sourceContext ? ` (${input.sourceContext})` : ""}`,
    `- Messages: ${input.messageCount}`,
    `- Topic: ${input.summary.topic}`,
    `- Fetched: ${input.fetchedAt}`,
    `- Annotated: ${input.annotatedAt}`,
    `- Front: ${frontConversationUrl(input.conversationId)}`,
    "",
    "## Summary",
    "",
    input.summary.summary || "No summary available.",
  ];

  if (input.summary.participants.length > 0) {
    lines.push("", "## Participants", "");
    for (const participant of input.summary.participants) {
      lines.push(`- ${formatParticipantPlain(participant)}`);
    }
  }

  if (input.summary.keyDecisions.length > 0) {
    lines.push("", "## Key Decisions", "");
    for (const decision of input.summary.keyDecisions) {
      lines.push(`- ${decision}`);
    }
  }

  if (input.summary.actionItems.length > 0) {
    lines.push("", "## Action Items", "");
    for (const item of input.summary.actionItems) {
      lines.push(`- ${formatActionPlain(item)}`);
    }
  }

  lines.push("", "## Joel Input", "");
  lines.push(`- Required: ${input.summary.needsJoelsInput.required ? "Yes" : "No"}`);
  if (input.summary.needsJoelsInput.reason) {
    lines.push(`- Reason: ${input.summary.needsJoelsInput.reason}`);
  }
  for (const question of input.summary.needsJoelsInput.questions) {
    lines.push(`- Question: ${question}`);
  }

  if (input.summary.joelActionItems.length > 0) {
    lines.push("", "## Joel Action Items", "");
    for (const item of input.summary.joelActionItems) {
      lines.push(`- ${formatActionPlain(item)}`);
    }
  }

  if (input.summary.links.length > 0) {
    lines.push("", "## Links", "");
    for (const link of input.summary.links) {
      const label = link.label ? `${link.label}: ` : "";
      const context = link.context ? ` — ${link.context}` : "";
      lines.push(`- ${label}${link.url}${context}`);
    }
  }

  if (input.summary.datesMentioned.length > 0) {
    lines.push("", "## Dates Mentioned", "");
    for (const date of input.summary.datesMentioned) {
      lines.push(`- ${date}`);
    }
  }

  if (input.messages.length > 0) {
    lines.push("", "## Message Timeline", "");
    for (const message of input.messages.slice().sort((left, right) => left.date.localeCompare(right.date))) {
      const author = message.from.email
        ? `${message.from.name || message.from.email} <${message.from.email}>`
        : message.from.name || "Unknown";
      const direction = message.is_inbound ? "inbound" : "outbound";
      const attachments = message.attachments.length > 0
        ? ` | attachments: ${message.attachments.map((attachment) => attachment.name || attachment.id).filter(Boolean).join(", ")}`
        : "";
      lines.push(`- ${message.date || "unknown-date"} — ${direction} — ${author}${attachments}`);
      lines.push(`  ${clip(message.body.replace(/\s+/g, " "), 300)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function getSummaryUsageMetadata(usage: unknown): Record<string, unknown> {
  if (!isRecord(usage)) return {};
  const metadata: Record<string, unknown> = {};
  if (typeof usage.inputTokens === "number") metadata.inputTokens = usage.inputTokens;
  if (typeof usage.outputTokens === "number") metadata.outputTokens = usage.outputTokens;
  if (typeof usage.totalTokens === "number") metadata.totalTokens = usage.totalTokens;
  if (typeof usage.costTotal === "number") metadata.costTotal = usage.costTotal;
  return metadata;
}

export const conversationAnnotate = inngest.createFunction(
  {
    id: "conversation/annotate",
    name: "Conversation Annotation Pipeline",
    concurrency: { limit: 2 },
    retries: 2,
    idempotency: "event.data.conversationId",
    onFailure: async ({ event, error, step }) => {
      const failureData = extractConversationEventData((event as ConversationAnnotateEvent | { data?: unknown }).data);
      const conversationId = failureData?.conversationId ?? "unknown";
      const source = failureData?.source ?? "unknown";
      const sourceContext = failureData?.sourceContext;
      const threadId = failureData?.threadId;
      const errorMessage = commandErrorMessage(error);

      await step.run("reset-dedup-on-failure", async () => {
        if (conversationId === "unknown") return;
        await getRedis().del(getDedupKey(conversationId));
      });

      await step.run("log-failure", async () => {
        await emitOtelEvent({
          level: "error",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.failed",
          success: false,
          error: errorMessage,
          metadata: {
            conversationId,
            source,
            sourceContext: sourceContext ?? null,
            threadId: threadId ?? null,
          },
        });
      });

      await step.run("notify-gateway-failure", async () => {
        const prompt = [
          "## ❌ Conversation annotation failed",
          "",
          `Conversation: ${conversationId}`,
          `Source: ${source}${sourceContext ? ` (${sourceContext})` : ""}`,
          ...(threadId ? [`Telegram thread: ${threadId}`] : []),
          `Error: ${errorMessage}`,
        ].join("\n");

        const message = [
          "<b>❌ Conversation annotation failed</b>",
          "",
          `<b>Conversation:</b> <code>${escapeHtml(conversationId)}</code>`,
          `<b>Source:</b> ${escapeHtml(source)}${sourceContext ? ` (${escapeHtml(sourceContext)})` : ""}`,
          ...(threadId ? [`<b>Telegram thread:</b> ${escapeHtml(threadId)}`] : []),
          `<b>Error:</b> ${escapeHtml(errorMessage)}`,
        ].join("\n");

        await pushGatewayEvent({
          type: "notification",
          source: GATEWAY_SOURCE,
          payload: {
            prompt,
            message,
            channel: "telegram",
            format: "html",
            parseMode: "HTML",
            conversationId,
            sourceContext: sourceContext ?? null,
            threadId: threadId ?? null,
            kind: "failure",
          },
        });
      });
    },
  },
  { event: "conversation/annotate.requested" },
  async ({ event, step }) => {
    const conversationId = asString(event.data.conversationId);
    const source = event.data.source;
    const sourceContext = asOptionalString(event.data.sourceContext);
    const threadId = asOptionalString(event.data.threadId);

    const fetched = await step.run("fetch-conversation", async (): Promise<FetchConversationResult> => {
      try {
        await emitOtelEvent({
          level: "info",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.triggered",
          success: true,
          metadata: {
            conversationId,
            source,
            sourceContext: sourceContext ?? null,
            threadId: threadId ?? null,
          },
        });

        const startPrompt = buildGatewayStartPrompt({
          conversationId,
          source,
          sourceContext,
          threadId,
        });
        const startHtml = [
          "<b>📧 Conversation annotation started</b>",
          "",
          `<b>Conversation:</b> <code>${escapeHtml(conversationId)}</code>`,
          `<b>Source:</b> ${escapeHtml(source)}${sourceContext ? ` (${escapeHtml(sourceContext)})` : ""}`,
          ...(threadId ? [`<b>Telegram thread:</b> ${escapeHtml(threadId)}`] : []),
        ].join("\n");

        try {
          await pushGatewayEvent({
            type: "notification",
            source: GATEWAY_SOURCE,
            payload: {
              prompt: startPrompt,
              message: startHtml,
              channel: "telegram",
              format: "html",
              parseMode: "HTML",
              conversationId,
              sourceContext: sourceContext ?? null,
              threadId: threadId ?? null,
              kind: "started",
            },
          });
        } catch (gatewayError) {
          await emitOtelEvent({
            level: "warn",
            source: OTEL_SOURCE,
            component: COMPONENT,
            action: "conversation.annotate.gateway_start_failed",
            success: false,
            error: commandErrorMessage(gatewayError),
            metadata: {
              conversationId,
              source,
              sourceContext: sourceContext ?? null,
              threadId: threadId ?? null,
            },
          });
        }

        if (!conversationId) {
          throw new Error("conversationId missing");
        }

        const payload = await readFrontConversation({
          conversationId,
          token: process.env.FRONT_API_TOKEN,
        });
        const participants = collectParticipants(payload);
        const messageCount = payload.messages.length;
        const subject = payload.conversation.subject || "(no subject)";
        const extractedLinks = extractLinks(payload.messages);

        await emitOtelEvent({
          level: "info",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.fetched",
          success: true,
          metadata: {
            conversationId,
            source,
            sourceContext: sourceContext ?? null,
            threadId: threadId ?? null,
            subject,
            messageCount,
            participants: participants.map((participant) => formatParticipantPlain(participant)),
            fetchedAt: payload.fetched_at,
            cacheSource: payload.cache?.source ?? null,
            cacheHit: payload.cache?.hit ?? null,
            linksDetected: extractedLinks.length,
          },
        });

        return {
          payload,
          subject,
          messageCount,
          participants,
          extractedLinks,
        };
      } catch (error) {
        const errorMessage = commandErrorMessage(error);
        await emitOtelEvent({
          level: "error",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.fetched",
          success: false,
          error: errorMessage,
          metadata: {
            conversationId,
            source,
            sourceContext: sourceContext ?? null,
            threadId: threadId ?? null,
          },
        });
        throw error;
      }
    });

    const dedup = await step.run("check-dedup", async () => {
      try {
        const redis = getRedis();
        const key = getDedupKey(conversationId);
        const previousCountRaw = await redis.get(key);
        const previousCount = previousCountRaw ? Number.parseInt(previousCountRaw, 10) : null;
        const unchanged = previousCount !== null && previousCount === fetched.messageCount;

        if (unchanged) {
          await emitOtelEvent({
            level: "info",
            source: OTEL_SOURCE,
            component: COMPONENT,
            action: "conversation.annotate.dedup_skip",
            success: true,
            metadata: {
              conversationId,
              subject: fetched.subject,
              previousCount,
              messageCount: fetched.messageCount,
              dedupKey: key,
              ttlSeconds: DEDUP_TTL_SECONDS,
            },
          });

          return {
            skipped: true as const,
            dedupKey: key,
            previousCount,
          };
        }

        await redis.set(key, String(fetched.messageCount), "EX", DEDUP_TTL_SECONDS);
        await emitOtelEvent({
          level: "info",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.dedup_checked",
          success: true,
          metadata: {
            conversationId,
            subject: fetched.subject,
            previousCount,
            messageCount: fetched.messageCount,
            dedupKey: key,
            ttlSeconds: DEDUP_TTL_SECONDS,
          },
        });

        return {
          skipped: false as const,
          dedupKey: key,
          previousCount,
        };
      } catch (error) {
        const errorMessage = commandErrorMessage(error);
        await emitOtelEvent({
          level: "error",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.dedup_checked",
          success: false,
          error: errorMessage,
          metadata: {
            conversationId,
            subject: fetched.subject,
            messageCount: fetched.messageCount,
          },
        });
        throw error;
      }
    });

    if (dedup.skipped) {
      return {
        status: "skipped",
        reason: "message-count-unchanged",
        conversationId,
        subject: fetched.subject,
        messageCount: fetched.messageCount,
      };
    }

    const summarized = await step.run("summarize", async () => {
      try {
        const result = await infer(
          buildSummaryPrompt({
            conversationId,
            source,
            sourceContext,
            subject: fetched.subject,
            participants: fetched.participants,
            messages: fetched.payload.messages,
            extractedLinks: fetched.extractedLinks,
          }),
          {
            agent: "triage",
            task: "json",
            system: buildSummarySystemPrompt(),
            component: COMPONENT,
            action: "conversation.annotate.summarize",
            json: true,
            requireJson: true,
            requireTextOutput: true,
            noTools: true,
            timeout: 120_000,
            metadata: {
              conversationId,
              subject: fetched.subject,
              messageCount: fetched.messageCount,
              source,
              sourceContext: sourceContext ?? null,
            },
          }
        );

        const summary = normalizeAnnotationSummary({
          raw: result.data ?? result.text,
          subject: fetched.subject,
          participants: fetched.participants,
          extractedLinks: fetched.extractedLinks,
        });

        await emitOtelEvent({
          level: "info",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.summarized",
          success: true,
          metadata: {
            conversationId,
            subject: fetched.subject,
            messageCount: fetched.messageCount,
            model: result.model ?? null,
            provider: result.provider ?? null,
            summaryLength: summary.summary.length,
            participantCount: summary.participants.length,
            actionItemCount: summary.actionItems.length,
            joelActionCount: summary.joelActionItems.length,
            linksCount: summary.links.length,
            urgency: summary.urgency,
            needsJoelsInput: summary.needsJoelsInput.required,
            ...getSummaryUsageMetadata(result.usage),
          },
        });

        return {
          summary,
          model: result.model ?? null,
          provider: result.provider ?? null,
        };
      } catch (error) {
        const errorMessage = commandErrorMessage(error);
        await emitOtelEvent({
          level: "error",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.summarized",
          success: false,
          error: errorMessage,
          metadata: {
            conversationId,
            subject: fetched.subject,
            messageCount: fetched.messageCount,
          },
        });
        throw error;
      }
    });

    const gatewaySummary = await step.run("notify-gateway", async () => {
      try {
        const prompt = buildGatewaySummaryPrompt({
          conversationId,
          subject: fetched.subject,
          source,
          sourceContext,
          threadId,
          summary: summarized.summary,
        });
        const message = buildTelegramSummaryHtml({
          conversationId,
          subject: fetched.subject,
          source,
          sourceContext,
          summary: summarized.summary,
        });

        const gatewayEvent = await pushGatewayEvent({
          type: "notification",
          source: GATEWAY_SOURCE,
          payload: {
            prompt,
            message,
            channel: "telegram",
            format: "html",
            parseMode: "HTML",
            conversationId,
            threadId: threadId ?? null,
            sourceContext: sourceContext ?? null,
            kind: "summary",
            summaryModel: summarized.model,
          },
        });

        await emitOtelEvent({
          level: "info",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.gateway_notified",
          success: true,
          metadata: {
            conversationId,
            subject: fetched.subject,
            threadId: threadId ?? null,
            gatewayEventId: gatewayEvent.id,
            messageLength: message.length,
            promptLength: prompt.length,
            linksCount: summarized.summary.links.length,
            actionItemCount: summarized.summary.actionItems.length,
          },
        });

        return {
          prompt,
          message,
          gatewayEventId: gatewayEvent.id,
        };
      } catch (error) {
        const errorMessage = commandErrorMessage(error);
        await emitOtelEvent({
          level: "error",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.gateway_notified",
          success: false,
          error: errorMessage,
          metadata: {
            conversationId,
            subject: fetched.subject,
            threadId: threadId ?? null,
          },
        });
        throw error;
      }
    });

    const persisted = await step.run("persist-vault", async () => {
      try {
        await mkdir(VAULT_CONVERSATIONS_DIR, { recursive: true });
        const noteSlug = slugify(fetched.subject || conversationId);
        const notePath = join(VAULT_CONVERSATIONS_DIR, `${noteSlug}.md`);
        const annotatedAt = new Date().toISOString();
        const markdown = buildVaultMarkdown({
          conversationId,
          subject: fetched.subject,
          source,
          sourceContext,
          threadId,
          fetchedAt: fetched.payload.fetched_at || annotatedAt,
          annotatedAt,
          messageCount: fetched.messageCount,
          summary: summarized.summary,
          messages: fetched.payload.messages,
          notePath,
        });

        await writeFile(notePath, markdown, "utf-8");
        await emitOtelEvent({
          level: "info",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.vault_persisted",
          success: true,
          metadata: {
            conversationId,
            subject: fetched.subject,
            notePath,
            noteSlug,
            messageCount: fetched.messageCount,
          },
        });

        return {
          notePath,
          noteSlug,
        };
      } catch (error) {
        const errorMessage = commandErrorMessage(error);
        await emitOtelEvent({
          level: "error",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.vault_persisted",
          success: false,
          error: errorMessage,
          metadata: {
            conversationId,
            subject: fetched.subject,
          },
        });
        throw error;
      }
    });

    const actionExtraction = await step.run("extract-actions", async () => {
      try {
        const joelActionItems = dedupeActionItems([
          ...summarized.summary.joelActionItems,
          ...summarized.summary.actionItems.filter((item) => JOEL_OWNER_RE.test(item.owner)),
        ]);

        if (joelActionItems.length === 0 && !summarized.summary.needsJoelsInput.required) {
          await emitOtelEvent({
            level: "info",
            source: OTEL_SOURCE,
            component: COMPONENT,
            action: "conversation.annotate.actions_extracted",
            success: true,
            metadata: {
              conversationId,
              subject: fetched.subject,
              actionCount: 0,
              notified: false,
            },
          });

          return {
            notified: false,
            actionCount: 0,
          };
        }

        const prompt = buildActionsPrompt({
          conversationId,
          subject: fetched.subject,
          joelActionItems,
          needsJoelsInput: summarized.summary.needsJoelsInput,
        });
        const message = buildActionsHtml({
          conversationId,
          subject: fetched.subject,
          joelActionItems,
          needsJoelsInput: summarized.summary.needsJoelsInput,
        });

        const gatewayEvent = await pushGatewayEvent({
          type: "notification",
          source: GATEWAY_SOURCE,
          payload: {
            prompt,
            message,
            channel: "telegram",
            format: "html",
            parseMode: "HTML",
            conversationId,
            threadId: threadId ?? null,
            sourceContext: sourceContext ?? null,
            kind: "actions",
            actionCount: joelActionItems.length,
          },
        });

        await emitOtelEvent({
          level: "info",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.actions_extracted",
          success: true,
          metadata: {
            conversationId,
            subject: fetched.subject,
            actionCount: joelActionItems.length,
            questionCount: summarized.summary.needsJoelsInput.questions.length,
            notified: true,
            gatewayEventId: gatewayEvent.id,
          },
        });

        return {
          notified: true,
          actionCount: joelActionItems.length,
          gatewayEventId: gatewayEvent.id,
        };
      } catch (error) {
        const errorMessage = commandErrorMessage(error);
        await emitOtelEvent({
          level: "error",
          source: OTEL_SOURCE,
          component: COMPONENT,
          action: "conversation.annotate.actions_extracted",
          success: false,
          error: errorMessage,
          metadata: {
            conversationId,
            subject: fetched.subject,
          },
        });
        throw error;
      }
    });

    return {
      status: "annotated",
      conversationId,
      subject: fetched.subject,
      messageCount: fetched.messageCount,
      notePath: persisted.notePath,
      summaryNotification: gatewaySummary.gatewayEventId,
      actionItemsNotified: actionExtraction.actionCount,
      actionsNotificationSent: actionExtraction.notified,
      urgency: summarized.summary.urgency,
      needsJoelsInput: summarized.summary.needsJoelsInput.required,
    };
  }
);
