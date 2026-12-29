# Discord Manager

Let an AI assistant run your Discord server day for you. Discord Manager is a headless, self-hosted product: your own Discord bot ingests your server into a local append-only store, and an [MCP](https://modelcontextprotocol.io) server exposes it to the AI assistant you already use. There is no web UI — you catch up, triage mentions, manage bookmarks, and post replies by talking.

> "Catch me up on #engineering since yesterday, bookmark anything that needs me, and answer the deploy question in the thread."

Each person runs their own bot and their own local stack. Nothing is shared, and nothing leaves the machine it runs on but the Discord API calls your own bot makes and the answers your assistant asks for.

## What you get

- **Catch-up digests** — everything posted since a moment in time, across the server or in one channel, each message with a jump link. Long stretches come back 200 messages at a time, so your assistant can walk a busy week in order.
- **Alerts that speak in embeds** — a Sentry issue, an uptime page, a deploy bot: these post a rich embed and no text at all. The store keeps the embed as the text a person would read, and every message also lists the files attached to it, so an alert channel is as triageable as a conversation.
- **Mention triage** — the messages that pinged you or the bot you post through, exactly as Discord counts a ping, ready for an assistant to sort by what actually needs you.
- **Replies that say what they answer** — Discord shows a reply under a header naming the message it answers, and a sender who switches the ping off does not take that header away. Every message comes back with the message it answers, so a reply that never mentioned you and never pinged you still reads as an answer rather than a remark out of nowhere.
- **Reactions that count as answers** — every message comes back with the reactions still on it: which emoji, how many people, and whether one of them is you. A 👍 you left on a question *is* the answer you gave, so your assistant can tell what you have already handled from what is still waiting on words.
- **Bookmarks without Nitro** — react to any message with 🔖 and your bot records a bookmark; remove the reaction and it's gone. Your assistant can also bookmark by message link, resolve, and snooze — privately, with no reaction anyone can see. Only *your* 🔖 becomes a bookmark, so a whole team of bots coexists in one server without crosstalk.
- **Bookmarks sorted by what they're for** — every bookmark is filed under a reason you manage, so *"what am I on the hook to answer?"* is a different question from *"what should I read on the train?"*. A 🔖 reaction can't carry intent, so those land in your *Inbox* for your assistant to sort.
- **Bookmarks that say what they need** — your assistant can leave a short note on a bookmark: why that message was saved and what it needs from you. When another session goes through your bookmarks later, a message as bare as *"I think we should wait then"* comes with the question behind it: *"They need your yes or no on moving the launch date."*
- **Draft and send** — messages posted to any channel as your bot, optionally as a reply, with a status trail for every send. When a send comes back refused, your assistant can retry it as a linked second attempt, and the retry is refused outright unless the first one provably never reached the channel — so a message you asked for once can never turn up twice.
- **Threads on demand** — a public thread created in any channel, or anchored on a message somebody already posted, and its own `channelId` comes straight back for the messages that follow. A report too long for Discord's 2000 characters stays together under one heading instead of spreading across the channel, and the thread shows up in your channel list right away.
- **What leaving a role would cost you** — the channels and threads you can view and which of your roles lets you see each one, and, for any role you hold, the channels and server-wide permissions you would lose without it. Discord's own UI never answers that directly, so you no longer have to click through *View Server As Role* to find out.
- **Ingestion health** — whether the bot is still receiving from Discord and how far its history backfills have got, as plain readings with a concrete next action.

Everything is stored locally in SQLite as an append-only event history: edits are revisions, deletions are events, and nothing is ever erased — a bookmarked message survives the author's edit.

## Setup

You'll need [Node.js](https://nodejs.org) 22.12+ and [pnpm](https://pnpm.io) 10. The repository's `.nvmrc` names Node 22, the version CI tests, so nvm and fnm pick it when you enter the folder. Run `pnpm install` and the product under the same Node version: `better-sqlite3` is compiled for the version that installed it and refuses to load under any other.

### 1. Create your Discord app

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**. Name it after yourself — this bot acts for you (e.g. "Dana's Manager").
2. In **Bot**, click **Reset Token** and copy the token — you'll put it in `.env` in a moment. Keep it secret; it *is* your bot.
3. Still in **Bot**, under **Privileged Gateway Intents**, enable **Message Content Intent**. Without it Discord hands your bot empty messages.

### 2. Invite the bot to your server

In **OAuth2**, copy your **Client ID**, put it into this URL, open it, and pick your server:

```
https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&scope=bot&permissions=309237713920
```

`309237713920` is exactly View Channels + Send Messages + Send Messages in Threads + Create Public Threads + Read Message History — everything the product does, nothing it doesn't. You'll need to be a server admin, or ask one.

### 3. Configure

```bash
git clone https://github.com/seasonedcc/discord-manager.git
cd discord-manager
pnpm install
cp .env.example .env
```

On Linux, `pnpm install` may have to build `better-sqlite3` from source when no prebuilt binary matches your Node version — install `python3` and your distribution's build tools (`build-essential` on Debian and Ubuntu) first if the install stops there.

Fill in `.env` — the file explains where each value comes from: your bot token, your own Discord user id (so only *your* 🔖 reactions become bookmarks), and the server id.

Then create the local store:

```bash
pnpm run db:migrate
```

### 4. Start ingesting

```bash
pnpm run ingest
```

This is the long-running daemon: it connects to Discord's gateway, records everything as it happens — text, embeds, reactions, and what each message has attached to it — and backfills the history it missed while it was away, on startup and again after every reconnect. Each time it connects it asks Discord for the last message in every channel, and backfills only the channels that hold something newer than it has stored, that heard a new message before it could check what came before, that it has never backfilled, or whose last backfill did not finish — so a reconnect that missed nothing costs a few requests for the whole server rather than one per channel. If Discord will not answer, it backfills every channel. Threads Discord has archived get one last complete backfill each, tried again on every reconnect until it finishes, so nothing said just before they went quiet is lost; post in one and it is active again. When Discord does not let the bot read an archived thread, the bot stops asking for its messages; [Good to know](#good-to-know) says how to get them back. When Discord answers that a channel or thread no longer exists, it leaves the channel list and the backfill status, and the messages already saved from it stay. One case goes unnoticed: a thread deleted while the bot was off, after its last backfill had completed, stays listed as archived. Keep it running however you keep things running (a terminal tab is fine to start). It stops on purpose when it cannot write to its store that it connected or lost its connection, because going on could hide messages it missed, so once you rely on it, run it under something that starts it again after a short wait.

### 5. Wire up your assistant

The repo ships a [`.mcp.json`](.mcp.json) that wires the MCP server the way an assistant spawns it. With [Claude Code](https://claude.com/claude-code), opening the repo is enough — it picks up `.mcp.json` and asks you to approve the server the first time; approve it and it starts per session from then on. For any other MCP client, point it at:

```bash
pnpm run mcp
```

If your client cannot find `pnpm` — GUI apps often start without your shell's PATH — put the absolute path in `.mcp.json` instead (`which pnpm` tells you where it lives), and give it the repo directory as the working directory.

Your assistant spawns this server, so both have to live on one machine. When the bot runs somewhere else, [host it on a server](#host-it-on-a-server) instead.

Then just talk: *"What did I miss since this morning?"* — *"Bookmark that as something to answer later."* — *"Sort my bookmark inbox."* — *"Reply that we'll ship it Thursday."*

## Host it on a server

A bot that never misses a message wants a machine that never sleeps, and that is rarely the one your assistant runs on. `pnpm run mcp:http` serves the same tools over HTTP, so an assistant anywhere you allow can use a store that lives on the host.

### Serve the tools

On the host, follow steps 1 to 4 of [Setup](#setup). Then make a token:

```bash
openssl rand -hex 32
```

Put it in the host's `.env`:

```bash
MCP_HTTP_TOKEN=the-token-you-just-made
```

Keep both of these running from the repo directory, side by side, with whatever keeps things running on that machine:

```bash
pnpm run ingest
pnpm run mcp:http
```

The second one says where it listens: `Discord Manager is serving MCP at http://127.0.0.1:4141/mcp`.

| Setting | Default | What it decides |
| --- | --- | --- |
| `MCP_HTTP_TOKEN` | none — `mcp:http` refuses to start without it | The secret every client has to send, at least 32 characters long |
| `MCP_HTTP_HOST` | `127.0.0.1` | The address to listen on. The default is reachable only from the host itself |
| `MCP_HTTP_PORT` | `4141` | The port to listen on |

### Reach it safely

**The token is all anyone needs to read everything in your store and post as your bot.** The server speaks plain HTTP, so on an open network the token and your messages would travel in the clear. Put encryption in front before anything outside the host can reach it:

- **An SSH tunnel** needs no other setup. Leave `MCP_HTTP_HOST` alone and run this on your assistant's machine: `ssh -N -L 4141:127.0.0.1:4141 you@your-host`. The tools are then at `http://127.0.0.1:4141/mcp` there too.
- **A reverse proxy with TLS** on the host keeps `MCP_HTTP_HOST` alone as well. Forward to `http://127.0.0.1:4141`, let it pass the `Authorization` header through, and give it more than 55 seconds before it times a request out, because that is how long `activity_since` can wait.
- **An encrypted private network**, such as a VPN, works by setting `MCP_HTTP_HOST` to the host's address on that network.

### Connect your assistant

With Claude Code, on the assistant's machine:

```bash
claude mcp add --transport http discord-manager http://127.0.0.1:4141/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

Use your proxy's `https://` address or the private one instead if that is how you reach the host, and keep `/mcp` at the end. The command covers the project you run it in; add `--scope user` to have the tools everywhere. Any other MCP client that speaks Streamable HTTP takes the same address and the same header.

Restarting `mcp:http` is safe at any moment. It keeps no session, so a connected assistant simply carries on with its next call, and a stop lets the calls already under way finish and their answers arrive whole — a send reaches Discord and gets recorded, and an `activity_since` wait can hold the stop for up to 55 seconds, so allow it that long before anything kills it. Do restart it after restoring a backup: a running server keeps the old file open.

### Check that it is receiving

```bash
curl -i http://127.0.0.1:4141/health
```

`/health` takes no token and says nothing but yes or no, so a monitor can poll it. It answers `200` while the store opens and the bot is receiving from Discord, and `503` otherwise. A `503` means one of these:

- The bot was last seen on Discord more than five minutes ago: `pnpm run ingest` stopped, or it cannot get back to Discord however often it tries. Those are the same five minutes `ingestion_status` allows, so an ordinary reconnect never trips it.
- The bot has never connected. Check `DISCORD_BOT_TOKEN` and `DISCORD_GUILD_ID`.
- There is no store at `DATABASE_PATH`, or it cannot be opened. `pnpm run db:migrate` creates it.

`ingestion_status` tells you which of the first two it is. No answer at all means `mcp:http` itself is down.

## Try it before inviting a bot

Want to feel the product before touching the Developer Portal? Seed a demo store and point your assistant at it:

```bash
pnpm install
cp .env.example .env    # any bot token; both Discord ids can be made up, at Discord's own 17 to 20 digits, e.g. 123456789012345678
pnpm run db:migrate
pnpm run db:seed:dev
```

The seed only ever runs against a freshly created, empty database. With demo credentials, everything that reads from the local store works — catch-ups, mentions, bookmarks, channels, the people who posted, and `ingestion_status`, which reads as a bot connected and caught up on every channel except `#leadership`: Discord does not let the bot read that one, so you can see how an unavailable channel looks. Sending fails, and so do `messages_fetch`, `threads_create`, `roles_list` and `channels_access`: all five go to Discord live and need a real bot token and a real server. The seed leaves one refused send behind so you can see `messages_send_status` offer a retry.

## The tools

| Tool | What you get |
| --- | --- |
| `channels_list` | The channels the bot can see, with the name each one carries now, plus its topic, category and position when it has them — and for threads, whether Discord has archived them, archived ones last |
| `members_list` | The people the bot has seen post in your server, each with the `discordUserId` a `<@id>` mention needs and the username and display name they go by now — matched on part of a name in any case, or taken whole |
| `roles_list` | Every role on your server, read live from Discord — its id, whether it can be mentioned, whether it grants Administrator, and whether you hold it — plus whether you own the server |
| `channels_access` | The channels and active threads you can view right now, read live from Discord, each with the roles that let you see it — and, given one of your roles, which of them you would lose without it and the server-wide permissions you would no longer have |
| `activity_since` | Whether the store recorded anything after an instant — counts and newest timestamps for new messages, pings of you or of your bot, and bookmark additions, on the store's own clock, with no content — answering at once, or holding the call open until something lands |
| `messages_catch_up` | Everything posted since a moment in time, across the server or in one channel, 200 at a time — each message with its text, the text of any embeds it carries, what is attached to it, the reactions still on it, and, when it is a reply, which message it answers |
| `mentions_list` | The messages that pinged you or your bot since a moment in time — someone naming either of you, plus replies the sender left the ping on — each with its text, the text of any embeds it carries, what is attached to it, the reactions still on it, and, when it is a reply, which message it answers |
| `messages_count` | How many messages match and nothing else — a total, the first and last matching timestamps, and a count per UTC day when you ask for one — narrowed by channel, by text in a message or its embeds, and by a window, over as much history as the store holds |
| `bookmarks_add` | A bookmark from a Discord message link, filed under the reason you pick, and optionally a note saying why it was saved and what it needs from you |
| `bookmarks_list` | The bookmarks still waiting on you, each with its reason, its note when it has one, its text, the text of any embeds it carries, what is attached to it, the reactions still on it, and, when it is a reply, which message it answers — snoozed ones and single-reason views on request |
| `bookmarks_resolve` | A bookmark cleared, leaving any reaction in Discord untouched |
| `bookmarks_snooze` | A bookmark hidden until the moment you pick |
| `bookmarks_set_reason` | A bookmark filed under a different reason — how an unsorted 🔖 capture leaves the Inbox |
| `bookmarks_set_note` | The note on a bookmark written, reworded or removed — how a 🔖 capture gets one, and how it keeps up while the bookmark waits |
| `bookmark_reasons_list` | The reasons you can file bookmarks under, with how many bookmarks each one holds |
| `bookmark_reasons_add` | A reason of your own, on top of the ones you started with |
| `bookmark_reasons_edit` | A reason reworded, on every bookmark already carrying it |
| `bookmark_reasons_retire` | A reason taken out of circulation, without disturbing the bookmarks that carry it |
| `messages_fetch` | One message read live from Discord — the text, embeds, reactions, freshly signed attachment links and reply header it has right now — for when the stored copy has gone stale |
| `messages_send` | A message posted to a channel as your bot, optionally as a reply to a message in that same channel, or as a guarded retry of an earlier send |
| `messages_send_status` | Where a send ended up — delivered, skipped, failed, still on its way, or stalled when nothing was ever recorded — whether it can be retried, and every attempt already made at it |
| `threads_create` | A public thread created in a channel, or anchored on a message the bot has ingested, with a `channelId` of its own to post into and the link that opens it in Discord |
| `ingestion_status` | Whether the bot is receiving from Discord, how far backfills have got, which channels Discord does not let the bot read, when it last checked every channel for missed messages, and when a channel last needed a backfill |

## Good to know

- **🔖 reactions are visible to the channel**, like any reaction. When you'd rather bookmark quietly, ask your assistant to `bookmarks_add` the message link — nothing appears in Discord.
- **Every bookmark carries a reason**, so your assistant can triage by intent rather than guess. You start with six: *Answer later*, *To-do*, *Follow up*, *Read later*, *Reference*, and *Inbox*. Add, reword, and retire your own with the `bookmark_reasons_*` tools — retiring one leaves the bookmarks already carrying it untouched, still showing its name.
- **A 🔖 reaction cannot carry intent**, so captures land in *Inbox* rather than have one invented for them. Ask your assistant to sort the inbox — *"what's in my bookmark inbox?"* — and it files each one with `bookmarks_set_reason`. Inbox is the one reason you cannot reword or retire, because it is where every unsorted capture has to land.
- **A bookmark made again starts over.** Resolving a bookmark or taking the 🔖 back ends its reason, its note and any snooze. React with 🔖 to the same message later and it lands in your *Inbox*, awake and without a note, like any new capture.
- **A note lasts as long as its bookmark.** `bookmarks_add` takes one as it files a message, and `bookmarks_set_note` writes, rewords or removes it afterwards, up to 500 characters. A 🔖 capture starts without one. Filing the bookmark under another reason, snoozing it, or putting a 🔖 on a message your assistant already bookmarked keeps the note. Notes stay in your store and are never posted to Discord.
- **Attachment links are fingerprints, not archives.** Discord signs the URL of every uploaded file and stops honoring it after about a day. The store keeps the filename, the size and that URL so your assistant can say what came with a message and open it while the link is fresh — nothing is ever downloaded, so an old bookmark names its attachment without being able to fetch it. When the link has gone stale, `messages_fetch` asks Discord for that one message again and comes back with a freshly signed one.
- **What the bot misses while it is disconnected comes back.** Every time it reconnects it fills the gap in each channel, even one where people kept talking before it could look. What it cannot notice is a message lost while the connection looked healthy — one Discord never delivered, or one that could not be saved, as on a full disk — once a later message in that channel arrives. And a gap that an earlier version skipped may stay skipped, except in a channel whose backfill never finished. One such gap is the history from before the first message that arrived live in a channel where the bot lacked Read Message History. When a conversation seems to be missing a piece, open it in Discord.
- **A channel whose history the bot may not read is unavailable, not failed.** `ingestion_status` lists it under `unavailableChannelNames`, because that is usually a permission somebody set. Your assistant can mention it once and leave it there, unless you expected the bot to read that channel, and keep its warnings for `failedChannelNames`, the backfills that stopped on an error. Whatever was saved from the channel stays in the store, and new messages keep arriving when Read Message History is all the bot lacks. If you want the rest, ask a server admin to give the bot View Channel and Read Message History there, Connect too if it is a voice channel, and to add it to the thread if it is a private one: the ingest daemon tries again as soon as Discord tells it the channel changed, and otherwise the next time it connects. An archived thread needs one more step: once the bot has access, somebody has to post in it, and what the bot missed there arrives then.
- **A channel Discord hides from the bot keeps the name it had.** When the bot loses View Channel, Discord stops telling it what the channel is called. `channels_list` goes on listing the channel the way the bot last saw it, `ingestion_status` names it under `unavailableChannelNames`, and whatever was saved stays readable. What people post there meanwhile arrives once the bot has access again, except in an archived thread nobody posts in afterwards. A channel the bot was never allowed to see is not listed or counted anywhere. Give the bot View Channel while the ingest daemon is running and the channel appears, with its history fetched right away.
- **A bot that can read nothing does need you.** When Discord does not let it read the history of a single channel or thread, or shows it no channel at all, the backfill status is `nothingReadable`. Usually the bot was invited without View Channel. Ask a server admin to give it View Channel and Read Message History, then restart the ingest daemon. A bot that loses only Read Message History later usually reads as unavailable instead, because a channel that finished and has been quiet since still counts as read. The channels Discord refused are listed there.
- **Embeds are captured from the moment you start ingesting.** Messages the bot recorded before this — and any history it backfilled then — keep only their text, because the backfill leaves a message it already has as it is. Everything ingested from now on carries its embeds and attachments. For an older message, `messages_fetch` reads its embeds live rather than pretending they were never there.
- **Reactions are recorded live, and read as what still stands.** Every reaction that lands while the bot is running is recorded as it happens, and a message the bot stores for the first time — including one its backfill walks — arrives with the reactions it already carries — unless Discord refuses to list who reacted to it, in which case the message still arrives, without them, and `ingestion_status` names the channel it happened in. What it cannot recover is what changed while it was down on a message it already had: the backfill reads reactions only for messages it has never seen, so a reaction added or taken back during downtime on older history stays unknown to it. When it matters, `messages_fetch` reads a message's current reactions live. What comes back is what Discord showed the bot: a reaction somebody took back is gone from the summary, and who took it back is nobody's business but theirs.
- **A reply says what it answers, whether or not it pinged anyone.** Discord stamps a reply with the message it answers, and that stamp survives the sender switching the ping off. Every message `messages_catch_up`, `mentions_list` and `bookmarks_list` return carries `repliedTo` — the answered message's `discordMessageId`, a link that opens it in Discord, and its `messageId` when the store holds it too, so your assistant can read the question straight back. Like embeds, this is captured from the moment you start ingesting: a message the bot recorded before then carries `repliedTo` null, and `messages_fetch` reads the reply header live for those.
- **Answers to your bot are mentions of you.** Your bot posts on your behalf through `messages_send`, and people reply to it — sometimes naming it, more often as a reply Discord stamps as a ping. `mentions_list` counts a ping of your bot exactly as it counts a ping of you, and `activity_since` counts it by the same rule. You never configure the bot's id: the ingest daemon reads it off Discord the moment it connects, so this works from the first run of `pnpm run ingest`, and a store no daemon has ever connected simply keeps answering with pings of you alone. Nobody pings themselves, so what your bot posted naming your bot stays out, and so does a note you wrote naming yourself — while a message your bot posted naming you still comes back.
- **A standing watch waits, instead of asking over and over.** `activity_since` answers on the spot, which is all a cheap poll needs. Give it `waitSeconds` — a whole number from 1 to 55 — and it holds the call open instead: it comes back the moment the store records anything after your cursor, and otherwise at the deadline with the same zeros. A watch loop is then one waiting call after another, so your assistant notices a message a second or two after it lands rather than spending a turn on every check, and reads the stream with `messages_catch_up`, `mentions_list` or `bookmarks_list` once a count comes back positive. The 55-second cap keeps every wait inside the one-minute limit MCP clients usually put on a call.
- **`messages_fetch` is the escape hatch, not the reading tool.** Catching up, listing mentions and listing bookmarks answer instantly out of the local store and never touch the network — that is where reading belongs. Reach for `messages_fetch` when you need what only Discord has right now: a fresh attachment link, the embeds of a message ingested before they were captured, or the reactions standing on a message — which emoji, how many of each, and whether you are among the people who reacted. It never tells you *who* the others are: reactor identities are read to answer that one question and never leave your machine. If Discord refuses to list them, the fetch still comes back with the message and simply says nothing about reactions, rather than claiming there are none.
- **Pinging somebody takes their id, not their name.** Discord only pings when a message carries `<@id>`, so a reply that reads *"Maya — can you take this?"* reaches nobody. `members_list` turns part of a name into that id, and turns an id you met inside somebody else's message back into a person. The bot learns a person the first time it sees them post, which is also why nobody who has only ever lurked is in there. Only the bot you post through is marked, with `isYourBot` — Discord tells the ingest daemon which account it connected as, and nothing in the store says whether anyone else is a bot, so nothing here claims to know.
- **Before you leave a role, ask what it costs.** `channels_access` with a role's `discordRoleId` from `roles_list` runs Discord's own permission rules twice — once with the roles you hold and once without that one — and answers with every channel and active thread you can view now, whether you could still view it, and the server-wide permissions you would no longer have without it, worded as Discord's role settings word them. When the answer is trivially nothing, it says why: you own the server, another of your roles grants Administrator, or you never held the role. While you are timed out it judges you the way Discord does meanwhile — only View Channels and Read Message History count — and says until when. Owning the server or holding Administrator exempts you, so then it says nothing about the timeout, unless the role you ask about is all that exempts you. It only ever names channels you can view right now — a channel hidden from you stays hidden. And it judges only what Discord shows the bot: a channel the bot cannot view may be missing from the answer and its active threads always are, archived threads are left out, and so is a private thread you see only because someone added you to it.
- **Every tool says whether it only reads.** A client that honors MCP's read-only hint can let your assistant catch up without asking, and still stop for your approval before it posts, opens a thread, or changes a bookmark or a reason.
- **One deployment, one server, one owner.** The bot only records the server you configured, and only answers to you. Teammates clone the repo and create their own app — five minutes each, no shared infrastructure.
- **This is a bot, not your account.** Automating a user account ("self-botting") violates Discord's Terms of Service and risks a ban; Discord Manager only ever acts through a bot you created, posting as itself.

## Back up your history

Your store is the only copy of everything your bot ever saw, and it is a binary SQLite file that outgrows a git host fast — GitHub warns at 50 MB per file and refuses at 100 MB, and every commit of a binary store carries the whole file again.

`pnpm run db:export` writes the store out as text you can commit:

```bash
pnpm run db:export              # writes ./data/dump
pnpm run db:export ./somewhere  # or wherever you want it
```

The dump is one `INSERT` line per row, split into 16 MiB chunk files per table, next to a `schema.sql` and a `manifest.json` saying how many rows each table should hold. Because the store is append-only and rows come out in id order — which is the order they arrived — every chunk but the last of each table comes out byte-identical to the previous export. Git stores only what you appended, and no file ever nears the limit. `data/dump/` is the one thing under `data/` that isn't gitignored, so committing it works out of the box. Exporting is safe while `pnpm run ingest` keeps running: it opens the store read-only and reads one consistent snapshot.

The dump directory can be a git repository of its own: an export replaces only the files it wrote — `schema.sql`, `manifest.json`, and the per-table chunk folders — and never touches anything else in there, so your `.git`, your remotes, and any notes you keep beside the dump all survive.

A good cadence is to export and commit after any session that changed the store — a catch-up, a bookmark sweep, a day of ingestion.

Restoring goes into a fresh file:

```bash
pnpm run db:import ./data/dump   # restores into DATABASE_PATH
pnpm run db:migrate              # apply any migrations newer than the dump
```

The import refuses to run when `DATABASE_PATH` already exists, so it can never eat a store you still have. Before it says it worked it verifies the result — SQLite's integrity check, a foreign key check across every table, and the row count restored per table against the count `manifest.json` recorded at export. If any of that fails it says which table came up short, leaves the file for you to look at, and exits non-zero. If the restore breaks part-way instead — an unreadable `schema.sql`, a truncated chunk — it says so, removes the half-written file it had just created, and leaves the path clear to run again once the dump is fixed.

## Development

```bash
pnpm run test:unit   # Vitest against a real throwaway SQLite store — no mocks
pnpm run test:e2e    # behavior specs driving the real MCP server over stdio and HTTP
pnpm run test        # both
pnpm run lint
pnpm run tsc
```

The store is append-only — `INSERT` is the only write, and state is computed at query time. The end-to-end suite seeds through the real ingestion code with a scripted gateway feed, spawns the real MCP server, and fails if any registered tool goes unexercised. [docs/architecture.md](docs/architecture.md) has the full picture; [CLAUDE.md](CLAUDE.md) carries the working conventions if you're contributing with an AI assistant.

## License

[MIT](LICENSE) © [Seasoned](https://seasoned.cc)
