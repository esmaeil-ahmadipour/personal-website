// prisma/content/mirror-folder.ts
//
// Reads the content folder into the snapshot shape the mirror planner compares with the
// database. Reading goes through the existing validators, so a broken folder stops here with
// the same messages as `pnpm content:validate`. Every item in the folder counts, whether or
// not it is listed in manifest.json: the local mirror is the development counterpart of
// `content:import --all`, and approval pins only matter for a production release.
//
// Field names added here and shared with the database reader (next step):
//   `authorSlug` and `categorySlug` on posts and newsletter issues.
// Tags of a post or issue and the posts of a project become links, not fields.

import { MirrorError, emptyState, type MirrorState } from "./mirror-plan";
import { validateNewsletter } from "./newsletter";
import { validateProject } from "./project";
import { validateTaxonomy, type ParsedTaxonomyItem } from "./taxonomy";
import type { FieldValue, ParsedIssue, ParsedPost, ParsedProject } from "./types";
import { validateContent } from "./validate";

export interface FolderItems {
  posts: ParsedPost[];
  issues: ParsedIssue[];
  projects: ParsedProject[];
  taxonomy: ParsedTaxonomyItem[];
}

function withAuthorAndCategory(item: ParsedPost): Record<string, FieldValue> {
  return {
    ...item.fields,
    authorSlug: item.relations.authorSlug,
    categorySlug: item.relations.categorySlug,
  };
}

/** Pure: maps parsed items to a mirror snapshot. */
export function buildFolderState(input: FolderItems): MirrorState {
  const state = emptyState();

  for (const item of input.taxonomy) {
    state.items[item.kind].push({ slug: item.slug, fields: { ...item.fields } });
  }

  for (const post of input.posts) {
    state.items.post.push({ slug: post.slug, fields: withAuthorAndCategory(post) });
    for (const tag of post.relations.tagSlugs) state.links.postTag.push({ parent: post.slug, child: tag });
  }

  for (const issue of input.issues) {
    state.items.newsletter.push({ slug: issue.slug, fields: withAuthorAndCategory(issue) });
    for (const tag of issue.relations.tagSlugs) state.links.issueTag.push({ parent: issue.slug, child: tag });
  }

  for (const project of input.projects) {
    state.items.project.push({ slug: project.slug, fields: { ...project.fields } });
    for (const post of project.relations.postSlugs) {
      state.links.projectPost.push({ parent: project.slug, child: post });
    }
  }

  return state;
}

/** Validates the whole folder and returns its parsed items. Throws MirrorError when invalid. */
export function readFolderItems(root?: string): FolderItems {
  const content = validateContent(root);
  const taxonomy = validateTaxonomy(root);
  const newsletter = validateNewsletter(root);
  const project = validateProject(root);

  const errors = [
    ...(content.ok ? [] : content.errors),
    ...(taxonomy.ok ? [] : taxonomy.errors),
    ...(newsletter.ok ? [] : newsletter.errors),
    ...(project.ok ? [] : project.errors),
  ];
  if (errors.length > 0) {
    throw new MirrorError(
      `${errors.join("\n")}\nContent is invalid; nothing was mirrored. Run \`pnpm content:validate\`.`,
    );
  }

  return {
    posts: content.posts,
    issues: newsletter.issues,
    projects: project.projects,
    taxonomy: taxonomy.items,
  };
}

export function readFolderState(root?: string): MirrorState {
  return buildFolderState(readFolderItems(root));
}
