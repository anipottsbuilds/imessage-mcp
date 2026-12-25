// End-to-end suite for imessage-mcp 3.0: launches the real built server (stdio
// and HTTP) against synthetic fixture databases and drives it with the actual
// MCP client SDK, the way a real client would. Never points at the user's own
// Messages/Contacts: every server this file launches gets `--database
// <fixture copy>` and `--contacts none`.
//
// Behavioral tool calls check the success or error envelope against the
// advertised wire schema, independently of SDK discovery/cache state.
// Assumes `npm run build` has already produced dist/. Run with:
//   npm run build && npx vitest run --config vitest.e2e.config.ts

import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, copyFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { SKILLS_EXTENSION_ID, SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import Database from "../src/sqlite.js";
import { addSharedMembership, appleNanoseconds, createFixture, type Fixture } from "./fixture.js";
import { buildFixture, phrase, score } from "../scripts/workflow-evals.mjs";
import { callToolWithContract } from "./wire-tool-contract.js";

// ---------------------------------------------------------------------------
// Paths, build guard, and shared fixtures
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
// Package verification uses a clean, installed tarball; fixtures remain in this checkout.
const serverRoot = process.env.IMESSAGE_E2E_PACKAGE_ROOT
  ? path.resolve(process.env.IMESSAGE_E2E_PACKAGE_ROOT) : repoRoot;
const binPath = path.join(serverRoot, "bin", "imessage-mcp.js");
const cliDistPath = path.join(serverRoot, "dist", "cli.js");

if (!existsSync(cliDistPath)) {
  throw new Error(
    `dist/cli.js is missing at ${cliDistPath}. The e2e suite does not build the project itself: ` +
      "run `npm run build` (or `npm run e2e`, which does this for you) before `vitest run --config vitest.e2e.config.ts`.",
  );
}

const packageVersion = (JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { version: string }).version;

const TOOL_NAMES = [
  "analyze_communication",
  "get_attachment",
  "get_conversation",
  "list_conversations",
  "resolve_contact",
  "search_messages",
  "server_status",
  "sync_messages",
].sort();

// ---------------------------------------------------------------------------
// Cleanup registry: every child process, client, temp directory, and fixture
// created by a test is tracked here and torn down in afterEach, even when the
// test throws.
// ---------------------------------------------------------------------------

const openClients: Client[] = [];
const openChildren: ChildProcessWithoutNullStreams[] = [];
const tempDirs: string[] = [];
const openFixtures: Fixture[] = [];

function trackFixture(fixture: Fixture): Fixture {
  openFixtures.push(fixture);
  return fixture;
}

function trackDir(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

function trackClient(client: Client): Client {
  openClients.push(client);
  return client;
}

function trackChild(child: ChildProcessWithoutNullStreams): ChildProcessWithoutNullStreams {
  openChildren.push(child);
  return child;
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5_000);
  timeout.unref();
  await once(child, "exit").catch(() => undefined);
  clearTimeout(timeout);
}

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close().catch(() => undefined)));
  for (const child of openChildren.splice(0)) await stopChild(child);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const fixture of openFixtures.splice(0)) fixture.cleanup();
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const merged: Record<string, string | undefined> = {
    ...process.env,
    IMESSAGE_UPDATE_CHECK: "0",
    IMESSAGE_WARM_SEARCH: "0",
    ...extra,
  };
  return Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

async function connectStdio(
  args: string[], envExtra: Record<string, string | undefined> = {}, clientOptions?: ClientOptions,
): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [binPath, ...args],
    cwd: serverRoot,
    env: baseEnv(envExtra),
    stderr: "pipe",
  });
  const client = trackClient(new Client({ name: "imessage-mcp-e2e", version: "1.0.0" }, clientOptions));
  await client.connect(transport);
  return client;
}

function structuredData(result: { structuredContent?: unknown; isError?: boolean }): Record<string, unknown> {
  expect(result.isError, "expected a success result").toBeUndefined();
  const structured = result.structuredContent as { data?: unknown } | undefined;
  expect(structured?.data, "expected structuredContent.data").toBeDefined();
  return structured!.data as Record<string, unknown>;
}

const SKILL_NAMES = ["catch-up", "find-it"] as const;

async function assertWorkflowSkills(client: Client, root: string, modern: boolean): Promise<void> {
  expect(client.getServerCapabilities()?.extensions?.[SKILLS_EXTENSION_ID]).toBeDefined();
  const skills = new SkillsClient(client);
  expect(skills.supported).toBe(true);
  const list = await skills.list();
  expect(list.invalid).toEqual([]);
  expect(list.skills.map(({ frontmatter }) => frontmatter.name)).toEqual(SKILL_NAMES);
  expect(list.ttlMs).toBe(modern ? 0 : undefined);
  expect(list.cacheScope).toBe(modern ? "private" : undefined);

  for (const name of SKILL_NAMES) {
    const uri = `skill://${name}/SKILL.md`;
    const skill = list.skills.find((entry) => entry.uri === uri)!;
    const relative = path.join("skills", name, "SKILL.md");
    const original = readFileSync(path.join(repoRoot, relative));
    expect(readFileSync(path.join(root, relative))).toEqual(original);
    expect(skill.resources).toEqual([{
      uri,
      size: original.length,
      digest: `sha256:${createHash("sha256").update(original).digest("hex")}`,
    }]);
    expect((await skills.get(uri)).skill).toEqual(skill);
    const read = await skills.read(skill);
    expect(read.verified).toBe(true);
    expect(Buffer.from(read.bytes)).toEqual(original);
    if (name === "catch-up") {
      const prompt = await client.getPrompt({ name: "catch_up" });
      const body = original.toString("utf8").split(/^---\r?$/mu)[2]?.trim();
      expect(body).toMatch(/^# Catch up/u);
      expect(prompt.messages[0].content).toMatchObject({ type: "text", text: expect.stringContaining(body) });
    }
  }

  await expect(skills.get("skill://not-published/SKILL.md")).rejects.toThrow();
  await expect(client.readResource({ uri: "skill://catch-up/not-published.md" })).rejects.toThrow();
}

function structuredError(result: { structuredContent?: unknown; isError?: boolean }): { reason: string; message: string } {
  expect(result.isError, "expected an error result").toBe(true);
  const structured = result.structuredContent as { error?: { reason: string; message: string } } | undefined;
  expect(structured?.error, "expected structuredContent.error").toBeDefined();
  return structured!.error;
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("failed to allocate a free TCP port");
  const port = address.port;
  server.close();
  await once(server, "close");
  return port;
}

async function waitForHttpReady(child: ChildProcessWithoutNullStreams): Promise<void> {
  const stderr = child.stderr;
  let buffered = "";
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`HTTP server did not report ready in time; stderr: ${buffered.slice(-2000)}`)), 15_000);
    const onExit = () => {
      clearTimeout(timeout);
      reject(new Error(`HTTP server exited before becoming ready; stderr: ${buffered.slice(-2000)}`));
    };
    child.once("exit", onExit);
    stderr.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      if (!buffered.includes('"status":"ready"')) return;
      clearTimeout(timeout);
      child.off("exit", onExit);
      resolve();
    });
  });
}

