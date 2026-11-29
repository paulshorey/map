import { test } from "node:test";
import assert from "node:assert/strict";
import * as locks from "./locks.js";

test("migrate.mjs uses the migration lock allocated in locks.ts", async () => {
  // A computed specifier: the .mjs module has no type declarations.
  const specifier = new URL("../../scripts/migration-lock.mjs", import.meta.url)
    .href;
  const migration = await import(specifier);
  assert.equal(migration.LOCK_NAMESPACE, locks.INGEST_LOCK_NAMESPACE);
  assert.equal(migration.MIGRATION_LOCK, locks.MIGRATION_LOCK);
  // (namespace, 1) and (namespace, 2) are the literals in sql/ingestion-control.ts.
  assert.equal(migration.WORKER_ADMISSION_LOCK, 1);
});

test("the migration lock shares its key with no other lock", () => {
  const others = [
    1,
    2,
    locks.INVENTORY_SCAN_LOCK,
    locks.MATCH_GUARD_LOCK,
    locks.IMPORT_QUEUE_LOCK,
    locks.FULL_IMPORT_LOCK,
    locks.IMPORT_QUEUE_START_LOCK,
    locks.IMPORT_QUEUE_PRESENCE_LOCK,
    locks.CANONICAL_WRITER_LOCK,
  ];
  assert.ok(!others.includes(locks.MIGRATION_LOCK));
});
