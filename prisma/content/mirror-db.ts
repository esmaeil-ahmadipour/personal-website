// prisma/content/mirror-db.ts
//
// Reads the content tables of a database into the snapshot shape of the mirror planner and
// applies a plan to them. Everything happens in ONE transaction: the database is read, the
// plan is made from that read and applied before the same transaction commits, so a failure
// anywhere leaves the database untouched and the plan can never be stale.
//
// Only the columns the folder controls are read and written (the keys of the folder items'
// `fields`). Authors, seed history and the form tables are never touched, and `views`, ids
// and timestamps of existing rows are left alone.

import type { PrismaClient } from "@prisma/client";
import { buildFolderState, type FolderItems } from "./mirror-folder";
import {
  MIRROR_KINDS,
  MirrorError,
  emptyState,
  planMirror,
  type LinkKind,
  type MirrorKind,
  type MirrorPlan,
  type MirrorState,
  type MirrorStep,
} from "./mirror-plan";
import type { FieldValue } from "./types";

type Row = Record<string, unknown>;

interface Delegate {
  findMany(args: unknown): Promise<Row[]>;
  findFirst(args: unknown): Promise<Row | null>;
  create(args: unknown): Promise<unknown>;
  update(args: unknown): Promise<unknown>;
  upsert(args: unknown): Promise<unknown>;
  delete(args: unknown): Promise<unknown>;
  deleteMany(args: unknown): Promise<unknown>;
}

/** The Prisma delegates this module uses, so tests and callers need no Prisma types. */
export interface MirrorClient {
  category: Delegate;
  tag: Delegate;
  post: Delegate;
  newsletterIssue: Delegate;
  project: Delegate;
  postTag: Delegate;
  newsletterIssueTag: Delegate;
  projectPost: Delegate;
  author: Delegate;
  contentSync: Delegate;
}

/** Anything that can prove it still owns the release lock (see prisma/lib/lock.ts). */
export interface MirrorLock {
  assertHeld(): Promise<void>;
}

export interface MirrorOptions {
  dryRun: boolean;
  lock?: MirrorLock;
}

const MODEL: Record<MirrorKind, "category" | "tag" | "post" | "newsletterIssue" | "project"> = {
  category: "category",
  tag: "tag",
  post: "post",
  newsletter: "newsletterIssue",
  project: "project",
};

const HAS_AUTHOR: ReadonlySet<MirrorKind> = new Set<MirrorKind>(["post", "newsletter"]);
/** Added by mirror-folder.ts; not columns. They map to authorId and categoryId. */
const SYNTHETIC = new Set(["authorSlug", "categorySlug"]);

interface LinkParts {
  model: "postTag" | "newsletterIssueTag" | "projectPost";
  parent: MirrorKind;
  child: MirrorKind;
  parentKey: string;
  childKey: string;
  compoundKey: string;
}

const LINKS: Record<LinkKind, LinkParts> = {
  postTag: { model: "postTag", parent: "post", child: "tag", parentKey: "postId", childKey: "tagId", compoundKey: "postId_tagId" },
  issueTag: { model: "newsletterIssueTag", parent: "newsletter", child: "tag", parentKey: "issueId", childKey: "tagId", compoundKey: "issueId_tagId" },
  projectPost: { model: "projectPost", parent: "project", child: "post", parentKey: "projectId", childKey: "postId", compoundKey: "projectId_postId" },
};

function whereOf(kind: MirrorKind, slug: string): Row {
  return kind === "newsletter" ? { number: Number(slug) } : { slug };
}

function columnsOf(shape: MirrorState, kind: MirrorKind): string[] {
  const names = new Set<string>();
  for (const item of shape.items[kind]) {
    for (const name of Object.keys(item.fields)) if (!SYNTHETIC.has(name)) names.add(name);
  }
  return [...names].sort();
}

/**
 * The database as a mirror snapshot. `shape` (the folder's snapshot) only decides WHICH
 * columns are read, so the columns are not listed twice and nothing else is selected.
 */
export async function readDatabaseState(db: MirrorClient, shape: MirrorState): Promise<MirrorState> {
  const state = emptyState();

  for (const kind of MIRROR_KINDS) {
    const select: Row = {};
    for (const column of columnsOf(shape, kind)) select[column] = true;
    select[kind === "newsletter" ? "number" : "slug"] = true;
    if (HAS_AUTHOR.has(kind)) {
      select.author = { select: { slug: true } };
      select.category = { select: { slug: true } };
    }

    const rows = await db[MODEL[kind]].findMany({ select });
    state.items[kind] = rows.map((row) => {
      const fields: Record<string, FieldValue> = {};
      for (const column of columnsOf(shape, kind)) fields[column] = row[column] as FieldValue;
      if (HAS_AUTHOR.has(kind)) {
        fields.authorSlug = (row.author as { slug: string }).slug;
        fields.categorySlug = (row.category as { slug: string }).slug;
      }
      const slug = kind === "newsletter" ? String(row.number) : (row.slug as string);
      return { slug, fields };
    });
  }

  const postTags = await db.postTag.findMany({ select: { post: { select: { slug: true } }, tag: { select: { slug: true } } } });
  state.links.postTag = postTags.map((row) => ({
    parent: (row.post as { slug: string }).slug,
    child: (row.tag as { slug: string }).slug,
  }));

  const issueTags = await db.newsletterIssueTag.findMany({
    select: { issue: { select: { number: true } }, tag: { select: { slug: true } } },
  });
  state.links.issueTag = issueTags.map((row) => ({
    parent: String((row.issue as { number: number }).number),
    child: (row.tag as { slug: string }).slug,
  }));

  const projectPosts = await db.projectPost.findMany({
    select: { project: { select: { slug: true } }, post: { select: { slug: true } } },
  });
  state.links.projectPost = projectPosts.map((row) => ({
    parent: (row.project as { slug: string }).slug,
    child: (row.post as { slug: string }).slug,
  }));

  return state;
}

