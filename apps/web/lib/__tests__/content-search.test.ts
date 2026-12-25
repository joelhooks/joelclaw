import assert from "node:assert/strict";
import { test } from "node:test";
import { isSearchable, matchDocuments, searchContent, type SearchDocument } from "../content-search";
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
  const hits = await searchContent("growing pears", [
    async () => [post, { ...post, url: titled.url }], async () => [titled],
  ], 10);
  assert.deepEqual(hits?.map((hit) => hit.title), [titled.title, post.title]);
  assert.equal(matchDocuments("pears", [post, titled], 1)[0]?.url, titled.url);
});

test("one unavailable source does not turn matches or a valid empty search into errors", async () => {
  const down = async () => { throw new Error("unavailable"); };
  assert.equal((await searchContent("pears", [down, async () => [post]], 10))?.length, 1);
  assert.deepEqual(await searchContent("pears", [down, async () => []], 10), []);
  assert.equal(await searchContent("pears", [down], 10), null);
});