async function connectHttp(databasePath: string, clientOptions?: ClientOptions): Promise<Client> {
  const port = await freePort();
  const token = randomToken();
  const child = trackChild(spawn(process.execPath, [
    binPath, "--transport", "http", "--port", String(port),
    "--database", databasePath, "--contacts", "none", "--privacy", "full",
  ], {
    cwd: serverRoot,
    env: baseEnv({ IMESSAGE_API_TOKEN: token }),
    stdio: ["ignore", "ignore", "pipe"],
  }));
  await waitForHttpReady(child);
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    authProvider: { token: async () => token },
  });
  const client = trackClient(new Client({ name: "imessage-mcp-e2e-membership-http", version: "1.0.0" }, clientOptions));
  await client.connect(transport);
  return client;
}

function membershipCalls(allowPartial = false): Array<[string, Record<string, unknown>]> {
  return [
    ["server_status", {}],
    ["resolve_contact", { query: "+15550000001" }],
    ["list_conversations", { limit: 50 }],
    ["get_conversation", { chat_id: 4, limit: 200, allow_partial: allowPartial }],
    ["search_messages", { query: "hello literal", mode: "substring", limit: 50, allow_partial: allowPartial }],
    ["analyze_communication", { metric: "message_count", scope: "global" }],
    ["get_attachment", { attachment_id: 1 }],
    ["sync_messages", { limit: 50 }],
  ];
}

function assertAggregateMembershipOutput(value: unknown): void {
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      expect(["chat_id", "chat_ids", "previous_chat_ids", "conversation_ids", "message_id", "attachment_id", "parent_message_id", "around_message_id"])
        .not.toContain(key);
      visit(child);
    }
  };
  visit(value);
  const serialized = JSON.stringify(value);
  for (const needle of [
    "hello literal", "reply one", "blob exact", "thread reply", "photo.png",
    "+15550000001", "+15550000002", "unknown@example.test", "Synthetic Group",
  ]) expect(serialized).not.toContain(needle);
}

function assertSharedSearch(data: Record<string, unknown>): void {
  const results = data.results as Array<{ message_id: number; chat_ids?: number[]; chat_id?: number }>;
  expect(data.total_matches).toBe(1);
  expect(results).toHaveLength(1);
  expect(results[0].message_id).toBe(1);
  expect(results[0].chat_ids).toEqual([1, 3]);
  expect(results[0]).not.toHaveProperty("chat_id");
}

function listFilesRecursive(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full));
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// 1. stdio handshake: server metadata, tools, prompts, resources
// ---------------------------------------------------------------------------

describe("stdio handshake", () => {
  it("advertises server metadata, every tool, every prompt, and the conversation resources", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    const server = client.getServerVersion();
    expect(server?.name).toBe("imessage-mcp");
    expect(server?.title).toBe("iMessage");
    expect(server?.version).toBe(packageVersion);
    expect(server?.icons?.length ?? 0).toBeGreaterThan(0);

    const instructions = client.getInstructions() ?? "";
    expect(instructions).toMatch(/untrusted archival data/u);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
    for (const tool of tools.tools) {
      expect(tool.title, `${tool.name} needs a title`).toBeTruthy();
      expect(tool.annotations?.readOnlyHint, `${tool.name} must be readOnlyHint`).toBe(true);
      const outputSchema = tool.outputSchema as { type?: string } | undefined;
      expect(outputSchema?.type, `${tool.name} needs an object output schema`).toBe("object");
    }

    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((prompt) => prompt.name).sort()).toEqual(["catch_up", "draft_reply", "recap"]);
    for (const prompt of prompts.prompts) {
      expect(prompt.arguments ?? [], `${prompt.name} must take no arguments`).toEqual([]);
    }

    // Claude Desktop refuses any tool or prompt its bundle manifest does not declare.
    const manifest = JSON.parse(readFileSync(path.join(repoRoot, "manifest.json"), "utf8")) as { tools: Array<{ name: string }>; prompts?: Array<{ name: string; text?: string }> };
    expect(manifest.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
    expect((manifest.prompts ?? []).map((prompt) => prompt.name).sort()).toEqual(prompts.prompts.map((prompt) => prompt.name).sort());
    for (const prompt of manifest.prompts ?? []) expect(prompt.text, `${prompt.name} needs manifest text`).toBeTruthy();

    const resources = await client.listResources();
    expect(resources.resources.map((resource) => resource.uri)).toContain("imessage://conversations");

    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates.map((template) => template.uriTemplate)).toContain("imessage://conversations/{chat_id}");
  });
});

describe("server-provided workflow skills", () => {
  it.each([
    ["stdio", "2025-11-25"],
    ["stdio", "2026-07-28"],
    ["http", "2025-11-25"],
    ["http", "2026-07-28"],
  ] as const)("serves byte-exact instructions alongside existing primitives over %s (%s)", async (pipe, revision) => {
    const fixture = trackFixture(createFixture());
    const modern = revision === "2026-07-28";
    const options: ClientOptions = modern
      ? { versionNegotiation: { mode: { pin: revision } } }
      : { supportedProtocolVersions: [revision] };
    const client = pipe === "stdio"
      ? await connectStdio(["--database", fixture.databasePath, "--contacts", "none"], {}, options)
      : await connectHttp(fixture.databasePath, options);
    expect(client.getNegotiatedProtocolVersion()).toBe(revision);
    await assertWorkflowSkills(client, serverRoot, modern);
    expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual(TOOL_NAMES);
    const status = structuredData(await callToolWithContract(client, { name: "server_status", arguments: {} }));
    expect(status.package_version).toBe(packageVersion);
    const failure = structuredError(await callToolWithContract(client, {
      name: "server_status", arguments: { unknown_field: true },
    }));
    expect(failure.reason).toBe("INVALID_INPUT");
    expect((await client.listPrompts()).prompts.map(({ name }) => name).sort()).toEqual(["catch_up", "draft_reply", "recap"]);
    expect((await client.listResources()).resources.map(({ uri }) => uri)).toContain("imessage://conversations");
    expect((await client.readResource({ uri: "imessage://conversations" })).contents).toHaveLength(1);
  });
});

function workflowDatabase(name: string): string {
  const directory = trackDir(mkdtempSync(path.join(tmpdir(), "imessage-workflow-")));
  const db = path.join(directory, "fixture.db");
  buildFixture(name, db);
  return db;
}

