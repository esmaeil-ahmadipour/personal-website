// tools/force-sync/tables.ts
//
// Table lists for the force local -> production sync. Names are the Prisma model names.
// This module is independent of the release and content-import tooling.

/**
 * Tables that are wiped and replaced from the local database, in INSERT order:
 * every table appears after all tables it references through a foreign key.
 */
export const REPLACED_TABLES = [
  "SeedHistory",
  "ContentSync",
  "Author",
  "Category",
  "Tag",
  "Post",
  "Project",
  "NewsletterIssue",
  "PostTag",
  "ProjectPost",
  "NewsletterIssueTag",
] as const;

/** Form and feedback tables. Production rows are never read for deletion or touched. */
export const PRESERVED_TABLES = ["Contact", "RequestAccess"] as const;

/** Never copied: it describes the migration state of each database separately. */
export const EXCLUDED_TABLES = ["_prisma_migrations"] as const;

export type ReplacedTable = (typeof REPLACED_TABLES)[number];
export type PreservedTable = (typeof PRESERVED_TABLES)[number];

/** DELETE order: children first, the exact reverse of the insert order. No CASCADE is used. */
export function deleteOrder(): ReplacedTable[] {
  return [...REPLACED_TABLES].reverse();
}

export function insertOrder(): ReplacedTable[] {
  return [...REPLACED_TABLES];
}
