import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { buildFolderState, readFolderItems, readFolderState } from "../content/mirror-folder";
import { MIRROR_KINDS, MirrorError, emptyState, planMirror } from "../content/mirror-plan";
import type { ParsedTaxonomyItem } from "../content/taxonomy";
import type { ParsedIssue, ParsedPost, ParsedProject } from "../content/types";

function post(slug: string, tagSlugs: string[]): ParsedPost {
  return {
    slug,
    formatVersion: 1,
    sourceHash: "h",
    fields: { titleEn: `Title ${slug}`, status: "published" },
    fieldHashes: {},
    relations: { authorSlug: "esmaeil-ahmadipour", categorySlug: "engineering", tagSlugs },
    locales: ["en"],
  };
}

describe("buildFolderState", () => {
  it("maps taxonomy items to categories and tags", () => {
    const taxonomy: ParsedTaxonomyItem[] = [
      { kind: "category", slug: "engineering", formatVersion: 1, sourceHash: "h", fields: { nameEn: "Engineering" }, fieldHashes: {} },
      { kind: "tag", slug: "flutter", formatVersion: 1, sourceHash: "h", fields: { nameEn: "Flutter" }, fieldHashes: {} },
    ];
    const state = buildFolderState({ posts: [], issues: [], projects: [], taxonomy });
    assert.deepEqual(state.items.category, [{ slug: "engineering", fields: { nameEn: "Engineering" } }]);
    assert.deepEqual(state.items.tag, [{ slug: "flutter", fields: { nameEn: "Flutter" } }]);
  });

  it("adds author and category slugs to a post's fields and turns its tags into links", () => {
    const state = buildFolderState({ posts: [post("a", ["t1", "t2"])], issues: [], projects: [], taxonomy: [] });
    assert.deepEqual(state.items.post, [
      {
        slug: "a",
        fields: { titleEn: "Title a", status: "published", authorSlug: "esmaeil-ahmadipour", categorySlug: "engineering" },
      },
    ]);
    assert.deepEqual(state.links.postTag, [
      { parent: "a", child: "t1" },
      { parent: "a", child: "t2" },
    ]);
  });

  it("keys a newsletter issue by its number as text and links its tags", () => {
    const issue: ParsedIssue = { ...post("1", ["architecture"]), number: 1 };
    const state = buildFolderState({ posts: [], issues: [issue], projects: [], taxonomy: [] });
    assert.deepEqual(
      state.items.newsletter.map((item) => item.slug),
      ["1"],
    );
    assert.deepEqual(state.links.issueTag, [{ parent: "1", child: "architecture" }]);
    assert.deepEqual(state.items.post, []);
  });

  it("links a project to its posts and keeps its own fields", () => {
    const project: ParsedProject = {
      slug: "codebridge",
      formatVersion: 1,
      sourceHash: "h",
      fields: { nameEn: "CodeBridge", badges: ["personal"] },
      fieldHashes: {},
      relations: { postSlugs: ["a", "b"] },
      locales: ["en"],
    };
    const state = buildFolderState({ posts: [], issues: [], projects: [project], taxonomy: [] });
    assert.deepEqual(state.items.project, [{ slug: "codebridge", fields: { nameEn: "CodeBridge", badges: ["personal"] } }]);
    assert.deepEqual(state.links.projectPost, [
      { parent: "codebridge", child: "a" },
      { parent: "codebridge", child: "b" },
    ]);
  });

  it("does not modify its input", () => {
    const item = post("a", ["t"]);
    buildFolderState({ posts: [item], issues: [], projects: [], taxonomy: [] });
    assert.deepEqual(item.fields, { titleEn: "Title a", status: "published" });
  });
});

describe("readFolderState", () => {
  const roots: string[] = [];
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it("stops with the validation messages when the folder is invalid", () => {
    const root = mkdtempSync(path.join(tmpdir(), "mirror-folder-"));
    roots.push(root);
    assert.throws(() => readFolderState(root), (error: unknown) => {
      assert.ok(error instanceof MirrorError);
      assert.match(error.message, /manifest\.json not found/);
      assert.match(error.message, /nothing was mirrored/);
      return true;
    });
  });

  it("reads the repository content: every parsed item is in the snapshot", () => {
    const items = readFolderItems();
    const state = readFolderState();
    assert.equal(state.items.post.length, items.posts.length);
    assert.equal(state.items.newsletter.length, items.issues.length);
    assert.equal(state.items.project.length, items.projects.length);
    assert.equal(state.items.category.length + state.items.tag.length, items.taxonomy.length);
  });

  it("plans only creates against an empty database", () => {
    const state = readFolderState();
    const total = MIRROR_KINDS.reduce((sum, kind) => sum + state.items[kind].length, 0);
    assert.ok(total > 0, "the content folder has items");
    const plan = planMirror(state, emptyState());
    assert.equal(plan.counts.create, total);
    assert.equal(plan.counts.update + plan.counts.delete + plan.counts.deleteLink, 0);
  });
});
