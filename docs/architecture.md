# Discord Manager — architecture

Discord Manager is a headless, self-hosted product: each person on the team runs their own
Discord bot and their own local stack. The MCP server is the entire user surface — you use
the product by talking to an AI assistant connected to it. There is no web UI.

Every deployment is single-owner: one bot token, one configured owner (a Discord user id),
one guild, one local SQLite database. Teammates each clone this repo and provision their own
Discord app, so nothing is shared between deployments.

## What it does

- **Ingests** the company server's messages through the bot's gateway connection into a
  local append-only event store, with a REST backfill for history and gap recovery.
- **Bookmarks without Nitro**: when the owner reacts to any message with 🔖, the bot records
  a bookmark event. Removing the reaction removes the bookmark. Bookmarks can also be added,
  noted, resolved, and snoozed through MCP tools.
- **Reads reply-by-reaction**: every reaction on every message is recorded, and each reader
  carries a per-message summary — emoji, how many people, whether the owner is one of them —
  so a 👍 the owner left on a question is legible as the answer it was.
- **Serves the owner's AI** over MCP: catch-up digests since a timestamp, mention triage,
  bookmark management, channel listing, ingestion health, and draft-and-send (posting as the
  owner's bot).

## Runtime topology

Two processes share one SQLite database file (WAL mode makes this safe):

- `pnpm run ingest` — the long-running daemon: a discord.js gateway client that writes
  message, reaction, and metadata events, plus the in-process work queue that runs the
  startup backfill and the gap sweeps triggered on connect and resume. The liveness
  heartbeat runs on an interval timer of its own rather than on that queue: it is a local
  append needing neither retries nor dedupe, and a backfill busy for minutes is not a dead
  gateway, so queueing it would let a long sweep read as silence. Each beat is gated on the
  client actually being ready — a beat is a claim about the link, not about the process.
- The MCP server — either `pnpm run mcp`, a stdio process the owner's AI client spawns per
  session (wired via `.mcp.json`), or `pnpm run mcp:http`, a long-running one that serves
  the same tools to a client on another machine (see [Serving over
  HTTP](#serving-over-http)). It reads the store, and it calls Discord's REST API four
  ways over: to post sends, to read one message live for `messages_fetch`, to create a
  thread for `threads_create`, and to read the server's roles, the owner's membership, its
  channels and its active threads for `roles_list` and `channels_access`. It writes only
  what those calls observe — the telemetry of every call it makes, the deletion Discord
  reports when a message the store holds is gone from there, and the channel rows
  describing a thread it just created, so `channels_list` shows the thread before the
  daemon has heard of it. That last one makes the MCP process a second writer of ingested
  structure; the daemon's `THREAD_CREATE` handler dedupes against it, because
  `findOrCreateChannel` appends a detail revision only when the name or the thread flag
  differs, and the row the MCP process wrote already carries both. It never writes message
  content: the daemon stays the only writer of messages, revisions, embeds, attachments
  and reactions.

Both processes are thin shells over `app/business/` functions.

## Stack

Node ^22, pnpm 10, TypeScript ESM (strict, no `any`, inference-first), Biome (single
quotes, semicolons as needed, trailing commas es5), Kysely + better-sqlite3 with
`CamelCasePlugin` (snake_case on disk, camelCase in code), kysely-codegen for `app/db/types.d.ts`,
discord.js v14, `composable-functions` + Zod for the business layer,
`@modelcontextprotocol/sdk` for the MCP server, Vitest for unit tests, and MCP-driven
end-to-end specs (see Testing).

## Folder layout

```
app/
  framework/        Zero app-specific logic; extractable as a package at any time.
    db.server.ts        makeDb, newId, migrator, createDbMigration, migrateDbToLatest/Down
    db-backup.server.ts append-stable text dump of any SQLite store + verifying restore
    env.server.ts       framework-only typed env (make-typed-env + camelKeys)
    scheduler.server.ts makeJob, makeCronJob, makeSchedulerRunner (in-process; no queue)
    globals.ts          getOrSetGlobal (HMR/test-safe singletons)
  business/         The product. Domain-named files, no cross-imports, one export block.
    auth.server.ts             owner context: env + db -> ownerContext; ownerContextSchema
    channels.server.ts         channel listing from its detail and attribute events
    ingestion.server.ts        message/reaction/member event recording; backfill; heartbeat
    ingestion-status.server.ts gateway activity + backfill health derivations
    digests.server.ts          catch-up + mention triage derivations
    messages.common.ts         observed embed/attachment/emoji shapes + canonical rendering
    messages.server.ts         one message read live from Discord, with its telemetry
    bookmarks.server.ts        add/remove/resolve/snooze/note + list derivation
    sending.server.ts          draft-and-send with its telemetry family
    threads.server.ts          public thread creation with its telemetry family
    roles.server.ts            roles and channel access read live, with their telemetry family
    jobs.server.ts             registered jobs array
    *.common.ts                schemas, copy maps, named constants per domain
  db/
    migrations/         timestamped, prose-named, self-contained
    scripts/            migration.ts, migrate.ts, rollback.ts, generate.ts,
                        export.ts, import.ts
    db.server.ts        the product's Kysely instance (makeDb<DB>())
    types.d.ts          generated from migrations/ on a throwaway store — never hand-edited
    dev-seed/           local seed, refused unless the ids are Discord-shaped and the store is empty
  env.server.ts     the product's typed env, the settings only mcp:http reads, and the
                    startup guards the entrypoints call
  mcp/
    tool.ts             McpTool shape
    server.server.ts    makeMcpServer, which both transports serve: listTools/callTool,
                        JSON-schema projection
    http.server.ts      HTTP transport: token check, /mcp, /health
    discord-rest.server.ts  the lazy REST client every tool's Discord transport calls
    registry.server.ts  accumulate-only tool array
    run.ts              stdio entrypoint
    run-http.ts         HTTP entrypoint: settings, listen failures, signals
    tools/<domain>.server.ts
    parity.test.ts      every business capability wrapped xor exempt, with reasons
    parity-exemptions.ts
  ingest/
    gateway.server.ts   discord.js client wiring gateway events -> business functions
    run.ts              daemon entrypoint
  test/
    prelude.ts          describe/expect/it/vi + db
    global-setup.ts     throwaway unit store: create, migrate, guard
    file-setup.ts       a private copy of that store for each test file
    fixtures.ts         createGuild/createChannel/createMessage/ownerContext factories
tests/
  *.spec.ts             behavior-sentence specs driving the real MCP server
  spec.ts               the one-test-per-file registrar
  run-e2e.ts            fresh store, seed, run every spec, then the coverage gate
  store.ts              a freshly migrated store, for the run and for a spec needing its own,
                        and a hold on the write lock for a spec that needs a busy one
  mcp-client.ts         stdio and HTTP client harness + the local Discord double
  discord-ids.ts        run-unique Discord snowflakes for seeds and specs
  coverage/gate.ts      every registered MCP tool must be exercised by the suite
  coverage/pending.ts   tools no spec reaches yet; the list only ever shrinks
  coverage/exclusions.ts  tools excluded with a written rationale
  seed/                 per-run fresh-store E2E seed built from a fake gateway feed
```

## Database doctrine

The append-only doctrine is absolute: `INSERT` is the only write,
identity tables + event tables are the only two kinds, no nullable columns, no `updatedAt`,
no derived/status columns, deletion is an event, state is computed at query time.

SQLite adaptations (the only sanctioned divergences, mirrored in CLAUDE.md):

- **ids** are monotonic UUIDv7 values from `newId()` in application code — SQLite has no
  `gen_random_uuid()`, and a random id would make the `id desc` tie-break a coin flip
  whenever two events share a millisecond. Insert helpers own this; migrations declare
  `text` primary keys. The guarantee is per process: two processes appending to one
  reversible pair inside the same millisecond stay unordered, which is accepted rather
  than fixed — there is no cross-process ordering machinery.
- **Timestamps** are ISO-8601 UTC `text` columns: `createdAt` defaults to
  `strftime('%Y-%m-%dT%H:%M:%fZ','now')`. Lexicographic order equals chronological order.
- **Latest-event-wins** orders a parent's events `createdAt desc, id desc` and keeps the
  first, instead of `distinct on`. A reader working over a set of rows looks that row up per
  parent with a correlated `limit 1` subquery rather than ranking the whole event table with
  `row_number()` — see *Reading latest state* below. The `id desc` tie-break stays mandatory.
- **Booleans** are `integer` 0/1 at the schema level; Zod coerces at the boundary.
- Single-writer WAL replaces Postgres advisory locks; the ingest daemon is the only
  gateway writer and MCP writes are transactional, so no cross-process ordering machinery.

### Reading latest state

A reader that needs the latest event of every row it returns joins that one row by id:

```sql
inner join message_revisions as latest_revisions on latest_revisions.id = (
  select id from message_revisions where message_id = messages.id
  order by created_at desc, id desc limit 1
)
```

The lookup keeps inner-join semantics — a row with no event at all drops out, exactly as
it would from a join against a ranking — and a `(parentId, createdAt desc, id desc)` index
answers it with one seek, tie-break included. Ranking the whole event table with
`row_number()` in a derived table and joining the ranking reads the same rows but costs a
pass over every event on every call, and worse: SQLite indexes the ranking on its rank
alone, believes `rank = 1` is selective, and drives the join from it, so a server-wide
catch-up on a 235k-message store looped channels × messages — 422 million lookups, minutes
per call whatever the window — and froze every other tool call meanwhile, because the one
`better-sqlite3` connection runs on the event loop (#97).

Server-wide windows read through `messages(discordCreatedAt desc)`. For the planner to
take it, `messages` must drive the query: the configured guild is checked with a correlated
`exists` against the message's channel rather than a constant filter on a joined `guilds`,
which would let guilds → channels drive and sort every message in the window before the
limit applies. Scanned in time order, a catch-up stops after its first 201 rows.

A reversible pair reads its latest event the same way, over both tables at once, with one
scalar subquery whose arms are each correlated to the parent:

```sql
standing_bookmarks.id = (select id from (
  select id, created_at from bookmark_additions where message_id = standing_bookmarks.message_id
  union all
  select id, created_at from bookmark_removals where message_id = standing_bookmarks.message_id
  order by created_at desc, id desc limit 1
))
```

The `order by` sits inside the compound select, so SQLite merges the two arms' index-ordered
seeks and stops at the first row: a same-millisecond tie between an addition and a removal
still goes to the event recorded last, and nothing is sorted. Written outside the union, the
same `order by` sorts every one of the parent's events, because SQLite folds a union into
the query around it only when that query returns every column it orders by, and a lookup
returns the id alone. The bookmark readers are built on this pair. A **standing bookmark**
is a `bookmark_additions` row that is its message's latest bookmark event; `bookmarks_list`
and `bookmark_reasons_list` walk the additions, keep the standing ones, and reach each
message by primary key, so they cost the bookmarks ever made rather than the messages ever
stored.

A pair whose value the reader wants carries it in both arms, `null` on the clearing side,
so a parent with no event in either table reads `null` — the pair's own meaning of "never
had one":

```sql
(select topic from (
  select topic, created_at, id from channel_topic_changes where channel_id = channels.id
  union all
  select null, created_at, id from channel_topic_clearings where channel_id = channels.id
  order by created_at desc, id desc limit 1
))
```

The channel's topic, category and position pairs and its archive pair read this way, both
in `channels_list` and where the daemon compares a channel snapshot with the store. A
bookmark's note adds a third arm to its pair, `bookmark_removals`, which carries `null` too
because a removal ends the note (see [Bookmark notes](#bookmark-notes)). A send's status is
not a pair, but it reads the same way, with one arm for each of the send's three outcome
tables (deliveries, failures and skips). Where a reader needs one table's latest row
besides — a send's latest delivery for its message id — it left-joins that row by id the
same way the inner join above does, so a missing row stays a missing field rather than a
missing parent.

A reader that needs only the instant of a table's newest row asks for `max(created_at)`:
events that share that instant agree on it, so the tie-break has nothing to decide, and the
table's `created_at` index answers with one seek. `ingestion_status` reads the newest
gateway connection, disconnection and heartbeat, and the newest completed backfill sweep,
this way.

The bot identity that `mentions_list`, `members_list` and `activity_since` compare against
is read from `gateway_identifications` alone, with the guild's id found through a scalar
subquery on the unique key of `guilds`. Joining `guilds` would let the planner start from
the guild row once statistics exist, and then sort every identification of that guild.

`app/business/read-plans.server.test.ts`, `app/business/bookmark-read-plans.server.test.ts`
and `app/business/latest-state-plans.server.test.ts` guard these shapes without timing
anything: each captures every statement its readers actually run on a busy synthetic
server, inside a transaction or not, and holds each `explain query plan`, both as every
deployed store plans it (the product never gathers statistics, so those plans do not
depend on the data) and after `analyze`, to one assertion, `expectEveryPlan` in
`app/test/query-plans.ts`:

- **No whole-table read beyond the guard's allow-list.** A plan scans nothing but what its
  guard names (the guild row, the population a reader walks, such as the standing
  bookmarks, every channel or member a list returns, every bookmark addition
  `activity_since` weighs against its cutoff, or every message for an unwindowed count,
  and the reasons catalog) and the derived tables it builds itself, and builds no
  automatic index. The guard names what may be scanned rather than what may not, because
  SQLite reports an aliased table under its alias: a full read of `bookmark_additions`
  joined as `standing_bookmarks` shows up as `SCAN standing_bookmarks`, which a list of
  forbidden table names never matches. Thread creation's guard also names the children of
  `channels` and `thread_creation_requests` that have no index on their foreign key: an
  insert with `returning` into a parent table makes SQLite plan a scan of each such child,
  in case the new row resolves an outstanding foreign-key violation. `on conflict` alone
  plans none; the thread's `channels` insert plans them because it also uses `returning`.
  At run time SQLite skips that scan unless a violation is outstanding, so it costs
  nothing on a store whose constraints hold.
- **No lookup that sorts.** Each guard lists the tables its readers look up the latest
  event of, and the event tables they probe once per row with `exists`, such as a
  message's deletion, a channel's removals or a backfill run's completion. A subquery, a
  `with` table or any other derived table (`CO-ROUTINE`, `MATERIALIZE`) that reads one of
  them may not sort, whatever it sorts by. Each temporary b-tree is charged to the nearest
  of these above it, or else to the statement, and that one's reads are followed through
  derived tables down to, but not into, nested subqueries: the union a lookup sorts over a
  reversible pair, or over a send's three outcome tables, stays in view, and an
  aggregate's own sort is not blamed on a lookup nested inside it. A statement that reads
  nothing outside its subqueries but listed tables and the guild row is itself a lookup
  and may not sort either; a reader's own `order by`, over the rows it lists, may. A table
  is recognized by the index it is read through, so an alias does not hide it.
- **Every index reached by name**: the window index and each lookup's index, in the readers
  that use them. A step reads the same in whichever statement plans it, and the
  foreign-key check above, searching an indexed child, prints exactly the seek a lookup on
  that child prints. Thread creation's guard therefore also names the join to the parent
  channel's one latest revision by id, a step only its lookup plans.

`app/business/latest-state-plans.server.test.ts` holds `ingestion_status`, `channels_list`,
`members_list`, `messages_send_status`, `activity_since`, thread creation's parent lookup,
the daemon's channel snapshot, the archived state a live message looks up, its archive and
backfill sweeps, and where one channel's backfill resumes.

The per-message reaction set does sort, on purpose, and no guard lists its tables. It is
not a latest-event lookup but a standing set: each message's few reaction additions and
removals are ranked per emoji and reactor and grouped by emoji in temporary b-trees, a
cost bounded by one message's reactions. A revision's embeds and attachments sort too: each
is gathered into one list in its order in the message, a cost bounded by that revision's
own. So no guard lists `message_revision_embeds` either, although `countMessages` probes it
with `exists` when it matches text; listed, it would fail every reader that shows a message
on that list's sort.

### Schema (initial)

Identity: `guilds` (discordGuildId unique), `channels` (guildId FK, discordChannelId
unique), `members` (discordUserId unique), `messages` (channelId FK, authorMemberId FK,
discordMessageId unique, discordCreatedAt).

Events, each indexed by its parent — `(parentId, createdAt desc)` wherever latest-event-wins
reads them; `(parentId, createdAt desc, id desc)` where a per-row lookup reads the latest
event, widened from the two-column index on `message_revisions`, `channel_detail_revisions`,
`member_detail_revisions`, `backfill_runs`, both tables of every channel attribute pair
and of the archive pair, a send's three outcome tables and its retry link
(`message_send_request_retries`), `bookmark_additions`, `bookmark_removals`,
`bookmark_snoozes`, `bookmark_reason_assignments` and `bookmark_reason_detail_revisions`,
new on `gateway_identifications`, which had none, and there from the start on
`bookmark_note_changes` and `bookmark_note_clearings`; and a unique key on the parent plus
what tells its rows apart where a parent's rows are one set read whole
(`message_revision_user_mentions`, `message_revision_embeds`,
`message_revision_attachments`, `backfill_sweep_queued_channels`):

- `channel_detail_revisions` — full snapshot of what every channel always has: name and
  isThread.
- `channel_topic_changes` / `channel_topic_clearings`, `channel_category_changes` /
  `channel_category_clearings`, `channel_position_changes` / `channel_position_clearings`
  — the optional attributes, each a reversible pair: the newer of the two latest rows
  wins, and no rows at all means the channel never had one. A thread simply never gets a
  position row.
- `channel_archivings` / `channel_unarchivings` — reversible pair; the newer of the two
  latest rows says whether Discord currently has the thread archived, and no rows at all
  means it never was. Only threads ever get rows.
- `channel_removals` — existence is state, and one row per channel: Discord announced that
  the channel was deleted, answered that it no longer exists, or listed it as a kind that
  holds no messages.
- `member_detail_revisions` — username, displayName.
- `message_revisions` — full content snapshot; the first revision lands with ingestion,
  one more per observed edit. Never an `editedAt` column.
- `message_revision_user_mentions` — zero or more rows per revision, one per user
  Discord's own `mentions` array says that revision pinged. The set belongs to the
  revision rather than the message because an edit can change it, so the current set is
  the rows of the latest revision — an edit that drops the ping leaves the new revision
  with no rows at all, which is a fact one table can state without a sentinel.
- `message_revision_embeds` — zero or more rows per revision, one per embed Discord
  attached to that version of the message, each carrying `position` (its place in the
  message) and `content` (the embed rendered to the text a person would read). Rendering
  happens once, at capture, so every reader shows the same words; the structured embed
  is not kept, and neither is any part the text does not carry. Embeds the message flags
  as suppressed are never recorded, because Discord does not show them either.
- `message_revision_attachments` — zero or more rows per revision, one per file, each
  carrying `position`, `filename`, `size` in bytes, and the Discord `url`. Reference
  only: no bytes are ever downloaded, and the URL is signed and short-lived, so it names
  a file rather than links to one forever. `contentType` is deliberately not stored — it
  is optional upstream and adds nothing a text-triage reader uses.
- `message_reply_references` — zero or one row per message, carrying the guild, channel and
  message snowflakes of the message a reply answers, all three so the jump link rebuilds
  without a join. Written in the same transaction as the message it belongs to, and never
  again: Discord fixes a reply's target when the reply is posted and an edit cannot move
  it, so a second row could only be a duplicate observation, which the unique key on
  `message_id` refuses. Attached to the message rather than the revision for the same
  reason — unlike the mention set, this fact does not change per version.
- `message_reaction_additions` / `message_reaction_removals` — reversible pair keyed by
  the (message, emoji, reactor) triple; the newer of that triple's two latest rows says
  whether the reaction is still standing, and no rows at all means it never was. `emoji`
  is one canonical value — the glyph for a standard emoji, `name:id` (`a:name:id` when
  animated) for a custom one — rendered once at capture, never Discord's percent-encoded
  `identifier`. The accepted cost: renaming a custom emoji splits its history in two, and
  the readers show the two names as two entries. `reactor_discord_user_id` is the raw
  Discord id rather than a `members` foreign key, following
  `message_revision_user_mentions`: a reaction event only reliably carries the reactor's
  id — the user arrives partial and its username is null — and every reader wants a count
  plus an is-it-you flag, never a name.
- `message_deletions` — existence is state.
- `bookmark_additions` / `bookmark_removals` — reversible pair; newest of the two latest
  wins. Both carry `source` (`reaction` or `mcp`) so a public un-react and a private MCP
  resolve stay distinguishable facts.
- `bookmark_snoozes` — until timestamp; the newest of these and of `bookmark_removals` wins;
  a snoozed bookmark leaves the default list until `until` passes.
- `bookmark_reasons` — identity: which reason exists. `bookmark_reason_detail_revisions`
  snapshots its name and description together; latest wins.
  `bookmark_reason_retirements` is one-way — a row means the reason takes nothing new.
  `bookmark_reason_assignments` carries `messageId` + `reasonId`; the newest of these and of
  `bookmark_removals` wins.
- `bookmark_note_changes` / `bookmark_note_clearings` — reversible pair; a change carries the
  `note`, a clearing carries nothing. The newest of the two and of `bookmark_removals` wins,
  and no rows at all means nobody ever wrote one.

### A removal ends everything on the bookmark

A reason, a note and a snooze belong to the bookmark the owner has now. Each is derived from
the newest row for the message among its own events and `bookmark_removals`, so when a removal
is the newest there is nothing: the bookmark reads as Inbox, without a note, and awake. It
does not matter whether the bookmark ended in a resolve, an un-reaction or a clear by Discord.
Nothing is written beside the removal, which already states the fact, so ingestion knows
nothing about reasons, notes or snoozes.

All three hang off the message, never off a `bookmark_additions` row. A 🔖 on a message that
is already bookmarked appends another addition, and the bookmark then stands on that one.
Anything tied to the earlier row would disappear because the owner reacted to something their
assistant had already saved.

All three are only ever written onto a bookmark that stands at that moment.
`setBookmarkReason`, `setBookmarkNote` and `snoozeBookmark` insert by selecting from the
standing bookmark, and `addBookmarkByLink` looks for one after its transaction has made its
first write, so a removal arriving from the daemon cannot slip in between and leave something
behind for the next bookmark to pick up.

### Bookmark reasons

Every bookmark is filed under a reason, and the reason is **derived, never stored on the
bookmark**: the newest `bookmark_reason_assignments` row since the last removal wins, and a
bookmark with none reads as the shipped **Inbox** reason. That
fallback is the whole design. A 🔖 reaction physically cannot carry intent, so the
bookmark recorder appends nothing but its `bookmark_additions` row and the capture reads
as Inbox honestly — no intent is invented for it, and bookmarks that predate the feature
stay valid. The derivation is a `coalesce` against the Inbox id inside the bookmark
readers, so listing bookmarks stays one query.

A reason's displayed name and description always come from its latest detail revision,
including once it is retired, so a bookmark never loses its label when the owner stops
using that reason. Retirement only closes the reason to *new* assignments.

The six defaults (*Answer later*, *To-do*, *Follow up*, *Read later*, *Reference*,
*Inbox*) are seeded by the migration that creates the tables, under fixed literal ids
every deployment shares. Seeding there is deliberate: it runs exactly once per store, so a
default the owner later retires or rewords stays retired or reworded — there is no
re-ensure logic anywhere, and nothing reintroduces a reason the owner removed. Inbox is
the one reason the product keeps for itself: `bookmarks.common.ts` exports its id as a
named constant (pinned by a test against a freshly migrated store), and both editing and
retiring it are refused, because it has to stay a valid landing place for every capture.
Assigning Inbox is allowed — sending a bookmark back to be sorted again is legitimate.

### Bookmark notes

A reason says what kind of bookmark this is. A note says why this one message was saved and
what it needs from the owner, for a session that goes through the bookmarks without having
read the conversation. It is optional: a 🔖 capture and a bookmark that predates the feature
read `null`, and nothing is recorded for either.

The note is derived like the reason, from the newest row for the message among three tables:
`bookmark_note_changes`, `bookmark_note_clearings` and `bookmark_removals`. Only a change
carries text, so any other winner reads `null`.

Filing under another reason and snoozing write to tables of their own and leave the note
alone. Removing a note where there is none appends a clearing that changes nothing. A note
over 500 characters (`bookmarkNoteLimit`) is refused rather than cut, which keeps
`bookmarks_list` cheap to read without ever storing half a sentence. Notes are never sent to
Discord.

### Telemetry families (integration-telemetry doctrine)

Every Discord API operation family gets its own request + outcome tables and its own
skip-reason enum; no shared framework, no shared enums:

- `message_send_requests` / `...reply_targets` / `...retries` / `...deliveries` /
  `...failures` (with a `kind` of `rejected` or `unreachable`) / `...skips` — MCP sends.
- `backfill_runs` / `backfill_run_progress` / `backfill_run_advances` / `...completions` /
  `...failures` / `...refusals` / `...unread_reactions` — REST history backfills. An advance
  names the last message of a page and is written in the transaction that stores the page, so
  a later run can resume from it. A refusal sits beside the failure of a run that was not
  allowed to read the history. It tells the sweep and the scheduler that asking again changes
  nothing, and the reading that the channel is `unavailable` rather than `failed`. A channel
  Discord hides gets such a run on the spot, without a request. Each channel's newest run
  gives a state, and the reading rolls those states up worst-first into counts, the names of
  the channels whose newest run failed, the names of those with messages Discord would not
  list the reactors of, the names of those whose newest run was refused, and how many channels
  no run has ever visited. A run that stopped at the page limit records a failure that says
  so, and its channel still reads `running`: the rest of its history is already queued, and
  the owner has nothing to fix. A channel the sweep leaves alone gets no new run, so its
  fetched and stored counts and its unread reactions stand until its next real one.
- `backfill_sweeps` / `backfill_sweep_completions` (with `checked_channel_count` and
  `queued_channel_count`) / `backfill_sweep_queued_channels` / `backfill_sweep_failures` —
  asking Discord for the last message in every channel, once per connection, to decide which
  channels get a run. The completion and one row per queued channel are written in one
  transaction. A quiet sweep writes one request row and one completion however many channels
  the server has.
  `ingestion_status` reads the newest completion as `lastCheckedAt`, because on a healthy
  bot `lastRunStartedAt` can be weeks old. A failure is not surfaced: the sweep answers it by
  giving every channel a run, and those runs say what became of the history. The family
  carries no silence window, because no reading calls a sweep pending.
- `gateway_connections` / `gateway_heartbeats` / `gateway_disconnections` — activity
  derivation reads `receiving | quiet | never` from the newest sign of life against a
  named silence-threshold constant, so a daemon that died without disconnecting goes
  quiet instead of reading live forever. A sign of life is a connection or a heartbeat. A
  heartbeat is written only while the shard itself reads `Ready`, so it proves the *link* is
  up and not merely that the process is: a daemon that cannot get back to Discord stops
  beating and goes quiet on the same threshold, exactly as one that was killed does,
  whether it keeps trying or Discord closed its shard for good. A disconnection is never a
  sign of life: a daemon that was killed and cannot get through when it starts again records
  one when its first attempt fails, so counting them would read an outage as `receiving`.
  Each drop is recorded once, however many attempts to reconnect fail and however often the
  daemon starts again meanwhile, so `lastDisconnectedAt` is when the link was lost, or when
  that first attempt failed. A daemon that was killed records none. The same ready path also
  appends `gateway_identifications`, which bot user the shard authenticated as — not a
  telemetry family at all, since there is no request and no outcome, just a fact about the
  deployment that `mentions_list` and `activity_since` read.
- `message_fetch_requests` / `message_fetch_retrievals` / `message_fetch_failures` (with a
  `kind` of `gone`, `rejected` or `unreachable`) / `message_fetch_skips` (with a `reason`
  of `message_deleted`) — `messages_fetch` reading one message live. The family carries no
  silence window and no status reader: the operation is a single synchronous REST call
  that returns its outcome inline, so no reading exists that a pending row could mislead.
  `gone` is keyed on Discord's own `Unknown Message` code rather than on the 404 status,
  because a bare 404 also covers a channel the bot can no longer see — a cause "it was
  deleted there" would be a conclusion, not an observation.
- `thread_creation_requests` / `...request_anchors` / `thread_creations` /
  `thread_creation_failures` (with a `kind` of `gone`, `rejected`, `thread_already_exists`
  or `unreachable`) / `thread_creation_skips` (with a `reason` of `anchor_message_deleted`,
  `channel_is_a_thread`, `channel_not_found`, `channel_not_in_guild` or
  `thread_already_exists`) — `threads_create` opening a thread. Like the fetch family it is
  one synchronous REST call answering inline, so it carries no silence window and no status
  reader. The request row names the parent channel; the anchor row, written only for the
  message-anchored flavor, names the message Discord hangs the thread off. `thread_creations`
  points at the `channels` row for the thread itself, which the same transaction writes with
  its detail revision and its category — the parent channel's name, exactly what the daemon
  records for a thread. `thread_already_exists` names one fact from two vantage points: the
  skip is the store's own thread channel under that message, the failure is Discord's
  `Thread already created for this message` on a thread the store cannot see. Keeping the
  refusal out of `rejected` is what lets `rejected` keep saying "create it again": no retry
  can ever turn 160004 into a thread. The `gone` failure writes the deletion it observed
  alongside the failure row, in one transaction, exactly as `messages_fetch` does.

- `permission_fetch_requests` / `permission_fetch_retrievals` / `permission_fetch_failures`
  (with a `kind` of `owner_not_member`, `server_unknown`, `rejected` or `unreachable`) —
  `roles_list` and `channels_access` reading the server's roles and channels live. One
  family serves both tools: each call writes one request row whose `reading` says which of
  the two asked (`roles` or `channel_access`), alongside the guild and owner ids it asked
  about, and the REST calls behind it — up to four, fired together — succeed or fail as one
  outcome. Like the fetch family it answers inline, so it carries no silence window, no
  status reader and no skip table: nothing the store holds can pre-refuse a read of live
  permissions. `owner_not_member` keys on Discord's `Unknown Member` and `Unknown User`
  codes from the single-member fetch, and `server_unknown` on `Unknown Guild`, because each
  points at its own setting — `DISCORD_OWNER_USER_ID` or `DISCORD_GUILD_ID` — while
  everything else Discord refuses stays in `rejected`, whose next action is safe under all
  of it. A `withoutDiscordRoleId` naming @everyone is refused before any request is written;
  one naming a role the server does not have can only be refused after the read, so that
  call records a retrieval and still answers with an `InputError`.

Owner-facing status is always mapped copy from exhaustive typed maps in `.common.ts`
(summary + nextAction per reason), never raw vendor text — pinned by serialization tests.

### Guarded send retries

A second attempt at a send is a new `message_send_requests` row plus one
`message_send_request_retries` row linking it to the request it retries, so the attempts at
one message form a chain the store can read in both directions. Nothing about a request is
ever mutated; the chain is derived from those link rows.

One predicate in `sending.server.ts` decides whether a request may be retried, and the
status reader and the send both call it — the reader returns it as `canRetry`, the send
re-evaluates it and throws an `InputError` naming where the attempt stands. They cannot
disagree, and a unit test asserts that property across every status. When a later attempt
is what blocks a retry, the status reading's next action becomes that refusal, so the
reading never points at a path the send would reject.

The predicate answers two questions, both of which must pass. First, did the attempt
provably never reach the channel? Only a skip and a Discord-refused failure prove that;
delivered, pending, stalled and a Discord we could not reach all leave the outcome unknown,
and retrying an unknown outcome is how a message gets posted twice. Second, could another
attempt do anything different? A skip qualifies only when the condition that caused it can
change — empty text can be written, a channel the bot lost can never come back, because
`channel_removals` is one-way. The same live-risk test walks the chain: a linked retry that
might itself be live blocks any further attempt, while one that provably never posted
leaves the chain open.

The predicate runs inside the transaction that writes the new request and its link row, so
two racing retries of one request cannot both pass. That transaction writes before it reads
so it holds SQLite's write lock from its first statement — a read-first transaction takes a
snapshot and its later writes fail outright when the ingest daemon commits in between.

### Backing the store up as text

`pnpm run db:export` and `pnpm run db:import` — thin entrypoints in `app/db/scripts/` over
`app/framework/db-backup.server.ts` — turn the binary store into a text dump a deployment
can commit to a git host, and back again. The framework module is app-agnostic: it
discovers everything by introspection and hardcodes no table name.

- **One snapshot, never a write.** The export opens the store read-only (`fileMustExist`)
  and runs inside a single `BEGIN`/`COMMIT` read transaction, so a dump taken while the
  ingest daemon writes is transactionally consistent, and the export is incapable of
  writing to a live store.
- **Introspected shape.** `schema.sql` carries every `sqlite_master` statement — tables
  before indexes, then by name, so an index never precedes the table it needs — including
  Kysely's `kysely_migration` bookkeeping, so a restored store knows which migrations it
  already has. Every non-internal table is dumped with its rows ordered by its real primary
  key, read from `PRAGMA table_info`. For an application table that key is the UUIDv7 id,
  so primary-key order *is* append order.
- **An owned serialization format.** One line per row, `INSERT INTO <table> VALUES(...);`,
  in SQLite's own literal forms: text single-quoted with quotes doubled and newlines left
  literal, `NULL`, integers as plain decimals (read as BigInts, so an id beyond 2^53 would
  survive), reals in their shortest round-trip form, blobs as `X'hex'`.
- **16 MiB append-stable chunks.** Rows stream into `<dump>/<table>/000000.sql`,
  `000001.sql`, …, and a chunk closes as soon as it reaches `appendStableChunkByteCap`
  (16 MiB), always after at least one row. Every boundary is a pure function of the
  row-stream prefix, so on an append-only store every chunk but each table's last is
  byte-identical between exports: git stores only the events that were appended, and no
  file approaches a host's 100 MB ceiling. The cap and the format are frozen — changing
  either rewrites every deployment's dump history — and unit tests pin both.
- **A manifest that states the truth.** `manifest.json` carries `{"rows": {…}}` — every table
  the export saw mapped to the exact number of rows it wrote, keys sorted, counted from the
  same streamed rows inside the same read transaction as the chunks, so an empty table is a
  `0` rather than an absence. It is what makes a restore verifiable instead of merely
  plausible: without it, a dump missing a leaf table's last chunk passes both pragmas.
- **Owned-artifact replacement.** The dump is written to a sibling temporary directory and
  swapped in one artifact at a time. An export removes only what an export wrote:
  `schema.sql`, `manifest.json`, and any direct subdirectory whose entries are all
  `NNNNNN.sql` chunk files. Every other entry in the destination — a `.git` directory, a
  notes file, an empty folder — survives untouched, so the dump directory can be a git
  repository of its own. The swap is ordered as a fail-safe: the old `schema.sql` goes
  first, the new chunk directories move in next, and `manifest.json` and `schema.sql` land
  last, so a crash mid-swap leaves a dump the import refuses rather than a plausible wrong
  one. An empty table gets no directory at all. A non-empty destination carrying no
  `schema.sql` is still refused outright — with nothing of its own to recognize there, an
  export pointed at `./data` must not take the store with it.
- **A verifying restore.** The import only ever writes a fresh file — it refuses an existing
  `DATABASE_PATH` — and refuses a dump carrying no `schema.sql` or no `manifest.json`. It
  applies the schema and every chunk the manifest's tables name in one transaction with
  `foreign_keys=OFF`, since table-by-table order is not dependency order. Any failure before
  the commit — an unrunnable `schema.sql`, a truncated chunk — is reported as mapped copy and
  takes the file that run had just created with it, so the wreckage of one attempt cannot
  block the next. After the commit it verifies before it claims success: `PRAGMA
  integrity_check` must answer `ok`, `PRAGMA foreign_key_check` must come back empty, and
  every restored row count must equal the manifest's, table set included. A failure there
  exits non-zero naming the first table that diverges with what it should carry and what it
  carries, and leaves the file for inspection.

## Authorization

The three-layer architecture survives with a collapsed top: the owner is configured, not
authenticated. `ownerContext()` builds context from env (owner user id, guild id) plus the
store — never the bot token, which only the transports read when they call Discord — and
`ownerContextSchema` still carries `z.literal(true)` capability flags
(`canReadMessages`, `canManageBookmarks`, `canSendMessages`) so every business function
validates its context and the gates stay testable. The MCP layer
contains zero authorization — tools call business functions with the real context. The token
`mcp:http` asks for is authentication of the transport, not a fourth layer: it settles that
the client is the owner's, and every call behind it passes the same `ownerContext()` a stdio
call does.

## MCP tools (v1)

`channels_list`, `members_list` (optional name query), `activity_since` (since +
optional waitSeconds), `messages_catch_up` (since + optional channel), `mentions_list`,
`messages_count` (optional channel, contentContains, since/until, day grouping),
`bookmarks_list` (optional limit, snoozed, reason filter), `bookmarks_add` (by message
link + reason, optional note), `bookmarks_resolve`, `bookmarks_snooze`,
`bookmarks_set_reason`, `bookmarks_set_note` (text, or null to remove it),
`bookmark_reasons_list`, `bookmark_reasons_add`, `bookmark_reasons_edit`,
`bookmark_reasons_retire`, `messages_fetch` (by stored message id), `messages_send`
(channel, content, optional reply, optional retry of an earlier request),
`messages_send_status` (by request id), `threads_create` (a name plus either a channel
or a message to anchor on, never both), `roles_list`, `channels_access` (optional
`withoutDiscordRoleId`), `ingestion_status`.

Names are `<domain>_<verb_phrase>`, descriptions outcome-oriented, input schemas reuse the
business functions' own exported schemas, dates cross the boundary as ISO strings. The
parity test keeps the tool surface equal to the business surface.

Every tool declares `readOnly`, projected as MCP's `readOnlyHint`, so a client can let reads
through and still ask before a change. The line is what the owner would notice: posting,
opening a thread, and touching a bookmark or a reason are changes, while the telemetry a live
read appends is not. A unit test names every tool that is not read-only.

`activity_since` is the one tool that can block. Given `waitSeconds` it re-runs its
counting query about once a second until a stream comes back non-zero or the deadline
passes, and returns whatever that last check saw — a long poll, so a standing watch wakes
within seconds of a message instead of costing the assistant a turn per polling interval,
and needs no access to the database file. The cap of 55 seconds keeps a wait inside the
one-minute request timeout MCP clients typically apply. Nothing about it is stateful: it
is a read path, with no table and no event of its own.

## Serving over HTTP

`pnpm run mcp:http` puts the same server behind `node:http` and the SDK's Streamable HTTP
transport, for an owner who hosts the bot away from their assistant. `makeMcpServer()` builds
the server for both transports, so neither can offer a tool or a hint the other lacks.

It is stateless. Every POST to `/mcp` gets a server and a transport of its own, both closed
when the response closes, and the answer is plain JSON: no tool sends anything before its
result, so there is nothing to stream and no session to remember or lose. That is what makes a
restart invisible to a connected client. Any other method is a 405, which Streamable HTTP
clients read as "no stream here" and carry on.

The token is checked before the method is judged or the body is read, by comparing SHA-256
digests in constant time, and a missing token and a wrong one get the same 401. Nothing
limits how often a client may try, so the length is what keeps a token from being guessed,
and `mcp:http` refuses to start with one under 32 characters. The settings live in
`httpEnvironmentSchema`, apart from the product's env, because the token is required and its
absence must never stop the daemon or the stdio server. The default address is loopback: the
process speaks plain HTTP, and encryption belongs to whatever the owner puts in front of it.

`/health` answers a monitor that holds no token, so it says yes or no and never why. Yes means
the gateway activity `ingestion_status` reports is `receiving`; both read it through one
derivation, and `readGatewayActivity` skips the per-channel backfill reading a poll has no use
for. It looks for the store file before touching `db()`, because opening a missing store
creates it, and `db:import` refuses to restore over a file that exists.

SIGTERM and SIGINT close the listener and every connection with nothing left to answer. The
others close as their last answer is delivered whole, however slowly the client reads it, and
anything asked on them after the signal goes unanswered, so no client can hold the stop by
asking again. The listener is closed through `net.Server`'s own `close`, because
`http.Server`'s also drops connections it considers idle, and an answer handed over but still
being downloaded counts as idle there. The process then ends once its work runs out rather
than by an explicit exit, so a send whose client already hung up still reaches its recorded
outcome.

`mcp:http` runs as `node --import tsx`, unlike the other commands, because the `tsx` CLI stands
between the signal and the process and kills one that has not reacted within a few dozen
milliseconds. SQLite calls are synchronous, so a slow query or a wait for the write lock keeps
the process from reacting for longer than that, and a send Discord had already accepted would
die with no recorded outcome.

## Ingestion design

Gateway intents: Guilds, GuildMessages, MessageContent, GuildMessageReactions (with
partials for reactions on uncached messages). Handlers translate events to business calls:

- messageCreate → record message (+ first revision, member revision as needed, plus the
  reply reference when Discord types the message as a reply, and first of all the
  unarchiving when the store holds the thread as archived)
- messageUpdate → record revision (full snapshot)
- messageDelete → record deletion
- messageReactionAdd/Remove → a reaction event for every reactor and every emoji, plus a
  bookmark event when — and only when — the emoji is 🔖 and the reactor is the configured
  owner. Both are read straight off the gateway payload, which carries the emoji, the
  reactor, the message and the guild, so no handler waits on Discord before writing
- messageReactionRemoveAll / messageReactionRemoveEmoji → one removal event per reaction
  still standing on the message, narrowed to the one emoji for RemoveEmoji, plus the
  bookmark removal when the clear covers the owner's standing 🔖
- channel/thread create/update/delete → channel revisions/removals, plus the archiving or
  unarchiving event when a thread's archived state changed. A thread's deletion is read off
  the gateway payload through `client.ws`: discord.js emits no `threadDelete` for a thread
  missing from its cache, and an archived thread is missing from it after every restart.
  Only a channel that holds messages is recorded — see below

A fresh identify (`shardReady`) and a resume (`shardResume`) both enqueue the gap sweep,
`backfillIngestedChannels`; the sweep asks the scheduler to keep only one waiting copy of
itself, so a reconnect storm queues one sweep rather than ten. `runBackfillSweep` decides
which channels it gives a backfill, and each of those walks forward from the channel's
cursor, as a `backfill_runs` telemetry family with progress rows.

`handleGatewayConnected` records the connection before it asks Discord anything. The active
threads come over REST, and live messages keep arriving while that answer is on its way: a
connection recorded after them would make them look like messages from before the gap.

When the store refuses that row, the daemon says so and exits with code 1. Where a backfill
resumes depends on the row: after a daemon was killed, nothing else marks the gap, and the
next live message would hide it for good. The next start records its own connection and
sweeps. Two details keep a message from slipping in before the exit:

- **The process exits at once.** A rejected listener would end it too, but only after every
  pending microtask had run, and a message that arrived in the same network chunk as the
  connecting packet would be stored by then.
- **The connection is the first write queued.** The store has one connection to SQLite, so a
  message that arrives with the connecting packet waits behind it.

A refused disconnection stops the daemon the same way. When a running daemon has to identify
again, discord.js hands over live messages before it raises `shardReady`, so they are stored
ahead of the new connection. Only the disconnection row marks the gap before them; without it
they would look like messages from before the gap.

The run that marks a channel Discord hides stops the daemon too, for the same reason. No
other write does. When the store refuses an identification, a channel snapshot or an
archiving, the sweep still runs and the next reconnect writes it again.

`shardReady` and `shardResume` are the only ones that record a connection. `clientReady` fires
alongside `shardReady` on every startup, so listening to both would pair every connection row
and sweep the whole server twice. A drop is recorded from `shardReconnecting` and
`shardDisconnect` together: discord.js raises the first for every close it intends to retry
and the second only for the close codes it never will, so either one alone would leave the
other's drops unrecorded. `shardError` records nothing — an error that breaks the link closes
it too and therefore already arrives as one of those two, and an error that leaves the link
standing is not a drop at all.

discord.js raises `shardReconnecting` again for every attempt that fails, about twice a
second when connections are refused. Only the first event after a connection is recorded: the
insert in `recordGatewayDisconnection` adds nothing while the store holds a disconnection
later than the newest connection, not later than now, and with a higher id than any
connection. The other attempts, a shutdown while the link is already down and a daemon that
starts again during the drop all leave that row where it is. A gap may have no other mark, so
every bound errs towards an extra row:

- **Later than the newest connection.** A row in the same millisecond may belong to the drop
  that connection ended. The newest connection is the one with the latest `created_at`, not
  the last one stored: after a clock that ran ahead is corrected, a drop dated before that
  connection marks nothing, so every attempt is recorded until one is dated after it.
- **Not later than now.** A clock set back during a drop leaves the row dated after messages
  that arrive later, so the next attempt gets a row too.
- **With a higher id than any connection.** A clock set back during a drop can also date the
  reconnection before the row of the drop it ended. Once the clock passes that row, it would
  look like the current drop. The ids tell them apart, because one process issues them in
  order even when the clock steps back. A daemon that starts again during such a drop issues
  lower ids, so one case is left: the next drop gets no row, and `lastDisconnectedAt` keeps the
  older time. The older row still marks that gap, so no message is lost.
- **What this cannot see.** A backfill can start while the link is down. If the clock is then
  set back and the bot reconnects, the connection can be dated after the row and before that
  backfill, and nothing marks the gap. A second step back can also date the next drop before
  the connection it ends. A row for every attempt happened to mark both, although it cannot
  mark every gap around such a step either. While the clock never steps back, the first row is
  enough.

### Only channels that hold messages are stored

A category, a forum and a media channel hold no messages of their own: what somebody posts in
a forum is a thread. Stored as a channel, one of them would sit in `channels_list`, and its
backfill would complete without asking Discord anything. `holdsMessages` in
`app/ingest/gateway.server.ts` is the rule for the startup snapshot and the channel
listeners. The listing the sweep reads is Discord's plain answer, so
`isOfAKindThatHoldsMessages` applies the same rule to it by channel type. A text channel keeps
the name of its category either way, because that comes from the channel's own parent.

Earlier versions stored the ones created or edited while the bot was connected. Every
connection records a `channel_removals` row for each stored channel that discord.js holds as a
kind without messages, once. That cannot take back a channel that becomes readable later:
Discord converts only between text and announcement channels, and a channel's type stays
visible even when the bot may not view the channel. A channel missing from the cache, or of a
kind discord.js does not know, proves nothing and is left alone.

### A hidden channel keeps what the store knew

Since November 16, 2026 Discord sends a channel the bot may not view over the gateway under
the name `___hidden___`, with the `CHANNEL_OBFUSCATED` flag (`1 << 17`) set and nothing else
to rely on but its id, type, position and parent. Discord calls the channel obfuscated.
`isHiddenFromTheBot` in `app/ingest/gateway.server.ts` reads the flag and never the name. A
thread carries no flag of its own and follows the channel it hangs from, whose permissions it
shares.

- **Nothing about a hidden channel is stored.** `canBeObserved` guards the startup snapshot,
  the channel and thread listeners and the live messages. A known channel keeps its last
  name, topic and category. One the bot has never seen has no row, so no reader has to leave
  it out. A hidden category means its name is unknown, not that there is none: its channels
  keep the category they had.
- **Hiding a channel marks the gap at once.** The `channelUpdate` that hides a known channel
  records a refused run for it and for each active thread the gateway lists under it, in one
  transaction and without asking Discord. The channel reads `unavailable` from that moment,
  and what is posted meanwhile counts as missed even when access returns before any job has
  run. A channel whose newest run was already refused gets no second one, because that run
  marks the same gap. A store that refuses these rows stops the daemon, as it does for a
  connection: a live message would otherwise hide the gap for good.
- **Showing a channel queues only what is missing.** A `channelUpdate` for a visible channel
  records it, with the channels and active threads under it, and queues a backfill for the
  channel and each of those threads that needs one. The store decides, not the state
  discord.js had before, so any edit of a visible channel does the same. A channel needs a
  backfill when its newest run did not complete, when it has none, or when it is a thread
  unarchived since that run started. A run in progress counts as not completed, because it may
  have read Discord before the channel was hidden. An archived thread is left out: one the
  store does not know would otherwise be stored as active. Discord sends no `threadUpdate`
  for a thread when its channel is renamed, so an archived one keeps the old channel name as
  its category until it is active again.
- **The thread list settles which threads archived meanwhile.** discord.js remembers the
  threads of a hidden channel as they were, so a `channelUpdate` records nothing about their
  archived state. The `THREAD_LIST_SYNC` that Discord sends when the bot gains access names
  the active ones. A thread of the same channel that discord.js holds as active and the list
  leaves out has archived: it is recorded so and gets its final run. The list is read straight
  from `client.ws`, because discord.js forgets those threads before it raises
  `threadListSync`.
- **Each channel is read just before it is written.** Writing many of them takes a while, and
  a rename, an archiving or a hiding that arrives in between is newer than anything read up
  front. The loops look each channel up again when its turn comes and leave out the ones that
  are hidden or gone by then. The snapshot of a new connection does the same. A thread the
  list left out is not archived when discord.js holds a new, active copy of it by then: the
  first one is written before discord.js forgets the old copy, so only another object proves
  that the thread is back.
- **A listing over REST never touches what discord.js remembers.** An answer written before
  Discord hid a channel can arrive after the event that hid it. Taken into the cache it would
  clear the flag, and with it the permission check. `listChannels` and `listActiveThreads`
  therefore read Discord's plain answer. The exception is an active thread discord.js does not
  hold when the bot connects: `rememberThread` adds it from the listing's own payload, the way
  `fetchActiveThreads` does. A thread whose first sign is a message counts as not held,
  because discord.js then keeps it without a name or a parent and its messages cannot be
  stored. Threads it does hold are left alone, since what the gateway said about them may be
  newer, and no channel is touched, so no flag is cleared.
- **No change of visibility starts a sweep.** A category edited for fifty channels queues at
  most one backfill for each of them and for each of their active threads, and looks up no
  other channel.
- **A known one is still tried on every connection, and refused.** Discord's REST listing of
  channels leaves it out, but the one of active threads can still contain its threads, with
  nothing new in them. `makeLastMessageIdsFetcher` drops whatever is hidden from both, so
  every sweep queues it and the gap is marked even when it was hidden while the bot was
  away. The history fetcher refuses it by the flag, without a request: what Discord answers
  there is not documented, and an empty page would read as the end of the history. The
  channel reads `unavailable`.
- **A channel the gateway still lists is not gone.** `gatewayStillLists` answers before
  `makeChannelGoneChecker` asks Discord, and again when Discord answers Unknown Channel, for
  the same reason: a removal cannot be taken back, and that might be what a hidden channel
  answers. A thread is vouched for only while its channel is hidden: otherwise Discord is
  asked, because discord.js can remember a thread that was deleted while the bot was away.
- **Stores that already hold the placeholder recover without a write.** Versions before this
  one saved it over the real name. Every reader of a channel's name or category skips
  `nameDiscordGivesHiddenChannels`, so the last real one answers again, and a channel stored
  only under the placeholder drops out until it is revealed. The price is that a channel
  somebody really names `___hidden___` is not listed.
- **What this cannot see.** The bot learns that access changed from the `channelUpdate` alone.
  Discord documents that event for access gained. For access lost it was observed once, on a
  real installation, and is not documented. Should it ever not come, the channel reads as it
  did until the next connection, and what was posted meanwhile stays missing if a live message
  arrives first. After a restart discord.js no longer holds the threads of a hidden channel,
  so one of those is still removed if Discord answers Unknown Channel for it.

### Where a backfill resumes

Live messages and backfilled ones land in the same table, so the newest message stored for a
channel says nothing about what came before it: one live message after a gap would hide the
whole gap. A channel's cursor is therefore the last message **everything before which is
known to be stored**, derived at query time by `backfillCursorOf` in three steps:

1. **Settled.** The last instant the channel was known to miss nothing: the start of its
   newest completed run, or the start of a newer completed sweep that looked at the channel
   and left it alone. A channel with no completed run was never settled, whatever the sweeps
   said.
2. **Interrupted.** The first moment since then the bot may have missed something: the
   earliest connection or disconnection at or after settling, the start of the earliest
   refused run since then, the earliest unarchiving since then, or settling itself when the
   link was already down. A refusal and an unarchiving stand for what was posted while the bot
   could not see the channel, because a live message can arrive before that history does once
   access returns. An archived thread that had its final run is not tried again, so only its
   revival can mark the gap, and that revival queues the one run it costs.
3. **Cursor.** The newer of the newest message stored before the interruption — any stored
   message when there was none — and the furthest message a run has reached since settling.
   A channel never settled has only what its runs reached, or the beginning of its history.

- **A run stopped at the page limit continues by itself.** Its job queues the channel again,
  behind whatever is already waiting, so one sweep finishes a history of any length and the
  other channels get their turn in between. A channel has one backfill waiting at most,
  however many events ask for one. The next run resumes from the advances of the last one,
  however many live messages arrived meanwhile. A daemon stopped before that run loses
  nothing: the newest run never completed, so the next sweep queues the channel.
- **A sweep speaks only for channels it could have queued.** A daemon killed between a sweep
  and its runs leaves the queued channels unsettled, because the sweep recorded them. A
  sweep that started while a thread was archived settles nothing there, whether it queued
  that thread or left it out. A sweep that counted queued channels without
  recording which — every sweep that found something before
  `backfill_sweep_queued_channels` existed — settles nobody.
- **Every tie counts as an interruption.** Two events in the same millisecond cost at most
  another run, never a message.
- **Walking stored messages again is safe.** An insert ignores an id the store already has,
  and its reactions and revisions stay as they were.
- **What this cannot see.** A message Discord never delivered while the link looked healthy,
  or one it delivered and the store failed to save, leaves no interruption to notice once a
  later live message in the same channel is stored. A failed message write does not stop the
  daemon: a message that can never be stored would stop it again on every start. A gap that
  an earlier version skipped may stay skipped too, except in a channel that never completed
  a run. One such gap follows an empty run that an earlier version completed without Read
  Message History: once a live message was stored there, the cursor is past everything older.
  Nothing tells that run from one in a channel whose messages were all deleted. Where no live
  message was stored, the cursor is still at the beginning and the history does arrive.

### A sweep backfills only what may be missing something

A backfill costs a REST request and two permanent rows even when it finds nothing, so a
sweep that gave every channel one would make each reconnect as expensive as the server is
wide. The sweep reads the last message id of every channel first — two requests for the
whole server, one for its channels and one for its active threads, neither kept in the
discord.js cache — and leaves a channel alone only when all of these hold:

- its newest backfill run completed;
- the listing contains it;
- neither the listed last message id nor the newest message stored is newer than the
  channel's cursor, compared as numbers because snowflakes differ in length.

Everything else gets a run: a channel never backfilled, one whose newest run failed, was
refused or left no outcome, one that is behind, one that heard a live message after an interruption, and one
the listing does not mention. Leaving a channel alone
therefore never hides a state `ingestion_status` reports: a failed channel gets a real run,
and that run is what clears it.

- **The listing is read inside the job.** The scheduler keeps the *older* of two waiting
  sweeps, so a listing captured when the first reconnect enqueued it would not know what was
  posted before the second. The payload carries the function that reads the listing instead.
- **A null last message id reads as nothing ever posted.** Such a channel gets its first run
  and then stays quiet.
- **Channels that hold no messages stay out of the listing.** A forum's `last_message_id` is
  the id of its newest thread, not of a message.
- **A kind of channel discord.js does not know stays out of the listing.** Nothing says
  whether it holds messages.
- **A channel hidden from the bot, and every thread of one, stays out of the listing.** It has
  to be tried for the gap to be marked or filled. That holds for one hidden when the listing
  is asked for and for one hidden when it arrives: an answer about a channel shown in between
  may be older than what was posted while it was hidden. A hidden category does not take its
  visible channels with it.
- **An id the store can never reach costs a run per sweep.** Discord keeps pointing at a
  channel's last message after it is deleted, so when the store never had that message the
  channel reads as behind until somebody posts again.
- **A listing Discord refuses costs requests, never history.** The sweep records the failure
  and gives every backfillable channel a run.
- **The listing reaches SQLite as one JSON value** that `json_each` unfolds, so a server with
  thousands of channels cannot run into the limit on bound variables, and one query compares
  every channel. That query derives each cursor through materialized steps: SQLite would
  otherwise fold them together and repeat every earlier step inside each later one, which
  takes seconds instead of milliseconds on a store with a long history of sweeps.

### Archived threads and the one-final-sweep rule

Discord archives a thread after inactivity and revives it the moment anyone posts. Removal
is terminal and stays terminal, so an archived thread is still a channel the store knows —
and without a second signal every reconnect would pay a REST backfill for every thread the
bot ever saw. `channel_archivings` / `channel_unarchivings` carry that signal:

- `recordChannelArchiving` and `recordChannelUnarchiving` append only on a transition,
  driven by the `threadUpdate` / `threadCreate` snapshots the gateway observes live and by
  the thread list Discord sends when the bot gains access to a channel.
- `recordIncomingMessage` records the unarchiving itself, in the message's own transaction
  and ahead of it, when a live message reaches a thread the store holds as archived. Posting
  revives a thread in Discord, and the message can be the only sign of it: after a restart an
  archived thread is not in discord.js's cache, and a `THREAD_UPDATE` for an uncached thread
  emits no `threadUpdate`. A backfilled message says nothing about the thread now, so it
  records none. Should a live message ever reach a thread that stays archived, it gets one
  run then, and one more when the next reconnect archives it again.
- `reconcileThreadArchivings` covers the daemon's downtime. Every reconnect fetches the
  guild's currently-active threads (`listActiveThreads`, read fresh — the channel cache
  does not reflect archived state) and reconciles: known non-removed
  threads missing from that list are archived, archived threads back on it are unarchived.
  It runs before the sweep is enqueued. A failed fetch degrades to the old behavior — the
  connection is still recorded, the sweep still runs, and nothing is marked archived.
- `listBackfillableChannels` leaves a channel out only when its latest archived-pair event is
  an archiving **and** its newest run started after that archiving and completed or was
  refused. The sweep chooses among the channels that rule keeps. Only the newest run counts,
  because that is the one `ingestion_status` reads: two sweeps can leave two runs waiting for
  one thread, and when the second fails the thread reads `failed`, which promises another try.

A thread that archives — whether observed live or discovered by reconciliation after downtime
— is therefore swept until one more backfill completes. That final run collects the messages
posted just before the thread went quiet, and then the thread drops out of every later sweep.
A final run that failed, stopped at the page limit or never ended does not count: the listing
holds only active threads, so an archived one is missing from it and the next sweep queues it
again.

A refusal ends it too. A thread in a channel the bot lost cannot be read, and without this
rule it would be retried on every reconnect forever.

- **What counts as a refusal.** Unknown Channel (10003), Missing Access (50001) and Missing
  Permissions (50013), on the channel or on its messages. `makeChannelHistoryFetcher` turns
  those three into a `ChannelHistoryRefusedError`; anything else, a 500 or a timeout included,
  stays a failure the scheduler retries.
- **A missing permission is a refusal too, before anything is asked.** Without Read Message
  History, Discord answers with an empty list instead of an error. That would complete the
  run and settle the channel, and the next live message would move the cursor past history
  nobody read. So the bot's own permissions are checked before every page. A voice channel
  also requires Connect, and Discord does not document what it answers without it, so the
  check covers both. discord.js keeps the bot's roles and the channel's overwrites current
  from gateway events that need no extra intent, and a thread takes its parent's
  permissions. When it cannot tell, as for a thread whose parent is not cached, the bot asks
  Discord as usual.
- **An empty page counts only while those permissions are current.** Queued backfills keep
  reading over REST while the gateway link is down, and discord.js hears of no permission
  change in that time. So when a page arrives empty, the permission is checked again, and
  unless `permissionsAreCurrent` the run fails like any other error: the scheduler retries
  it, and the sweep after the reconnect queues the channel again. A page with messages needs
  no such proof and is stored, so a long backfill keeps going through a drop.

  The signal is the state of the server's own shard together with `guild.available`.
  `client.isReady()` says nothing here, because it stays true while a shard reconnects. A
  resumed shard reads `Ready` only after Discord replayed what it missed. A fresh identify
  marks the server unavailable until its new roles and channels arrive, and the shard reads
  `Ready` without them after a timeout, which is why both are asked.

  Three gaps are left. An empty answer that arrives before the event that took the
  permission away still completes the run. So does one that arrives after the link died
  without closing, until a heartbeat goes unanswered and the shard notices. And a bot in a
  timeout loses Connect without `permissionsFor` showing it, so a voice channel depends on
  what Discord answers then, which it does not document.
- **A channel that holds no messages is refused as well**, so no run ever completes without
  having asked Discord.
- **A refused run is recorded and not retried.** It writes its failure row and a
  `backfill_run_refusals` row together, and `ingestion_status` names the channel as
  `unavailable`. A channel that is not archived stays in the sweep and gets one attempt per
  reconnect.
- **A refusal settles nothing.** The cursor counts completed runs only, so a thread revived
  with access restored gets everything it missed.
- **What this costs.** Messages missed in an archived thread the bot could not read stay
  missing until somebody posts in it again, even when access returns first. Until then the
  thread reads `unavailable`.

### A channel Discord no longer has is removed

Discord announces a deletion only to a bot that is connected. A thread deleted while the
daemon was down is missing from the active threads, so it is recorded as archived, and its
final run is refused. Left there it would read `unavailable` for good, with advice about
access that cannot work. So a refusal is followed by a question about the channel itself, and
the answer that it no longer exists is recorded as a `channel_removals` row.

- **Only Unknown Channel (10003) counts, and only on the channel itself.** A removal cannot
  be taken back, so `makeChannelGoneChecker` asks Discord again, past the discord.js cache.
  Missing Access, Missing Permissions, any other 404, a 500, a timeout and a channel
  discord.js cannot read all record nothing, and a channel the gateway still lists is never
  asked about.
- **A refused run asks at once**, for channels and threads, archived or not. The run keeps
  its failure and refusal rows.
- **A sweep asks about the threads it leaves out.** `listRefusedArchivedThreads` names the
  archived threads whose final run was refused. They get no more runs, so each reconnect
  whose listing Discord answered asks about them instead. That covers a thread that was
  unreadable first and deleted later, and one refused before this rule existed.
- **The questions wait behind the backfills.** `recordRemovalsOfGoneThreads` asks about one
  thread and queues itself again for the rest, so a long history waiting for its next run
  waits for one question at most. The scheduler keeps one waiting copy, so a reconnect storm
  does not repeat them. A question that fails changes nothing and comes back at the next
  reconnect.
- **A removal is written once.** One statement inserts it only where the channel has none, so
  a lookup and an announced deletion cannot both record it.
- **The questions have no telemetry tables.** Each one is a step of a run or a sweep that is
  already recorded, a positive answer is the removal row, and any other answer changes nothing
  the owner reads. Recording those would add rows on every reconnect for as long as an
  unreadable thread exists.
- **What it costs.** One request per unreadable archived thread per reconnect.
- **What it cannot see.** A thread whose final run completed and that was deleted later, while
  the daemon was down, is never asked about. It stays in `channels_list` as archived.

A removed channel leaves `channels_list` and every count in `ingestion_status`. What was said
in it stays in the store, and catch-ups, mentions, counts and bookmarks still answer with it.

### A revived thread fills its gap

A revived thread gets a backfill the moment the bot hears of the revival, whichever event
tells it first: a `threadUpdate`, the `threadCreate` Discord sends when the bot is added to a
thread that already exists, or a live message in a thread the store holds as archived. It asks
`listChannelsMissingHistory`, so the events that follow queue nothing more. A daemon stopped
before that run loses nothing: the thread is back in the sweep, even when it has archived again
by then. At a millisecond tie the thread is backfilled again, which costs one REST call and
loses nothing.

One gap waits longer. When a thread that is already archived is revived, posted in and
archived again, all while the bot is disconnected or its channel is hidden, it is not among
the active threads afterwards and has already had its final run, so nothing shows that it
moved. Those messages are recovered as soon as somebody posts in the thread again.

### Mentions mean what Discord means

Discord stamps every message payload — gateway and REST alike — with the `mentions` array
of users that message pinged. That array is richer than any text match: it carries the
author of a replied-to message when the sender left the reply ping on, and leaves them out
when the sender switched it off, a distinction `<@id>` text matching cannot see at all.

- Ingestion passes the array through as plain data (`mentionedDiscordUserIds`), so the
  business layer stays discord.js-free. The gateway reads `message.mentions.users` on
  `messageCreate` and `messageUpdate`; the REST backfill reads the same collection off the
  fetched messages and threads it through `fetchChannelHistory`'s page shape.
- The recorder writes the mention rows in the same transaction as the revision they belong
  to, so a message and its mention set are never briefly out of step.
- A message pings an identity when a mention row on its latest revision names that
  identity, or the latest revision's text carries that identity's `<@id>`/`<@!id>`. The
  text half is what keeps messages ingested before mention rows existed findable; a single
  OR over one query means a message matching both ways still comes back once.
- `listMentions` applies that test to two identities: the configured owner, and the bot
  this deployment posts through. The bot speaks only when the owner sends through it, so an
  answer to the bot is an answer to the owner, and folding the two into one list is what
  keeps a reply to a `messages_send` post from vanishing from triage.
- The bot's identity is learned, never configured. Every ready shard hands discord.js a
  `client.user`, and `registerGatewayListeners` appends that id to `gateway_identifications`
  against the guild the deployment serves; the readers take the latest recording per guild.
  A store no daemon has connected yet has no recording, the bot arm's identity is `null`,
  every comparison against it answers `null`, and the union collapses to the owner alone —
  today's behavior, reached by the query's own semantics rather than a branch. A rotated
  token supersedes its predecessor with a new row and leaves the old one in history.
- Neither identity is pinged by its own author. The exclusion is per arm — a message
  authored by the bot never counts as pinging the bot, a message authored by the owner
  never counts as pinging the owner — so a `messages_send` reply-ping the deployment aimed
  at itself is not triage, while a message the bot posted naming the *owner* still is,
  because Discord pings the owner for it.
- Role mentions and `@everyone`/`@here` are deliberately excluded. No role tracking exists,
  and a broadcast ping is not personal triage. `mentions_list`'s description says so.
- A reply whose sender switched the ping off stays out of `mentions_list`, and that is
  right — Discord did not ping the owner for it. What it no longer does is disappear: the
  reply reference below puts the answered message on the row wherever the reply shows up,
  so a catch-up reads it as an answer even though triage never claimed it.
- `activity_since` applies the same ping test, and says so: `countActivity` derives
  `pingsTheOwnerOrTheBot` with the identical two arms, over its own correlated
  latest-revision subquery rather than the revision the digest joins. The two shapes cannot
  be one function without a cross-import between business modules, so the derivation is
  duplicated on purpose and pinned by its own unit cases on both sides — a count whose ping
  rule disagreed with the list it tells the owner to read would be worse than the
  repetition.
- The rule is shared; the window is not, and the count is never a promise about what the
  list holds. `countActivity` brackets on `messages.created_at`, the instant the store
  recorded a message, which is what lets it notice history arriving late through a
  backfill; `listMentions` brackets on `messages.discord_created_at`, the instant Discord
  stamped it. A week-old ping a backfill has just walked therefore raises the count at a
  cursor `mentions_list` answers nothing for. What the count says is that something new
  landed, not that reading with the same cursor returns exactly it.

### What a message answers

Discord renders a reply under a header naming the message it answers, and that header stays
whether or not the sender left the ping on. Mention capture alone therefore leaves a hole:
a reply whose sender switched the ping off carries no mention row, correctly stays out of
`listMentions`, and used to read in a catch-up as a remark out of nowhere. The reply
reference closes it, and it is a locator only — never a word of the answered message.

- The seam gates on the message **type**, not on the presence of a reference. Forwards,
  crossposts, pin notifications and thread starters all carry `message_reference` too, and
  Discord draws no reply header for any of them, so only `MessageType.Reply` is captured —
  Discord's own UI is the tiebreaker. `observeRepliedTo` in `app/ingest/gateway.server.ts`
  makes that call for the live handler and for the REST backfill alike, and the live fetch's
  transport repeats it against the raw payload's numeric `type`.
- A partial locator is not stored. discord.js types a reference's `guildId` and `messageId`
  as possibly absent, so a reference missing either — or missing the channel — is dropped
  rather than half-recorded, because half a locator cannot rebuild a jump link and a null
  column is not available to this schema.
- The row lands in `insertMessageWithFirstRevision`, the one insert path both the gateway
  and the backfill go through, so history and live traffic record the same fact and neither
  path can forget it. A re-observed message returns before the insert, so re-delivery cannot
  duplicate the row and the unique key never has to fire.
- `messageUpdate` never re-captures it. Discord fixes a reply's target when the reply is
  posted and an edit cannot move it, and `recordMessageEdit` skips a message the store has
  never seen rather than creating one, so there is no edit path that could learn a reference
  the create path missed.
- The readers (`digestMessagesSince`, `listBookmarks`, `fetchMessage`) each select the
  reference as one correlated `json_object`, left-joined to `messages` on the answered
  snowflake — unique store-wide — and parse it into `repliedTo` at the boundary, exactly as
  they already do for embeds and attachments. `messageId` is the store's own id when the
  answered message was ingested and null when it was not, so an answer to history the bot
  never walked still opens in Discord through `jumpUrl`.
- Capture is forward-only, like embeds and attachments: a message ingested before this
  existed carries `repliedTo` null forever. `messages_fetch` is the way out, and the only
  place a live read outranks the store — see the live escape hatch below.

### What a message says outside its text

An alerting bot posts an embed and no text at all, so a reader that shows only `content`
reports an empty line where the incident is. Embeds and attachments are captured the same
way mentions are: read off the Discord payload at the seam, passed to the business layer as
plain data, and written in the same transaction as the revision they belong to.

- The seam translates discord.js into observations (`observeEmbeds`, `observeAttachments`,
  `observeEmoji`, `observeReactions` in `app/ingest/gateway.server.ts`), shared by the live
  gateway handlers and the REST backfill, so history and live traffic record the same facts.
  `observeReactions` is the one that costs requests: a fetched message carries its emoji and
  counts for free, but the reactor ids need a paginated `reaction.users.fetch` per emoji —
  once for normal reactors and once for burst (super) ones, since Discord lists them
  separately and a super-reacted emoji would otherwise come back with nobody on it — so only
  messages that actually have reactions pay. It is the one reaction path that talks to
  Discord, and it runs in the backfill job, never in a gateway handler.
- **The reactor walk is isolated from the history it belongs to**, exactly as it is in the
  live fetch: a reaction listing Discord refuses cannot void a message it already handed
  over. `makeChannelHistoryFetcher` wraps each message's walk on its own, so one refusal
  leaves that message's `reactions` **absent** and every sibling in the page intact. Without
  that isolation a single refused listing rejected the whole `fetchChannelHistory` call: up
  to a hundred already-retrieved messages were dropped, the scheduler burned its retries in
  seconds, and — with the gateway link healthy, so nothing re-enqueued the sweep — the
  channel's cursor stayed where it was until the daemon restarted.
- Absent reactions are *unread*, never *none*. `storeBackfilledPage` stores the message and
  appends a `backfill_run_unread_reactions` row naming it, so the store can tell "Discord
  would not say" from "nobody reacted" — the same distinction `messages_fetch` draws by
  omitting its `reactions` field. Those reactions are readable live at any time through
  `messages_fetch`; the backfill walks forward and never goes back for them.
- That row is the run's own outcome vocabulary, not a failure. A run that stored every
  message it fetched did not fail, so writing `backfill_run_failures` would make
  `ingestion_status` claim missing history and tell the owner to restart the daemon over
  work that finished. A channel whose newest run completed reads `reactionsUnread` instead
  when that run, or any run since the completed one before it, carries an unread-reactions
  row: a long history is walked in several runs, and the last one must not hide what an
  earlier one could not read. The state has its own copy and its own
  `reactionsUnreadChannelNames`, ranked below `running` and above `completed`, and the next
  completed run that reads everything clears it.
- **A channel whose history the bot may not read is `unavailable`, not `failed`.** Somebody
  decided what the bot may see, and the owner may not be the one who can change it, so a
  warning on every reading would only teach the owner to ignore them. The tool description
  asks for one mention, unless the owner expected the bot to read the channel. The refusal
  row is checked before the failure row beside it, and the state has its own copy and its own
  `unavailableChannelNames`. It ranks below `reactionsUnread` and above `completed`: whatever
  needs the owner speaks first, and a store that is missing a channel never claims every
  channel finished. What is left in `failed` is an error the next connection tries again, so
  that copy promises the retry and names no permission. The copy speaks of the channel's
  history, because live messages still arrive where only Read Message History is missing.
- **When Discord refused everything, the status is `nothingReadable`.** A bot invited without
  View Channel is refused everywhere, and "nothing to fix" would hide a store that collects
  nothing. The status needs one `unavailable` channel and no channel or thread, archived or
  not, whose newest run completed. A bot that sees no channel stores none, so a completed
  sweep with no channel in the store reads the same way; before the first sweep that store
  reads `never`. It is an overall status only: each channel still reads `unavailable`. The
  rule is conservative on purpose. A bot that loses Read Message History later keeps every
  quiet channel at `completed`, because the sweep leaves those alone, so it reads
  `unavailable` with the refused channels named, and that copy leaves room for a channel the
  owner expected the bot to read. Asking only about active channels would alarm the owner of
  a server whose readable threads have all archived.
- Embeds cross into the business layer **structured** and are rendered once, on the way in,
  by `renderEmbed` in `app/business/messages.common.ts` — author, title with its link,
  description, each field as `name: value`, image, thumbnail, footer, timestamp, empty
  parts skipped. One rendering at capture means every reader and every future live fetch
  agrees on the words, and `messages.common.ts` is where a message-fetching domain finds
  it without importing ingestion.
- An edit must **state** its embeds and attachments: `recordMessageEditSchema` gives them no
  default, unlike the create schema. A revision is a whole snapshot, so an edit that leaves
  them out does not leave them alone — it replaces the revision with one carrying none, and
  a defaulted empty list would strip a preview the message still shows. Creation has nothing
  to lose that way, which is why only the edit demands the words.
- The readers (`digestMessagesSince`, `listBookmarks`) aggregate both sets in SQL —
  `json_group_array` over a correlated subquery keyed on the current revision's id — so a
  digest stays one query and shows only the current version's embeds, never a pre-edit one.
- Nothing is fetched: an attachment is a filename, a size and Discord's own signed URL,
  which expires in about a day. The store names files; it does not archive them.
- Capture is forward-only. A backfill that walks past a message it already has leaves it as
  it is, so messages ingested before this existed keep only their text. The README says so plainly
  rather than implying a rescan that does not exist.

### The live escape hatch

Three things the store cannot answer make `messages_fetch` necessary: an attachment URL
Discord signed a day ago no longer opens, history ingested before embed capture carries
none, and reaction facts only accumulate from the moment the daemon started watching.
`fetchMessage` in `messages.server.ts` answers them by reading that one message from
Discord's REST API — and its tool description and the README both steer routine reading
back to `messages_catch_up`, `mentions_list` and `bookmarks_list`, which answer from the
store without touching the network.

- It is a transport-injected factory, exactly like `sendMessage`: the MCP tool file owns
  the REST client and translates `DiscordAPIError` into the domain's own error types, so
  the business layer stays vendor-free. The transport is duplicated rather than shared
  with sending — two small lazy clients beat one premature abstraction.
- It writes no message *content*. The ingest daemon stays the only writer of messages,
  revisions, embeds, attachments and reply references, so a live read can never rewrite
  recorded history or resurrect content Discord deleted — a reply reference it reads is
  answered to the owner and thrown away, never appended.
- The one message event a fetch does append is a **deletion**. When Discord answers
  `Unknown Message` for a message the store holds, the fetch has observed the same fact the
  gateway's `MESSAGE_DELETE` carries, so the transaction that records the `gone` failure
  also appends a `message_deletions` row unless one already stands. It is an observation,
  not an inference, and it is what makes the `gone` next action true — but only as far as
  the events go: the digest readers (`digestMessagesSince`, `listMentions`) exclude deleted
  messages, so a catch-up and a mention listing really do stop showing it, while
  `listBookmarks` deliberately keeps a bookmark on it and flags it `deletedUpstream` until
  the owner resolves it. The next action says exactly that, because a bookmark the owner
  never sees again is a bookmark they cannot close. A duplicate raced in by the daemon would
  be harmless anyway — existence is state — but the not-exists guard keeps the history
  honest about how many deletions were observed.
- A message the store already records as deleted is a **skip**, not a call: the store
  knows the answer, so asking Discord would burn a request to learn it, and skipping keeps
  deleted content out of sight the way the rest of the product does. A gone fetch therefore
  answers `gone` once and `skipped` every time after.
- Embeds come back structured and go through the same `renderEmbed`, so the live wording
  and the stored wording are the same projection. Empty renders drop out on both paths.
  Embeds the poster suppressed are dropped, the way Discord itself stops showing them.
- `ownerReacted` is derived, never read off the payload. Discord's `me` flag on a reaction
  means *the bot*, which is not the owner, so the transport walks
  `GET .../reactions/{emoji}` page by page (100 at a time, `after` until short) and the
  business layer asks whether the owner's Discord user id is among the reactors. A
  reaction's `count` includes super reactions while that walk lists normal ones, so a
  reaction with any burst count is walked a second time with `type=1` — otherwise an owner
  who only super-reacted would read as not having reacted at all.
- Custom emoji are keyed the way Discord's own route wants them — `name:id`, `a:name:id`
  when animated — and unicode emoji stay the glyph. The fetch normalizes Discord's payload
  into the same `{name, id, animated}` observation the gateway seam produces and renders it
  through the one `renderEmoji`, so a live reaction and a stored one can never be spelled
  differently. A custom emoji deleted from the server comes back nameless; the route
  resolves it by id alone, so the walk sends a stand-in name while the owner-facing emoji
  stays `:id`, never the string `null:id` and never `a::id`.
- `repliedTo` is the one field where a retrieved read outranks the store. Every other
  locator on the answer — `messageId`, `channelId`, `jumpUrl` — comes from the store under
  every status, and `repliedTo` joins them on a skip or a failure. On a retrieval it is
  whatever Discord's payload says instead, which is the whole point: a message ingested
  before reply capture existed has nothing stored, and its live payload still carries the
  reference. Discord fixes the target when the reply is posted, so the two can only differ
  when one of them is silent.
- The reactor walk is isolated from the read. A reaction listing Discord refuses cannot
  void a message it already handed over: the fetch still records a retrieval and answers
  `retrieved`, with `reactions` absent. Absent means *Discord would not say*; an empty array
  means *no reaction stands* — two different answers that must not collapse into one.

### What a role grants

Nothing in the store describes roles or permissions, and nothing should: they are read live
when the owner asks, the way `messages_fetch` reads a message. `listRoles` and
`readChannelAccess` in `roles.server.ts` take an injected transport, and the tool file
supplies one built on the shared REST client: `GET /guilds/{id}` for the server owner and
every role with its permission bits, `GET /guilds/{id}/members/{ownerId}` for the roles the
owner holds — a single-member fetch, which needs no privileged intent — and, for channel
access only, `GET /guilds/{id}/channels` for permission overwrites and
`GET /guilds/{id}/threads/active`. No gateway intent changes.

- **Discord's own algorithm, read backwards.** `grantOf` in `roles.common.ts` is a pure
  function implementing Discord's documented permission walk: the server owner holds
  everything; a held role granting Administrator holds everything; otherwise the base is
  @everyone's permissions plus every held role's, then the channel's @everyone overwrite,
  the union of the held roles' overwrites, and the owner's personal overwrite apply in that
  order, each denying before it allows. Reading that walk backwards, the last step that
  touches the bit decides it — so the step that decides it is also what grants it, and that
  is what `grantedThrough` and `grantedBy` report. A unit table pins every documented edge:
  a role allow beating a role deny, a personal overwrite beating both, somebody else's
  personal overwrite counting for nothing, an @everyone deny, and the owner and
  Administrator short-circuits.
- **The what-if is the same walk run twice** — once with the roles the owner holds, once
  without the one being considered. Server-wide losses are the raw permission bits the
  owner holds now and would not hold without the role. So a bit @everyone or another held
  role also grants is not lost, and a role that alone grants Administrator loses
  `Administrator` rather than a list of everything Administrator implies — unless that role
  is all that exempts a timed-out owner, who would then also lose every bit the timeout
  takes. Every label comes from an exhaustive map keyed on discord.js's
  `PermissionFlagsBits`, so a new permission cannot compile without the words Discord's
  role settings use for it. The three answers that make the question trivial — the owner
  owns the server, another held role grants Administrator, the owner never held the role —
  are stated in `summary` rather than left for the caller to infer from a column of
  unchanged rows; "another" means another, so asking about the role that grants
  Administrator is an ordinary comparison.
- **A timeout counts.** The member fetch carries `communication_disabled_until`, and while
  it lies ahead Discord takes away every permission but View Channels and Read Message
  History, exempting only the server owner and Administrator holders — the permissions
  documentation says so for timed-out members. The walk applies that right after its two
  exemptions, so Manage Threads shows the owner no private thread; `serverPermissions`
  keeps only those two bits; and `summary` says until when. For an exempt owner `summary`
  says nothing about the timeout, except in a what-if about the role that is the owner's
  only exemption, which says that without it the timeout would count.
- **Threads follow Discord's inheritance.** A public thread answers as its parent does. A
  private thread is visible to whoever can view its parent and either manages threads there
  or was added to it; membership is not fetched, so a private thread is listed only when
  Manage Threads already shows it, and its what-if reads `only_if_added` when leaving the
  role would leave membership as the only way in. Only active threads are read.
- **Hidden stays hidden.** `channels_access` names only what the owner can view right now: a
  channel they cannot see, and a private thread that only membership could show them, are
  neither named nor counted, though Discord may show the bot both. `roles_list` lists every
  role, because Discord shows every member the server's roles.
- **Sidebar order.** Channels come the way Discord's sidebar lists them: the uncategorized
  ones first — joined by any channel whose category Discord did not show the bot, sorted
  with them as one group — then each category by position, and within each group text-like
  channels above voice and stage channels, then by position, then by id. Discord's API docs
  only say that channels sort by `position` with ties broken by id; the text-above-voice
  split is the client's behavior, and discord.js's `getSortableGroupTypes` encodes the same
  split. Each thread follows its channel, by name.
- **Honest about its reach.** Discord shows the bot only some of the picture —
  `GET /guilds/{id}/threads/active` returns only the threads the bot can access, and from
  November 16, 2026 `GET /guilds/{id}/channels` omits every channel the bot cannot view — so
  every retrieved answer carries `coverage`, saying that a channel the bot cannot view may
  be left out and its active threads always are, that archived threads are left out, and so
  is a private thread seen only through membership.

### Reply-by-reaction

A reaction is an answer people actually give, so the store keeps all of them and the
readers show what Discord shows. Three decisions carry the feature.

- **One canonical emoji value.** `renderEmoji` in `app/business/messages.common.ts` turns
  the observed `{name, id, animated}` into the glyph or into `name:id` / `a:name:id`,
  exactly as `renderEmbed` renders an embed: structured in at the seam, rendered once in
  the business layer, so the gateway, the backfill and the live fetch can never disagree
  about what an emoji is called — there is one function, and every path normalizes its
  payload into that observation rather than spelling the value itself. An emoji Discord has
  forgotten the name of renders `:id` whether or not it is animated: a name-shaped slot
  nobody can fill would only ever produce `a::id`, which names nothing. Discord's
  percent-encoded `identifier` is deliberately not used — it is a URL detail, unreadable in
  a digest.
- **Standing reactions only.** The reader ranks the (message, emoji, reactor) triple's
  events newest-first and keeps the triples whose latest event is an addition, then groups
  by emoji for `count` and `ownerReacted`. The pills are ordered by when each emoji **first
  appeared** on the message — the earliest addition row for that emoji, standing or not —
  so an emoji holds its place when its earliest reactor un-reacts, exactly as Discord's own
  pills do. An emoji nobody is still reacting with disappears rather than moves.
- **Bulk clearings are derived, then appended.** `messageReactionRemoveAll` and
  `messageReactionRemoveEmoji` carry no reactor list, so `recordMessageReactionClearing`
  reads what is standing and appends one removal per pair. What makes that read-then-append
  safe is an invariant every future edit must keep: **no reaction handler may await anything
  remote before its write.** All four handlers read the gateway payload and write; with
  better-sqlite3 executing synchronously, the event loop drains one event's writes before
  the next gateway frame's handler starts, so no addition can be in flight across a
  clearing's read. Reintroducing a `fetch` on any reaction path breaks it, which is why the
  unit tests feed partial reactions whose `fetch` throws.

The 🔖 capture keeps its own gate and its own tables. Both recorders run on every reaction
event: the general one records what happened, the bookmark one decides whether it also
means a bookmark. A clearing runs both too, bookmark side first, because that side has to
read the owner's standing 🔖 before the general side appends the removals that take it
away. The backfill follows the same rule from the other direction: history it stores for
the first time carrying the owner's 🔖 lands a `bookmark_additions` row beside the reaction
rows, so no reading can show a standing owner 🔖 with no bookmark behind it.

**A normal and a super reaction of the same emoji are one fact.** Discord's reaction events
name a message, an emoji and a reactor and nothing else, so the same person's normal 👍 and
super 👍 arrive as the same triple, and the store keys them that way. A Nitro user holding
both who takes only one back therefore leaves the pill entirely, and if that person is the
owner and the emoji is 🔖, the bookmark resolves — while Discord still shows the reaction
standing. Telling the two apart would mean a burst dimension on the key: a new typed event
table pair threaded through every reader, for a case needing one person to hold two
reactions of one emoji and retract exactly one. It is accepted the way the emoji-rename
split is accepted, and it heals itself the moment they react again. When a summary looks
wrong, `messages_fetch` reads what Discord has right now.

**Reactions are live-only, and the store says so.** A backfill reads reactions only for
messages the store has never seen, so a reaction added or taken back while the daemon was
down, on a message already stored, is never recovered — the summary keeps showing what the
daemon last saw. Only newly stored messages arrive with their current reactions, and only
when Discord agreed to list who left them — a refused listing leaves that one message's
reactions unread, recorded as such. The README and the tool descriptions state both rather
than promising completeness.

## Scheduling

`app/framework/scheduler.server.ts` is an in-process work queue, not a job server: one
pending array drained one task at a time, retries with exponential backoff up to a per-job
attempt cap, and `setInterval` timers for cron jobs. Nothing is persisted — a daemon
restart starts from an empty queue, which is why every job is safe to re-run from scratch.
`app/business/jobs.server.ts` lists the registered jobs and the daemon is the only process
that starts the runner.

Because that queue is serial, only work that can afford to wait behind a REST-heavy
backfill belongs on it. The liveness heartbeat does not: it is `startGatewayHeartbeat` in
the daemon wiring, a plain interval over a local insert, so ingestion health keeps reading
`receiving` while a long sweep runs. The interval reads the state of the client's one shard
and skips the insert unless it is `Ready` — a skipped beat is silence, and silence is
exactly what the quiet derivation reads. `client.isReady()` cannot stand in for it: it turns
true with the first login and stays true while the shard reconnects, and even after Discord
closed it for good. Whether the server itself is available is not asked. While a Discord
outage hides the server the link is still up, and it is the link the bot will hear the
server come back on.

## Testing

- **Unit**: Vitest against real throwaway SQLite stores. Global setup migrates one store
  in a folder whose name must contain `unit`, and every test file runs against its own
  copy of it, so files run in parallel without ever waiting on each other's write locks.
  Real queries, no mocks. Colocated `*.test.ts`, one `describe` per public function,
  fixtures with `crypto.randomUUID()` entropy, `fromSuccess` for happy paths, specific
  error assertions.
- **End-to-end**: specs named as behavior sentences (`a-bookmarked-message-survives-the-
  authors-edit.spec.ts`), one test per file. `tests/run-e2e.ts` deletes the E2E database
  file, migrates it, seeds it **once per run** through the real ingestion business
  functions (a scripted fake gateway feed — no network), then runs every spec against that
  one store and finishes with the coverage gate. Each spec spawns the real MCP server — over
  stdio, or `pnpm run mcp:http` when the spec is about serving over HTTP — and drives it with
  the real MCP SDK client. Discord REST calls are not mocked: the
  harness starts a local HTTP double on `127.0.0.1` and spawns the server with
  `DISCORD_API_BASE_URL` pointing at it, so the real `discord.js` REST client makes a real
  request the spec can assert on — or the double refuses it with a 403 to exercise the
  failure copy.
- **Coverage gate**: the E2E runner fails if any registered MCP tool was never called by
  the suite.
- **Generated types gate**: `app/db/scripts/generate.ts` builds `app/db/types.d.ts` by
  applying every migration in `app/db/migrations` to a throwaway store under
  `tests/.artifacts/` and deleting it afterwards, so the file is a pure function of the
  repository and no configured `DATABASE_PATH` can reach it. `app/db/scripts/generate.test.ts`
  regenerates the file under `test:unit` and fails when the committed copy has drifted.
- **TDD for bugs**: red, green, refactor. Mutation-prove any test whose absence assertion
  could false-pass.

## Definition of Done (headless adaptation)

A task is not done unless: lint + tsc + test:unit pass; any added or changed capability
extends the MCP server in the same PR (parity-gated); any user-visible behavior change has
an E2E spec and every MCP tool reaches the coverage gate; the README/setup docs stay
truthful to the shipped behavior; no leftover comments; a code-review audit loop has run
until the orchestrator is satisfied; the work is exercised end to end through a real MCP
client session; and a self-improvement pass closes the task.
