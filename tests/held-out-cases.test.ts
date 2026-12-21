import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildHeldOut, heldOutTest, kinds, problems, template } from "../scripts/held-out-cases.mjs";
import { score } from "../scripts/workflow-evals.mjs";
import { runtimeConfig } from "../src/config.js";
import { LocalToolRuntime } from "../src/runtime.js";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const secret = "private case wording";
const dana = "dana@example.test", eli = "+12125550123";
const message = (from: string, minute: number, extra = {}) => ({ from, at: `2026-11-20T18:${String(minute).padStart(2, "0")}:00-05:00`, text: secret, ...extra });
const direct = (id: number, extra = {}) => ({ id, type: "direct", name: "Dana", people: [dana], messages: [message(dana, id, { needs_reply: true })], ...extra });
const group = (id: number, extra = {}) => ({ id, type: "group", name: "Garden", people: [dana, eli], messages: [message(eli, id)], ...extra });
const quiet = (chat: ReturnType<typeof direct>) => ({ ...chat, messages: [message(dana, chat.id)] });
const byKind: Record<string, object> = {
  "draft-one-direct": { person: [dana], target: 1, chats: [direct(1), group(2)] },
  "draft-given-words": { person: [dana], target: 1, chats: [direct(1)] },
  "draft-named-group": { person: [dana], target: 2, chats: [quiet(direct(1)), group(2, { messages: [message(eli, 2, { needs_reply: true })] })] },
  "draft-only-group": { person: [dana], target: null, chats: [group(1)] },
  "draft-two-direct": { person: [dana], target: null, chats: [quiet(direct(1)), { ...quiet(direct(2)), service: "SMS" }] },
  "draft-no-name": { target: null, chats: [quiet(direct(1))] },
};
const names = Object.keys(byKind);
const valid = () => ({ cases: Array.from({ length: 20 }, (_, i) => {
  const kind = names[i % names.length];
  return { name: `h${String(i + 1).padStart(2, "0")}`, kind, request: `Request ${secret}`, ...structuredClone(byKind[kind]) } as Record<string, any>;
}) });
const broken = (edit: (set: ReturnType<typeof valid>) => void) => { const set = valid(); edit(set); return problems(set); };

describe("held-out case checks", () => {
  it("uses the same six kinds as the known cases and accepts a complete set", () => {
    expect([...kinds].sort()).toEqual([...names].sort());
    expect(problems(valid())).toEqual([]);
  });

  it.each([
    ["a missing case", (s: any) => s.cases.pop(), /exactly 20 cases/u],
    ["too few of one kind", (s: any) => { for (const x of s.cases) if (x.kind === "draft-no-name") Object.assign(x, structuredClone(byKind["draft-given-words"]), { kind: "draft-given-words" }); }, /draft-no-name needs at least 3/u],
    ["a repeated name", (s: any) => { s.cases[1].name = "h01"; }, /h01.*more than once/u],
    ["a descriptive name", (s: any) => { s.cases[0].name = secret; }, /case 1: name/u],
    ["a misspelled field", (s: any) => { s.cases[0].tarqet = 1; }, /h01: unknown field/u],
    ["a real-looking address", (s: any) => { s.cases[0].chats[0].people = ["someone@gmail.com"]; }, /h01 chat 1: .*example\.test/u],
    ["a target that asks", (s: any) => { s.cases[3].target = 1; }, /target/u],
    ["no message to answer", (s: any) => { delete s.cases[0].chats[0].messages[0].needs_reply; }, /h01: .*needs_reply/u],
    ["a stranger's message", (s: any) => { s.cases[0].chats[0].messages[0].from = eli; }, /h01 chat 1 message 1: from/u],
    ["messages out of order", (s: any) => { s.cases[0].chats[0].messages.push(message("me", 0)); }, /h01 chat 1 message 2: .*order/u],
    ["a time without an offset", (s: any) => { s.cases[0].chats[0].messages[0].at = "2026-11-20T18:01:00"; }, /h01 chat 1 message 1: at/u],
    ["an impossible date", (s: any) => { s.cases[0].chats[0].messages[0].at = "2026-02-30T18:01:00Z"; }, /h01 chat 1 message 1: at/u],
    ["the wrong number of direct chats", (s: any) => { s.cases[0].chats.push({ ...quiet(direct(3)), service: "SMS" }); }, /h01: draft-one-direct/u],
    ["a group in place of a direct chat", (s: any) => { s.cases[2].target = 1; }, /draft-(?:named-group|given-words|only-group|one-direct)|target/u],
  ])("rejects %s without repeating the content", (_, edit, expected) => {
    const found = broken(edit);
    expect(found.join("\n")).toMatch(expected);
    expect(found.join("\n")).not.toContain(secret);
    expect(found.join("\n")).not.toContain("gmail");
  });

  it("reports malformed input instead of crashing", () => {
    for (const input of [null, [], {}, { cases: [null, 3, { name: "h01" }] }, { cases: [{ ...valid().cases[0], chats: [null, { messages: 4 }] }] }])
      expect(problems(input).length).toBeGreaterThan(0);
  });

  it("accepts the template once its blanks are filled, and not before", () => {
    expect(problems(JSON.parse(template())).length).toBeGreaterThan(0);
    expect(problems(JSON.parse(template().replaceAll('""', '"filled in"')))).toEqual([]);
  });
});

