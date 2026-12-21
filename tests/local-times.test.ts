import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runtimeConfig } from "../src/config.js";
import { LocalToolRuntime } from "../src/runtime.js";
import Database from "../src/sqlite.js";
import { defaultTimezone, localTimestamp } from "../src/time.js";
import { appleNanoseconds, createFixture, type Fixture } from "./fixture.js";

const NEW_YORK = "America/New_York";
const quotedTime = "2026-11-25T02:30:00.000Z";

type Event = { message_id: number; timestamp: string; text?: string };

describe("local timestamps", () => {
  it.each([
    ["2026-11-25T02:30:00.000Z", NEW_YORK, "2026-11-24T21:30:00-05:00"],
    ["2026-11-01T05:50:00.000Z", NEW_YORK, "2026-11-01T01:50:00-04:00"],
    ["2026-11-01T06:10:00.000Z", NEW_YORK, "2026-11-01T01:10:00-05:00"],
    ["2026-03-08T06:59:59.000Z", NEW_YORK, "2026-03-08T01:59:59-05:00"],
    ["2026-03-08T07:00:00.000Z", NEW_YORK, "2026-03-08T03:00:00-04:00"],
    ["2026-11-24T20:00:00.123Z", "Asia/Kolkata", "2026-11-25T01:30:00.123+05:30"],
    ["2026-11-24T20:00:00.000Z", "UTC", "2026-11-24T20:00:00+00:00"],
    ["2026-12-31T23:00:00.000Z", "Pacific/Kiritimati", "2027-01-01T13:00:00+14:00"],
  ])("shows %s in %s as %s", (instant, timezone, local) => {
    expect(localTimestamp(instant, timezone)).toBe(local);
    expect(Date.parse(local)).toBe(Date.parse(instant));
  });
});

describe("tool results in local time", () => {
  let fixture: Fixture;
  let runtime: LocalToolRuntime;
  beforeAll(() => {
    fixture = createFixture();
    const db = new Database(fixture.databasePath);
    for (const [id, text, at, fromMe] of [
      [9201, "clocks change tonight", "2026-11-01T05:50:00Z", 0],
      [9202, "good, one more hour", "2026-11-01T06:10:00Z", 1],
      [9203, quotedTime, "2026-11-25T02:30:00Z", 0],
    ] as const) {
      const date = appleNanoseconds(at);
      db.prepare("INSERT INTO message(ROWID, guid, text, handle_id, date, is_from_me, service) VALUES (?, ?, ?, 1, ?, ?, 'iMessage')").run(id, `local-time-${id}`, text, date, fromMe);
      db.prepare("INSERT INTO chat_message_join(chat_id, message_id, message_date) VALUES (1, ?, ?)").run(id, date);
    }
    db.close();
    runtime = new LocalToolRuntime(runtimeConfig({ transport: "stdio", databasePath: fixture.databasePath, contacts: "none" }));
  });
  afterAll(() => { runtime.close(); fixture.cleanup(); });

  const call = async <T>(tool: string, params: Record<string, unknown>): Promise<T> => {
    const result = await runtime.call(tool, params);
    expect(result.isError).toBeUndefined();
    return result.structuredContent as T;
  };
  const read = async (day: string, extra: Record<string, unknown> = {}) =>
    (await call<{ data: { events: Event[] } }>("get_conversation", { chat_id: 1, date_from: day, date_to: day, timezone: NEW_YORK, ...extra })).data.events;

  it("dates an evening text on the day the filter finds it", async () => {
    expect((await read("2026-11-24")).map(x => x.timestamp)).toEqual(["2026-11-24T21:30:00-05:00"]);
    expect(await read("2026-11-25")).toEqual([]);
    expect((await read("2026-11-24", { privacy_mode: "redacted" })).map(x => x.timestamp)).toEqual(["2026-11-24"]);
  });

  it("agrees across list, search and conversation reads", async () => {
    const scope = { date_from: "2026-11-24", date_to: "2026-11-24", timezone: NEW_YORK };
    const listed = await call<{ data: { conversations: Array<{ last_activity_at: string; latest_message: Event }> } }>("list_conversations", scope);
    const found = await call<{ data: { results: Event[] } }>("search_messages", { query: "02:30", mode: "substring", scopes: ["text"], order: "newest", ...scope });
    expect([listed.data.conversations[0].last_activity_at, listed.data.conversations[0].latest_message.timestamp, found.data.results[0].timestamp])
      .toEqual(Array(3).fill("2026-11-24T21:30:00-05:00"));
  });

  it("follows the requested time zone and leaves message text alone", async () => {
    const [event] = await read("2026-11-25", { timezone: "Asia/Kolkata" });
    expect(event).toMatchObject({ timestamp: "2026-11-25T08:00:00+05:30", text: quotedTime });
  });

  it("keeps the true order when the clock repeats an hour", async () => {
    const events = await read("2026-11-01");
    expect(events.map(x => [x.message_id, x.timestamp])).toEqual([
      [9201, "2026-11-01T01:50:00-04:00"], [9202, "2026-11-01T01:10:00-05:00"],
    ]);
    expect(Date.parse(events[1].timestamp) - Date.parse(events[0].timestamp)).toBe(20 * 60_000);
  });

  it("reports local midnight for an analysis date range", async () => {
    const result = await call<{ data: { date_range: unknown } }>("analyze_communication", {
      metric: "message_count", scope: "global", date_from: "2026-11-01", date_to: "2026-11-01", timezone: NEW_YORK,
    });
    expect(result.data.date_range).toEqual({ from: "2026-11-01T00:00:00-04:00", to_exclusive: "2026-11-02T00:00:00-05:00" });
  });

  it("uses this Mac's time zone for sync and says so", async () => {
    const start = await call<{ effective_scope: { timezone: string }; data: { cursor: string } }>("sync_messages", {});
    expect(start.effective_scope.timezone).toBe(defaultTimezone());
    const db = new Database(fixture.databasePath);
    db.prepare("INSERT INTO message(ROWID, guid, text, handle_id, date, service) VALUES (9204, 'local-time-9204', 'new', 1, ?, 'iMessage')").run(appleNanoseconds("2026-11-25T03:00:00Z"));
    db.prepare("INSERT INTO chat_message_join(chat_id, message_id, message_date) VALUES (1, 9204, ?)").run(appleNanoseconds("2026-11-25T03:00:00Z"));
    db.close();
    const next = await call<{ data: { changes: Array<{ changed_at: string }> } }>("sync_messages", { cursor: start.data.cursor });
    expect(next.data.changes.length).toBeGreaterThan(0);
    for (const change of next.data.changes) expect(change.changed_at).toBe(localTimestamp("2026-11-25T03:00:00.000Z", defaultTimezone()));
  });
});
