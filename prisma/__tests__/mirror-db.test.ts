// prisma/__tests__/mirror-db.test.ts
//
// Integration tests of the local content mirror against real PostgreSQL. They run in a
// throwaway schema created by helpers/test-db.ts and are SKIPPED (never passed) unless
// TEST_DATABASE_URL is set.

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { mirrorDatabase } from "../content/mirror-db";
import type { FolderItems } from "../content/mirror-folder";
import { MirrorError } from "../content/mirror-plan";
import type { ParsedTaxonomyItem } from "../content/taxonomy";
import type { ParsedIssue, ParsedPost, ParsedProject } from "../content/types";
import { createTestDb, skipReason, type TestDb } from "./helpers/test-db";

const common = { formatVersion: 1, sourceHash: "h", fieldHashes: {} };
const PUBLISHED = new Date("2025-01-15T00:00:00.000Z");

function category(slug: string): ParsedTaxonomyItem {
  return { kind: "category", slug, ...common, fields: { nameEn: slug, nameFa: slug } };
}
function tag(slug: string): ParsedTaxonomyItem {
  return { kind: "tag", slug, ...common, fields: { nameEn: slug, nameFa: slug } };
}
function post(slug: string, categorySlug: string, tagSlugs: string[], titleEn = `Title ${slug}`, authorSlug = "au"): ParsedPost {
  return {
    slug,
    ...common,
    fields: { titleEn, titleFa: "عنوان", contentEn: "<p>e</p>", contentFa: "<p>f</p>", status: "published", publishedAt: PUBLISHED },
    relations: { authorSlug, categorySlug, tagSlugs },
    locales: ["en", "fa"],
  };
}
function issue(number: number, categorySlug: string, tagSlugs: string[], titleEn = `Issue ${number}`): ParsedIssue {
  return {
    slug: String(number),
    number,
    ...common,
    fields: {
      linkedinUrl: "https://example.com/issue",
      titleEn,
      titleFa: "عنوان",
      contentEn: "<p>e</p>",
      contentFa: "<p>f</p>",
      status: "published",
      publishedAt: PUBLISHED,
    },
    relations: { authorSlug: "au", categorySlug, tagSlugs },
    locales: ["en", "fa"],
  };
}
function project(slug: string, postSlugs: string[]): ParsedProject {
  return {
    slug,
    ...common,
    fields: { name: slug, descriptionEn: "d", kind: "tool", stage: "live", status: "published", publishedAt: PUBLISHED },
    relations: { postSlugs },
    locales: ["en"],
  };
}
const folder = (parts: Partial<FolderItems>): FolderItems => ({ posts: [], issues: [], projects: [], taxonomy: [], ...parts });