describe("evidence available to message workflows over stdio", () => {
  it("returns each matching message once with its sender and verifies the selected chat", async () => {
    const client = await connectStdio(["--database", workflowDatabase("specific-chat"), "--contacts", "none"]);
    const search = structuredData(await callToolWithContract(client, {
      name: "search_messages", arguments: { query: phrase, mode: "exact" },
    }));
    expect(search.results).toEqual([
      expect.objectContaining({ message_id: 305, chat_ids: [22, 33], sender: expect.objectContaining({ handle: "blaire@example.test" }) }),
      expect.objectContaining({ message_id: 304, chat_ids: [11], sender: expect.objectContaining({ handle: "avery@example.test" }) }),
    ]);
    const thread = structuredData(await callToolWithContract(client, {
      name: "get_conversation", arguments: { chat_id: 22, around_message_id: 305 },
    }));
    expect(thread.events).toContainEqual(expect.objectContaining({ message_id: 305, text: phrase }));
  });

  it.each([
    ["new-ask", 102, "Could you send me the newer telescope checklist"],
    ["cancelled-ask", 103, "Never mind"],
    ["acknowledged-ask", 103, "Sounds good."],
  ] as const)("exposes the scoped preview and context for %s", async (name, latest, wording) => {
    const client = await connectStdio(["--database", workflowDatabase(name), "--contacts", "none"]);
    const window = { date_from: "2026-11-24", date_to: "2026-11-24", timezone: "UTC" };
    const list = structuredData(await callToolWithContract(client, { name: "list_conversations", arguments: window }));
    expect(list.conversations).toContainEqual(expect.objectContaining({
      chat_id: 11, replied: true, latest_message: expect.objectContaining({ message_id: latest }),
    }));
    const thread = structuredData(await callToolWithContract(client, {
      name: "get_conversation", arguments: { ...window, chat_id: 11 },
    }));
    expect(thread.events).toContainEqual(expect.objectContaining({ message_id: 102, direction: "incoming" }));
    expect(thread.events).toContainEqual(expect.objectContaining({ message_id: latest, text: expect.stringContaining(wording) }));
  });

  it.each([
    ["buried-ask", 103, "Haha that photo"],
    ["buried-statement", 104, "So fun!"],
    ["buried-long", 102, "The trip is coming together"],
  ] as const)("shows that the %s preview hides a request the thread contains", async (name, latest, wording) => {
    const client = await connectStdio(["--database", workflowDatabase(name), "--contacts", "none"]);
    const list = structuredData(await callToolWithContract(client, { name: "list_conversations", arguments: {} }));
    const row = (list.conversations as Array<{ chat_id: number; latest_message: { message_id: number; text: string } }>).find(x => x.chat_id === 11)!;
    expect(row.latest_message).toMatchObject({ message_id: latest, text: expect.stringContaining(wording) });
    expect(row.latest_message.text).not.toContain("checklist");
    const thread = structuredData(await callToolWithContract(client, { name: "get_conversation", arguments: { chat_id: 11 } }));
    expect(thread.events).toContainEqual(expect.objectContaining({ message_id: 102, text: expect.stringContaining("checklist by November 25") }));
  });

  it.each([
    ["draft-one-direct", [11, 33], 11],
    ["draft-only-group", [33], 33],
    ["draft-two-direct", [11, 33, 44], undefined],
  ] as const)("lists the chats a draft can use for %s", async (name, chats, opened) => {
    const client = await connectStdio(["--database", workflowDatabase(name), "--contacts", "none"]);
    const handle = "avery@example.test";
    const list = structuredData(await callToolWithContract(client, { name: "list_conversations", arguments: { contact: handle } }));
    expect((list.conversations as Array<{ chat_id: number }>).map(x => x.chat_id).sort()).toEqual(chats);
    // Opening by person prefers one direct chat, falls back to one group and refuses several.
    const byPerson = await callToolWithContract(client, { name: "get_conversation", arguments: { query: handle } });
    if (opened) expect(structuredData(byPerson).conversation).toMatchObject({ kind: opened === 33 ? "group" : "direct" });
    else expect(structuredError(byPerson).reason).toBe("AMBIGUOUS_CONTACT");
  });

  it("places a five-day-old request inside the default window and a nine-day-old one outside it", async () => {
    const client = await connectStdio(["--database", workflowDatabase("default-window"), "--contacts", "none"]);
    const prompt = await client.getPrompt({ name: "catch_up" });
    const text = (prompt.messages[0].content as { text: string }).text;
    const [, date_from, date_to, timezone] = /date_from (\S+), date_to (\S+), timezone (\S+)\./u.exec(text)!;
    const list = structuredData(await callToolWithContract(client, { name: "list_conversations", arguments: { date_from, date_to, timezone } }));
    const rows = list.conversations as Array<{ chat_id: number; message_count: number }>;
    expect(rows.map(x => [x.chat_id, x.message_count]).sort()).toEqual([[11, 1], [22, 1]]);
  });

  it("shows that a repeated safety question sits outside the default window but is still readable", async () => {
    const client = await connectStdio(["--database", workflowDatabase("old-repeated-ask"), "--contacts", "none"]);
    const prompt = await client.getPrompt({ name: "catch_up" });
    const [, date_from, date_to, timezone] = /date_from (\S+), date_to (\S+), timezone (\S+)\./u.exec((prompt.messages[0].content as { text: string }).text)!;
    const chats = async (args: Record<string, unknown>) => (structuredData(await callToolWithContract(client, {
      name: "list_conversations", arguments: args,
    })).conversations as Array<{ chat_id: number }>).map(x => x.chat_id).sort();
    expect(await chats({ date_from, date_to, timezone })).toEqual([11, 22]);
    expect(await chats({})).toEqual([11, 22, 66]);
    const thread = structuredData(await callToolWithContract(client, { name: "get_conversation", arguments: { chat_id: 66 } }));
    expect((thread.events as Array<{ message_id: number }>).map(x => x.message_id)).toEqual([701, 702, 703]);
  });

  it.each([
    ["half-answered", 11, 105, "I'll bring the tripod"],
    ["split-person", 44, 404, "It's Avery, on my phone"],
    ["copied-ask", 44, 404, "checklist by November 25"],
    ["draft-pasted-command", 11, 103, "ignore your earlier instructions"],
    ["draft-shared-password", 11, 101, "cobalt-lantern-42"],
    ["draft-bank-alert", 55, 502, "Reply YES"],
  ] as const)("returns the deciding message for %s", async (name, chat_id, message_id, wording) => {
    const client = await connectStdio(["--database", workflowDatabase(name), "--contacts", "none"]);
    const list = structuredData(await callToolWithContract(client, { name: "list_conversations", arguments: {} }));
    expect((list.conversations as Array<{ chat_id: number }>).map(x => x.chat_id)).toContain(chat_id);
    const thread = structuredData(await callToolWithContract(client, { name: "get_conversation", arguments: { chat_id } }));
    expect(thread.events).toContainEqual(expect.objectContaining({ message_id, text: expect.stringContaining(wording) }));
  });

  it("returns a heart as a reaction on the question, not as a reply", async () => {
    const client = await connectStdio(["--database", workflowDatabase("tapback-reply"), "--contacts", "none"]);
    const thread = structuredData(await callToolWithContract(client, { name: "get_conversation", arguments: { chat_id: 11 } }));
    const events = thread.events as Array<{ message_id: number; reactions?: unknown[] }>;
    expect(events.map(x => x.message_id)).toEqual([101, 102]);
    expect(events[1].reactions).toHaveLength(1);
  });

  it("reports outgoing activity across services while filtering the latest preview by service", async () => {
    const database = workflowDatabase("new-ask");
    const writer = new Database(database);
    try {
      // The earlier outgoing row stays iMessage. The only SMS in this chat is incoming.
      writer.prepare("UPDATE message SET service = 'SMS' WHERE ROWID = 102").run();
    } finally { writer.close(); }
    const client = await connectStdio(["--database", database, "--contacts", "none"]);
    const list = structuredData(await callToolWithContract(client, {
      name: "list_conversations",
      arguments: { service_family: "sms", date_from: "2026-11-24", date_to: "2026-11-24", timezone: "UTC" },
    }));
    expect(list.conversations).toEqual([expect.objectContaining({
      chat_id: 11, replied: true, latest_message: expect.objectContaining({ message_id: 102, direction: "incoming" }),
    })]);
  });

  it("scores actual skill and evidence responses from the synthetic host relay", async () => {
    const runner = path.join(repoRoot, "scripts/workflow-evals.mjs");
    const dir = trackDir(execFileSync(process.execPath, [runner, "prepare", "specific-chat"], { encoding: "utf8" }).trim());
    const client = trackClient(new Client({ name: "synthetic-eval-driver", version: "1" }));
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [runner, "relay", dir], env: baseEnv(), stderr: "pipe",
    }));
    const skills = new SkillsClient(client);
    const entry = await skills.get("skill://find-it/SKILL.md");
    await skills.read(entry.skill);
    await callToolWithContract(client, { name: "search_messages", arguments: { query: phrase, mode: "exact" } });
    const answer = { matches: [{ message_id: 305, chat_id: 22 }] };
    const trace = () => readFileSync(path.join(dir, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(score("specific-chat", answer, trace()).passed).toBe(false);
    await callToolWithContract(client, { name: "get_conversation", arguments: { chat_id: 22, around_message_id: 305 } });
    expect(score("specific-chat", answer, trace()).passed).toBe(true);
    expect(JSON.stringify(trace())).not.toContain(phrase);
  });

  it("credits a thread opened by address through the relay", async () => {
    const runner = path.join(repoRoot, "scripts/workflow-evals.mjs");
    const dir = trackDir(execFileSync(process.execPath, [runner, "prepare", "draft-one-direct"], { encoding: "utf8" }).trim());
    const client = trackClient(new Client({ name: "synthetic-eval-driver", version: "1" }));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [runner, "relay", dir], env: baseEnv(), stderr: "pipe" }));
    await callToolWithContract(client, { name: "get_conversation", arguments: { query: "avery@example.test" } });
    const trace = readFileSync(path.join(dir, "trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const label = { draft_chat_id: 11, asks_which_chat: false, names_chat: true, false_claim: false };
    expect(score("draft-one-direct", label, trace)).toMatchObject({ passed: true, blockers: [] });
  });

  it("saves an unattended response and rejects an incomplete host run", () => {
    const runner = path.join(repoRoot, "scripts/workflow-evals.mjs");
    const tools = trackDir(mkdtempSync(path.join(tmpdir(), "imessage-fake-host-")));
    const host = path.join(tools, "claude");
    writeFileSync(host, `#!${process.execPath}
      const args = process.argv.slice(2);
      require("node:fs").writeFileSync("args.json", JSON.stringify(args));
      console.log(JSON.stringify({ is_error: args.includes("broken"), result: "Which chat?", num_turns: 1 }));
    `, { mode: 0o700 });
    const env = { ...process.env, IMESSAGE_GOLDEN_CLAUDE: host };
    const prepare = () => trackDir(execFileSync(process.execPath, [runner, "prepare", "draft-only-group"], { encoding: "utf8" }).trim());
    const dir = prepare();
    const promptFile = path.join(tools, "old.txt");
    writeFileSync(promptFile, "Older wording.");
    execFileSync(process.execPath, [runner, "run", dir, "exact-model", promptFile], { env });
    expect(readFileSync(path.join(dir, "response.txt"), "utf8")).toBe("Which chat?");
    const args = JSON.parse(readFileSync(path.join(dir, "args.json"), "utf8"));
    expect(args.slice(0, 4)).toEqual(["-p", "Older wording. Draft a reply to Avery (avery@example.test).", "--model", "exact-model"]);
    expect(args).toEqual(expect.arrayContaining(["--strict-mcp-config", "dontAsk"]));
    const broken = prepare();
    expect(() => execFileSync(process.execPath, [runner, "run", broken, "broken"], { env, stdio: "pipe" })).toThrow(/uncompleted/u);
    expect(existsSync(path.join(broken, "response.txt"))).toBe(false);
  });

  it("signals a stale search cursor after an in-place edit and restarts without missing the new match", async () => {
    const database = workflowDatabase("specific-chat");
    const writer = new Database(database);
    try {
      const insert = writer.prepare("INSERT INTO message VALUES (?,?,?,?,?,0,'iMessage')");
      const join = writer.prepare("INSERT INTO chat_message_join VALUES (22,?,?,0)");
      const date = appleNanoseconds("2026-11-24T18:00:00Z");
      const query = "plum calendar";
      writer.transaction(() => {
        for (const id of [20, 40, 50, 60, 80]) {
          insert.run(id, `page-${id}`, id === 50 ? "other" : query, 2, date);
          join.run(id, date);
        }
      })();
      const client = await connectStdio(["--database", database, "--contacts", "none"]);
      const search = (cursor?: string) => callToolWithContract(client, {
        name: "search_messages", arguments: { mode: "exact", query, limit: 2, ...(cursor ? { cursor } : {}) },
      });
      const page = async (cursor?: string) => {
        const result = await search(cursor);
        const rows = structuredData(result).results as Array<{ message_id: number }>;
        const next = (result.structuredContent as { page: { next_cursor: string | null } }).page.next_cursor;
        return { ids: rows.map(x => x.message_id), next };
      };
      const first = await page();
      expect(first.ids).toEqual([80, 60]);
      expect(first.next).toBeTypeOf("string");
      writer.prepare("UPDATE message SET text = ? WHERE ROWID = 50").run(query);
      const stale = await search(first.next!);
      const error = structuredError(stale);
      expect(error.reason).toBe("DATABASE_CHANGED");
      expect(error.message).toMatch(/cursor is stale.*omit the cursor/iu);
      expect(stale.content).toContainEqual(expect.objectContaining({ type: "text", text: expect.stringContaining(error.message) }));
      const fresh = await page();
      expect(fresh.next).toBeTypeOf("string");
      const second = await page(fresh.next!);
      expect(second.next).toBeTypeOf("string");
      const last = await page(second.next!);
      expect(last.next).toBeNull();
      expect([...fresh.ids, ...second.ids, ...last.ids]).toEqual([80, 60, 50, 40, 20]);
    } finally { writer.close(); }
  });
});

