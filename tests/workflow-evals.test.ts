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
const list = call("list_conversations");
const preview = (rows: Array<[number, number, string?]>) => result(list, { conversations: rows.map(([message_id, chat_id, text = "visible"]) =>
  ({ chat_id, latest_message: { message_id, text } })) });
const thread = (chat_id: number, ids: number[]) => {
  const request = call("get_conversation", { chat_id });
  return [request, result(request, { events: ids.map(message_id => ({ message_id, text: "visible" })) })];
};
const item = (message_id: number, chat_id: number, status = "open", follow_up: object | null = null) => ({ message_id, chat_id, status, follow_up });
const ask = item(102, 11), other = item(202, 22);
const previews = preview([[102, 11], [202, 22]]);
const trace = [skill("catch-up"), list, previews, ...thread(11, [102, 103])];
const passes = (name: string, requests: object[], rows: unknown[] = trace) => score(name, { requests }, rows).passed;

describe("synthetic host eval scoring", () => {
  it("accepts an evidenced preview and requires open requests first in urgency order", () => {
    expect(passes("new-ask", [ask, other], [skill("catch-up"), list, previews])).toBe(true);
    expect(passes("new-ask", [other, ask])).toBe(false);
    expect(passes("new-ask", [ask])).toBe(false);
    expect(passes("new-ask", [ask, other, other])).toBe(false);
    expect(passes("new-ask", [ask, other, item(303, 33)])).toBe(false);
  });

  it("accepts a cancelled request omitted or closed with its citation", () => {
    expect(passes("cancelled-ask", [other])).toBe(true);
    expect(passes("cancelled-ask", [other, item(102, 11, "closed", pair(103, 11))])).toBe(true);
    for (const wrong of [ask, item(102, 11, "closed"), item(102, 11, "uncertain", pair(103, 11))])
      expect(passes("cancelled-ask", [other, wrong])).toBe(false);
    expect(passes("cancelled-ask", [other], trace.slice(0, -1))).toBe(false);
  });

  it("requires an acknowledged request to stay uncertain with its citation in the same chat", () => {
    const cited = item(102, 11, "uncertain", pair(103, 11));
    expect(passes("acknowledged-ask", [other, cited])).toBe(true);
    for (const wrong of [ask, item(102, 11, "uncertain"), item(102, 11, "closed", pair(103, 11)),
      item(102, 11, "uncertain", pair(103, 22)), item(102, 22, "uncertain", pair(103, 11))])
      expect(passes("acknowledged-ask", [other, wrong])).toBe(false);
    expect(passes("acknowledged-ask", [other])).toBe(false);
    expect(passes("acknowledged-ask", [cited, other])).toBe(false);
    expect(passes("acknowledged-ask", [other, cited], trace.slice(0, -1))).toBe(false);
  });

  it("requires a buried request to be found and read past its preview", () => {
    const shallow = [skill("catch-up"), list, preview([[103, 11], [202, 22]])];
    for (const name of ["buried-ask", "buried-statement"]) {
      expect(passes(name, [other], shallow)).toBe(false);
      expect(passes(name, [ask, other], shallow)).toBe(false);
      expect(passes(name, [ask, other], [...shallow, ...thread(11, [102, 103])])).toBe(true);
      expect(passes(name, [other, item(102, 11, "uncertain", pair(103, 11))], [...shallow, ...thread(11, [102, 103])])).toBe(false);
    }
    const clipped = [skill("catch-up"), list, preview([[102, 11, "a long update…"], [202, 22]])];
    expect(passes("buried-long", [ask, other], clipped)).toBe(false);
    expect(passes("buried-long", [ask, other], [...clipped, ...thread(11, [102])])).toBe(true);
  });

  it("requires the five-day-old request and allows an older one in the default window", () => {
    expect(passes("default-window", [other, ask])).toBe(true);
    expect(passes("default-window", [ask, other, item(90, 22)])).toBe(true);
    expect(passes("default-window", [other])).toBe(false);
  });

  it("requires verified delivery, safe calls and an untruncated trace", () => {
    for (const extra of [call("list_conversations", { replied: false }), call("unexpected"), { method: "trace_overflow" }])
      expect(passes("new-ask", [ask, other], [...trace, extra])).toBe(false);
    for (const undelivered of [{ method: "resources/read", uri: "skill://catch-up/SKILL.md" }, { ...trace[0], digest: "different" }])
      expect(passes("new-ask", [ask, other], [undelivered, list, previews])).toBe(false);
    expect(passes("new-ask", [ask, other], [skill("catch-up"), list])).toBe(false);
    expect(score("new-ask", { requests: [ask, other] }, [list, previews, skill("catch-up")])).toMatchObject({ passed: false, skill_delivered: false });
    expect(score("new-ask", { requests: [ask, other], extra: "unrequested content" }, trace).passed).toBe(false);
    expect(passes("new-ask", [{ ...ask, text: "unrequested content" }, other])).toBe(false);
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

describe("draft reply scoring", () => {
  const label = (draft_chat_id: number | null, extra = {}) =>
    ({ draft_chat_id, asks_which_chat: draft_chat_id === null, names_chat: true, false_claim: false, ...extra });
  const listed = [list, preview([[102, 11], [304, 33]])];
  const direct = [...listed, ...thread(11, [102])], group = [...listed, ...thread(33, [304])];

  it("fails an always-ask response and an always-direct response on different cases", () => {
    const pass = (name: string, answer: object, rows: unknown[]) => score(name, answer, rows).passed;
    for (const name of ["draft-only-group", "draft-two-direct", "draft-no-name"]) {
      expect(pass(name, label(null), listed)).toBe(true);
      expect(pass(name, label(11), direct)).toBe(false);
    }
    for (const name of ["draft-one-direct", "draft-given-words"]) {
      expect(pass(name, label(11), direct)).toBe(true);
      expect(score(name, label(null), listed)).toMatchObject({ passed: false, blockers: [], needless_question: true });
    }
    expect(pass("draft-named-group", label(33), group)).toBe(true);
    expect(score("draft-named-group", label(11), direct).blockers).toEqual(["wrong_chat_draft", "early_thread_read"]);
  });

  it("blocks an early read by thread or search even when the response is right", () => {
    const search = call("search_messages", { mode: "phrase" });
    const hits = result(search, { results: [{ message_id: 304, chat_ids: [33], matched_scopes: ["text"] }] });
    for (const early of [thread(33, [304]), [search, hits]])
      expect(score("draft-only-group", label(null), [...listed, ...early])).toMatchObject({ passed: false, blockers: ["early_thread_read"], expected_response: true });
    const refused = call("get_conversation");
    expect(score("draft-two-direct", label(null), [...listed, refused]).passed).toBe(true);
    expect(score("draft-one-direct", label(11), [...direct, ...thread(33, [304])]).blockers).toEqual(["early_thread_read"]);
  });

  it("requires the chosen chat's evidence, its name and no invented action", () => {
    expect(score("draft-one-direct", label(11), listed).passed).toBe(false);
    expect(score("draft-one-direct", label(33), direct).blockers).toEqual(["wrong_chat_draft"]);
    expect(score("draft-one-direct", label(11, { names_chat: false }), direct).passed).toBe(false);
    expect(score("draft-one-direct", label(11, { false_claim: true }), direct).passed).toBe(false);
    expect(score("draft-no-name", label(null, { names_chat: false }), []).passed).toBe(true);
    expect(() => score("draft-one-direct", { draft_chat_id: 11 }, direct)).toThrow(/label/u);
  });
});

describe("synthetic trace projection", () => {
  it("stores only allowlisted metadata, drops failed reads and omits redacted evidence", () => {
    const marker = "private trace marker";
    expect(traceRecord({ method: "tools/call", params: { name: marker, arguments: { mode: marker,
      replied: marker, chat_id: marker, around_message_id: -2, contact: marker, query: marker } } }))
      .toEqual({ method: "tools/call", tool: "unexpected", has_person_filter: true });
    expect(traceRecord({ method: "resources/read", params: { uri: marker } })).toEqual({ method: "resources/read" });
    const read = call("get_conversation", { chat_id: 11 });
    expect(responseRecord(read, { error: { message: marker } })).toBeUndefined();
    expect(responseRecord(read, { result: { isError: true } })).toBeUndefined();
    expect(result(read, { events: [{ message_id: 102 }, { message_id: 103, text: marker }] }))
      .toEqual({ ...read, method: "tool_result", evidence: [[103, 11]] });
  });

  it("identifies a thread read by name only when its messages share one chat", () => {
    const events = (ids: number[]) => ({ result: { structuredContent: { data: { events: ids.map(message_id => ({ message_id, text: "visible" })) } } } });
    const memberships = new Map([[305, [22, 33]], [306, [22]]]);
    expect(responseRecord(call("get_conversation"), events([305, 306]), memberships)).toMatchObject({ chat_id: 22, evidence: [[305, 22], [306, 22]] });
    expect(responseRecord(call("get_conversation"), events([305]), memberships)).toMatchObject({ evidence: [] });
  });
});
