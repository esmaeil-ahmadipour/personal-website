import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { assertMirrorAllowed, parseMirrorArgs, runMirrorCommand, type MirrorDeps } from "../content/mirror-cli";
import type { FolderItems } from "../content/mirror-folder";
import { MirrorError, type MirrorPlan } from "../content/mirror-plan";

const LOCAL = "postgresql://u:p@localhost:5435/tarvix_dev";
const REMOTE = "postgresql://u:p@db.example.com:5432/app";
const ITEMS: FolderItems = { posts: [], issues: [], projects: [], taxonomy: [] };

const plan = (changed: boolean): MirrorPlan => ({
  steps: changed ? [{ type: "delete", kind: "post", slug: "old" }] : [],
  counts: { create: 0, update: 0, delete: changed ? 1 : 0, createLink: 0, deleteLink: 0 },
  changed,
});

interface Harness {
  deps: MirrorDeps;
  events: string[];
  lines: string[];
}

function harness(options: { plan?: MirrorPlan; readError?: Error; mirrorError?: Error } = {}): Harness {
  const events: string[] = [];
  const lines: string[] = [];
  const deps: MirrorDeps = {
    log: {
      info: (m) => void lines.push(`INFO ${m}`),
      warn: (m) => void lines.push(`WARN ${m}`),
      error: (m) => void lines.push(`ERROR ${m}`),
    },
    loadEnv: () => void events.push("env"),
    readItems: () => {
      events.push("read");
      if (options.readError) throw options.readError;
      return ITEMS;
    },
    connect: () => {
      events.push("connect");
      return { db: {} as PrismaClient, close: async () => void events.push("close") };
    },
    acquireLock: async () => {
      events.push("lock");
      return { pid: 1, assertHeld: async () => undefined, release: async () => void events.push("unlock") };
    },
    mirror: async (_db, _items, o) => {
      events.push(o.dryRun ? "plan" : o.lock ? "apply" : "apply-without-lock");
      if (!o.dryRun && options.mirrorError) throw options.mirrorError;
      return options.plan ?? plan(true);
    },
  };
  return { deps, events, lines };
}

describe("mirror cli arguments", () => {
  it("accepts no arguments and --dry-run", () => {
    assert.deepEqual(parseMirrorArgs([]), { dryRun: false });
    assert.deepEqual(parseMirrorArgs(["--dry-run"]), { dryRun: true });
  });

  it("rejects anything else without echoing a value", () => {
    assert.throws(() => parseMirrorArgs(["--all"]), /--all/);
    assert.throws(
      () => parseMirrorArgs(["s3cret-token"]),
      (error: unknown) => error instanceof MirrorError && !error.message.includes("s3cret-token"),
    );
  });
});

describe("mirror cli guards", () => {
  it("allows a local database and refuses production and remote ones", () => {
    assert.doesNotThrow(() => assertMirrorAllowed({}, LOCAL));
    assert.throws(() => assertMirrorAllowed({ NODE_ENV: "production" }, LOCAL), /production/);
    assert.throws(() => assertMirrorAllowed({ VERCEL_ENV: "production" }, LOCAL), /production/);
    assert.throws(() => assertMirrorAllowed({}, REMOTE), /local database/);
  });
});

describe("runMirrorCommand", () => {
  const env = { DATABASE_URL: LOCAL };

  it("dry run prints the plan and takes no lock and writes nothing", async () => {
    const { deps, events, lines } = harness();
    assert.equal(await runMirrorCommand(["--dry-run"], env, deps), 0);
    assert.deepEqual(events, ["env", "read", "connect", "plan", "close"]);
    assert.ok(lines.includes("INFO delete post old"));
    assert.ok(lines.includes("INFO Dry run: nothing was written."));
  });

  it("a real run takes the lock, prints the plan, applies it under the lock and cleans up", async () => {
    const { deps, events, lines } = harness();
    assert.equal(await runMirrorCommand([], env, deps), 0);
    assert.deepEqual(events, ["env", "read", "lock", "connect", "plan", "apply", "unlock", "close"]);
    assert.ok(lines.includes("INFO delete post old"));
  });

  it("applies nothing when the database already matches", async () => {
    const { deps, events, lines } = harness({ plan: plan(false) });
    assert.equal(await runMirrorCommand([], env, deps), 0);
    assert.deepEqual(events, ["env", "read", "lock", "connect", "plan", "unlock", "close"]);
    assert.ok(lines.includes("INFO Nothing to do: the database already matches the content folder."));
  });

  it("refuses a non-local database or production before reading the folder or connecting", async () => {
    for (const bad of [{ DATABASE_URL: REMOTE }, { DATABASE_URL: LOCAL, NODE_ENV: "production" }]) {
      const { deps, events } = harness();
      assert.equal(await runMirrorCommand([], bad, deps), 1);
      assert.deepEqual(events, ["env"]);
    }
  });

  it("stops on an unknown argument before anything else", async () => {
    const { deps, events, lines } = harness();
    assert.equal(await runMirrorCommand(["--bogus"], env, deps), 1);
    assert.deepEqual(events, []);
    assert.ok(lines.some((line) => line.startsWith("ERROR") && line.includes("--bogus")));
  });

  it("stops on an invalid folder without a lock or a connection", async () => {
    const { deps, events, lines } = harness({ readError: new MirrorError("Content is invalid") });
    assert.equal(await runMirrorCommand([], env, deps), 1);
    assert.deepEqual(events, ["env", "read"]);
    assert.ok(lines.includes("ERROR Content is invalid"));
  });

  it("reports a failed apply with exit code 1 and still releases the lock and the connection", async () => {
    const { deps, events, lines } = harness({ mirrorError: new MirrorError("author is missing") });
    assert.equal(await runMirrorCommand([], env, deps), 1);
    assert.deepEqual(events.slice(-3), ["apply", "unlock", "close"]);
    assert.ok(lines.includes("ERROR author is missing"));
  });
});
