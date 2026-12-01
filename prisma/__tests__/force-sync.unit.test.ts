import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_BACKUP_DIR, parseArgs } from "../../tools/force-sync/args";
import {
  ForceSyncError,
  assertConfirmed,
  assertEndpoints,
  confirmationPhrase,
  parseEndpoint,
  resolveEndpoints,
} from "../../tools/force-sync/guard";
import {
  EXCLUDED_TABLES,
  PRESERVED_TABLES,
  REPLACED_TABLES,
  deleteOrder,
  insertOrder,
} from "../../tools/force-sync/tables";

const LOCAL = "postgresql://tarvix:secret@localhost:5435/tarvix_dev?schema=public";
const PROD = "postgresql://owner:topsecret@ep-main.eu-central-1.aws.neon.tech/neondb?sslmode=require";
const POOLED = "postgresql://owner:topsecret@ep-main-pooler.eu-central-1.aws.neon.tech/neondb";

describe("force-sync args", () => {
  it("defaults to a real run without confirmation and backups/", () => {
    assert.deepEqual(parseArgs([]), { dryRun: false, backupDir: DEFAULT_BACKUP_DIR });
  });

  it("accepts --dry-run, --confirm and --backup-dir", () => {
    assert.deepEqual(parseArgs(["--dry-run", "--backup-dir=/tmp/b"]), { dryRun: true, backupDir: "/tmp/b" });
    assert.deepEqual(parseArgs(["--confirm=OVERWRITE host"]), {
      dryRun: false,
      confirm: "OVERWRITE host",
      backupDir: DEFAULT_BACKUP_DIR,
    });
  });

  it("rejects unknown, repeated and empty flags", () => {
    assert.throws(() => parseArgs(["--force"]), /Unknown argument/);
    assert.throws(() => parseArgs(["--all"]), /Unknown argument/);
    assert.throws(() => parseArgs(["--dry-run", "--dry-run"]), /more than once/);
    assert.throws(() => parseArgs(["--confirm="]), /needs a value/);
    assert.throws(() => parseArgs(["--backup-dir="]), /needs a value/);
  });

  it("rejects --dry-run together with --confirm", () => {
    assert.throws(() => parseArgs(["--dry-run", "--confirm=OVERWRITE x"]), /cannot be combined/);
  });
});

