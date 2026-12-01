import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { buildFolderState, type FolderItems } from "../content/mirror-folder";
import { mirrorDatabase, readDatabaseState, type MirrorClient } from "../content/mirror-db";
import { MirrorError } from "../content/mirror-plan";
import type { ParsedTaxonomyItem } from "../content/taxonomy";
import type { ParsedIssue, ParsedPost, ParsedProject } from "../content/types";

type Row = Record<string, unknown>;
interface Call {
  model: string;
  method: string;
  args: { where?: Row; data?: Row; select?: Row; create?: Row; update?: Row };
}

const MODELS = [
  "category", "tag", "post", "newsletterIssue", "project",
  "postTag", "newsletterIssueTag", "projectPost", "author", "contentSync",
] as const;
const READS = new Set(["findMany", "findFirst"]);

/** Records every call; reads answer from `rows` and findFirst invents the id `<model>-<slug|number>`. */
function fakeDb(options: { rows?: Record<string, Row[]>; noAuthor?: boolean } = {}) {
  const calls: Call[] = [];
  const client = {} as Record<string, unknown>;
  for (const model of MODELS) {
    const record = (method: string, result: (args: Call["args"]) => unknown) => async (args: Call["args"]) => {
      calls.push({ model, method, args });
      return result(args);
    };
    client[model] = {
      findMany: record("findMany", () => options.rows?.[model] ?? []),
      findFirst: record("findFirst", (args) => {
        if (model === "author") return options.noAuthor ? null : { id: "author-id" };
        const key = args.where?.slug ?? args.where?.number;
        return { id: `${model}-${String(key)}` };
      }),
      create: record("create", () => ({})),
      update: record("update", () => ({})),
      upsert: record("upsert", () => ({})),
      delete: record("delete", () => ({})),
      deleteMany: record("deleteMany", () => ({})),
    };
  }
  const db = { $transaction: (fn: (tx: MirrorClient) => Promise<unknown>) => fn(client as unknown as MirrorClient) };
  return { db: db as unknown as PrismaClient, client: client as unknown as MirrorClient, calls };
}

const writes = (calls: Call[]): Call[] => calls.filter((call) => !READS.has(call.method));
const names = (calls: Call[]): string[] => writes(calls).map((call) => `${call.model}.${call.method}`);

const common = { formatVersion: 1, sourceHash: "h", fieldHashes: { titleEn: "x" } };

function taxonomy(kind: "category" | "tag", slug: string, nameEn = slug.toUpperCase()): ParsedTaxonomyItem {
  return { kind, slug, ...common, fields: { nameEn } };
}
function post(slug: string, categorySlug: string, tagSlugs: string[], titleEn = slug.toUpperCase()): ParsedPost {
  return { slug, ...common, fields: { titleEn }, relations: { authorSlug: "au", categorySlug, tagSlugs }, locales: ["en"] };
}
function issue(number: number, categorySlug: string, tagSlugs: string[]): ParsedIssue {
  return { ...post(String(number), categorySlug, tagSlugs, "I"), number };
}
function project(slug: string, postSlugs: string[]): ParsedProject {
  return { slug, ...common, fields: { name: "P" }, relations: { postSlugs }, locales: ["en"] };
}
const folder = (parts: Partial<FolderItems>): FolderItems => ({ posts: [], issues: [], projects: [], taxonomy: [], ...parts });

describe("readDatabaseState", () => {
  it("selects only the folder's columns and maps rows and links to the snapshot", async () => {
    const items = folder({
      taxonomy: [taxonomy("category", "c")],
      posts: [post("a", "c", [])],
      issues: [issue(3, "c", [])],
    });
    const { client, calls } = fakeDb({
      rows: {
        category: [{ slug: "c", nameEn: "C" }],
        post: [{ slug: "a", titleEn: "A", views: 9, author: { slug: "au" }, category: { slug: "c" } }],
        newsletterIssue: [{ number: 3, titleEn: "I", author: { slug: "au" }, category: { slug: "c" } }],
        postTag: [{ post: { slug: "a" }, tag: { slug: "t" } }],
        newsletterIssueTag: [{ issue: { number: 3 }, tag: { slug: "t" } }],
        projectPost: [{ project: { slug: "p" }, post: { slug: "a" } }],
      },
    });
    const state = await readDatabaseState(client, buildFolderState(items));

    const postRead = calls.find((call) => call.model === "post" && call.method === "findMany");
    assert.deepEqual(postRead?.args.select, {
      titleEn: true,
      slug: true,
      author: { select: { slug: true } },
      category: { select: { slug: true } },
    });
    const issueRead = calls.find((call) => call.model === "newsletterIssue" && call.method === "findMany");
    assert.deepEqual(issueRead?.args.select, {
      titleEn: true,
      number: true,
      author: { select: { slug: true } },
      category: { select: { slug: true } },
    });

    assert.deepEqual(state.items.post, [
      { slug: "a", fields: { titleEn: "A", authorSlug: "au", categorySlug: "c" } },
    ]);
    assert.deepEqual(state.items.newsletter, [
      { slug: "3", fields: { titleEn: "I", authorSlug: "au", categorySlug: "c" } },
    ]);
    assert.deepEqual(state.items.category, [{ slug: "c", fields: { nameEn: "C" } }]);
    assert.deepEqual(state.links.postTag, [{ parent: "a", child: "t" }]);
    assert.deepEqual(state.links.issueTag, [{ parent: "3", child: "t" }]);
    assert.deepEqual(state.links.projectPost, [{ parent: "p", child: "a" }]);
  });
});

