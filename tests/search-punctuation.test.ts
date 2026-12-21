import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UnifiedContactResolver } from "../src/contacts.js";
import { DatabaseContext } from "../src/database.js";
import { MessageTextDecoder } from "../src/decoder.js";
import { MemorySearchIndex, type SearchMode } from "../src/search-index.js";
import Database from "../src/sqlite.js";
import { compileDateBounds } from "../src/time.js";
import { appleNanoseconds, createFixture, type Fixture } from "./fixture.js";

// What an iPhone stores beside what a person types on a keyboard.
const messages: Array<[number, string]> = [
  [9001, "I don\u2019t have the spare key"],
  [9002, "She said \u201cmaybe later\u201d about dinner"],
  [9003, "The shop is open 5\u20136pm"],
  [9004, "bring the blue folder\nand the charger"],
  [9005, "it's the straight one"],
  [9006, "Meet at the caf\u00e9"],
  [9007, "wait\u2014what happened"],
];

describe("search across typed and typographic punctuation", () => {
  let fixture: Fixture;
  let context: DatabaseContext;
  let index: MemorySearchIndex;
  beforeAll(() => {
    fixture = createFixture();
    const db = new Database(fixture.databasePath);
    const date = appleNanoseconds("2026-04-02T12:00:00Z");
    for (const [id, text] of messages) {
      db.prepare("INSERT INTO message(ROWID, guid, text, handle_id, date, service) VALUES (?, ?, ?, 1, ?, 'iMessage')").run(id, `punctuation-${id}`, text, date);
      db.prepare("INSERT INTO chat_message_join(chat_id, message_id, message_date) VALUES (1, ?, ?)").run(id, date);
    }
    db.close();
    context = new DatabaseContext(fixture.databasePath, "copy");
    index = new MemorySearchIndex(context, new MessageTextDecoder(), new UnifiedContactResolver(false));
  });
  afterAll(() => { index.close(); context.close(); fixture.cleanup(); });

  const search = async (query: string, mode: SearchMode = "substring") => (await index.search({
    query, mode, scopes: ["text"], order: "newest", bounds: compileDateBounds({ timezone: "UTC" }), limit: 50, allowPartial: true, privacy: "full",
  })).hits;

  it.each([
    ["don't have", 9001], ["don\u2019t have", 9001], ['"maybe later"', 9002], ["5-6pm", 9003], ["5\u20146pm", 9003],
    ["blue folder and the", 9004], ["it\u2019s the straight", 9005], ["wait-what", 9007],
  ])("finds %j by substring", async (query, id) => {
    expect((await search(query)).map(x => x.message_id)).toEqual([id]);
  });

  it("matches the whole message in exact mode", async () => {
    expect((await search("i don't have the spare key", "exact")).map(x => x.message_id)).toEqual([9001]);
    expect(await search("don't have", "exact")).toEqual([]);
  });

  it("shows the message as written", async () => {
    expect((await search("don't have"))[0].snippet).toContain("don\u2019t have the spare");
    expect((await search('"maybe later"'))[0].snippet).toContain("\u201cmaybe later\u201d");
    expect((await search("blue folder and the"))[0].snippet).toContain("blue folder\nand the");
  });

  it("keeps letters and unlike punctuation distinct", async () => {
    expect(await search("cafe")).toEqual([]);
    expect(await search("dont have")).toEqual([]);
    expect(await search("'maybe later'")).toEqual([]);
  });
});