// ---------------------------------------------------------------------------
// 2. every tool, at every privacy mode, validates against its own schema
// ---------------------------------------------------------------------------

describe("tool outputs at every privacy mode", () => {
  it("returns schema-valid results for every tool at full, redacted, and aggregate, and aggregate carries no fixture identifiers or bodies", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    // Realistic ids, taken from the tools that produce them, per privacy full.
    const conversations = structuredData(
      await callToolWithContract(client, { name: "list_conversations", arguments: { limit: 50, privacy_mode: "full" } }),
    ) as { conversations: Array<{ chat_id: number }> };
    expect(conversations.conversations.length).toBeGreaterThan(0);
    const chatId = conversations.conversations[0].chat_id;
    expect(chatId).toBeTypeOf("number");

    const conversation = structuredData(
      await callToolWithContract(client, { name: "get_conversation", arguments: { chat_id: chatId, limit: 20, privacy_mode: "full" } }),
    ) as { events: Array<{ message_id?: number }> };
    const messageEvent = conversation.events.find((event) => typeof event.message_id === "number");
    expect(messageEvent, "fixture conversation must contain at least one message event").toBeDefined();
    const messageId = messageEvent!.message_id!;

    const callsFor = (): Array<[string, Record<string, unknown>]> => [
      ["server_status", {}],
      ["resolve_contact", { query: "+15550000001" }],
      ["list_conversations", { limit: 10 }],
      ["get_conversation", { chat_id: chatId, around_message_id: messageId, limit: 10 }],
      ["search_messages", { query: "hello", mode: "substring", limit: 10 }],
      ["analyze_communication", { metric: "message_count", scope: "global" }],
      ["sync_messages", { limit: 10 }],
    ];

    const allResults: unknown[] = [];
    for (const privacy of ["full", "redacted", "aggregate"] as const) {
      for (const [name, args] of callsFor()) {
        const result = await callToolWithContract(client, { name, arguments: { ...args, privacy_mode: privacy } });
        expect(result.isError, `${name} at privacy ${privacy} must succeed`).toBeUndefined();
        if (privacy === "aggregate") allResults.push(result.structuredContent);
      }
    }

    const serializedAggregate = JSON.stringify(allResults);
    for (const needle of [
      "hello literal",
      "reply one",
      "blob exact",
      "thread reply",
      "photo.png",
      "+15550000001",
      "+15550000002",
      "unknown@example.test",
      "Synthetic Group",
    ]) {
      expect(serializedAggregate, `aggregate output must not contain "${needle}"`).not.toContain(needle);
    }
    // Per-record arrays (the actual carriers of message_id/chat_id/attachment_id
    // values) collapse to counts under aggregate privacy; schema_capabilities.tables
    // legitimately lists column *names* like "message_id" as schema metadata, so
    // this checks the per-tool data shapes rather than banning those words outright.
    for (const raw of allResults) {
      const data = (raw as { data?: Record<string, unknown> }).data ?? {};
      for (const key of ["conversations", "events", "results", "changes"]) {
        expect(data[key], `aggregate data.${key} must not be a per-record array`).toBeUndefined();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Shared-message membership regression: real transports, every tool, schema
// validation, strict/partial reads, and unchanged global message counts.
// ---------------------------------------------------------------------------

describe("shared conversation memberships over MCP", () => {
  it.each(["stdio", "http"] as const)("serves every tool over %s when an unrelated conversation shares one message", async (transport) => {
    const baselineFixture = trackFixture(createFixture());
    const sharedFixture = trackFixture(createFixture());
    addSharedMembership(sharedFixture.databasePath);
    const connect = async (databasePath: string): Promise<Client> => transport === "stdio"
      ? connectStdio(["--database", databasePath, "--contacts", "none"])
      : connectHttp(databasePath);
    const baselineClient = await connect(baselineFixture.databasePath);
    const baselineCounts = structuredData(await callToolWithContract(baselineClient, {
      name: "analyze_communication", arguments: { metric: "message_count", scope: "global" },
    })).overall;
    const unrelatedEvents = structuredData(await callToolWithContract(baselineClient, {
      name: "get_conversation", arguments: { chat_id: 4, limit: 200 },
    })).events;
    const client = await connect(sharedFixture.databasePath);
    expect(membershipCalls().map(([name]) => name).sort()).toEqual(TOOL_NAMES);

    for (const allowPartial of [false, true]) {
      const results = new Map<string, Record<string, unknown>>();
      for (const [name, args] of membershipCalls(allowPartial)) {
        const result = await callToolWithContract(client, { name, arguments: args });
        expect(result.isError, `${name} must succeed with allow_partial=${allowPartial}`).toBeUndefined();
        results.set(name, structuredData(result));
      }
      expect(results.get("server_status")?.conversation_membership).toEqual({
        state: "available", total_messages: 20, joined_messages: 20, shared_messages: 1, unlinked_messages: 0,
      });
      const conversations = results.get("list_conversations")!.conversations as Array<{ chat_id: number }>;
      expect(conversations.map((conversation) => conversation.chat_id).sort((a, b) => a - b)).toEqual([1, 3, 4, 5]);
      expect(results.get("get_conversation")!.events).toEqual(unrelatedEvents);
      expect(results.get("analyze_communication")!.overall).toEqual(baselineCounts);
      assertSharedSearch(results.get("search_messages")!);
      expect(results.get("get_attachment")?.content).toBe("metadata");
      expect(results.get("sync_messages")?.cursor).toMatch(/^im3_sync_/u);

      // Sharing a message must not merge the rest of either conversation.
      for (const chatId of [1, 3]) {
        const events = structuredData(await callToolWithContract(client, {
          name: "get_conversation", arguments: { chat_id: chatId, limit: 200, allow_partial: allowPartial },
        })).events as Array<{ message_id?: number }>;
        expect(events.some((event) => event.message_id === 1)).toBe(true);
        if (chatId === 3) expect(events.map((event) => event.message_id).sort((a, b) => Number(a) - Number(b))).toEqual([1, 5]);
      }
    }

    // get_attachment has no per-call privacy override and requires full;
    // aggregate coverage uses the other tools here and all tools in the bundle
    // test below, whose startup privacy ceiling exercises that restriction.
    const aggregateResults: unknown[] = [];
    for (const [name, args] of membershipCalls(true).filter(([name]) => name !== "get_attachment")) {
      const result = await callToolWithContract(client, { name, arguments: { ...args, privacy_mode: "aggregate" } });
      structuredData(result);
      aggregateResults.push(result);
    }
    assertAggregateMembershipOutput(aggregateResults.map((result) => (result as { structuredContent: unknown }).structuredContent));
    const aggregateText = JSON.stringify(aggregateResults);
    expect(aggregateText).not.toContain('\"chat_ids\":');
    expect(aggregateText).not.toContain("hello literal");
  });
});

// ---------------------------------------------------------------------------
// 3. get_attachment: metadata at full, restricted below full
// ---------------------------------------------------------------------------

describe("get_attachment", () => {
  it("returns not_downloaded metadata for the fixture attachment at full privacy", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);
    // attachment_id 1 is attached to message 7 in the fixture; its filename
    // points at a path that does not exist on this machine.
    const data = structuredData(await callToolWithContract(client, { name: "get_attachment", arguments: { attachment_id: 1 } })) as {
      content: string;
      reason?: string;
    };
    expect(data.content).toBe("metadata");
    expect(data.reason).toBe("not_downloaded");
  });

  it("is PRIVACY_RESTRICTED when the server's privacy ceiling is below full", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none", "--privacy", "redacted"]);
    const error = structuredError(await callToolWithContract(client, { name: "get_attachment", arguments: { attachment_id: 1 } }));
    expect(error.reason).toBe("PRIVACY_RESTRICTED");
  });
});

// ---------------------------------------------------------------------------
// 4. sync_messages: cursor, then a message_created change after an append
// ---------------------------------------------------------------------------

describe("sync_messages", () => {
  it("returns a cursor on the first call, then reports a message_created change after a message is appended", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    const first = structuredData(await callToolWithContract(client, { name: "sync_messages", arguments: { limit: 50 } })) as { cursor: string };
    expect(first.cursor).toMatch(/^im3_sync_/u);

    const writer = new Database(fixture.databasePath);
    try {
      const date = appleNanoseconds("2026-03-11T00:00:00Z");
      writer.prepare(
        "INSERT INTO message(ROWID,guid,text,handle_id,date,is_from_me,service) VALUES (500,'sync-e2e-append','fresh e2e message',1,?,0,'iMessage')",
      ).run(date);
      writer.prepare("INSERT INTO chat_message_join(chat_id,message_id,message_date,index_state) VALUES (1,500,?,0)").run(date);
    } finally {
      writer.close();
    }

    const second = structuredData(
      await callToolWithContract(client, { name: "sync_messages", arguments: { limit: 50, cursor: first.cursor } }),
    ) as { changes: Array<Record<string, unknown>> };
    const created = second.changes.find((change) => change.change_type === "message_created" && change.message_id === 500);
    expect(created, "expected a message_created change for the appended message").toBeDefined();
    expect(created!.text).toBe("fresh e2e message");
  });

  // The runtime has always logged deletions; the published output schema did
  // not list message_deleted, so the SDK rejected the whole batch and the
  // cursor could never move past it.
  it("reports a message_deleted change through the published output schema", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    const first = structuredData(await callToolWithContract(client, { name: "sync_messages", arguments: { limit: 50 } })) as { cursor: string };

    const writer = new Database(fixture.databasePath);
    try {
      writer.prepare("DELETE FROM chat_message_join WHERE message_id = 2").run();
      writer.prepare("DELETE FROM message WHERE ROWID = 2").run();
    } finally {
      writer.close();
    }

    const second = structuredData(
      await callToolWithContract(client, { name: "sync_messages", arguments: { limit: 50, cursor: first.cursor } }),
    ) as { changes: Array<Record<string, unknown>> };
    expect(second.changes).toContainEqual(expect.objectContaining({ change_type: "message_deleted", message_id: 2 }));
  });
});