describe("content mirror (PostgreSQL)", { skip: skipReason }, () => {
  let db: TestDb;

  const everything = () =>
    folder({
      taxonomy: [category("c"), tag("t1"), tag("t2")],
      posts: [post("a", "c", ["t1", "t2"]), post("b", "c", ["t1"])],
      issues: [issue(1, "c", ["t1"])],
      projects: [project("p", ["a"])],
    });

  before(async () => {
    db = await createTestDb();
    await db.prisma.author.create({
      data: { slug: "au", firstNameEn: "A", lastNameEn: "U", firstNameFa: "ا", lastNameFa: "و" },
    });
  });

  afterEach(async () => {
    await db.prisma.projectPost.deleteMany();
    await db.prisma.newsletterIssueTag.deleteMany();
    await db.prisma.postTag.deleteMany();
    await db.prisma.project.deleteMany();
    await db.prisma.newsletterIssue.deleteMany();
    await db.prisma.post.deleteMany();
    await db.prisma.tag.deleteMany();
    await db.prisma.category.deleteMany();
    await db.prisma.contentSync.deleteMany();
  });

  after(async () => {
    await db.drop();
  });

  const run = (items: FolderItems, extra: Partial<Parameters<typeof mirrorDatabase>[2]> = {}) =>
    mirrorDatabase(db.prisma, items, { dryRun: false, ...extra });

  it("creates every kind with its links and ContentSync, then changes nothing on a second run", async () => {
    const first = await run(everything());
    assert.equal(first.counts.create, 7);
    assert.equal(first.counts.createLink, 5);
    assert.equal(await db.prisma.post.count(), 2);
    assert.equal(await db.prisma.newsletterIssue.count(), 1);
    assert.equal(await db.prisma.project.count(), 1);
    assert.equal(await db.prisma.postTag.count(), 3);
    assert.equal(await db.prisma.newsletterIssueTag.count(), 1);
    assert.equal(await db.prisma.projectPost.count(), 1);
    assert.equal(await db.prisma.contentSync.count(), 7);

    const before = await db.prisma.post.findUniqueOrThrow({ where: { slug: "a" } });
    const second = await run(everything());
    assert.equal(second.changed, false);
    const after = await db.prisma.post.findUniqueOrThrow({ where: { slug: "a" } });
    assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime());
  });

  it("updates only the changed field and keeps views", async () => {
    await run(everything());
    await db.prisma.post.update({ where: { slug: "a" }, data: { views: 7 } });
    const edited = everything();
    edited.posts[0] = post("a", "c", ["t1", "t2"], "New title");
    const plan = await run(edited);
    assert.deepEqual(plan.steps, [{ type: "update", kind: "post", slug: "a", changedFields: ["titleEn"] }]);
    const row = await db.prisma.post.findUniqueOrThrow({ where: { slug: "a" } });
    assert.equal(row.titleEn, "New title");
    assert.equal(row.views, 7);
  });

  it("edits a newsletter issue by its number", async () => {
    await run(everything());
    const edited = everything();
    edited.issues[0] = issue(1, "c", ["t1"], "Edited issue");
    await run(edited);
    assert.equal((await db.prisma.newsletterIssue.findUniqueOrThrow({ where: { number: 1 } })).titleEn, "Edited issue");
  });

  it("deletes what the folder lacks, rows without ContentSync included", async () => {
    await run(everything());
    const author = await db.prisma.author.findUniqueOrThrow({ where: { slug: "au" } });
    const cat = await db.prisma.category.findUniqueOrThrow({ where: { slug: "c" } });
    await db.prisma.post.create({
      data: { slug: "x", titleEn: "X", titleFa: "X", contentEn: "x", contentFa: "x", authorId: author.id, categoryId: cat.id },
    });

    const smaller = folder({ taxonomy: [category("c"), tag("t1")], posts: [post("a", "c", ["t1"])] });
    await run(smaller);

    assert.deepEqual((await db.prisma.post.findMany({ select: { slug: true } })).map((row) => row.slug), ["a"]);
    assert.deepEqual((await db.prisma.tag.findMany({ select: { slug: true } })).map((row) => row.slug), ["t1"]);
    assert.equal(await db.prisma.newsletterIssue.count(), 0);
    assert.equal(await db.prisma.project.count(), 0);
    assert.equal(await db.prisma.postTag.count(), 1);
    assert.deepEqual(
      (await db.prisma.contentSync.findMany({ where: { kind: "post" }, select: { slug: true } })).map((row) => row.slug),
      ["a"],
    );
  });

  it("moves a post to another category and deletes the old one despite the Restrict link", async () => {
    await run(folder({ taxonomy: [category("c1")], posts: [post("a", "c1", [])] }));
    await run(folder({ taxonomy: [category("c2")], posts: [post("a", "c2", [])] }));
    assert.deepEqual((await db.prisma.category.findMany({ select: { slug: true } })).map((row) => row.slug), ["c2"]);
    const row = await db.prisma.post.findUniqueOrThrow({ where: { slug: "a" }, include: { category: true } });
    assert.equal(row.category.slug, "c2");
  });

  it("swaps a tag of a post", async () => {
    await run(everything());
    const edited = everything();
    edited.posts[1] = post("b", "c", ["t2"]);
    await run(edited);
    const links = await db.prisma.postTag.findMany({ where: { post: { slug: "b" } }, include: { tag: true } });
    assert.deepEqual(links.map((link) => link.tag.slug), ["t2"]);
  });

  it("writes nothing on a dry run", async () => {
    const plan = await run(everything(), { dryRun: true });
    assert.equal(plan.changed, true);
    assert.equal(await db.prisma.category.count(), 0);
    assert.equal(await db.prisma.contentSync.count(), 0);
  });

  it("rolls everything back when a step fails (missing author)", async () => {
    const items = folder({ taxonomy: [category("c")], posts: [post("a", "c", [], "T", "ghost")] });
    await assert.rejects(run(items), (error: unknown) => {
      assert.ok(error instanceof MirrorError);
      assert.match(error.message, /author "ghost"/);
      return true;
    });
    assert.equal(await db.prisma.category.count(), 0);
    assert.equal(await db.prisma.contentSync.count(), 0);
  });

  it("rolls everything back when the lock is lost right before the commit", async () => {
    const lock = {
      assertHeld: async () => {
        throw new Error("lock lost");
      },
    };
    await assert.rejects(run(everything(), { lock }), /lock lost/);
    assert.equal(await db.prisma.category.count(), 0);
    assert.equal(await db.prisma.post.count(), 0);
  });
});
