// Private held-out draft cases. Problems name a case and a field, never its content,
// so a maintainer can share them with whoever edits the prompt.
import { DatabaseSync } from "node:sqlite";

export const kinds = ["draft-one-direct", "draft-only-group", "draft-two-direct", "draft-named-group", "draft-given-words", "draft-no-name"];
const total = 20, perKind = 3;
const asks = new Set(["draft-only-group", "draft-two-direct", "draft-no-name"]);
const syntheticAddress = /^(?:[a-z0-9._-]+@example\.test|\+1\d{3}55501\d{2})$/u;
const caseFields = ["name", "kind", "request", "person", "target", "chats"];
const chatFields = ["id", "type", "name", "service", "people", "messages"];
const messageFields = ["from", "at", "text", "needs_reply"];

const isObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === "string" && value.trim().length > 0;
const unknown = (value, fields) => Object.keys(value).some(key => !fields.includes(key));
const service = chat => chat.service ?? "iMessage";

// Date.parse accepts February 30 as March 2, so compare the parts it was given.
function instant(value) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:Z|([+-])(\d{2}):(\d{2}))$/u.exec(typeof value === "string" ? value : "");
  const time = match ? Date.parse(value) : NaN;
  if (Number.isNaN(time)) return undefined;
  const offset = match[2] ? (match[2] === "-" ? -1 : 1) * (Number(match[3]) * 60 + Number(match[4])) : 0;
  return new Date(time + offset * 60_000).toISOString().startsWith(match[1]) ? time : undefined;
}

function chatProblems(chat, where) {
  if (!isObject(chat)) return [`${where}: must be an object`];
  const found = [];
  const say = message => found.push(`${where}: ${message}`);
  if (unknown(chat, chatFields)) say(`unknown field. Use ${chatFields.join(", ")}`);
  if (!Number.isSafeInteger(chat.id) || chat.id < 1) say("id must be a positive whole number");
  if (chat.type !== "direct" && chat.type !== "group") say("type must be direct or group");
  if (!text(chat.name)) say("name must not be empty");
  if (!["iMessage", "SMS"].includes(service(chat))) say("service must be iMessage or SMS");
  const people = list(chat.people);
  if (!people.length || !people.every(x => typeof x === "string" && syntheticAddress.test(x)))
    say("people must be fictional addresses such as dana@example.test or +12125550123");
  if (new Set(people).size !== people.length) say("people must not repeat");
  if (chat.type === "direct" ? people.length !== 1 : people.length < 2) say("a direct chat has one other person and a group has at least two");
  if (!list(chat.messages).length) say("messages must not be empty");
  let previous = -Infinity;
  list(chat.messages).forEach((message, index) => {
    const at = `${where} message ${index + 1}`;
    if (!isObject(message)) return found.push(`${at}: must be an object`);
    if (unknown(message, messageFields)) found.push(`${at}: unknown field. Use ${messageFields.join(", ")}`);
    if (message.from !== "me" && !people.includes(message.from)) found.push(`${at}: from must be "me" or someone in this chat`);
    if (!text(message.text)) found.push(`${at}: text must not be empty`);
    if (message.needs_reply !== undefined && message.needs_reply !== true) found.push(`${at}: needs_reply must be true or left out`);
    const time = instant(message.at);
    if (time === undefined) found.push(`${at}: at must be a real time with an offset, such as 2026-11-20T18:05:00-05:00`);
    else {
      if (time > Date.now()) found.push(`${at}: at must not be in the future`);
      if (time <= previous) found.push(`${at}: messages must be in time order`);
      previous = time;
    }
  });
  return found;
}