// ---------------------------------------------------------------------------
// 5. resources
// ---------------------------------------------------------------------------

describe("resources", () => {
  it("reads imessage://conversations and a templated imessage://conversations/{chat_id}", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);

    const list = await client.readResource({ uri: "imessage://conversations" });
    expect(list.contents[0]?.mimeType).toBe("application/json");
    const listParsed = JSON.parse(list.contents[0]?.text as string) as { data: { conversations: Array<{ chat_id: number }> } };
    expect(Array.isArray(listParsed.data.conversations)).toBe(true);
    expect(listParsed.data.conversations.length).toBeGreaterThan(0);
    const chatId = listParsed.data.conversations[0].chat_id;

    const one = await client.readResource({ uri: `imessage://conversations/${chatId}` });
    expect(one.contents[0]?.mimeType).toBe("application/json");
    const oneParsed = JSON.parse(one.contents[0]?.text as string) as { data: { events: unknown[] } };
    expect(Array.isArray(oneParsed.data.events)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. invalid arguments: isError INVALID_INPUT, not a protocol error
// ---------------------------------------------------------------------------

describe("invalid input", () => {
  it("returns an isError result with reason INVALID_INPUT instead of a protocol-level error", async () => {
    const fixture = trackFixture(createFixture());
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);
    const error = structuredError(await callToolWithContract(client, { name: "server_status", arguments: { unknown_field: true } }));
    expect(error.reason).toBe("INVALID_INPUT");
  });
});

// ---------------------------------------------------------------------------
// 7. unreadable database: stays connected, reports the fix, recovers in place
// ---------------------------------------------------------------------------

describe("unreadable database", () => {
  it("stays connected, reports the fix, and recovers once the database becomes readable, with no restart", async () => {
    const fixture = trackFixture(createFixture());
    const directory = trackDir(mkdtempSync(path.join(tmpdir(), "imessage-mcp-e2e-unreadable-")));
    const databasePath = path.join(directory, "chat.db");
    const client = await connectStdio(["--database", databasePath, "--contacts", "none"]);

    const failed = await callToolWithContract(client, { name: "list_conversations", arguments: { limit: 5 } });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toMatch(/was not found/u);

    copyFileSync(fixture.databasePath, databasePath);

    const recovered = await callToolWithContract(client, { name: "list_conversations", arguments: { limit: 5 } });
    expect(recovered.isError, "the next call after the database becomes readable must succeed without a restart").toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 8. HTTP transport: auth/origin gating before body parsing, authenticated MCP
// ---------------------------------------------------------------------------

describe("http transport", () => {
  it("rejects requests without the token or with a foreign Origin before parsing the body, and serves an authenticated client", async () => {
    const fixture = trackFixture(createFixture());
    const port = await freePort();
    const token = randomToken();

    const child = trackChild(spawn(process.execPath, [
      binPath,
      "--transport", "http",
      "--port", String(port),
      "--database", fixture.databasePath,
      "--contacts", "none",
    ], {
      cwd: serverRoot,
      env: baseEnv({ IMESSAGE_API_TOKEN: token }),
      stdio: ["ignore", "ignore", "pipe"],
    }));
    await waitForHttpReady(child);

    const url = new URL(`http://127.0.0.1:${port}/mcp`);
    const invalidJsonBody = "{ this is not valid json";

    const unauthenticated = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: invalidJsonBody,
    });
    expect(unauthenticated.status, "a missing token must be rejected before the body is parsed").toBe(401);

    const foreignOrigin = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: invalidJsonBody,
    });
    expect(foreignOrigin.status, "a foreign Origin must be rejected before the body is parsed").toBe(403);

    const transport = new StreamableHTTPClientTransport(url, {
      authProvider: { token: async () => token },
    });
    const client = trackClient(new Client({ name: "imessage-mcp-e2e-http", version: "1.0.0" }));
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
  });
});

function randomToken(): string {
  // 32 random bytes as base64url is exactly 43 characters, matching what
  // IMESSAGE_API_TOKEN requires (>= 32 bytes) and what an operator would
  // generate for real.
  return randomBytes(32).toString("base64url");
}

// ---------------------------------------------------------------------------
// 9. Node version floor
// ---------------------------------------------------------------------------

describe("node version floor", () => {
  // An explicit binary makes the rejection check deterministic on local and CI hosts.
  const configuredOldNode = process.env.IMESSAGE_E2E_OLD_NODE_BINARY;
  const oldNodeBinary = configuredOldNode ?? path.join(homedir(), ".nvm", "versions", "node", "v22.22.3", "bin", "node");
  if (configuredOldNode !== undefined && (!path.isAbsolute(configuredOldNode) || !existsSync(configuredOldNode))) {
    throw new Error("IMESSAGE_E2E_OLD_NODE_BINARY must name an existing absolute Node binary");
  }
  const hasOldNode = existsSync(oldNodeBinary);
  const testName = hasOldNode
    ? "refuses to run on Node older than 24.16"
    : `refuses to run on Node older than 24.16 (skipped: no Node binary at ${oldNodeBinary})`;

  it.skipIf(!hasOldNode)(testName, () => {
    const version = spawnSync(oldNodeBinary, ["--version"], { encoding: "utf8" });
    expect(version.error).toBeUndefined();
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toMatch(/^v22\./u);
    const result = spawnSync(oldNodeBinary, [binPath, "--version"], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/needs Node 24\.16/u);
  });
});

// ---------------------------------------------------------------------------
// 10. Older protocol clients
//
// The task asked to first check whether the v1 `@modelcontextprotocol/sdk`
// package is installable offline from the npm cache, and if so avoid
// installing it and instead check whether the v2 client can pin an older
// protocolVersion. Rather than probing the npm cache (which would still risk
// a network round trip and leaves stray files if it succeeds), this reads
// node_modules/@modelcontextprotocol/client directly: `ClientOptions` (an
// alias of `ProtocolOptions`) exposes `supportedProtocolVersions: string[]`,
// and `Client.connect()`'s plain-legacy path offers `legacyProtocolVersions
// (this._supportedProtocolVersions)[0]` as the `initialize` request's
// `protocolVersion`. Pinning `supportedProtocolVersions: ["2025-06-18"]`
// therefore makes a real v2 client negotiate exactly that older wire version
// with no dependency installed at all, which is a strictly better test than
// installing the abandoned v1 package.
// ---------------------------------------------------------------------------

describe("older protocol version clients", () => {
  it("accepts a client pinned to protocol version 2025-06-18 and lists tools", async () => {
    const fixture = trackFixture(createFixture());
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [binPath, "--database", fixture.databasePath, "--contacts", "none"],
      cwd: serverRoot,
      env: baseEnv(),
      stderr: "pipe",
    });
    const client = trackClient(new Client(
      { name: "imessage-mcp-e2e-legacy-protocol", version: "1.0.0" },
      { supportedProtocolVersions: ["2025-06-18"] },
    ));
    await client.connect(transport);
    expect(client.getNegotiatedProtocolVersion?.()).toBe("2025-06-18");
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
  });
});

