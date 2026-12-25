import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isFullyUnsent } from "../src/archive.js";
import { runtimeConfig } from "../src/config.js";
import { LocalToolRuntime } from "../src/runtime.js";
import Database from "../src/sqlite.js";
import {
  appleNanoseconds,
  createFixture,
  foundationEditSummary,
  foundationEmptyAttributedBody,
  foundationSummaryWithoutEdits,
  foundationUnsentSummary,
  type Fixture,
} from "./fixture.js";

type Event = Record<string, unknown> & { message_id: number };

describe("failed sends and unsent messages", () => {
  let fixture: Fixture;
  let writer: Database;
  let runtime: LocalToolRuntime;

  const call = async <T>(tool: string, params: Record<string, unknown>): Promise<T> => {
    const result = await runtime.call(tool, params);
    if (result.isError) throw new Error(JSON.stringify(result.structuredContent));
    return (result.structuredContent as { data: T }).data;
  };
  const insert = (rowid: number, minute: number, fields: Record<string, unknown>, chat = 3) => {
    const date = appleNanoseconds("2026-04-01T12:00:00Z") + minute * 60_000_000_000;
    const columns: Record<string, unknown> = { ROWID: rowid, guid: `u${rowid}`, handle_id: 3, date, is_from_me: 0, service: "iMessage", ...fields };
    const names = Object.keys(columns);
    writer.prepare(`INSERT INTO message(${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...Object.values(columns));
    writer.prepare("INSERT INTO chat_message_join(chat_id,message_id,message_date) VALUES (?,?,?)").run(chat, rowid, date);
  };
  // How Messages leaves an unsent row: no text, an edit date, every part removed.
  const unsent = () => ({
    text: null,
    attributedBody: foundationEmptyAttributedBody(),
    date_edited: appleNanoseconds("2026-04-01T12:30:00Z"),
    message_summary_info: foundationUnsentSummary(1, [0]),
  });
  const events = async (extra: Record<string, unknown> = {}) =>
    (await call<{ events: Event[] }>("get_conversation", { chat_id: 3, limit: 50, timezone: "UTC", ...extra })).events;
  const conversation = async (extra: Record<string, unknown> = {}) =>
    (await call<{ conversations: Array<Record<string, unknown>> }>("list_conversations", { limit: 50, ...extra }))
      .conversations.find((item) => item.chat_id === 3);

  beforeEach(() => {
    fixture = createFixture();
    writer = new Database(fixture.databasePath);
    runtime = new LocalToolRuntime(runtimeConfig({ transport: "stdio", databasePath: fixture.databasePath, contacts: "none" }));
  });

  afterEach(() => {
    runtime.close();
    writer.close();
    fixture.cleanup();
  });

  describe("failed sends", () => {
    it("reports the failure and leaves the conversation unreplied", async () => {
      insert(40, 0, { text: "did you lock the shed?" });
      insert(41, 1, { text: "yes, all locked", is_from_me: 1, handle_id: null, error: 22 });

      expect((await events()).find((event) => event.message_id === 41)?.receipt)
        .toEqual({ capability: "available", direction: "remote", state: "failed", delivered_at: null, read_at: null });
      expect(await conversation()).toMatchObject({
        replied: false,
        latest_message: { message_id: 41, direction: "outgoing", send_failed: true },
      });
      expect(await conversation({ replied: true })).toBeUndefined();
      expect(await conversation({ replied: false })).toBeDefined();
    });

    // Messages sets is_read on many failed sends, without a read date.
    it("still reports a failure when only the read flag is set", async () => {
      insert(41, 1, { text: "yes, all locked", is_from_me: 1, handle_id: null, error: 4, is_read: 1 });
      expect((await events()).find((event) => event.message_id === 41)?.receipt).toMatchObject({ state: "failed" });
      expect(await conversation()).toMatchObject({ replied: false, latest_message: { send_failed: true } });
    });

    it("counts a later message that did go out as the reply", async () => {
      insert(41, 1, { text: "yes, all locked", is_from_me: 1, handle_id: null, error: 22 });
      insert(42, 2, { text: "yes, all locked", is_from_me: 1, handle_id: null, is_delivered: 1 });
      const listed = await conversation();
      expect(listed).toMatchObject({ replied: true, latest_message: { message_id: 42 } });
      expect(listed?.latest_message).not.toHaveProperty("send_failed");
    });

    it.each([
      ["delivered outgoing message", { is_from_me: 1, handle_id: null, error: 22, is_delivered: 1 }, "delivered"],
      ["outgoing message with a read date", { is_from_me: 1, handle_id: null, error: 22, is_read: 1, date_read: 796_737_600 }, "read"],
      ["incoming message", { error: 22 }, "delivered"],
      ["outgoing message without an error", { is_from_me: 1, handle_id: null }, "sent"],
    ])("does not call a %s failed", async (_name, fields, state) => {
      insert(41, 1, { text: "synthetic", ...fields });
      expect((await events()).find((event) => event.message_id === 41)?.receipt).toMatchObject({ state });
    });

    it("measures response time to the reply that arrived", async () => {
      insert(40, 0, { text: "question" });
      insert(41, 1, { text: "answer", is_from_me: 1, handle_id: null, error: 22 });
      insert(42, 10, { text: "answer", is_from_me: 1, handle_id: null });
      const result = await call<{ overall: Record<string, unknown> }>("analyze_communication", {
        metric: "response_time", scope: "conversation", chat_id: 3, date_from: "2026-04-01", timezone: "UTC",
      });
      expect(result.overall).toMatchObject({ samples: 1, my_average_seconds: 600 });
    });

    it("syncs a send that fails later, and one that had already failed", async () => {
      insert(41, 1, { text: "first", is_from_me: 1, handle_id: null });
      const { cursor } = await call<{ cursor: string }>("sync_messages", { limit: 50 });
      writer.exec("UPDATE message SET error = 22 WHERE ROWID = 41");
      insert(42, 2, { text: "second", is_from_me: 1, handle_id: null, error: 22 });
      const { changes } = await call<{ changes: Event[] }>("sync_messages", { limit: 50, cursor });
      expect(changes).toEqual([
        expect.objectContaining({ change_type: "receipt_changed", message_id: 41, receipt: expect.objectContaining({ state: "failed" }) }),
        expect.objectContaining({ change_type: "message_created", message_id: 42, receipt: expect.objectContaining({ state: "failed" }) }),
      ]);
    });
  });

  describe("unsent messages", () => {
    it("returns an unsent message as a retraction in every privacy mode", async () => {
      insert(40, 0, { text: "earlier message" });
      insert(41, 1, unsent());

      const event = (await events()).find((item) => item.message_id === 41);
      expect(event).toMatchObject({ event_type: "retraction", row_status: "complete" });
      expect(event?.retraction).toMatchObject({ state: "retracted", at: expect.stringContaining("2026-04-01T12:30:00") });
      expect(event).not.toHaveProperty("text");
      expect(event).not.toHaveProperty("edit");

      expect((await events({ event_types: ["message"] })).map((item) => item.message_id)).not.toContain(41);
      expect((await events({ event_types: ["retraction"] })).map((item) => item.message_id)).toEqual([41]);
      const aggregate = await call<{ by_type: Record<string, number> }>("get_conversation", { chat_id: 3, limit: 50, privacy_mode: "aggregate" });
      expect(aggregate.by_type).toMatchObject({ retraction: 1 });
      expect((await conversation())?.latest_message).toMatchObject({ message_id: 40, text: "earlier message" });
    });

    it("keeps the edit history of a message that was edited before it was unsent", async () => {
      insert(41, 1, { text: null, date_retracted: appleNanoseconds("2026-04-01T12:30:00Z"),
        date_edited: appleNanoseconds("2026-04-01T12:20:00Z"), message_summary_info: foundationEditSummary([796_737_600, 796_738_800]) });
      expect((await events()).find((item) => item.message_id === 41)).toMatchObject({ event_type: "retraction", edit: { count: 1 } });
    });

    it("does not count an unsent message as a reply", async () => {
      insert(40, 0, { text: "can you give me a ride?" });
      insert(41, 1, { ...unsent(), is_from_me: 1, handle_id: null });
      expect(await conversation()).toMatchObject({ replied: false });
    });

    it("keeps a message with a part left as a message", async () => {
      insert(41, 1, { ...unsent(), text: "still here", message_summary_info: foundationUnsentSummary(2, [1]) });
      expect((await events()).find((item) => item.message_id === 41)).toMatchObject({ event_type: "message", text: "still here" });
    });

    it("syncs an unsend as a retraction, including one first seen already unsent", async () => {
      insert(41, 1, { text: "to be unsent" });
      const { cursor } = await call<{ cursor: string }>("sync_messages", { limit: 50 });
      const fields = unsent();
      writer.prepare("UPDATE message SET text = NULL, attributedBody = ?, date_edited = ?, message_summary_info = ? WHERE ROWID = 41")
        .run(fields.attributedBody, fields.date_edited, fields.message_summary_info);
      insert(42, 2, unsent());
      const { changes } = await call<{ changes: Event[] }>("sync_messages", { limit: 50, cursor });
      expect(changes.map((change) => [change.change_type, change.message_id])).toEqual([
        ["message_retracted", 41], ["message_created", 42], ["message_retracted", 42],
      ]);
      expect(changes.every((change) => !("text" in change))).toBe(true);
    });

    it("reads only a summary that removes every part as unsent", () => {
      expect(isFullyUnsent(foundationUnsentSummary(1, [0]))).toBe(true);
      expect(isFullyUnsent(foundationUnsentSummary(3, [0, 1, 2]))).toBe(true);
      expect(isFullyUnsent(foundationUnsentSummary(3, [0, 2]))).toBe(false);
      expect(isFullyUnsent(foundationUnsentSummary(1, []))).toBe(false);
      expect(isFullyUnsent(foundationUnsentSummary(0, [0]))).toBe(false);
      expect(isFullyUnsent(foundationEditSummary([794_721_900, 794_721_960]))).toBe(false);
      expect(isFullyUnsent(foundationSummaryWithoutEdits())).toBe(false);
      expect(isFullyUnsent(Buffer.from("malformed"))).toBe(false);
    });
  });
});