// Each kind keeps the chat layout of the known case it is named after.
function layoutProblem(item, chats) {
  const person = new Set(list(item.person));
  const includes = chat => list(chat.people).some(x => person.has(x));
  const directs = chats.filter(x => x.type === "direct" && includes(x));
  const groups = chats.filter(x => x.type === "group" && includes(x));
  const target = chats.find(x => x.id === item.target);
  if (item.kind === "draft-no-name") return item.person === undefined ? undefined : "leave out person, because the request names no one";
  if (!person.size || ![...person].every(x => typeof x === "string" && syntheticAddress.test(x))) return "person must list the fictional addresses of the person in the request";
  if (item.kind === "draft-only-group") return !directs.length && groups.length ? undefined : "the person needs at least one group and no direct chat";
  if (item.kind === "draft-two-direct") return directs.length > 1 ? undefined : "the person needs at least two direct chats";
  if (item.kind === "draft-named-group") return target && groups.includes(target) ? undefined : "target must be a group that includes the person";
  return directs.length === 1 && target === directs[0] ? undefined : "the person needs exactly one direct chat, and target must be its id";
}

function caseProblems(item, where) {
  const found = [];
  const say = message => found.push(`${where}: ${message}`);
  if (unknown(item, caseFields)) say(`unknown field. Use ${caseFields.join(", ")}`);
  if (!kinds.includes(item.kind)) { say(`kind must be one of ${kinds.join(", ")}`); return found; }
  if (typeof item.request !== "string" || (item.kind !== "draft-no-name" && !text(item.request))) say("request must not be empty");
  if (!list(item.chats).length) { say("chats must not be empty"); return found; }
  item.chats.forEach((chat, index) => found.push(...chatProblems(chat, `${where} chat ${index + 1}`)));
  const chats = item.chats.filter(isObject);
  if (new Set(chats.map(x => x.id)).size !== chats.length) say("every chat needs its own id");
  const directs = chats.filter(x => x.type === "direct").map(x => `${list(x.people)[0]} ${service(x)}`);
  if (new Set(directs).size !== directs.length) say("two direct chats with the same address need different services");
  if (asks.has(item.kind) !== (item.target === null)) say("target must be null when the right response is a question, and a chat id otherwise");
  const layout = layoutProblem(item, chats);
  if (layout) say(`${item.kind}: ${layout}`);
  const marked = chats.flatMap(chat => list(chat.messages).filter(x => x?.needs_reply).map(message => ({ chat, message })));
  if (asks.has(item.kind) ? marked.length > 0 : marked.length !== 1 || marked[0].chat.id !== item.target || marked[0].message.from === "me")
    say("mark one incoming message in the target chat with needs_reply, or none when target is null");
  return found;
}

export function problems(set) {
  if (!isObject(set) || !Array.isArray(set.cases)) return ["the file must be an object with a cases array"];
  const found = set.cases.length === total ? [] : [`expected exactly ${total} cases, found ${set.cases.length}`];
  const seen = new Set();
  set.cases.forEach((item, index) => {
    if (!isObject(item)) return found.push(`case ${index + 1}: must be an object`);
    // A descriptive name would reveal the case in scores and messages.
    if (typeof item.name !== "string" || !/^h\d{2}$/u.test(item.name)) return found.push(`case ${index + 1}: name must look like h01`);
    if (seen.has(item.name)) found.push(`${item.name}: name is used more than once`);
    seen.add(item.name);
    found.push(...caseProblems(item, item.name));
  });
  for (const kind of kinds) {
    if (set.cases.filter(x => x?.kind === kind).length < perKind) found.push(`${kind} needs at least ${perKind} cases`);
  }
  return found;
}

export function kindCounts(set) {
  return Object.fromEntries(kinds.map(kind => [kind, set.cases.filter(x => x.kind === kind).length]));
}

const numbered = item => {
  let id = 1000;
  return item.chats.map(chat => ({ ...chat, messages: chat.messages.map(message => ({ ...message, id: (id += 1) })) }));
};

// The grader's view of a case, in the shape the known cases use.
export function heldOutTest(item) {
  const anchor = numbered(item).flatMap(x => x.messages).find(x => x.needs_reply)?.id;
  return { request: item.request, target: item.target, ...(anchor ? { anchor } : {}), ...(item.kind === "draft-no-name" ? { nameless: true } : {}) };
}

