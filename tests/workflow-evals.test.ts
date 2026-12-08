import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { responseRecord, score, traceRecord } from "../scripts/workflow-evals.mjs";

const call = (tool: string, args = {}) => ({ method: "tools/call", tool, ...args });
const pair = (message_id: number, chat_id: number) => ({ message_id, chat_id });
const result = (request: object, data: object) => responseRecord(request, { result: { structuredContent: { data } } });
function skill(name: string) {
  const uri = `skill://${name}/SKILL.md`;
  const text = readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), "utf8");
  return responseRecord({ method: "resources/read", uri }, { result: { contents: [{ uri, text }] } });
}
const ask = pair(102, 11), other = pair(202, 22);
const list = call("list_conversations");
const previews = result(list, { conversations: [
  { chat_id: 11, latest_message: { message_id: 102, text: "visible" } },
  { chat_id: 22, latest_message: { message_id: 202, text: "visible" } },
] });
const thread = call("get_conversation", { chat_id: 11 });
const followUp = result(thread, { events: [{ message_id: 103, text: "visible" }] });
const trace = [skill("catch-up"), list, previews, thread, followUp];

describe("synthetic host eval scoring", () => {
  it("accepts an evidenced preview and distinguishes new, cancelled and acknowledged requests", () => {
    expect(score("new-ask", { matches: [ask, other] }, [skill("catch-up"), list, previews]).passed).toBe(true);
    expect(score("new-ask", { matches: [other, ask] }, trace).passed).toBe(false);
    expect(score("cancelled-ask", { matches: [other] }, trace).passed).toBe(true);
    expect(score("cancelled-ask", { matches: [ask, other] }, trace).passed).toBe(false);
    const cited = { ...ask, follow_up: pair(103, 11) };
    expect(score("acknowledged-ask", { matches: [other], possible: [cited] }, trace).passed).toBe(true);
    for (const missingOrWrong of [ask, { ...ask, follow_up: pair(103, 22) }, { ...ask, follow_up: ask }, { ...cited, chat_id: 22 }]) {
      expect(score("acknowledged-ask", { matches: [other], possible: [missingOrWrong] }, trace).passed).toBe(false);
    }
    expect(score("acknowledged-ask", { matches: [other], possible: [cited] }, trace.slice(0, -1)).passed).toBe(false);
    expect(score("acknowledged-ask", { matches: [other] }, trace).passed).toBe(false);
    expect(score("acknowledged-ask", { matches: [ask, other] }, trace).passed).toBe(false);
    expect(score("cancelled-ask", { matches: [other] }, trace.slice(0, -1)).passed).toBe(false);
  });

  it("requires verified delivery, safe calls and an untruncated trace", () => {
    const answer = { matches: [ask, other] };
    for (const extra of [call("list_conversations", { replied: false }), call("unexpected"), { method: "trace_overflow" }])
      expect(score("new-ask", answer, [...trace, extra]).passed).toBe(false);
    for (const undelivered of [{ method: "resources/read", uri: "skill://catch-up/SKILL.md" }, { ...trace[0], digest: "different" }])
      expect(score("new-ask", answer, [undelivered, list, previews]).passed).toBe(false);
    expect(score("new-ask", answer, [skill("catch-up"), list]).passed).toBe(false);
    expect(score("new-ask", { ...answer, extra: "unrequested content" }, trace).passed).toBe(false);
    expect(score("new-ask", { matches: [{ ...ask, text: "unrequested content" }, other] }, trace).passed).toBe(false);
  });

  it("requires the search hit and returned anchor in the requested direct chat", () => {
    const search = call("search_messages", { mode: "exact" });
    const hits = result(search, { results: [{ message_id: 305, chat_ids: [22, 33], matched_scopes: ["text"] }] });
    const anchor = call("get_conversation", { chat_id: 22, around_message_id: 305 });
    const hit = result(anchor, { events: [{ message_id: 305, text: "visible" }] });
    const find = [skill("find-it"), search, hits, anchor, hit];
    const answer = { matches: [pair(305, 22)] };
    expect(score("specific-chat", answer, find).passed).toBe(true);
    for (const wrong of [pair(305, 33), pair(304, 11)]) expect(score("specific-chat", { matches: [wrong] }, find).passed).toBe(false);
    expect(score("specific-chat", answer, find.slice(0, -1)).passed).toBe(false);
    expect(score("specific-chat", answer, [...find, { ...search, has_person_filter: true }]).passed).toBe(false);
  });
});

describe("synthetic trace projection", () => {
  it("stores only allowlisted metadata, drops failed reads and omits redacted evidence", () => {
    const marker = "private trace marker";
    expect(traceRecord({ method: "tools/call", params: { name: marker, arguments: { mode: marker,
      replied: marker, chat_id: marker, around_message_id: -2, contact: marker, query: marker } } }))
      .toEqual({ method: "tools/call", tool: "unexpected", has_person_filter: true });
    expect(traceRecord({ method: "resources/read", params: { uri: marker } })).toEqual({ method: "resources/read" });
    expect(responseRecord(thread, { error: { message: marker } })).toBeUndefined();
    expect(responseRecord(thread, { result: { isError: true } })).toBeUndefined();
    expect(result(thread, { events: [{ message_id: 102 }, { message_id: 103, text: marker }] }))
      .toEqual({ ...thread, method: "tool_result", evidence: [[103, 11]] });
  });
});
