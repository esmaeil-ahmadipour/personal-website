// prisma/content/mirror-plan.ts
//
// Pure planner for the local "mirror" command: it compares the content folder with a
// snapshot of the database and returns the ordered steps that make the database match the
// folder exactly. No database access and no file access here; the caller reads both sides
// and, in a later step, executes the steps.
//
// Scope is the five content kinds and their links. Authors, seed history, ContentSync and
// the form tables are not part of the snapshot, so the plan can never touch them.

export class MirrorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MirrorError";
  }
}

export const MIRROR_KINDS = ["category", "tag", "post", "newsletter", "project"] as const;
export type MirrorKind = (typeof MIRROR_KINDS)[number];

/** parent -> child pairs: a post's tag, a newsletter issue's tag, a post of a project. */
export const LINK_KINDS = ["postTag", "issueTag", "projectPost"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

const LINK_ENDS: Record<LinkKind, { parent: MirrorKind; child: MirrorKind }> = {
  postTag: { parent: "post", child: "tag" },
  issueTag: { parent: "newsletter", child: "tag" },
  projectPost: { parent: "project", child: "post" },
};

/** Removed before anything is created or updated: nothing else depends on these. */
export const DELETE_FIRST: readonly MirrorKind[] = ["project", "newsletter", "post"];
/**
 * Removed after the creates and updates: a post or issue that moves to another category must
 * move first, because a category cannot be deleted while an item still points at it.
 */
export const DELETE_LAST: readonly MirrorKind[] = ["tag", "category"];
/** Parents first. */
export const CREATE_ORDER: readonly MirrorKind[] = ["category", "tag", "post", "newsletter", "project"];

export interface MirrorItem {
  slug: string;
  /** The columns the folder controls. Compared field by field; other columns are never read. */
  fields: Record<string, unknown>;
}

export interface MirrorLink {
  parent: string;
  child: string;
}

export interface MirrorState {
  items: Record<MirrorKind, MirrorItem[]>;
  links: Record<LinkKind, MirrorLink[]>;
}

export type MirrorStep =
  | { type: "delete-link"; link: LinkKind; parent: string; child: string }
  | { type: "delete"; kind: MirrorKind; slug: string }
  | { type: "create"; kind: MirrorKind; slug: string }
  | { type: "update"; kind: MirrorKind; slug: string; changedFields: string[] }
  | { type: "create-link"; link: LinkKind; parent: string; child: string };

export interface MirrorPlan {
  steps: MirrorStep[];
  counts: { create: number; update: number; delete: number; createLink: number; deleteLink: number };
  changed: boolean;
}

export function emptyState(): MirrorState {
  return {
    items: { category: [], tag: [], post: [], newsletter: [], project: [] },
    links: { postTag: [], issueTag: [], projectPost: [] },
  };
}

const compare = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });

