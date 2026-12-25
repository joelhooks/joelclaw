import assert from "node:assert/strict";
import { test } from "node:test";
import { checkProjection, isSearchable, matchDocuments, searchContent, type SearchDocument } from "../content-search";
import { projectDiscoveries } from "../discoveries";
import { projectPosts } from "../posts";

const fields = {
  slug: "garden",
  title: "Garden Notes",
  date: "2026-01-01",
  tags: ["fruit-trees"],
  summary: "Orchard care",
  content: "Growing pears in a small space.",
};

test("only the search projections keep bodies; lists remain metadata-only", () => {
  const docs = [{ fields }];
  for (const project of [projectPosts, projectDiscoveries]) {
    const [item] = project(docs, "list");
    assert.ok(item && !("content" in item) && !("summary" in item));
    const [search] = project(docs, "search");
    assert.ok(search && "content" in search && String(search.content).includes("pears"));
  }
  const [discovery] = projectDiscoveries(docs, "search");
  assert.ok(discovery && "content" in discovery && String(discovery.content).includes("Orchard"));
});

test("search rejects hidden records before projection, even when lists allow drafts", () => {
  const publicDocs = [{ fields }, { fields: { ...fields, visibility: "public", draft: false } }];
  const hidden = [
    { draft: true }, { private: true }, { unlisted: true }, { published: false },
    { status: "draft" }, { visibility: "private" }, { visibility: "unlisted" },
    { visibility: "unexpected" }, { visibility: null }, { deletedAt: 1 },
  ].flatMap((flags) => [{ fields: { ...fields, ...flags } }, { ...flags, fields }]);
  for (const doc of hidden) assert.equal(isSearchable(doc), false);
  for (const project of [projectPosts, projectDiscoveries]) {
    assert.equal(project(publicDocs, "search").length, 2);
    assert.deepEqual(project(hidden, "search"), []);
  }
});

const post: SearchDocument = {
  collection: "blog_posts", type: "article", title: fields.title, url: "/garden",
  snippet: "Planting tips", tags: fields.tags, content: fields.content,
};

test("matches all words across fields in any order, ignoring case and punctuation", () => {
  const [hit] = matchDocuments(" PEARS, trees! Garden/fruit ", [post], 10);
  assert.ok(hit);
  assert.equal(hit.url, "/garden");
  assert.equal(hit.snippet, "Planting tips");
  assert.ok(!("content" in hit) && !("tags" in hit));
  assert.deepEqual(matchDocuments("pears apples", [post], 10), []);
  assert.deepEqual(matchDocuments("!!!", [post], 10), []);
});

test("title matches outrank body matches across sources and the best URL wins", async () => {
  const titled = { ...post, title: "Pears: growing", collection: "discoveries", url: "/cool/pears" };
  const result = await searchContent("growing pears", [
    ["blog_posts", async () => [post, { ...post, url: titled.url }]],
    ["discoveries", async () => [titled]],
  ], 10);
  assert.deepEqual(result?.hits.map((hit) => hit.title), [titled.title, post.title]);
  assert.equal(matchDocuments("pears", [post, titled], 1)[0]?.url, titled.url);
});

test("rank all sources before applying the overall limit", async () => {
  const titles = Array.from({ length: 6 }, (_, i) => ({
    ...post, title: `Pears ${i}`, url: `/pears-${i}`,
  }));
  const body = Array.from({ length: 10 }, (_, i) => ({
    ...post, collection: "discoveries", url: `/cool/tree-${i}`,
  }));
  const result = await searchContent("pears", [
    ["discoveries", async () => body],
    ["blog_posts", async () => titles],
    ["adrs", async () => []],
  ], 10);
  assert.equal(result?.hits.length, 10);
  assert.deepEqual(result?.hits.slice(0, 6).map((hit) => hit.title), titles.map((hit) => hit.title));
  assert.deepEqual(result?.unavailable, []);
});

test("prefixes start at word boundaries in titles and bodies", () => {
  const docs = [
    { ...post, title: "Maintain", content: "email" },
    { ...post, title: "Voice-AI" },
    { ...post, title: "Travel", content: "An airport" },
  ];
  assert.deepEqual(matchDocuments("ai", docs, 10).map((hit) => hit.title), ["Voice-AI", "Travel"]);
});

test("a nonempty source with no eligible records fails instead of caching an empty index", () => {
  const hidden = [{ fields: { ...fields, unlisted: true } }];
  assert.throws(() => checkProjection("search", hidden.length, projectPosts(hidden, "search")));
  assert.deepEqual(checkProjection("search", 0, []), []);
  assert.deepEqual(checkProjection("list", 1, []), []);
});

test("report failed sources even when healthy sources have no hits", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const error = new Error("offline");
  const down = async () => { throw error; };
  const partial = await searchContent("pears", [
    ["adrs", down], ["blog_posts", async () => [post]],
  ], 10);
  assert.equal(partial?.hits.length, 1);
  assert.deepEqual(partial?.unavailable, ["adrs"]);
  assert.deepEqual(log.mock.calls[0]?.arguments, ["Search source unavailable:", "adrs", error]);
  assert.deepEqual(await searchContent("pears", [
    ["adrs", down], ["blog_posts", async () => []],
  ], 10), { hits: [], unavailable: ["adrs"] });
  assert.equal(await searchContent("pears", [["adrs", down]], 10), null);
});