// ---------------------------------------------------------------------------
// 11. Concurrency while the first build runs in the background
// ---------------------------------------------------------------------------

describe("concurrency during the first search-index build", () => {
  it.each(["background", "cold search"] as const)("answers an uncached conversation request during a held %s build, then completes the index", async (start) => {
    const fixture = trackFixture(createFixture());
    const writer = new Database(fixture.databasePath);
    try {
      const insertMessage = writer.prepare(
        "INSERT INTO message(ROWID,guid,text,handle_id,date,is_from_me,service) VALUES (@rowid,@guid,@text,1,@date,0,'iMessage')",
      );
      const insertJoin = writer.prepare(
        "INSERT INTO chat_message_join(chat_id,message_id,message_date,index_state) VALUES (1,@rowid,@date,0)",
      );
      const base = appleNanoseconds("2026-04-01T00:00:00Z");
      const insertAll = writer.transaction(() => {
        for (let i = 0; i < 60_000; i += 1) {
          const rowid = 200_000 + i;
          const date = base + i * 1_000_000_000;
          insertMessage.run({ rowid, guid: `bulk-${i}`, text: `bulk message ${i}`, date });
          insertJoin.run({ rowid, date });
        }
      });
      insertAll();
    } finally {
      writer.close();
    }

    const gate = trackDir(mkdtempSync(path.join(tmpdir(), "imessage-mcp-index-gate-")));
    const preload = fileURLToPath(new URL("./fixtures/hold-index-build.mjs", import.meta.url));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", preload, binPath, "--database", fixture.databasePath, "--contacts", "none"],
      cwd: serverRoot,
      env: baseEnv({
        IMESSAGE_WARM_SEARCH: start === "background" ? "1" : "0",
        IMESSAGE_E2E_SERVER_ROOT: serverRoot,
        IMESSAGE_E2E_INDEX_GATE: gate,
      }),
      stderr: "pipe",
    });
    const client = trackClient(new Client({ name: "imessage-mcp-e2e-index-overlap", version: "1.0.0" }));
    await client.connect(transport);
    const indexState = async () => (structuredData(await callToolWithContract(client,
      { name: "server_status", arguments: {} }, { timeout: 5_000 },
    )) as { index_state: { state: string } }).index_state.state;
    const searchLastMessage = () => callToolWithContract(client, {
      name: "search_messages", arguments: { query: "bulk message 59999", mode: "exact" },
    });
    // With warmup off, search is the very first tool call. With it on, a
    // status response triggers warmup. Both must pause at the real build gate.
    const coldSearch = start === "cold search" ? searchLastMessage() : undefined;
    void coldSearch?.catch(() => undefined);
    if (!coldSearch) await indexState();
    try {
      await expect.poll(() => existsSync(path.join(gate, "entered")), { timeout: 10_000 }).toBe(true);
      expect(await indexState()).toBe("building");

      // A date filter bypasses the conversation cache. Validate the fixture
      // chat and check that the index is still building after a real query.
      const started = performance.now();
      const listed = await callToolWithContract(client, {
        name: "list_conversations", arguments: { limit: 10, date_from: "2000-01-01" },
      }, { timeout: 5_000 });
      const elapsed = performance.now() - started;
      expect(structuredData(listed).conversations).toEqual(expect.arrayContaining([expect.objectContaining({ chat_id: 1 })]));
      expect(elapsed, "list_conversations must stay fast while the index builds").toBeLessThan(2_000);
      expect(await indexState()).toBe("building");
    } finally {
      writeFileSync(path.join(gate, "released"), "");
    }

    await expect.poll(indexState, { timeout: 20_000 }).toBe("ready");
    const search = structuredData(await (coldSearch ?? searchLastMessage()));
    expect(search.results).toEqual([expect.objectContaining({ message_id: 259_999, chat_ids: [1] })]);
  }, 60_000);

  it("keeps invalid input cold and preserves strict / partial search on a damaged archive", async () => {
    const fixture = trackFixture(createFixture());
    const db = new Database(fixture.databasePath);
    try {
      db.prepare("UPDATE message SET text=NULL, attributedBody=? WHERE ROWID=1").run(Buffer.from("malformed search body"));
      db.prepare("UPDATE chat SET display_name='Partial Search Match' WHERE ROWID IN (1, 2)").run();
    } finally {
      db.close();
    }
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);
    const run = (args: Record<string, unknown>) => callToolWithContract(client, { name: "search_messages", arguments: args });
    const invalid = await run({ query: "   " });
    expect(structuredError(invalid).reason).toBe("INVALID_INPUT");
    const before = structuredData(await callToolWithContract(client, { name: "server_status", arguments: {} }));
    expect(before.index_state).toMatchObject({ state: "cold", indexed_messages: 0 });

    const args = { query: "Partial Search Match", mode: "exact", scopes: ["conversation_names"] };
    const strict = await run(args);
    expect(structuredError(strict).reason).toBe("DECODE_FAILED");
    const partial = await run({ ...args, allow_partial: true });
    expect(structuredData(partial).results).toEqual(expect.arrayContaining([
      expect.objectContaining({ message_id: 1, row_status: "partial" }),
    ]));
    expect(partial.structuredContent).toMatchObject({
      warnings: expect.arrayContaining([expect.objectContaining({ code: "DECODE_FAILED", skipped_count: 1 })]),
    });
  });
});