describe("force-sync endpoints", () => {
  it("parses host, port and database", () => {
    assert.deepEqual(parseEndpoint(LOCAL, "S"), { host: "localhost", port: 5435, database: "tarvix_dev", pooled: false });
    assert.equal(parseEndpoint(PROD, "T").port, 5432);
    assert.equal(parseEndpoint("postgresql://u:p@[::1]:5432/db", "S").host, "::1");
  });

  it("detects pooled targets by host, port 6543 and pgbouncer flag", () => {
    assert.equal(parseEndpoint(POOLED, "T").pooled, true);
    assert.equal(parseEndpoint("postgresql://u:p@db.example.com:6543/app", "T").pooled, true);
    assert.equal(parseEndpoint("postgresql://u:p@db.example.com/app?pgbouncer=true", "T").pooled, true);
    assert.equal(parseEndpoint(PROD, "T").pooled, false);
  });

  it("rejects missing, malformed and non-postgres URLs without echoing them", () => {
    assert.throws(() => parseEndpoint(undefined, "T"), /T is not set/);
    assert.throws(() => parseEndpoint("  ", "T"), /T is not set/);
    assert.throws(() => parseEndpoint("not a url", "T"), /not a valid URL/);
    assert.throws(() => parseEndpoint("mysql://u:p@h/db", "T"), /postgresql:\/\//);
    assert.throws(() => parseEndpoint("postgresql://u:p@h", "T"), /no database name/);
    try {
      parseEndpoint("mysql://user:hunter2@h/db", "T");
      assert.fail("expected an error");
    } catch (err) {
      assert.ok(err instanceof ForceSyncError);
      assert.doesNotMatch(err.message, /hunter2|user/);
    }
  });

  it("accepts a local source and a different direct remote target", () => {
    assert.doesNotThrow(() => assertEndpoints(parseEndpoint(LOCAL, "S"), parseEndpoint(PROD, "T")));
  });

  it("rejects identical, non-local source, local target and pooled target", () => {
    const prod = parseEndpoint(PROD, "T");
    assert.throws(() => assertEndpoints(prod, prod), /same database/);
    assert.throws(() => assertEndpoints(prod, parseEndpoint(LOCAL, "T")), /Source .* must be a local/);
    assert.throws(
      () => assertEndpoints(parseEndpoint(LOCAL, "S"), parseEndpoint("postgresql://u:p@127.0.0.1:5432/other", "T")),
      /Target .* must not be a local/,
    );
    assert.throws(() => assertEndpoints(parseEndpoint(LOCAL, "S"), parseEndpoint(POOLED, "T")), /non-pooled/);
  });

  it("resolves both URLs from the environment object", () => {
    const { source, target } = resolveEndpoints({ DATABASE_URL: LOCAL, FORCE_SYNC_TARGET_URL: PROD });
    assert.equal(source.host, "localhost");
    assert.equal(target.host, "ep-main.eu-central-1.aws.neon.tech");
    assert.throws(() => resolveEndpoints({ DATABASE_URL: LOCAL }), /FORCE_SYNC_TARGET_URL is not set/);
    assert.throws(() => resolveEndpoints({ FORCE_SYNC_TARGET_URL: PROD }), /DATABASE_URL is not set/);
  });
});

describe("force-sync confirmation", () => {
  const target = parseEndpoint(PROD, "T");

  it("builds OVERWRITE <host>", () => {
    assert.equal(confirmationPhrase(target), "OVERWRITE ep-main.eu-central-1.aws.neon.tech");
  });

  it("accepts only the exact phrase", () => {
    assert.doesNotThrow(() => assertConfirmed(target, confirmationPhrase(target)));
    assert.throws(() => assertConfirmed(target, undefined), /Confirmation missing or wrong/);
    assert.throws(() => assertConfirmed(target, "overwrite ep-main.eu-central-1.aws.neon.tech"), /Confirmation/);
    assert.throws(() => assertConfirmed(target, "OVERWRITE localhost"), /Confirmation/);
  });
});

// --- table lists checked against the real schema ---------------------------------------------

interface SchemaModel {
  name: string;
  parents: string[];
}

function readModels(): SchemaModel[] {
  const text = readFileSync(join(process.cwd(), "prisma", "schema.prisma"), "utf8");
  const models: SchemaModel[] = [];
  for (const match of text.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const parents: string[] = [];
    for (const line of match[2].split("\n")) {
      if (line.includes("@relation(") && line.includes("fields:")) {
        parents.push(line.trim().split(/\s+/)[1].replace(/[?\[\]]/g, ""));
      }
    }
    models.push({ name: match[1], parents });
  }
  return models;
}

describe("force-sync tables", () => {
  const models = readModels();

  it("covers every schema model exactly once", () => {
    const listed = [...REPLACED_TABLES, ...PRESERVED_TABLES].sort();
    assert.deepEqual(models.map((m) => m.name).sort(), listed);
    assert.equal(new Set(listed).size, listed.length);
    for (const excluded of EXCLUDED_TABLES) assert.ok(!(listed as string[]).includes(excluded));
  });

  it("inserts every table after the tables it references", () => {
    const order: string[] = insertOrder();
    for (const model of models.filter((m) => m.parents.length > 0)) {
      for (const parent of model.parents) {
        assert.ok(order.indexOf(parent) < order.indexOf(model.name), `${parent} must come before ${model.name}`);
      }
    }
  });

  it("deletes in the exact reverse of the insert order", () => {
    assert.deepEqual(deleteOrder(), [...insertOrder()].reverse());
  });

  it("keeps preserved tables free of foreign keys in either direction", () => {
    const preserved: string[] = [...PRESERVED_TABLES];
    for (const model of models) {
      if (preserved.includes(model.name)) {
        assert.deepEqual(model.parents, [], `${model.name} must not reference another table`);
      } else {
        for (const parent of model.parents) {
          assert.ok(!preserved.includes(parent), `${model.name} must not reference ${parent}`);
        }
      }
    }
  });
});
