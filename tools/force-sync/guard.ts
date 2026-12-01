// tools/force-sync/guard.ts
//
// Pure safety checks for the force local -> production sync. No database access.
// Error messages never contain a database URL, user name or password.

export class ForceSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForceSyncError";
  }
}

export const SOURCE_ENV_VAR = "DATABASE_URL";
export const TARGET_ENV_VAR = "FORCE_SYNC_TARGET_URL";

export interface Endpoint {
  host: string;
  port: number;
  database: string;
  pooled: boolean;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host.toLowerCase());
}

/** Parses a PostgreSQL URL. The value is never echoed in an error. */
export function parseEndpoint(url: string | undefined, label: string): Endpoint {
  if (!url || url.trim() === "") {
    throw new ForceSyncError(`${label} is not set.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new ForceSyncError(`${label} is not a valid URL.`);
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new ForceSyncError(`${label} must start with postgresql:// or postgres://.`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) {
    throw new ForceSyncError(`${label} has no host.`);
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!database) {
    throw new ForceSyncError(`${label} has no database name.`);
  }
  const port = parsed.port ? Number(parsed.port) : 5432;
  const pooled =
    host.includes("pooler") ||
    port === 6543 ||
    parsed.searchParams.get("pgbouncer") === "true";
  return { host, port, database, pooled };
}

export function sameEndpoint(a: Endpoint, b: Endpoint): boolean {
  return a.host === b.host && a.port === b.port && a.database === b.database;
}

/** Source must be local, target must be a different, non-local, non-pooled database. */
export function assertEndpoints(source: Endpoint, target: Endpoint): void {
  if (sameEndpoint(source, target)) {
    throw new ForceSyncError("Source and target are the same database.");
  }
  if (!isLocalHost(source.host)) {
    throw new ForceSyncError(
      `Source (${SOURCE_ENV_VAR}) must be a local database (localhost, 127.0.0.1 or ::1).`,
    );
  }
  if (isLocalHost(target.host)) {
    throw new ForceSyncError(
      `Target (${TARGET_ENV_VAR}) must not be a local database.`,
    );
  }
  if (target.pooled) {
    throw new ForceSyncError(
      `Target (${TARGET_ENV_VAR}) must be a direct, non-pooled connection (advisory lock and a long transaction need it).`,
    );
  }
}

export function confirmationPhrase(target: Endpoint): string {
  return `OVERWRITE ${target.host}`;
}

/** Exact, case-sensitive match. Only a real run needs it; a dry run does not. */
export function assertConfirmed(target: Endpoint, given: string | undefined): void {
  const expected = confirmationPhrase(target);
  if (given !== expected) {
    throw new ForceSyncError(`Confirmation missing or wrong. Pass --confirm="${expected}".`);
  }
}

export interface ResolvedEndpoints {
  source: Endpoint;
  target: Endpoint;
}

/** Reads both URLs from the environment object and validates the pair. */
export function resolveEndpoints(
  env: Record<string, string | undefined>,
): ResolvedEndpoints {
  const source = parseEndpoint(env[SOURCE_ENV_VAR], SOURCE_ENV_VAR);
  const target = parseEndpoint(env[TARGET_ENV_VAR], TARGET_ENV_VAR);
  assertEndpoints(source, target);
  return { source, target };
}