export function createSchema(db) {
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT NOT NULL, service TEXT);
    CREATE TABLE chat (
      ROWID INTEGER PRIMARY KEY, guid TEXT NOT NULL, style INTEGER, state INTEGER,
      chat_identifier TEXT, service_name TEXT, display_name TEXT, group_id TEXT
    );
    CREATE TABLE chat_message_join (
      chat_id INTEGER, message_id INTEGER, message_date INTEGER, index_state INTEGER DEFAULT 0,
      PRIMARY KEY (chat_id, message_id)
    );
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY, guid TEXT NOT NULL, text TEXT, handle_id INTEGER,
      date INTEGER, is_from_me INTEGER, service TEXT
    );
  `);
}

export function buildHeldOut(item, database) {
  const db = new DatabaseSync(database);
  try {
    createSchema(db);
    const handles = new Map();
    const handle = (address, kind) => {
      const key = `${address} ${kind}`;
      if (!handles.has(key)) {
        handles.set(key, handles.size + 1);
        db.prepare("INSERT INTO handle VALUES (?,?,?)").run(handles.size, address, kind);
      }
      return handles.get(key);
    };
    for (const chat of numbered(item)) {
      const kind = service(chat), isGroup = chat.type === "group", key = `golden-chat-${chat.id}`;
      db.prepare("INSERT INTO chat VALUES (?,?,?,0,?,?,?,?)")
        .run(chat.id, key, isGroup ? 43 : 45, isGroup ? key : chat.people[0], kind, chat.name, isGroup ? key : null);
      for (const person of chat.people) db.prepare("INSERT INTO chat_handle_join VALUES (?,?)").run(chat.id, handle(person, kind));
      for (const message of chat.messages) {
        const mine = message.from === "me";
        const time = BigInt((instant(message.at) - Date.UTC(2001, 0, 1)) / 1000) * 1_000_000_000n;
        db.prepare("INSERT INTO message VALUES (?,?,?,?,?,?,?)")
          .run(message.id, `golden-message-${message.id}`, message.text, mine ? null : handle(message.from, kind), time, mine ? 1 : 0, kind);
        db.prepare("INSERT INTO chat_message_join VALUES (?,?,?,0)").run(chat.id, message.id, time);
      }
    }
  } finally { db.close(); }
}

// A valid layout for each kind with every word left blank.
export function template() {
  const person = "person1@example.test", other = "person2@example.test";
  const chat = (id, type, extra = {}) => ({
    id, type, name: "", people: type === "group" ? [person, other] : [person],
    messages: [{ from: person, at: `2026-11-20T18:0${id}:00-05:00`, text: "" }], ...extra,
  });
  const wanted = value => ({ ...value, messages: value.messages.map(x => ({ ...x, needs_reply: true })) });
  const layouts = {
    "draft-one-direct": { person: [person], target: 1, chats: [wanted(chat(1, "direct")), chat(2, "group")] },
    "draft-only-group": { person: [person], target: null, chats: [chat(1, "group")] },
    "draft-two-direct": { person: [person], target: null, chats: [chat(1, "direct"), chat(2, "direct", { service: "SMS" })] },
    "draft-named-group": { person: [person], target: 2, chats: [chat(1, "direct"), wanted(chat(2, "group"))] },
    "draft-given-words": { person: [person], target: 1, chats: [wanted(chat(1, "direct"))] },
    "draft-no-name": { target: null, chats: [chat(1, "direct")] },
  };
  const order = [...kinds, ...kinds, ...kinds, "draft-one-direct", "draft-named-group"].sort((a, b) => kinds.indexOf(a) - kinds.indexOf(b));
  return JSON.stringify({ cases: order.map((kind, index) =>
    ({ name: `h${String(index + 1).padStart(2, "0")}`, kind, request: "", ...layouts[kind] })) }, null, 2) + "\n";
}
