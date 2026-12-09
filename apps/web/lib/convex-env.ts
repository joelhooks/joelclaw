import { PHASE_PRODUCTION_BUILD } from "next/constants";

const warnedScopes = new Set<string>();

export const STATIC_GENERATION_PLACEHOLDER_SLUG = "__joelclaw-static-build-placeholder__";

export function normalizeEnv(value: string | undefined): string {
  return value?.replace(/\\n/g, "").trim() ?? "";
}

export function readConvexUrl(): string {
  return normalizeEnv(process.env.CONVEX_URL) || normalizeEnv(process.env.NEXT_PUBLIC_CONVEX_URL);
}

/**
 * Admin key for server-side Convex reads, or "" to read anonymously.
 *
 * A Convex preview deploy key (`preview:<team>:<project>|...`) only
 * authenticates against a preview deployment that `convex deploy` created.
 * This app never runs `convex deploy`, so such a key always hits the
 * production URL and is rejected, which failed every Vercel preview build at
 * `/[slug]` page data. The reads here are public queries, so drop the key and
 * read anonymously instead. Never "fix" this by giving Preview the production
 * key: every PR preview would get admin over production Convex.
 */
export function readConvexDeployKey(): string {
  const key = normalizeEnv(process.env.CONVEX_DEPLOY_KEY);
  return key.startsWith("preview:") ? "" : key;
}

export function shouldDegradeStaticGenerationWithoutConvex(): boolean {
  return !readConvexUrl() && process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD;
}

export function warnMissingConvexDuringBuild(scope: string): void {
  if (!shouldDegradeStaticGenerationWithoutConvex()) return;
  if (warnedScopes.has(scope)) return;

  warnedScopes.add(scope);
  console.warn(
    `[convex] ${scope}: CONVEX_URL/NEXT_PUBLIC_CONVEX_URL is missing during ${PHASE_PRODUCTION_BUILD}; returning an empty build-safe result so static generation can finish without filesystem reads.`,
  );
}

export function mapSlugsToStaticParams(slugs: readonly string[]): Array<{ slug: string }> {
  if (slugs.length > 0) {
    return slugs.map((slug) => ({ slug }));
  }

  return [{ slug: STATIC_GENERATION_PLACEHOLDER_SLUG }];
}

export function isStaticGenerationPlaceholderSlug(slug: string): boolean {
  return slug === STATIC_GENERATION_PLACEHOLDER_SLUG;
}