/** Key-order independent, Date-aware text form used only to compare two values. */
function stable(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function indexItems(items: readonly MirrorItem[], kind: MirrorKind, side: string): Map<string, MirrorItem> {
  const map = new Map<string, MirrorItem>();
  for (const item of items) {
    if (map.has(item.slug)) {
      throw new MirrorError(`${side} lists the ${kind} "${item.slug}" more than once.`);
    }
    map.set(item.slug, item);
  }
  return map;
}

function linkKey(link: MirrorLink): string {
  return `${link.parent}\u0000${link.child}`;
}

function indexLinks(links: readonly MirrorLink[], kind: LinkKind, side: string): Map<string, MirrorLink> {
  const map = new Map<string, MirrorLink>();
  for (const link of links) {
    const key = linkKey(link);
    if (map.has(key)) {
      throw new MirrorError(`${side} lists the ${kind} link "${link.parent}" -> "${link.child}" more than once.`);
    }
    map.set(key, link);
  }
  return map;
}

function changedFields(file: MirrorItem, database: MirrorItem): string[] {
  // A field the folder leaves undefined is not controlled by the folder, so it is skipped.
  return Object.keys(file.fields)
    .sort()
    .filter((field) => file.fields[field] !== undefined)
    .filter((field) => stable(file.fields[field]) !== stable(database.fields[field]));
}

/**
 * Steps that turn `database` into `folder`:
 *  1. delete links that are gone while both ends survive (links of a deleted end go with it,
 *     the database cascades them),
 *  2. delete projects, issues and posts missing from the folder,
 *  3. create or update every item of the folder, parents first, files win on every field,
 *  4. delete tags and categories missing from the folder (items that used them have moved on),
 *  5. create the new links.
 *
 * An empty folder is refused outright: it would turn a typo or a wrong working directory
 * into "delete everything".
 */
export function planMirror(folder: MirrorState, database: MirrorState): MirrorPlan {
  const folderItems = {} as Record<MirrorKind, Map<string, MirrorItem>>;
  const databaseItems = {} as Record<MirrorKind, Map<string, MirrorItem>>;
  let total = 0;
  for (const kind of MIRROR_KINDS) {
    folderItems[kind] = indexItems(folder.items[kind], kind, "The content folder");
    databaseItems[kind] = indexItems(database.items[kind], kind, "The database");
    total += folderItems[kind].size;
  }
  if (total === 0) {
    throw new MirrorError("The content folder has no items; refusing to mirror it, that would delete everything.");
  }

  const folderLinks = {} as Record<LinkKind, Map<string, MirrorLink>>;
  const databaseLinks = {} as Record<LinkKind, Map<string, MirrorLink>>;
  for (const link of LINK_KINDS) {
    const ends = LINK_ENDS[link];
    folderLinks[link] = indexLinks(folder.links[link], link, "The content folder");
    databaseLinks[link] = indexLinks(database.links[link], link, "The database");
    for (const item of folderLinks[link].values()) {
      if (!folderItems[ends.parent].has(item.parent)) {
        throw new MirrorError(`A ${link} link starts at the ${ends.parent} "${item.parent}", which is not in the content folder.`);
      }
      if (!folderItems[ends.child].has(item.child)) {
        throw new MirrorError(`A ${link} link points at the ${ends.child} "${item.child}", which is not in the content folder.`);
      }
    }
  }

  const steps: MirrorStep[] = [];

  for (const link of LINK_KINDS) {
    const ends = LINK_ENDS[link];
    const gone = [...databaseLinks[link].values()]
      .filter(
        (item) =>
          !folderLinks[link].has(linkKey(item)) &&
          folderItems[ends.parent].has(item.parent) &&
          folderItems[ends.child].has(item.child),
      )
      .sort((a, b) => compare(a.parent, b.parent) || compare(a.child, b.child));
    for (const item of gone) steps.push({ type: "delete-link", link, parent: item.parent, child: item.child });
  }

  const pushDeletes = (kinds: readonly MirrorKind[]): void => {
    for (const kind of kinds) {
      const gone = [...databaseItems[kind].keys()].filter((slug) => !folderItems[kind].has(slug)).sort(compare);
      for (const slug of gone) steps.push({ type: "delete", kind, slug });
    }
  };

  pushDeletes(DELETE_FIRST);

  for (const kind of CREATE_ORDER) {
    for (const slug of [...folderItems[kind].keys()].sort(compare)) {
      const existing = databaseItems[kind].get(slug);
      if (!existing) {
        steps.push({ type: "create", kind, slug });
        continue;
      }
      const fields = changedFields(folderItems[kind].get(slug) as MirrorItem, existing);
      if (fields.length > 0) steps.push({ type: "update", kind, slug, changedFields: fields });
    }
  }

  pushDeletes(DELETE_LAST);

  for (const link of LINK_KINDS) {
    const added = [...folderLinks[link].values()]
      .filter((item) => !databaseLinks[link].has(linkKey(item)))
      .sort((a, b) => compare(a.parent, b.parent) || compare(a.child, b.child));
    for (const item of added) steps.push({ type: "create-link", link, parent: item.parent, child: item.child });
  }

  const count = (type: MirrorStep["type"]): number => steps.filter((step) => step.type === type).length;
  const counts = {
    create: count("create"),
    update: count("update"),
    delete: count("delete"),
    createLink: count("create-link"),
    deleteLink: count("delete-link"),
  };
  return { steps, counts, changed: steps.length > 0 };
}

/** One readable line per step, then a summary line. Used by the dry run. */
export function describeMirrorPlan(plan: MirrorPlan): string[] {
  if (!plan.changed) return ["Nothing to do: the database already matches the content folder."];
  const lines = plan.steps.map((step): string => {
    switch (step.type) {
      case "delete":
        return `delete ${step.kind} ${step.slug}`;
      case "create":
        return `create ${step.kind} ${step.slug}`;
      case "update":
        return `update ${step.kind} ${step.slug} (${step.changedFields.join(", ")})`;
      case "create-link":
        return `link ${step.link}: ${step.parent} -> ${step.child}`;
      case "delete-link":
        return `unlink ${step.link}: ${step.parent} -> ${step.child}`;
    }
  });
  const { create, update, delete: removed, createLink, deleteLink } = plan.counts;
  lines.push(`${create} to create, ${update} to update, ${removed} to delete, ${createLink} links to add, ${deleteLink} links to remove.`);
  return lines;
}
