// SPDX-License-Identifier: MIT
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { V55_SQL } from "./baseline-v55.ts";
import { V56_MUTABLE_EPAY_PID_SQL } from "./migration-v56.ts";
import { UPGRADE_MIGRATIONS, migrationChecksum } from "./migrations.ts";

/** Published migration checksums from the local 1.3.0 fork (commit c29c9ca8). */
export const LOCAL_FORK_V55_CHECKSUM = "e458207aaa5c17ae8fc07890dce7bfa59172d975dbdbc8ba727c490dd35e8894";
export const LOCAL_FORK_V56_CHECKSUM = "e3ddb83897875600c563e7267a631417f8b0736905928738b09f0ed6c9e080bc";

function sliceBetween(sql: string, start: string, end: string): string {
  const from = sql.indexOf(start);
  const to = sql.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error("missing published v55 schema block");
  return sql.slice(from, to).trimEnd();
}

/**
 * One-time conversion from the local 1.3.0 fork schema (v55 amount_reduction_policy,
 * v56 mutable_epay_pid) to the published 2.0 v56 schema. Uses the canonical v55 SQL
 * verbatim for every block except the historical order-row copy, which maps the
 * fork's single extra column (`allocation_reduction_max_cents`) onto the 2.0
 * allocation policy columns.
 */
export function localForkConversionSql(): string {
  const orderTable = sliceBetween(V55_SQL, "CREATE TABLE payment_orders_v55 (", "INSERT INTO payment_orders_v55");
  const canonicalColumns = orderTable.match(/^  ([a-z_]+) /gm)?.map(line => line.trim().split(" ")[0]!) ?? [];
  const addedColumns = new Set(["order_origin", "allocation_mode", "allocation_prefer_original", "metadata_json"]);
  const historicalColumns = canonicalColumns.filter(column => !addedColumns.has(column));
  if (historicalColumns.length !== 33 || !historicalColumns.includes("allocation_offset_max_cents")) {
    throw new Error("unexpected published v55 order columns");
  }
  const rebuildAndTriggers = sliceBetween(V55_SQL, "DROP TABLE payment_orders;", "CREATE TRIGGER payment_orders_source_insert");
  const remaining = V55_SQL.slice(V55_SQL.indexOf("CREATE TRIGGER payment_orders_source_insert"));
  const canonicalV55 = UPGRADE_MIGRATIONS.find(migration => migration.version === 55);
  const canonicalV56 = UPGRADE_MIGRATIONS.find(migration => migration.version === 56);
  if (!canonicalV55 || !canonicalV56) throw new Error("missing canonical v55/v56 migration catalog entries");

  return `
${orderTable}
INSERT INTO payment_orders_v55(
  ${historicalColumns.join(", ")},
  order_origin, allocation_mode, allocation_prefer_original, metadata_json
)
SELECT
  ${historicalColumns.map(column => `original.${column}`).join(", ")},
  CASE
    WHEN epay.order_id IS NOT NULL THEN 'EPAY'
    WHEN target.target_format = 'NATIVE_JSON_V1' OR original.return_url IS NOT NULL THEN 'NATIVE'
    ELSE 'UNATTRIBUTED'
  END,
  CASE
    WHEN original.allocation_reduction_max_cents > 0 AND original.allocation_offset_max_cents > 0 THEN 'BIDIRECTIONAL'
    WHEN original.allocation_reduction_max_cents > 0 THEN 'DECREASE'
    ELSE 'INCREASE'
  END,
  NULL, '{}'
FROM payment_orders AS original
LEFT JOIN epay_orders AS epay ON epay.order_id = original.order_id
LEFT JOIN webhook_targets AS target ON target.order_id = original.order_id;

${rebuildAndTriggers}

${remaining}

${V56_MUTABLE_EPAY_PID_SQL}

UPDATE schema_migrations SET name = '${canonicalV55.name}', checksum = '${migrationChecksum(canonicalV55)}' WHERE version = 55;
UPDATE schema_migrations SET name = '${canonicalV56.name}', checksum = '${migrationChecksum(canonicalV56)}' WHERE version = 56;
`;
}

function convertOrderPolicy(orders: unknown): unknown {
  if (!orders || typeof orders !== "object" || Array.isArray(orders)) return orders;
  const record = orders as Record<string, unknown>;
  if (typeof record.amount_reduction_maximum_cents !== "number") return orders;
  const reduction = record.amount_reduction_maximum_cents;
  const offset = typeof record.amount_offset_maximum_cents === "number" ? record.amount_offset_maximum_cents : 0;
  const next: Record<string, unknown> = {
    ...record,
    amount_offset_mode: reduction > 0 && offset > 0 ? "BIDIRECTIONAL" : reduction > 0 ? "DECREASE" : "INCREASE",
    amount_offset_maximum_cents: Math.max(offset, reduction),
  };
  delete next.amount_reduction_maximum_cents;
  return next;
}

function convertPolicyJson(value: string): string | null {
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const converted = convertOrderPolicy(record.orders);
  if (converted === record.orders) return null;
  return JSON.stringify({ ...record, orders: converted });
}

/** Snapshot the unmigrated fork database before conversion; domain checks on the old policy JSON are expected to fail. */
export function createLocalForkSafetyBackup(connection: DatabaseSync, databasePath: string): void {
  const target = `${databasePath}.pre-local-fork-upgrade.sqlite3`;
  if (!existsSync(target)) connection.prepare("VACUUM INTO ?").run(target);
}

/** Translate stored 1.3.0 site policies to the 2.0 strict `amount_offset_mode` schema. */
export function convertLocalForkSitePolicies(connection: DatabaseSync, now: number): void {
  const defaults = connection.prepare("SELECT revision, policy, updated_at FROM site_defaults WHERE singleton_key = 1").get() as
    | { revision: number | bigint; policy: string; updated_at: number | bigint }
    | undefined;
  if (defaults) {
    const converted = convertPolicyJson(defaults.policy);
    if (converted !== null) {
      connection.prepare("UPDATE site_defaults SET revision = revision + 1, policy = ?, updated_at = max(updated_at, ?) WHERE singleton_key = 1")
        .run(converted, now);
    }
  }
  const sites = connection.prepare("SELECT client_id, revision, configuration, updated_at FROM sites").all() as Array<{
    client_id: string; revision: number | bigint; configuration: string; updated_at: number | bigint;
  }>;
  const update = connection.prepare("UPDATE sites SET revision = revision + 1, configuration = ?, updated_at = max(updated_at, ?) WHERE client_id = ?");
  for (const site of sites) {
    const converted = convertPolicyJson(site.configuration);
    if (converted !== null) update.run(converted, now, site.client_id);
  }
}
