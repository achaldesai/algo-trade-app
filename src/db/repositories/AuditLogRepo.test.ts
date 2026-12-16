import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AuditLogQuery } from "../../types/audit";
import { DatabaseManager } from "../DatabaseManager";
import { AuditLogRepo } from "./AuditLogRepo";

// On a real store: how LMDB walks a range backwards is the part that broke.
describe("AuditLogRepo.query", () => {
  let root: string;
  let db: DatabaseManager;
  let repo: AuditLogRepo;
  const at = (hour: number) => new Date(Date.UTC(2026, 9, 6, hour));

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "audit-log-"));
    db = new DatabaseManager(path.join(root, "store"));
    await db.open();
    repo = new AuditLogRepo(db);
    for (const hour of [1, 2, 3, 4]) {
      await repo.append({
        id: `entry-${hour}`,
        userId: hour % 2 ? "alice" : "bob",
        timestamp: at(hour),
        eventType: "SYSTEM",
        category: "system",
        message: String(hour),
        severity: "info",
      });
    }
  });

  afterEach(async () => {
    await db.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const hours = (query: AuditLogQuery) => repo.query(query).map((e) => Number(e.message));

  it("returns entries, newest first", () => {
    assert.deepEqual(hours({}), [4, 3, 2, 1]);
  });

  it("includes both ends of a date range", () => {
    assert.deepEqual(hours({ fromDate: at(2) }), [4, 3, 2]);
    assert.deepEqual(hours({ toDate: at(3) }), [3, 2, 1]);
    assert.deepEqual(hours({ fromDate: at(2), toDate: at(3) }), [3, 2]);
  });

  it("filters and pages from the newest", () => {
    assert.deepEqual(hours({ userId: "alice" }), [3, 1]);
    assert.deepEqual(hours({ limit: 2 }), [4, 3]);
    assert.deepEqual(hours({ limit: 2, offset: 1 }), [3, 2]);
  });
});