describe("mirrorDatabase", () => {
  const everything = folder({
    taxonomy: [taxonomy("category", "c"), taxonomy("tag", "t")],
    posts: [post("a", "c", ["t"])],
    issues: [issue(1, "c", ["t"])],
    projects: [project("p", ["a"])],
  });

  it("creates every kind in order, then the links, and records ContentSync for each item", async () => {
    const { db, calls } = fakeDb();
    const plan = await mirrorDatabase(db, everything, { dryRun: false });
    assert.equal(plan.counts.create, 5);
    assert.deepEqual(names(calls), [
      "category.create", "contentSync.upsert",
      "tag.create", "contentSync.upsert",
      "post.create", "contentSync.upsert",
      "newsletterIssue.create", "contentSync.upsert",
      "project.create", "contentSync.upsert",
      "postTag.create", "newsletterIssueTag.create", "projectPost.create",
    ]);
    const data = (model: string): Row | undefined => writes(calls).find((call) => call.model === model && call.method === "create")?.args.data;
    assert.deepEqual(data("category"), { nameEn: "C", slug: "c" });
    assert.deepEqual(data("post"), { titleEn: "A", slug: "a", authorId: "author-id", categoryId: "category-c" });
    assert.deepEqual(data("newsletterIssue"), { titleEn: "I", number: 1, authorId: "author-id", categoryId: "category-c" });
    assert.deepEqual(data("postTag"), { postId: "post-a", tagId: "tag-t" });
    assert.deepEqual(data("newsletterIssueTag"), { issueId: "newsletterIssue-1", tagId: "tag-t" });
    assert.deepEqual(data("projectPost"), { projectId: "project-p", postId: "post-a" });
    const sync = writes(calls).find((call) => call.model === "contentSync");
    assert.deepEqual(sync?.args.where, { kind_slug: { kind: "category", slug: "c" } });
    assert.deepEqual(sync?.args.create, { kind: "category", slug: "c", sourceHash: "h", formatVersion: 1, fieldHashes: { titleEn: "x" } });
  });

  it("writes only the changed fields, maps a new category to its id and deletes the old one last", async () => {
    const items = folder({ taxonomy: [taxonomy("category", "c2")], posts: [post("a", "c2", [], "new")] });
    const { db, calls } = fakeDb({
      rows: {
        category: [{ slug: "c1", nameEn: "C1" }, { slug: "c2", nameEn: "C2" }],
        post: [{ slug: "a", titleEn: "old", author: { slug: "au" }, category: { slug: "c1" } }],
      },
    });
    await mirrorDatabase(db, items, { dryRun: false });
    assert.deepEqual(names(calls), ["post.update", "contentSync.upsert", "category.delete", "contentSync.deleteMany"]);
    const [update, , remove, unsync] = writes(calls);
    assert.deepEqual(update.args, { where: { slug: "a" }, data: { categoryId: "category-c2", titleEn: "new" } });
    assert.deepEqual(remove.args, { where: { slug: "c1" } });
    assert.deepEqual(unsync.args, { where: { kind: "category", slug: "c1" } });
  });

  it("deletes what the folder lacks together with its ContentSync row", async () => {
    const items = folder({ taxonomy: [taxonomy("category", "c")], posts: [post("a", "c", [])] });
    const row = (slug: string): Row => ({ slug, titleEn: slug.toUpperCase(), author: { slug: "au" }, category: { slug: "c" } });
    const { db, calls } = fakeDb({ rows: { category: [{ slug: "c", nameEn: "C" }], post: [row("a"), row("b")] } });
    await mirrorDatabase(db, items, { dryRun: false });
    assert.deepEqual(names(calls), ["post.delete", "contentSync.deleteMany"]);
    assert.deepEqual(writes(calls)[0].args, { where: { slug: "b" } });
    assert.deepEqual(writes(calls)[1].args, { where: { kind: "post", slug: "b" } });
  });

  it("writes nothing on a dry run and returns the plan", async () => {
    const { db, calls } = fakeDb();
    const plan = await mirrorDatabase(db, everything, { dryRun: true });
    assert.equal(plan.changed, true);
    assert.deepEqual(writes(calls), []);
  });

  it("checks the lock after the writes, and not when there is nothing to do", async () => {
    const order: string[] = [];
    const lock = { assertHeld: async () => void order.push("lock") };
    const { db, calls } = fakeDb();
    await mirrorDatabase(db, everything, { dryRun: false, lock });
    assert.equal(order.length, 1);
    assert.equal(calls[calls.length - 1].method, "create"); // the lock check came after the last write

    const idle = fakeDb({ rows: { category: [{ slug: "c", nameEn: "C" }] } });
    await mirrorDatabase(idle.db, folder({ taxonomy: [taxonomy("category", "c")] }), { dryRun: false, lock });
    assert.equal(order.length, 1);
  });

  it("fails when the lock is lost, so the transaction can roll back", async () => {
    const lock = { assertHeld: async () => { throw new Error("lock lost"); } };
    const { db } = fakeDb();
    await assert.rejects(mirrorDatabase(db, everything, { dryRun: false, lock }), /lock lost/);
  });

  it("names the missing author and asks for the seed", async () => {
    const { db } = fakeDb({ noAuthor: true });
    await assert.rejects(mirrorDatabase(db, everything, { dryRun: false }), (error: unknown) => {
      assert.ok(error instanceof MirrorError);
      assert.match(error.message, /author "au" is not in the database.*seed/);
      return true;
    });
  });

  it("refuses an empty folder before writing", async () => {
    const { db, calls } = fakeDb({ rows: { post: [{ slug: "a", titleEn: "A", author: { slug: "au" }, category: { slug: "c" } }] } });
    await assert.rejects(mirrorDatabase(db, folder({}), { dryRun: false }), /no items/);
    assert.deepEqual(writes(calls), []);
  });
});
