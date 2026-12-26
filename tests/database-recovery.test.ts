import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { runtimeConfig } from "../src/config.js";
import { DatabaseContext } from "../src/database.js";
import { LocalToolRuntime } from "../src/runtime.js";
import { ToolRuntime } from "../src/server.js";
import Database from "../src/sqlite.js";
import { appleNanoseconds, createFixture, type Fixture } from "./fixture.js";

type Result = Awaited<ReturnType<LocalToolRuntime["call"]>>;

const reason = (result: Result) => (result.structuredContent as { error?: { reason: string } }).error?.reason;
const data = <T>(result: Result) => {
  expect(reason(result)).toBeUndefined();
  return result.structuredContent?.data as T;
};

describe("recovery from a changed database", () => {
  let fixture: Fixture;
  let runtime: LocalToolRuntime;
  const config = () => runtimeConfig({ transport: "stdio", databasePath: fixture.databasePath, contacts: "none" });

  const edit = (databasePath: string, ...statements: string[]) => {
    const db = new Database(databasePath);
    try {
      for (const sql of statements) db.exec(sql);
    } finally {
      db.close();
    }
  };
  // Swaps a prepared copy into place under a new inode, as a restore does.
  const replace = (...statements: string[]) => {
    const next = path.join(fixture.directory, "next.db");
    copyFileSync(fixture.databasePath, next);
    if (statements.length) edit(next, ...statements);
    renameSync(next, fixture.databasePath);
  };
  const search = (query: string, target: { call: LocalToolRuntime["call"] } = runtime) => target.call("search_messages", {
    query, mode: "substring", scopes: ["text"], order: "newest", limit: 50, allow_partial: true,
  });
  const total = async (query: string) => data<{ total_matches: number }>(await search(query)).total_matches;

  beforeEach(() => {
    fixture = createFixture();
    runtime = new LocalToolRuntime(config());
  });

  afterEach(() => {
    runtime.close();
    fixture.cleanup();
  });

  it("answers the next call after a schema change and reports the new schema", async () => {
    const status = async () => data<{ schema_capabilities: { tables: Record<string, string[]> } }>(await runtime.call("server_status", {}));
    await status();
    edit(fixture.databasePath, "CREATE INDEX added_by_messages ON message(date)");
    await status();
    edit(fixture.databasePath, "ALTER TABLE message ADD COLUMN added_by_update INTEGER");
    expect((await status()).schema_capabilities.tables.message).toContain("added_by_update");
  });

  it("keeps the change log across a schema change", async () => {
    const { cursor } = data<{ cursor: string }>(await runtime.call("sync_messages", {}));
    const date = appleNanoseconds("2026-08-10T12:00:00Z");
    edit(
      fixture.databasePath,
      "CREATE INDEX added_by_messages ON message(date)",
      `INSERT INTO message(ROWID,guid,text,handle_id,date,is_from_me,service) VALUES (21,'after-schema','after schema',1,${date},0,'iMessage')`,
      `INSERT INTO chat_message_join(chat_id,message_id,message_date) VALUES (1,21,${date})`,
    );
    const { changes } = data<{ changes: Array<{ change_type: string; message_id: number }> }>(await runtime.call("sync_messages", { cursor }));
    expect(changes).toMatchObject([{ change_type: "message_created", message_id: 21 }]);
  });

  it("reads a replaced file and keeps sync cursors when it is the same archive", async () => {
    const { cursor } = data<{ cursor: string }>(await runtime.call("sync_messages", {}));
    expect(await total("restored text")).toBe(0);
    replace("UPDATE message SET text = 'restored text' WHERE ROWID = 1");
    expect(await total("restored text")).toBe(1);
    data(await runtime.call("sync_messages", { cursor }));
  });

  it("starts a new change log when a different archive takes the path", async () => {
    const { cursor } = data<{ cursor: string }>(await runtime.call("sync_messages", {}));
    replace("UPDATE message SET guid = 'other-' || guid", "UPDATE message SET text = 'other archive' WHERE ROWID = 1");
    expect(reason(await runtime.call("sync_messages", { cursor }))).toBe("DATABASE_CHANGED");
    expect(await total("other archive")).toBe(1);
    const fresh = data<{ changes: unknown[]; cursor: string }>(await runtime.call("sync_messages", {}));
    expect(data<{ changes: unknown[] }>(await runtime.call("sync_messages", { cursor: fresh.cursor })).changes).toEqual([]);
  });

  it("rejects page cursors from before a replacement, even with identical contents", async () => {
    const args = { chat_id: 1, limit: 1 };
    const first = await runtime.call("get_conversation", args);
    const cursor = (first.structuredContent as { page: { next_cursor: string } }).page.next_cursor;
    expect(cursor).toBeTruthy();
    replace();
    expect(reason(await runtime.call("get_conversation", { ...args, cursor }))).toBe("DATABASE_CHANGED");
    data(await runtime.call("get_conversation", args));
  });

  it("reports an unusable database and recovers once it is back", async () => {
    const away = path.join(fixture.directory, "away.db");
    renameSync(fixture.databasePath, away);
    expect(reason(await runtime.call("server_status", {}))).toBe("DATABASE_UNAVAILABLE");
    edit(fixture.databasePath, "CREATE TABLE unrelated(id INTEGER)");
    expect(reason(await runtime.call("server_status", {}))).toBe("UNSUPPORTED_SCHEMA");
    renameSync(away, fixture.databasePath);
    data(await runtime.call("server_status", {}));
  });

  it("does not follow the database path to another location", async () => {
    const elsewhere = path.join(fixture.directory, "elsewhere");
    mkdirSync(elsewhere);
    const other = path.join(elsewhere, "chat.db");
    copyFileSync(fixture.databasePath, other);
    rmSync(fixture.databasePath);
    symlinkSync(other, fixture.databasePath);
    expect(reason(await runtime.call("server_status", {}))).toBe("DATABASE_CHANGED");
    expect(reason(await runtime.call("server_status", {}))).toBe("DATABASE_CHANGED");
  });

  it("stays strict until recover() and leaves an open index snapshot readable", () => {
    const context = new DatabaseContext(fixture.databasePath);
    try {
      const building = context.request({ connection: "index" });
      replace("UPDATE message SET text = 'replacement' WHERE ROWID = 1");
      expect(() => context.request()).toThrowError(expect.objectContaining({ reason: "DATABASE_CHANGED" }));
      context.recover();
      const text = "SELECT text FROM message WHERE ROWID = 1";
      const current = context.request({ connection: "index" });
      expect(current.db.prepare(text).pluck().get()).toBe("replacement");
      expect(building.db.prepare(text).pluck().get()).not.toBe("replacement");
      expect(current.asOf.data_version).toBeGreaterThan(building.asOf.data_version);
      expect(current.fileGeneration).toBe(building.fileGeneration + 1);
      current.close();
      building.close();
      context.recover();
      expect(building.db.open).toBe(false);
    } finally {
      context.close();
    }
  });

  it("retries a snapshot that a new message interrupted, then gives up", () => {
    edit(fixture.databasePath, "PRAGMA journal_mode = WAL");
    const context = new DatabaseContext(fixture.databasePath);
    const internals = context as unknown as { observedDataVersion(): number };
    const observe = internals.observedDataVersion.bind(context);
    let writes = 0;
    let reads = 0;
    internals.observedDataVersion = () => {
      // Every second read is the check after the snapshot was taken.
      reads += 1;
      if (reads % 2 === 0 && writes > 0) {
        writes -= 1;
        edit(fixture.databasePath, "UPDATE message SET text = text || '.' WHERE ROWID = 1");
      }
      return observe();
    };
    try {
      writes = 2;
      context.request().close();
      expect(writes).toBe(0);
      writes = 3;
      expect(() => context.request()).toThrowError(expect.objectContaining({ reason: "DATABASE_CHANGED" }));
      context.request().close();
    } finally {
      context.close();
    }
  });

  it("recovers when the first call after a change is a cold search", async () => {
    const server = new ToolRuntime(config());
    try {
      data(await server.call("server_status", {}));
      replace("UPDATE message SET text = 'cold replacement' WHERE ROWID = 1");
      expect(data<{ total_matches: number }>(await search("cold replacement", server)).total_matches).toBe(1);
    } finally {
      server.close();
    }
  });
});
