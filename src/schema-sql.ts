import type { ServiceFamily } from "./contracts.js";
import type { DatabaseRequest } from "./database.js";
import { MAX_ATTRIBUTED_BODY_BYTES } from "./limits.js";

export function hasColumn(request: DatabaseRequest, table: string, column: string): boolean {
  return request.capabilities.tables[table]?.includes(column) ?? false;
}

export function columnSql(
  request: DatabaseRequest,
  table: string,
  alias: string,
  column: string,
  fallback = "NULL",
): string {
  return hasColumn(request, table, column) ? `${alias}.${column}` : fallback;
}

// When a message was unsent, or 0. Some rows carry date_retracted; others only
// have an edit date and a summary that lists every part as unsent. The summary
// is parsed only for edited rows. mcp_fully_unsent is registered per request.
export function retractedAtSql(request: DatabaseRequest, alias: string): string {
  const recorded = `COALESCE(${columnSql(request, "message", alias, "date_retracted", "0")}, 0)`;
  if (!hasColumn(request, "message", "date_edited") || !hasColumn(request, "message", "message_summary_info")) return recorded;
  const summary = `${alias}.message_summary_info`;
  return `(CASE
    WHEN ${recorded} > 0 THEN ${recorded}
    WHEN COALESCE(${alias}.date_edited, 0) > 0 AND TYPEOF(${summary}) = 'blob'
      AND LENGTH(${summary}) <= ${MAX_ATTRIBUTED_BODY_BYTES} AND mcp_fully_unsent(${summary}) = 1
    THEN ${alias}.date_edited
    ELSE 0 END)`;
}

// 1 for an outgoing message Messages recorded an error for and that has no sign
// of arriving. An error on an incoming message is not a failed send.
// is_read alone is not such a sign: Messages sets it on many failed sends.
export function failedSendSql(request: DatabaseRequest, alias: string): string {
  if (!hasColumn(request, "message", "error")) return "0";
  const arrived = ["is_delivered", "date_delivered", "date_read"]
    .map((column) => `COALESCE(${columnSql(request, "message", alias, column, "0")}, 0) = 0`);
  return `(CASE WHEN ${alias}.is_from_me = 1 AND COALESCE(${alias}.error, 0) <> 0 AND ${arrived.join(" AND ")} THEN 1 ELSE 0 END)`;
}

// Apple records a chat's shape in chat.style: 45 for a one-to-one chat, 43 for a
// group. Current macOS also fills group_id on one-to-one chats, so group_id and a
// display name only count as group evidence when style is missing or carries a
// value Apple does not document.
export function chatShapeSql(request: DatabaseRequest, alias: string): { group: string; direct: string } {
  const legacy = [
    hasColumn(request, "chat", "group_id") ? `COALESCE(${alias}.group_id, '') <> ''` : null,
    hasColumn(request, "chat", "display_name") ? `COALESCE(${alias}.display_name, '') <> ''` : null,
  ].filter((clause): clause is string => clause !== null);
  const legacyGroup = legacy.length ? `(${legacy.join(" OR ")})` : "0";
  if (!hasColumn(request, "chat", "style")) return { group: legacyGroup, direct: "0" };
  const style = `COALESCE(${alias}.style, 0)`;
  return {
    group: `(${style} = 43 OR (${style} NOT IN (43, 45) AND ${legacyGroup}))`,
    direct: `${style} = 45`,
  };
}

export function serviceSql(request: DatabaseRequest, messageAlias = "m", chatAlias = "c"): string {
  const sources: string[] = [];
  if (hasColumn(request, "message", "service")) sources.push(`${messageAlias}.service`);
  if (hasColumn(request, "chat", "service_name")) sources.push(`${chatAlias}.service_name`);
  return sources.length ? `COALESCE(${[...sources, "'unknown'"].join(", ")})` : "'unknown'";
}

export function serviceFamilyCase(expression: string): string {
  const bounded = `LENGTH(CAST(COALESCE(${expression}, '') AS BLOB)) <= 4096`;
  const normalized = `LOWER(TRIM(${expression}))`;
  return `CASE
    WHEN ${bounded} AND ${normalized} = 'imessage' THEN 'imessage'
    WHEN ${bounded} AND ${normalized} = 'rcs' THEN 'rcs'
    WHEN ${bounded} AND ${normalized} IN ('sms', 'mms') THEN 'sms'
    ELSE 'unknown' END`;
}

export function serviceFamilyPredicate(expression: string, family: ServiceFamily): string {
  const bounded = `LENGTH(CAST(COALESCE(${expression}, '') AS BLOB)) <= 4096`;
  const normalized = `LOWER(TRIM(${expression}))`;
  if (family === "imessage") return `(${bounded} AND ${normalized} = 'imessage')`;
  if (family === "rcs") return `(${bounded} AND ${normalized} = 'rcs')`;
  if (family === "sms") return `(${bounded} AND ${normalized} IN ('sms', 'mms'))`;
  return `(NOT (${bounded}) OR COALESCE(${normalized}, '') NOT IN ('imessage', 'rcs', 'sms', 'mms'))`;
}
