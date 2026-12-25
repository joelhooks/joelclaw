/**
 * Agent-first search API — HATEOAS envelope, markdown snippets, Upstash rate limiting.
 *
 * Searches published posts, discoveries and decision records.
 *
 * Follows cli-design HATEOAS contract (ADR-0082, cli-design skill).
 * Rate limited via Upstash Redis (same pattern as /api/docs).
 */
import { type Duration, Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { NextRequest, NextResponse } from "next/server";
import { getAdrRouteSlug, getSearchAdrs } from "@/lib/adrs";
import { searchContent, type SearchHit, type SearchSource } from "@/lib/content-search";
import { getSearchDiscoveries } from "@/lib/discoveries";
import { getSearchPosts } from "@/lib/posts";

const PROTOCOL_VERSION = 1 as const;
const SERVICE = "agent-search";
const VERSION = "0.1.0";

const RATE_LIMIT = Number.parseInt(
  process.env.AGENT_SEARCH_RL_LIMIT || "60",
  10,
);
const RATE_WINDOW: Duration =
  (process.env.AGENT_SEARCH_RL_WINDOW as Duration | undefined) || "1 m";

// --- Types ---

type NextAction = {
  command: string;
  description: string;
  params?: Record<string, { type: string; required?: boolean; description?: string }>;
};

type AgentEnvelope<T = unknown> = {
  ok: boolean;
  command: string;
  protocolVersion: typeof PROTOCOL_VERSION;
  result?: T;
  error?: { code: string; message: string; details?: unknown };
  nextActions?: NextAction[];
  meta?: Record<string, unknown>;
};

type SearchResult = {
  query: string;
  hits: SearchHit[];
  totalFound: number;
  collections: string[];
  authenticated: boolean;
  requestedCollection?: string;
};

// --- Envelope helpers ---

function envelope<T>(command: string, result: T, nextActions?: NextAction[]): AgentEnvelope<T> {
  return {
    ok: true,
    command,
    protocolVersion: PROTOCOL_VERSION,
    result,
    nextActions,
    meta: { service: SERVICE, version: VERSION },
  };
}

function errorEnvelope(
  command: string,
  code: string,
  message: string,
  details?: unknown,
  nextActions?: NextAction[],
): AgentEnvelope {
  return {
    ok: false,
    command,
    protocolVersion: PROTOCOL_VERSION,
    error: { code, message, ...(details !== undefined ? { details } : {}) },
    nextActions,
    meta: { service: SERVICE, version: VERSION },
  };
}

// --- Rate limiting ---

let ratelimit: Ratelimit | null | undefined;

function getRatelimit(): Ratelimit | null {
  if (ratelimit !== undefined) return ratelimit;
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) { ratelimit = null; return null; }
  ratelimit = new Ratelimit({
    redis: new Redis({ url, token }),
    limiter: Ratelimit.slidingWindow(RATE_LIMIT, RATE_WINDOW),
    analytics: true,
    prefix: "rl:agent-search",
  });
  return ratelimit;
}

function deriveIdentifier(request: NextRequest): string {
  const xff = request.headers.get("x-forwarded-for") || "";
  const ip = xff.split(",").map(s => s.trim()).find(Boolean)
    || request.headers.get("cf-connecting-ip")
    || request.headers.get("x-real-ip")
    || "unknown";
  const ua = (request.headers.get("user-agent") || "unknown").slice(0, 80);
  return `${ip}:${ua}`;
}

// --- Auth ---

function isAuthed(request: NextRequest): boolean {
  const authToken = process.env.AGENT_SEARCH_TOKEN || process.env.SITE_API_TOKEN || "";
  if (!authToken) return false;
  const header = request.headers.get("authorization") || "";
  return header === `Bearer ${authToken}`;
}

// --- Collection config ---

const sources = new Map<string, SearchSource>([
  ["blog_posts", async () => (await getSearchPosts()).map((post) => ({
    collection: "blog_posts",
    title: post.title,
    snippet: post.description,
    url: `/${post.slug}`,
    type: post.type,
    tags: post.tags,
    content: post.content,
  }))],
  ["discoveries", async () => (await getSearchDiscoveries()).map((item) => ({
    collection: "discoveries",
    title: item.title,
    snippet: item.relevance,
    url: `/cool/${item.slug}`,
    type: "discovery",
    tags: item.tags,
    content: item.content,
  }))],
  ["adrs", async () => (await getSearchAdrs()).map((adr) => ({
    collection: "adrs",
    title: `ADR-${adr.number.padStart(4, "0")}: ${adr.title}`,
    snippet: adr.description || `${adr.status} decision record`,
    url: `/adrs/${getAdrRouteSlug(adr.number)}`,
    type: "adr",
    content: adr.status,
  }))],
]);
const PUBLIC_COLLECTION_NAMES = [...sources.keys()];
const PRIVATE_COLLECTION_NAMES = ["vault_notes", "transcripts"];

function unavailable(command: string, collection?: string) {
  const subject = collection ? `Search in '${collection}'` : "Search";
  return NextResponse.json(
    errorEnvelope(command, "SEARCH_UNAVAILABLE", `${subject} is not available right now. Please try again later.`),
    { status: 503 },
  );
}

// --- Discovery endpoint ---

