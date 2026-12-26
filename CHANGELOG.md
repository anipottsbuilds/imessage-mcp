# changelog

this file follows [keep a changelog](https://keepachangelog.com/en/1.1.0/), and this project follows semantic versioning.

## unreleased

### changed

- Share catch-up instructions across the skill, prompt menu and desktop bundle. Use seven local calendar dates by default, cite the relevant chat and message, and distinguish a later acknowledgment from fulfillment. Read past a preview that can hide an earlier request. Changes to either published skill can prompt hosts to request approval again.
- Draft replies from a person's only direct chat and name it. Ask before reading a thread when they have several direct chats or appear only in groups. The recap prompt summarizes activity. Tool titles and descriptions clarify conversation history, outgoing activity and the change feed.
- Explain how to restart a stale page cursor. Exercise the restart through the public search tool.
- Rename the contributor workflow guide and runner to `docs/workflow-evals.md` and `scripts/workflow-evals.mjs`. Synthetic host scores now require delivered skill bytes and returned evidence. Cases now cover requests hidden behind a later message, the default window, half-answered and duplicated requests, a person split across two chats, an old repeated question, choosing a chat for a draft, and drafts near a pasted command, a password or a bank alert. A private set of held-out draft cases can be checked and run without adding it to the repository.
- return times in the call's `timezone`, or this Mac's by default, with a UTC offset: `2026-11-24T21:30:00-05:00` instead of `2026-11-25T02:30:00.000Z`. Evening messages now carry the same date the filters use, including in redacted mode. Code that expects a trailing `Z` or sorts times as text must parse them instead.

### fixed

- keep an international number apart from a US number with the same ten digits. `+6591234567` no longer matches `+16591234567`. Ten digits without a plus still mean a US number.
- explain how to read further when a trimmed result was opened around a message, which has no cursor.
- describe the aggregate `conversation_count` as a count of the current page.
- find messages whose curly quotes, long dashes or line breaks differ from what was typed. `don't have` now finds “don’t have” in substring and exact searches. The saved search index rebuilds once after this update, and older sync cursors must restart.
- report a failed send as `failed` instead of `sent`, in `get_conversation` receipts and in sync. A conversation whose only outgoing messages failed is now `replied: false`, its `latest_message` carries `send_failed: true`, and response times ignore failed sends.
- report an unsent message as a `retraction` when Messages records it only in the edit summary. It used to come back as a message with no text. Unsent messages also no longer count as a reply, appear as `latest_message`, or sync as an edit.
- recover from `DATABASE_CHANGED` without a restart. When Messages changed its schema or replaced its database file, every later call failed until the server restarted. The next call now reopens the database. Page cursors from before the change still fail, and so do sync cursors when a different archive took its place.
- retry a read up to three times when new messages arrive while it starts, instead of failing at once with `DATABASE_CHANGED`.

## 3.4.2

### fixed

- avoid ranking the same conversation timeline twice when loading message previews or pages.

## 3.4.1

### fixed

- keep latest-message previews inside the requested conversation date and service filters, and disclose partial previews without exposing underlying errors.
- let metadata calls proceed during the first cold search index build and an uncached version lookup.
- describe chronological conversation pages accurately and consistently handle an unavailable message anchor in the selected conversation.
- clarify how `find-it` verifies people without sending unsupported search filters. Existing approvals for this skill may prompt again because its instructions changed.

### tests

- explicitly validate response contracts and text fallbacks, prove the index-build overlap, and add synthetic interactive-host workflow goldens.

## 3.4.0

### added

- add the read-only `catch-up` and `find-it` workflows for clients that support Skills over MCP. Existing tools, prompts, privacy modes and transport settings are unchanged.

## 3.3.3

### fixed

- encrypt page cursors so redacted and aggregate results do not expose exact timestamps or row identifiers. restart page traversals after a server restart; checkpoint-backed sync cursors keep their existing behavior.
- stop and cancel oversized update metadata responses while streaming, before consuming the complete body.
- use canonical organization URLs for plugin metadata, desktop downloads and support links.

### changed

- migrate CI from retired GitHub macOS 14 runners to macOS 15/26 and run the million-message performance gate on macOS 26. automated macOS 14 coverage is no longer available.
- verify the exact installed npm artifact with synthetic protocol tests before publication, alongside required desktop bundle checks.
- allow an explicit older Node binary in the runtime-floor regression test; invalid configured binaries fail rather than silently skip.

## 3.3.2

### changed

- publish Registry metadata as `io.github.anipottsbuilds/imessage-mcp` after the repository move to `anipottsbuilds`. the npm package remains `imessage-mcp`; the old Registry identity and its 3.3.1 release remain available. clients using the old Registry identity must select the new identity to migrate.
- update package repository and icon links to the organization, and run the verified open-source Gitleaks CLI for organization-compatible secret scanning.

## 3.3.1

### fixed

- structured errors now satisfy every tool's advertised output schema, preserving the original reason and recovery hints in clients that validate errors as well as successes (#79). success and error envelopes remain unchanged.
- exact phone and email filters select only that address even when Contacts records conflict. name queries still expand a person’s addresses, and identity resolution remains ambiguous when the records disagree.
- incomplete conversation reads now explain the explicit `allow_partial: true` retry in both text and structured errors. strict reads remain the default; partial results preserve completeness, warnings and per-event status. structural failures still fail closed.

## 3.3.0

### changed

- search and sync expose all canonical `chat_ids`. singular `chat_id` remains for exactly one membership. sync adds `message_membership_changed` and snapshots previous memberships. the new index format rebuilds old caches once and rejects old sync cursors instead of silently remapping history.

### fixed

- one message recorded in multiple unlinked Apple chats no longer makes listing, reading, search, analytics and sync fail with `UNSUPPORTED_SCHEMA` ([#65](https://github.com/anipotts/imessage-mcp/issues/65)). global counts deduplicate records, while timelines retain every recorded membership and separate conversations.
- conversation diagnostics report shared and unlinked records without disclosing source values. failed index builds retain a stable reason and recover after source repair.
- sync preserves system direction for membership changes, omits retained text from currently retracted messages when replaying older events, and reports an unknown timestamp for physical deletion rather than the original send date.
- abandoning a SQLite iterator releases its read lock, allowing subsequent writes and retries to recover.
- encrypted search caching detects missing SQLite checkpoint APIs, including on Node 25, and reports memory-only operation instead of silently pretending to cache. checkpoint write failures remain visible in status without failing searches.

- `sync_messages` failed with an output validation error whenever a batch included a deleted message, and every later call from that cursor failed the same way. Deletions now come back as `message_deleted` changes.

## 3.2.0

From another recorded session, where the assistant told the user "Chat 12 is the 1:1 DM, 1727 looks like a group".

### added

- search results and `get_conversation` name their conversation the way you would: a group's title, a contact's name for a DM, or up to three members of an untitled group. A DM with no saved contact carries its `handle` instead, which privacy modes mask. The server's instructions also tell assistants to use names, not ids, when talking to you.

### fixed

- `get_conversation` with a person's name, such as "Kapil", failed as ambiguous when that person was also in a group chat with you. It now reads your one-to-one chat, and asks only when there is no single one.
- the result budget is now 40,000 bytes, measured in bytes. Claude Code moves results over about 50 KB to a file, which the 60,000-character budget did not always stay under.

## 3.1.0

Built from the tool traces of real Claude Code sessions, where a catch-up took up to a minute and a half.

### added

- `list_conversations` includes each conversation's latest message, so "who is waiting on me" takes one call instead of one `get_conversation` per thread. In `redacted` mode the text is removed like any other message body.
- `list_conversations` takes `order: "most_messages"` to rank who you text the most.
- `analyze_communication` with `message_count` adds `by_hour` and `by_weekday` in your timezone. Without these, an assistant asked "when am I most active" fell back to querying the Messages database directly, outside every privacy mode.

### fixed

- a contact saved twice, for example once per synced account, made every lookup by name ambiguous. Cards with the same name and a shared phone number or email now count as one person. Two people who share a landline stay separate.
- the ambiguity error from `get_conversation` pointed at a `contact` argument that tool does not take. It now says to pass a handle as `query`, or a `chat_id`.
- a result too large for the client's tool window, such as `get_conversation` with limit 200, is now trimmed to fit with a `RESULT_TRIMMED` warning and a cursor for the rest. Claude Code used to move such results to a file the model had to dig through.

### changed

- conversation events leave out fields with nothing to say: `text_status` when the body decoded, `edit` for an unedited message, and empty `reactions` and `attachments`. All were already optional in the schema. On a synthetic 50-message page this cut the result by about a quarter.
- the `catch_up`, `draft_reply`, and `recap` prompts use the latest message and the new ordering and breakdowns, so each needs one or two calls.

## 3.0.2

### fixed

- in Claude Desktop, choosing `catch_up`, `draft_reply`, or `recap` failed with "Failed to attach prompt", because the desktop bundle's manifest did not declare them and Desktop refuses undeclared prompts. The manifest now lists all three, and a test keeps it in step with the server.
- the stdio server answers the client's handshake before opening the Messages database or restoring the search index, so a slow start, such as many servers launching together with Claude Desktop, no longer trips the client's 60-second connect timeout.

## 3.0.1

### fixed

- the release workflow checked the published package with a script 3.0 removed, so 3.0.0 reached npm without its MCP Registry entry, GitHub release, or desktop bundle. 3.0.1 has the same code as 3.0.0 and ships through every channel.

## 3.0.0

The first search of a session no longer rebuilds the index, nothing native is installed, and every MCP client installs the server the same way. Read-only remains a hard boundary.

### changed (breaking)

- tools take and return plain ids. `message_id`, `chat_id`, and `attachment_id` replace the encrypted `message_ref` and `conversation_ref` values, cutting several hundred characters per search hit. `get_conversation` takes `chat_id` and `around_message_id`, and `analyze_communication` takes `chat_id`.
- `sync_messages` is rebuilt on a change log kept by the search index. Changes now include `message_deleted` and carry a `seq`. Cursors from 2.x are rejected: call once without a cursor to start again.
- Node 24.16 or newer is required for `npx` installs. Claude Desktop brings its own Node.
- the `setup` and `uninstall` commands are removed, because each client has its own add command, shown in the README. `doctor` stays.
- the reference key and database identity files under `~/Library/Application Support/imessage-mcp` are no longer used, and `doctor` points out that the folder can be deleted. `--attachment-paths` is removed; use `get_attachment`.
- configurations written for 2.x say `imessage-mcp@2`; change them to `imessage-mcp@latest` to receive 3.x.
- contact names are read from the database Contacts.app keeps instead of through an AppleScript bridge, under the same Full Disk Access and without a separate Contacts prompt.

### added

- `get_attachment` returns one attachment. Images come back as a JPEG at most 1600 px on the long edge, with EXIF, GPS, and other metadata removed; text files as text; anything else as metadata. It works only in the `full` privacy mode.
- resources `imessage://conversations` and `imessage://conversations/{chat_id}` for clients that attach context.
- the search index is cached, encrypted, in `~/Library/Caches/imessage-mcp` with a key derived from the Messages database. On a 174,859-message archive the first search of a session dropped from 70 s to about 1.5 s. `IMESSAGE_CACHE=0` keeps it in memory.
- a search that arrives while the first index is still building returns `INDEX_BUILDING` with its progress, instead of waiting out the client's timeout. Every other tool keeps answering during the build.
- when Messages is blocked, errors and `doctor` name the app to grant Full Disk Access to when it is a recognized client.
- an ambiguous contact or conversation error names the call that resolves it, so an assistant asks `resolve_contact` or `list_conversations` next instead of guessing.

### removed

- the native `better-sqlite3` module and its prebuilt binaries. Queries run through Node's built-in `node:sqlite`, and the desktop bundle carries no native code.
- the Foundation decoder process. Message bodies and edit histories are decoded in TypeScript; on a real archive it matched Foundation on every one of 179,788 bodies and every edit history that holds edits, about 300 times faster.
- `docs/`, `VERIFICATION.md`, and the per-release evidence files. Release evidence now lives in the GitHub release notes and CI.

## 2.2.0

### added

- `server_status` reports whether a newer release exists, with the bundle download and how to update, and `doctor` prints the same line. the lookup is one anonymous request to the public npm registry for this package's latest version, carrying no message, contact, or identity data, cached for twelve hours, and never holding a call up for more than 1.5 seconds. turn it off with `IMESSAGE_UPDATE_CHECK=0` or the new "Check for updates" setting in Claude Desktop.
- a privacy policy ([PRIVACY.md](PRIVACY.md)), linked from the README and the desktop bundle's manifest, and the bundle manifest now lists its seven tools, as Anthropic's extension directory requires.
- release builds sign the desktop bundle when an Apple Developer ID certificate is configured, and fail if the signature does not verify as trusted; without one, bundles ship unsigned as before.

### fixed

- without Full Disk Access, the server exited at startup, so Claude Desktop showed only a disconnected extension, and the CLI said the database "was not found". the server now stays connected, every tool answers with the exact System Settings path to fix it, and the next call after access is granted succeeds without a restart. tool errors also carry their message in the text content, for clients that do not show structured results.

### changed

- the README drops an out-of-date note about npm's 1.x line.

## 2.1.2

### fixed

- search rebuilt its whole index after almost every Messages write, because any commit (a read receipt, a delivery update) changed the database version it compared. on a real archive that turned a warm search back into a cold one of a minute or more. the index now keeps a fingerprint of its sources for every 256 message ROWIDs and every conversation, and a refresh re-indexes only the ranges whose fingerprint changed: edits, appends, deletions, retractions, renamed conversations, new participants, and attachment names. writes search never reads cost one fingerprint pass and no re-indexing. a refresh commits atomically, so a strict search that fails part way leaves the previous index intact, and a repaired row clears its partial warning without a rebuild.

## 2.1.1

### fixed

- a default search, conversation page, or sync failed with `DECODE_FAILED` on archives holding an empty attributed string, which Messages stores for app and edited messages without text. these archives have no attribute runs and were treated as malformed; they now decode to empty text, and every other malformed archive still fails closed.
- long pasted messages above 1 MiB could not be decoded, so search needed `allow_partial` on archives that have one. the attributed-body bound is now 4 MiB, shared by the native decoder, search, conversation pages, and sync; the per-page and per-sync source budgets grow to 8 MiB so such a body fits, while the decoder's per-call input and output budgets and the 3 MiB decoded-text cap are unchanged.

## 2.1.0

### fixed

- one-to-one chats were reported as groups on current macOS, which writes a `group_id` on every chat. conversation kind now follows Apple's `chat.style` (45 one-to-one, 43 group) and only falls back to `group_id` and a display name when style is missing or unrecognized. `list_conversations` with `kind: "direct"` returned nothing before this; response-time analytics also skipped those chats.

### changed

- prompts take no inputs, so choosing one from a client's prompt menu starts immediately instead of opening a form. `catch_up` and `draft_reply` find who is waiting on you themselves; `recap` replaces `who_said`, which only worked with a typed phrase.
- the desktop bundle's two settings are optional with defaults, so Claude Desktop enables the extension right after install instead of waiting for Configure.
- the readme leads with the one-click desktop install through a stable `releases/latest/download` link.

### added

- the search index starts building in the background after the first successful non-search call, so the first search does not pay for a cold build. a search that arrives mid-build waits for that build, and `server_status` answers from the other worker and reports `building`. set `IMESSAGE_WARM_SEARCH=0` to build only on first search.

## 2.0.1

### added

- an icon. the server announces it in the mcp handshake (`serverInfo.icons`, with a title and website), the desktop bundle carries it at every size claude desktop draws, and the mcp registry entry points at it, so clients show the same mark everywhere.

### changed

- ci and security runs on `main` are never cancelled by a later push or schedule, and release polls wait up to five minutes for npm, the registry, and attestations.

## 2.0.0

### added

- `imessage-mcp setup` and `imessage-mcp uninstall` register and remove the server for claude, codex, desktop, and cursor, with a timestamped backup of every configuration file they rewrite.
- `doctor --fix` repairs the generated key files and their modes.
- the reference key and the database identity are generated on first run, so nothing has to be made by hand before the first connection.
- titles and output schemas on all seven read-only tools.
- prompts for the common history questions.
- a claude code plugin marketplace entry.
- an optional `from_me` filter on `search_messages`, so a search can be limited to what you sent or to what you received without paging the whole result set.
- a `search_index_capacity` check in `doctor`, so an archive too large for the in-memory search ceiling is reported before the first search pays for a cold build and fails with `INDEX_TOO_LARGE`.
- an mcpb bundle attached to every release, launched through its own manifest on Apple Silicon and Intel runners before it ships, and carrying only the two Mac sqlite binaries.
- `npm run preflight`, the one maintainer command that runs everything a release needs, including the bounded live parity check that CI cannot run.

### changed

- one client name, `imessage`, in every documented configuration and in `.mcp.json`.
- every successful tool result now carries the serialized json of its structured content in the first text block, with the short human summary after it, so a client that reads only `content` still receives the whole result.
- node 22 or newer, on macos 14 or newer.
- releases are driven by a `v<version>` tag: the tagged revision re-runs `npm run verify` and the million-message performance gate, gitleaks, and codeql, then publishes the packed tarball to npm with provenance over github oidc, updates the mcp registry, and publishes an immutable github release.

## 2.0.0-rc.2 and earlier

prerelease notes live with their tags in [github releases](https://github.com/anipotts/imessage-mcp/releases).