interface Indexed {
  fields: Record<string, FieldValue>;
  sourceHash: string;
  formatVersion: number;
  fieldHashes: Record<string, string>;
  authorSlug?: string;
  categorySlug?: string;
}

function indexItems(items: FolderItems): Record<MirrorKind, Map<string, Indexed>> {
  const index: Record<MirrorKind, Map<string, Indexed>> = {
    category: new Map(),
    tag: new Map(),
    post: new Map(),
    newsletter: new Map(),
    project: new Map(),
  };
  const base = (item: Indexed): Indexed => ({
    fields: item.fields,
    sourceHash: item.sourceHash,
    formatVersion: item.formatVersion,
    fieldHashes: item.fieldHashes,
  });
  for (const item of items.taxonomy) index[item.kind].set(item.slug, base(item));
  for (const post of items.posts) {
    index.post.set(post.slug, { ...base(post), authorSlug: post.relations.authorSlug, categorySlug: post.relations.categorySlug });
  }
  for (const issue of items.issues) {
    index.newsletter.set(issue.slug, { ...base(issue), authorSlug: issue.relations.authorSlug, categorySlug: issue.relations.categorySlug });
  }
  for (const project of items.projects) index.project.set(project.slug, base(project));
  return index;
}

async function idOf(tx: MirrorClient, kind: MirrorKind, slug: string): Promise<string> {
  const row = await tx[MODEL[kind]].findFirst({ where: whereOf(kind, slug), select: { id: true } });
  if (!row) throw new MirrorError(`The ${kind} "${slug}" is not in the database.`);
  return row.id as string;
}

async function authorIdOf(tx: MirrorClient, slug: string): Promise<string> {
  const row = await tx.author.findFirst({ where: { slug }, select: { id: true } });
  if (!row) throw new MirrorError(`The author "${slug}" is not in the database. Run the seed first, then try again.`);
  return row.id as string;
}

async function writeSync(tx: MirrorClient, kind: MirrorKind, slug: string, item: Indexed): Promise<void> {
  const data = { sourceHash: item.sourceHash, formatVersion: item.formatVersion, fieldHashes: item.fieldHashes };
  await tx.contentSync.upsert({
    where: { kind_slug: { kind, slug } },
    create: { kind, slug, ...data },
    update: data,
  });
}

/** Executes the steps of a plan in order. Call it inside the transaction that read the database. */
export async function applyMirrorSteps(tx: MirrorClient, items: FolderItems, steps: readonly MirrorStep[]): Promise<void> {
  const index = indexItems(items);
  const get = (kind: MirrorKind, slug: string): Indexed => {
    const item = index[kind].get(slug);
    if (!item) throw new MirrorError(`The ${kind} "${slug}" is in the plan but not in the content folder.`);
    return item;
  };

  for (const step of steps) {
    switch (step.type) {
      case "delete-link":
      case "create-link": {
        const parts = LINKS[step.link];
        const parentId = await idOf(tx, parts.parent, step.parent);
        const childId = await idOf(tx, parts.child, step.child);
        if (step.type === "create-link") {
          await tx[parts.model].create({ data: { [parts.parentKey]: parentId, [parts.childKey]: childId } });
        } else {
          await tx[parts.model].delete({ where: { [parts.compoundKey]: { [parts.parentKey]: parentId, [parts.childKey]: childId } } });
        }
        break;
      }
      case "delete": {
        await tx[MODEL[step.kind]].delete({ where: whereOf(step.kind, step.slug) });
        await tx.contentSync.deleteMany({ where: { kind: step.kind, slug: step.slug } });
        break;
      }
      case "create": {
        const item = get(step.kind, step.slug);
        const data: Row = { ...item.fields, ...(step.kind === "newsletter" ? { number: Number(step.slug) } : { slug: step.slug }) };
        if (HAS_AUTHOR.has(step.kind)) {
          data.authorId = await authorIdOf(tx, item.authorSlug as string);
          data.categoryId = await idOf(tx, "category", item.categorySlug as string);
        }
        await tx[MODEL[step.kind]].create({ data });
        await writeSync(tx, step.kind, step.slug, item);
        break;
      }
      case "update": {
        const item = get(step.kind, step.slug);
        const data: Row = {};
        for (const name of step.changedFields) {
          if (name === "authorSlug") data.authorId = await authorIdOf(tx, item.authorSlug as string);
          else if (name === "categorySlug") data.categoryId = await idOf(tx, "category", item.categorySlug as string);
          else data[name] = item.fields[name];
        }
        await tx[MODEL[step.kind]].update({ where: whereOf(step.kind, step.slug), data });
        await writeSync(tx, step.kind, step.slug, item);
        break;
      }
    }
  }
}

/**
 * Makes the database match the content folder. With `dryRun` it only returns the plan.
 * Throws MirrorError for an empty folder and when an author is missing; nothing is written then.
 */
export async function mirrorDatabase(db: PrismaClient, items: FolderItems, options: MirrorOptions): Promise<MirrorPlan> {
  const folder = buildFolderState(items);
  return db.$transaction(
    async (prismaTx) => {
      const tx = prismaTx as unknown as MirrorClient;
      const plan = planMirror(folder, await readDatabaseState(tx, folder));
      if (options.dryRun || !plan.changed) return plan;
      await applyMirrorSteps(tx, items, plan.steps);
      await options.lock?.assertHeld(); // still the sole writer right before commit
      return plan;
    },
    { timeout: 60_000, maxWait: 10_000 },
  );
}
