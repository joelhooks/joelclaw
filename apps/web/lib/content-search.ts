export type SearchHit = {
  collection: string;
  title: string;
  snippet: string;
  url: string;
  type: string;
  score: number;
};

export type SearchDocument = Omit<SearchHit, "score"> & {
  tags?: string[];
  content?: string;
};

// Check before projecting metadata: the public lists don't retain these flags.
function isListed(record: Record<string, unknown>): boolean {
  const { visibility, published, deletedAt } = record;
  return (visibility === undefined || visibility === "public")
    && (published === undefined || published === true)
    && deletedAt == null
    && !["draft", "private", "unlisted"].includes(String(record.status).toLowerCase())
    && [record.draft, record.private, record.unlisted, record.isDraft, record.isPrivate, record.isUnlisted].every(
      (flag) => flag === undefined || flag === false,
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSearchable(record: unknown): boolean {
  return isRecord(record) && isListed(record) && isRecord(record.fields) && isListed(record.fields);
}

// Run inside the cached reader so a rejected batch can't become a cached empty index.
export function checkProjection<T>(view: "list" | "search", inputCount: number, items: T[]): T[] {
  if (view === "search" && inputCount > 0 && items.length === 0) {
    throw new Error("No records passed search projection");
  }
  return items;
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function matchDocuments(query: string, documents: SearchDocument[], limit: number): SearchHit[] {
  const words = [...new Set(normalize(query).split(" ").filter(Boolean))];
  if (!words.length) return [];

  const hits: SearchHit[] = [];
  for (const { tags, content, ...hit } of documents) {
    // Normalization makes spaces the only word boundaries, including the first.
    const title = " " + normalize(hit.title);
    const text = " " + normalize([hit.snippet, tags?.join(" "), content].join(" "));
    if (!words.every((word) => title.includes(" " + word) || text.includes(" " + word))) continue;
    const titleMatches = words.filter((word) => title.includes(" " + word)).length;
    hits.push({
      ...hit,
      snippet: (hit.snippet || content || "").slice(0, 400),
      score: 10 + 90 * titleMatches / words.length,
    });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

export type SearchSource = () => Promise<SearchDocument[]>;

export async function searchContent(query: string, sources: [string, SearchSource][], limit: number) {
  const results = await Promise.all(sources.map(async ([name, load]) => {
    try {
      return { name, hits: matchDocuments(query, await load(), limit) };
    } catch (error) {
      console.error("Search source unavailable:", name, error);
      return { name, hits: null };
    }
  }));

  const unavailable: string[] = [];
  const seen = new Map<string, SearchHit>();
  for (const result of results) {
    if (!result.hits) {
      unavailable.push(result.name);
      continue;
    }
    for (const hit of result.hits) {
      const existing = seen.get(hit.url);
      if (!existing || hit.score > existing.score) seen.set(hit.url, hit);
    }
  }
  if (unavailable.length === sources.length) return null;
  const hits = [...seen.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  return { hits, unavailable };
}