function discoveryResponse(request: NextRequest) {
  const origin = request.nextUrl.origin;
  return NextResponse.json(
    envelope("GET /api/search", {
      service: SERVICE,
      description: "Agent-first search for joelclaw.com — Joel Hooks' site about building AI agent infrastructure, distributed systems, and developer education.",
      about: {
        who: "Joel Hooks — builder, educator, co-founder of egghead.io",
        what: "Articles, architecture decision records (ADRs), research, /cool discoveries, and system documentation",
        topics: [
          "AI agent infrastructure (LiveKit voice agents, gateway daemons, Inngest durable functions)",
          "Distributed systems (Kubernetes, Redis event bridges, self-hosted services)",
          "Programming language theory (Erlang/BEAM, Plan 9, type theory)",
          "Developer education and course platforms",
          "Observability, CLI design, and operational patterns",
        ],
      },
      usage: {
        search: `GET ${origin}/api/search?q={query}&limit={1-50}&collection={optional}`,
        params: {
          q: "Search query (required for search, omit for this discovery page)",
          limit: "Max results, 1-50, default 10",
          collection: `Optional collection filter. Public: ${PUBLIC_COLLECTION_NAMES.join(", ")}.`,
        },
        auth: "No authentication required for public search.",
        rateLimit: `${RATE_LIMIT} requests per ${RATE_WINDOW} (Upstash sliding window)`,
        responseFormat: "HATEOAS JSON envelope with markdown snippets and nextActions",
      },
      publicCollections: PUBLIC_COLLECTION_NAMES,
      privateCollections: [],
    }, [
      {
        command: `curl -sS "${origin}/api/search?q=voice+agent"`,
        description: "How Joel built a self-hosted voice agent with LiveKit",
      },
      {
        command: `curl -sS "${origin}/api/search?q=plan+9"`,
        description: "Research on Plan 9, Rob Pike, and the lineage to Go/Docker/K8s",
      },
      {
        command: `curl -sS "${origin}/api/search?q=erlang+armstrong"`,
        description: "Joe Armstrong, Erlang/OTP, and the BEAM virtual machine",
      },
      {
        command: `curl -sS "${origin}/api/search?q=inngest+durable+functions"`,
        description: "Architecture decisions on durable event-driven workflows",
      },
      {
        command: `curl -sS "${origin}/api/search?q=kubernetes+self-hosted"`,
        description: "Running services on a personal k8s cluster (Talos + Colima)",
      },
      {
        command: `curl -sS "${origin}/api/docs"`,
        description: "Docs API — search books, PDFs, and chunked technical documents",
      },
      {
        command: `curl -sS "${origin}/feed.xml"`,
        description: "RSS feed with full article content (all posts)",
      },
    ]),
  );
}

// --- Main handler ---

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get("q");

  // No query = discovery
  if (!q) return discoveryResponse(request);

  const requestedCollection = request.nextUrl.searchParams.get("collection")?.trim() || undefined;
  const command = requestedCollection
    ? `GET /api/search?q=${encodeURIComponent(q)}&collection=${encodeURIComponent(requestedCollection)}`
    : `GET /api/search?q=${encodeURIComponent(q)}`;

  // Rate limit
  const rl = getRatelimit();
  if (rl) {
    const rate = await rl.limit(deriveIdentifier(request));
    if (!rate.success) {
      return NextResponse.json(
        errorEnvelope(command, "RATE_LIMITED", "Too many requests", {
          limit: rate.limit,
          remaining: rate.remaining,
          resetMs: rate.reset,
        }),
        {
          status: 429,
          headers: {
            "retry-after": String(Math.max(1, Math.ceil((rate.reset - Date.now()) / 1000))),
          },
        },
      );
    }
  }

  const authed = isAuthed(request);
  const source = requestedCollection ? sources.get(requestedCollection) : undefined;
  if (requestedCollection && !source) {
    if (requestedCollection === "pi_mono_artifacts"
      || (authed && PRIVATE_COLLECTION_NAMES.includes(requestedCollection))) {
      return unavailable(command, requestedCollection);
    }
    return NextResponse.json(
      errorEnvelope(command, "INVALID_COLLECTION", `Unsupported collection '${requestedCollection}'`, {
        allowedCollections: PUBLIC_COLLECTION_NAMES,
      }),
      { status: 400 },
    );
  }

  const limit = Math.max(1, Math.min(Number(request.nextUrl.searchParams.get("limit")) || 10, 50));
  const hits = await searchContent(q, source ? [source] : [...sources.values()], limit);
  if (!hits) return unavailable(command);

  const origin = request.nextUrl.origin;
  const topHit = hits[0];
  const searchResult: SearchResult = {
    query: q,
    hits,
    totalFound: hits.length,
    collections: [...new Set(hits.map((hit) => hit.collection))],
    authenticated: authed,
    requestedCollection,
  };

  return NextResponse.json(
    envelope(command, searchResult, [
      ...(topHit ? [{
        command: topHit.url.startsWith("http")
          ? `curl -sS "${topHit.url}"`
          : `curl -sS "${origin}${topHit.url}"`,
        description: `Read top result: ${topHit.title}`,
      }] : []),
      {
        command: `curl -sS "${origin}/api/search?q=${encodeURIComponent(q)}&limit=${Math.min(limit + 10, 50)}${requestedCollection ? `&collection=${encodeURIComponent(requestedCollection)}` : ""}"`,
        description: "Expand search (more results)",
      },
      {
        command: `curl -sS "${origin}/api/docs/search?q=${encodeURIComponent(q)}&perPage=5"`,
        description: "Search docs/books (chunked documents)",
      },
    ]),
  );
}