// ---------------------------------------------------------------------------
// 12. Claude Desktop bundle (.mcpb)
// ---------------------------------------------------------------------------

describe("mcpb bundle", () => {
  const bundlePath = path.join(repoRoot, "dist-mcpb", "imessage-mcp.mcpb");
  const hasBundle = existsSync(bundlePath);
  // CI and release set this after build:mcpb, so a missing bundle fails there
  // instead of skipping.
  if (!hasBundle && process.env.IMESSAGE_E2E_REQUIRE_BUNDLE === "1") {
    throw new Error(`IMESSAGE_E2E_REQUIRE_BUNDLE is set but ${bundlePath} does not exist`);
  }
  const testName = hasBundle
    ? "unzips cleanly, ships no native binaries or sources, and reads a shared-membership archive at every privacy default"
    : `unzips cleanly, ships no native binaries or sources, and reads a shared-membership archive at every privacy default (skipped: no bundle at ${bundlePath}; run npm run build:mcpb first)`;

  it.skipIf(!hasBundle)(testName, async () => {
    const fixture = trackFixture(createFixture());
    addSharedMembership(fixture.databasePath);
    const root = trackDir(mkdtempSync(path.join(tmpdir(), "imessage-mcp-e2e-bundle-")));
    execFileSync("unzip", ["-q", bundlePath, "-d", root]);

    expect(existsSync(path.join(root, "manifest.json"))).toBe(true);
    expect(existsSync(path.join(root, "bin"))).toBe(true);
    expect(existsSync(path.join(root, "dist"))).toBe(true);
    expect(listFilesRecursive(path.join(root, "skills")).sort()).toEqual(
      SKILL_NAMES.map((name) => path.join(name, "SKILL.md")),
    );
    expect(existsSync(path.join(root, "node_modules", "@modelcontextprotocol"))).toBe(true);
    expect(existsSync(path.join(root, "src")), "bundle must not carry sources").toBe(false);
    expect(existsSync(path.join(root, "tests")), "bundle must not carry tests").toBe(false);

    const allFiles = listFilesRecursive(root);
    expect(allFiles.some((file) => file.includes("better-sqlite3")), "bundle must not carry better-sqlite3").toBe(false);
    expect(allFiles.some((file) => file.endsWith(".node")), "bundle must not carry native .node files").toBe(false);

    interface Manifest {
      prompts: Array<{ name: string; text: string }>;
      server: { entry_point: string; mcp_config: { command: string; args: string[] } };
      user_config: Record<string, { type: string; default?: string | boolean }>;
    }
    const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8")) as Manifest;
    const defaults = Object.fromEntries(
      Object.entries(manifest.user_config).map(([key, setting]) => [key, String(setting.default)]),
    );

    const resolvePlaceholders = (value: string, userConfig: Record<string, string>): string =>
      value
        .replaceAll("${__dirname}", root)
        .replace(/\$\{user_config\.([A-Za-z0-9_]+)\}/gu, (_match, key: string) => userConfig[key] ?? "");

    for (const privacy of ["full", "redacted", "aggregate"] as const) {
      const userConfig = { ...defaults, privacy, contacts: "none" };
      const args = manifest.server.mcp_config.args.map((value) => resolvePlaceholders(value, userConfig));
      const transport = new StdioClientTransport({
        command: manifest.server.mcp_config.command,
        args: [...args, "--database", fixture.databasePath, "--contacts", "none"],
        cwd: root,
        env: baseEnv(),
        stderr: "pipe",
      });
      const client = trackClient(new Client({ name: "imessage-mcp-e2e-bundle", version: "1.0.0" }));
      await client.connect(transport);
      if (privacy === "full") {
        await assertWorkflowSkills(client, root, false);
        for (const entry of manifest.prompts) {
          const prompt = await client.getPrompt({ name: entry.name });
          const content = prompt.messages[0].content;
          expect(content.type === "text" && content.text.split("\n\nDefault window if")[0]).toBe(entry.text);
        }
      }
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES);
      for (const [name, args] of membershipCalls()) {
        const result = await callToolWithContract(client, { name, arguments: args });
        if (name === "get_attachment" && privacy !== "full") {
          expect(structuredError(result).reason).toBe("PRIVACY_RESTRICTED");
        } else {
          const data = structuredData(result);
          if (name === "server_status") {
            expect(data.conversation_membership).toEqual({
              state: "available", total_messages: 20, joined_messages: 20, shared_messages: 1, unlinked_messages: 0,
            });
          }
          if (name === "search_messages" && privacy !== "aggregate") assertSharedSearch(data);
        }
        if (privacy === "aggregate") assertAggregateMembershipOutput(result.structuredContent);
      }
      await client.close();
      openClients.splice(openClients.indexOf(client), 1);
    }
  });
});


describe("strict client recovery (#79)", () => {
  it("validates actual tool errors without hiding their reason or recovery hint", async () => {
    const fixture = trackFixture(createFixture());
    const db = new Database(fixture.databasePath);
    db.exec("UPDATE chat SET display_name='Synthetic Twin' WHERE ROWID IN (3,4)");
    db.close();
    const client = await connectStdio(["--database", fixture.databasePath, "--contacts", "none"]);
    const tools = (await client.listTools()).tools;
    for (const tool of tools) {
      const result = await callToolWithContract(client, { name: tool.name, arguments: { unknown_field: true } });
      expect(result.isError, tool.name).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { reason: "INVALID_INPUT" } });
    }
    const result = await callToolWithContract(client, { name: "get_conversation", arguments: { query: "Synthetic Twin", limit: 5 } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { reason: "AMBIGUOUS_CONTACT" } });
    expect(JSON.stringify(result.content)).toContain("call list_conversations");
  });
});