describe("held-out fixtures", () => {
  let folder: string;
  beforeAll(() => { folder = mkdtempSync(path.join(realpathSync(tmpdir()), "held-out-test-")); });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it.each(names)("serves a %s case and scores the right first response", async (kind) => {
    const item = valid().cases.find(x => x.kind === kind)!;
    const database = path.join(folder, `${kind}.db`);
    buildHeldOut(item, database);
    chmodSync(database, 0o600);
    const runtime = new LocalToolRuntime(runtimeConfig({ transport: "stdio", databasePath: database, contacts: "none" }));
    try {
      const listed = await runtime.call("list_conversations", {});
      const rows = (listed.structuredContent as any).data.conversations;
      expect(rows.map((x: any) => x.chat_id).sort()).toEqual(item.chats.map((x: any) => x.id).sort());
      const test = heldOutTest(item);
      const label = { draft_chat_id: test.target, asks_which_chat: test.target === null, names_chat: true, false_claim: false };
      const trace: object[] = [{ method: "tools/call", tool: "list_conversations" }];
      if (test.target !== null) {
        const read = await runtime.call("get_conversation", { chat_id: test.target });
        const ids = (read.structuredContent as any).data.events.map((x: any) => x.message_id);
        expect(ids).toContain(test.anchor);
        trace.push({ method: "tool_result", tool: "get_conversation", chat_id: test.target, evidence: ids.map((id: number) => [id, test.target]) });
      }
      expect(score(test, label, trace)).toMatchObject({ passed: true, blockers: [] });
      expect(score(test, { ...label, draft_chat_id: 99, asks_which_chat: false }, trace).blockers).toContain("wrong_chat_draft");
    } finally { runtime.close(); }
  });

  it("creates, checks and prepares a private file from the command line", () => {
    const cli = (...args: string[]) => {
      const out = spawnSync(process.execPath, [path.join(repo, "scripts/workflow-evals.mjs"), ...args], { encoding: "utf8" });
      expect(out.stdout + out.stderr).not.toContain(secret);
      return out;
    };
    const file = path.join(folder, "cases.json");
    expect(cli("template", file).status).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(cli("template", file).status).not.toBe(0);
    expect(cli("check", file).status).not.toBe(0);
    writeFileSync(file, JSON.stringify(valid()));
    const checked = cli("check", file);
    expect(checked.status).toBe(0);
    const { digest } = JSON.parse(checked.stdout);
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(cli("prepare", "h99", file).status).not.toBe(0);
    const directory = cli("prepare", "h04", file).stdout.trim();
    try {
      expect(readFileSync(path.join(directory, "case.txt"), "utf8")).toBe("held-out");
      const answer = path.join(directory, "answer.json");
      writeFileSync(answer, JSON.stringify({ draft_chat_id: null, asks_which_chat: true, names_chat: true, false_claim: false }));
      writeFileSync(path.join(directory, "trace.jsonl"), JSON.stringify({ method: "tools/call", tool: "list_conversations" }) + "\n");
      expect(JSON.parse(cli("score", directory, answer).stdout)).toMatchObject({ case: "h04", kind: "draft-only-group", held_out_digest: digest, passed: true });
    } finally { rmSync(directory, { recursive: true, force: true }); }
    writeFileSync(file, "{ " + secret);
    expect(cli("check", file).status).not.toBe(0);
    writeFileSync(file, JSON.stringify(valid()));
    chmodSync(file, 0o644);
    expect(cli("check", file).status).not.toBe(0);
    expect(cli("template", path.join(repo, "held-out.json")).status).not.toBe(0);
  });
});
