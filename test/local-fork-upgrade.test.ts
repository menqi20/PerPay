import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { AppDatabase } from "../src/database/database.ts";
import { BASELINE_V54_MIGRATION, UPGRADE_MIGRATIONS, migrationChecksum } from "../src/database/migrations.ts";
import { LEGACY_MIGRATIONS_V1_TO_V52 } from "../src/database/legacy-manifest.ts";
import {
  LOCAL_FORK_V55_CHECKSUM,
  LOCAL_FORK_V56_CHECKSUM,
} from "../src/database/legacy-local-fork.ts";
import { countSiteDomainViolations } from "../src/sites/integrity.ts";
import { createV1Database } from "./v1-schema-fixture.ts";

const FORK_V56_SQL = `
      DROP TRIGGER IF EXISTS epay_sites_update_guard;
      CREATE TRIGGER epay_sites_update_guard BEFORE UPDATE ON epay_sites
      WHEN NEW.site_id != OLD.site_id OR NEW.created_at != OLD.created_at
       OR NEW.revision != OLD.revision + 1 OR NEW.updated_at < OLD.updated_at
       OR (NEW.pid != OLD.pid AND (
         NEW.pid NOT BETWEEN 1 AND 9007199254740991
         OR EXISTS (SELECT 1 FROM epay_orders WHERE pid = OLD.pid)
       ))
      BEGIN SELECT RAISE(ABORT, 'epay site identity or revision is invalid'); END;
    `;

async function verifyLocalForkConversion(baselineOnly: boolean): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "perpay-local-fork-"));
  const databasePath = join(directory, "database.sqlite3");
  try {
    const fixture = createV1Database(databasePath, { schemaVersion: 54 });
    fixture.owner.close();

    const connection = new DatabaseSync(databasePath);
    connection.exec("PRAGMA foreign_keys = OFF;");
    connection.exec("ALTER TABLE payment_orders ADD COLUMN allocation_reduction_max_cents INTEGER NOT NULL DEFAULT 0 CHECK (allocation_reduction_max_cents BETWEEN 0 AND 99);");
    const insert = connection.prepare("INSERT OR REPLACE INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)");
    const nowIso = new Date().toISOString();
    if (baselineOnly) {
      connection.exec("DELETE FROM schema_migrations");
      insert.run(54, BASELINE_V54_MIGRATION.name, migrationChecksum(BASELINE_V54_MIGRATION), nowIso);
    } else {
      for (const entry of LEGACY_MIGRATIONS_V1_TO_V52) insert.run(entry.version, entry.name, entry.checksum, nowIso);
      for (const migration of UPGRADE_MIGRATIONS.filter(item => item.version <= 54)) {
        insert.run(migration.version, migration.name, migrationChecksum(migration), nowIso);
      }
    }
    insert.run(55, "amount_reduction_policy", LOCAL_FORK_V55_CHECKSUM, nowIso);
    insert.run(56, "mutable_epay_pid", LOCAL_FORK_V56_CHECKSUM, nowIso);
    connection.exec(FORK_V56_SQL);
    const now = Date.now();
    const basePolicy = JSON.parse(connection.prepare("SELECT policy FROM site_defaults WHERE singleton_key = 1").get()!.policy as string) as {
      orders: Record<string, unknown>;
    };
    const forkPolicy = {
      ...basePolicy,
      orders: { ...basePolicy.orders, amount_offset_maximum_cents: 2, amount_reduction_maximum_cents: 3 },
    };
    connection.prepare("UPDATE site_defaults SET policy = ?, revision = revision + 1, updated_at = ? WHERE singleton_key = 1")
      .run(JSON.stringify(forkPolicy), now);
    connection.exec("PRAGMA foreign_keys = ON;");
    assert.equal(connection.prepare("PRAGMA foreign_key_check").all().length, 0);
    connection.close();

    const converted = await AppDatabase.open(databasePath);
    try {
      assert.equal(converted.integrityCheck().ok, true);
      assert.equal(converted.read(connection => countSiteDomainViolations(connection)), 0);
      const rows = converted.read(connection => connection.prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version").all()) as Array<{
        version: bigint; name: string; checksum: string;
      }>;
      assert.equal(rows.length, baselineOnly ? 3 : 56);
      assert.equal(rows.at(-2)!.name, UPGRADE_MIGRATIONS[3]!.name);
      assert.equal(rows.at(-2)!.checksum, migrationChecksum(UPGRADE_MIGRATIONS[3]!));
      assert.equal(rows.at(-1)!.name, UPGRADE_MIGRATIONS[4]!.name);
      assert.equal(rows.at(-1)!.checksum, migrationChecksum(UPGRADE_MIGRATIONS[4]!));
      const columns = converted.read(connection => connection.prepare("PRAGMA table_info(payment_orders)").all().map(row => row.name));
      assert.ok(columns.includes("order_origin"));
      assert.ok(columns.includes("allocation_mode"));
      assert.ok(columns.includes("metadata_json"));
      assert.ok(!columns.includes("allocation_reduction_max_cents"));
      const policy = JSON.parse(converted.read(connection => connection.prepare("SELECT policy FROM site_defaults WHERE singleton_key = 1").get()!.policy as string)) as {
        orders: Record<string, unknown>;
      };
      assert.equal(policy.orders.amount_offset_mode, "BIDIRECTIONAL");
      assert.equal(policy.orders.amount_offset_maximum_cents, 3);
      assert.equal("amount_reduction_maximum_cents" in policy.orders, false);
      assert.ok(existsSync(`${databasePath}.pre-local-fork-upgrade.sqlite3`));
    } finally {
      converted.close();
    }
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows may briefly retain a handle on the SQLite file after close().
    }
  }
}

describe("local 1.3.0 fork database conversion", () => {
  it("matches the published fork v56 checksum", () => {
    assert.equal(migrationChecksum({ version: 56, name: "mutable_epay_pid", sql: FORK_V56_SQL }), LOCAL_FORK_V56_CHECKSUM);
  });

  it("converts an upgraded fork database with full legacy migration history", async () => {
    await verifyLocalForkConversion(false);
  });

  it("converts a fresh fork database with the v54 baseline prefix", async () => {
    await verifyLocalForkConversion(true);
  });
});
