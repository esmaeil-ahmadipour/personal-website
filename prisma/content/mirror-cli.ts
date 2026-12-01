// prisma/content/mirror-cli.ts
//
//   pnpm content:local [--dry-run]
//
// Makes the local database an exact mirror of content/: creates, updates and DELETES until
// the database equals the folder. Local databases only. A real run takes the release lock,
// prints the plan, then applies it in one transaction. --dry-run prints the plan and writes nothing.

import type { PrismaClient } from "@prisma/client";
import { config as loadDotenv } from "dotenv";
import { createReleaseClient } from "../lib/client";
import { resolveDatabaseUrl, stripPrismaParams } from "../lib/connection";
import { acquireReleaseLock, type ReleaseLock } from "../lib/lock";
import { createLogger, errorMessage, type Logger } from "../lib/log";
import { isLocalDatabaseUrl } from "./import";
import { mirrorDatabase, type MirrorOptions } from "./mirror-db";
import { readFolderItems, type FolderItems } from "./mirror-folder";
import { MirrorError, describeMirrorPlan, type MirrorPlan } from "./mirror-plan";

export interface MirrorArgs {
  dryRun: boolean;
}

export function parseMirrorArgs(argv: readonly string[]): MirrorArgs {
  const unknown = argv.filter((arg) => arg !== "--dry-run");
  if (unknown.length > 0) {
    // Never echo a value: it may be a secret pasted by mistake.
    const shown = unknown.map((arg) => (/^--[a-z-]+$/.test(arg) ? arg : "[value hidden]"));
    throw new MirrorError(`Unknown argument(s): ${shown.join(" ")}. Supported: --dry-run`);
  }
  return { dryRun: argv.includes("--dry-run") };
}

/** The mirror deletes data, so it only ever runs against a local, non-production database. */
export function assertMirrorAllowed(env: Record<string, string | undefined>, databaseUrl: string): void {
  if (env.VERCEL_ENV === "production" || env.NODE_ENV === "production") {
    throw new MirrorError("content:local is refused when VERCEL_ENV or NODE_ENV is production.");
  }
  if (!isLocalDatabaseUrl(databaseUrl)) {
    throw new MirrorError("content:local only runs against a local database (localhost, 127.0.0.1 or ::1).");
  }
}

export interface MirrorDeps {
  log: Logger;
  loadEnv(): void;
  readItems(): FolderItems;
  connect(url: string): { db: PrismaClient; close(): Promise<void> };
  acquireLock(url: string): Promise<ReleaseLock>;
  mirror(db: PrismaClient, items: FolderItems, options: MirrorOptions): Promise<MirrorPlan>;
}

export function defaultDeps(): MirrorDeps {
  const log = createLogger("content-mirror");
  return {
    log,
    loadEnv: () => void loadDotenv({ quiet: true }),
    readItems: () => readFolderItems(),
    connect: (url) => {
      const db = createReleaseClient(url);
      return { db, close: () => db.$disconnect() };
    },
    acquireLock: (url) =>
      acquireReleaseLock({ connectionString: stripPrismaParams(url), applicationName: "content-mirror", log }),
    mirror: mirrorDatabase,
  };
}

/** Returns the process exit code. Never throws. */
export async function runMirrorCommand(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  deps: MirrorDeps = defaultDeps(),
): Promise<number> {
  const { log } = deps;
  let lock: ReleaseLock | undefined;
  let connection: ReturnType<MirrorDeps["connect"]> | undefined;
  try {
    const args = parseMirrorArgs(argv);
    deps.loadEnv();
    const url = resolveDatabaseUrl(env);
    assertMirrorAllowed(env, url);
    const items = deps.readItems();
    if (!args.dryRun) lock = await deps.acquireLock(url);
    connection = deps.connect(url);

    // The plan is read first and printed; with the lock held nothing else writes in between.
    const preview = await deps.mirror(connection.db, items, { dryRun: true });
    for (const line of describeMirrorPlan(preview)) log.info(line);
    if (args.dryRun) {
      log.info("Dry run: nothing was written.");
      return 0;
    }
    if (!preview.changed) return 0;
    await deps.mirror(connection.db, items, { dryRun: false, lock });
    log.info("Done. The database now matches the content folder.");
    return 0;
  } catch (error) {
    log.error(error instanceof MirrorError ? error.message : errorMessage(error));
    return 1;
  } finally {
    await lock?.release().catch(() => undefined);
    await connection?.close().catch(() => undefined);
  }
}

// Run only when started as a script (`pnpm content:local`), not when a test imports this file.
if (/mirror-cli\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
  runMirrorCommand(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}
