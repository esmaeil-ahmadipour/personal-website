// tools/force-sync/args.ts
//
// Argument parsing for the force local -> production sync. Unknown or repeated flags are
// rejected, so a typo can never be silently ignored.

import { ForceSyncError } from "./guard";

export interface ForceSyncArgs {
  dryRun: boolean;
  confirm?: string;
  backupDir: string;
}

export const DEFAULT_BACKUP_DIR = "backups";

export function parseArgs(argv: readonly string[]): ForceSyncArgs {
  let dryRun = false;
  let confirm: string | undefined;
  let backupDir: string | undefined;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      if (dryRun) throw new ForceSyncError("--dry-run was given more than once.");
      dryRun = true;
    } else if (arg.startsWith("--confirm=")) {
      if (confirm !== undefined) throw new ForceSyncError("--confirm was given more than once.");
      confirm = arg.slice("--confirm=".length);
      if (confirm === "") throw new ForceSyncError("--confirm needs a value.");
    } else if (arg.startsWith("--backup-dir=")) {
      if (backupDir !== undefined) throw new ForceSyncError("--backup-dir was given more than once.");
      backupDir = arg.slice("--backup-dir=".length);
      if (backupDir === "") throw new ForceSyncError("--backup-dir needs a value.");
    } else {
      throw new ForceSyncError(`Unknown argument: ${arg}`);
    }
  }

  if (dryRun && confirm !== undefined) {
    throw new ForceSyncError("--dry-run and --confirm cannot be combined.");
  }

  return { dryRun, ...(confirm !== undefined ? { confirm } : {}), backupDir: backupDir ?? DEFAULT_BACKUP_DIR };
}
