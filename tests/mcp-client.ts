import { spawn } from 'node:child_process'
import { type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { recordToolCall } from './coverage/gate'
import { nextDiscordId } from './discord-ids'
import { waitForTheStoreClockToTick } from './seed/clock'

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)

const serverEnvironment = {
  DATABASE_PATH: path.join(repositoryRoot, 'tests', '.artifacts', 'e2e.db'),
  DISCORD_BOT_TOKEN: 'end-to-end-bot-token',
  DISCORD_GUILD_ID: '1400000000000000001',
  DISCORD_OWNER_USER_ID: '1400000000000000002',
}

const httpServerToken = 'end-to-end-http-token-that-guards-nothing'
const httpServerPatienceMilliseconds = 15_000

const channelMessagesPath = /^\/v10\/channels\/(\d{17,20})\/messages$/
const channelMessagePath =
  /^\/v10\/channels\/(\d{17,20})\/messages\/(\d{17,20})$/
const messageReactionPath =
  /^\/v10\/channels\/(\d{17,20})\/messages\/(\d{17,20})\/reactions\/([^/]+)$/
const channelThreadsPath = /^\/v10\/channels\/(\d{17,20})\/threads$/
const messageThreadsPath =
  /^\/v10\/channels\/(\d{17,20})\/messages\/(\d{17,20})\/threads$/
const guildPath = /^\/v10\/guilds\/(\d{17,20})$/
const guildMemberPath = /^\/v10\/guilds\/(\d{17,20})\/members\/(\d{17,20})$/
const guildChannelsPath = /^\/v10\/guilds\/(\d{17,20})\/channels$/
const guildActiveThreadsPath = /^\/v10\/guilds\/(\d{17,20})\/threads\/active$/
const unknownMessageCode = 10008
const unknownGuildCode = 10004
const unknownMemberCode = 10007
const missingAccessCode = 50001
const unknownChannelCode = 10003
const threadAlreadyCreatedCode = 160004
const publicThreadType = 11
const privateThreadType = 12
const channelTypes = {
  announcement: 5,
  category: 4,
  stage: 13,
  text: 0,
  voice: 2,
}
const roleOverwriteType = 0
const memberOverwriteType = 1

type RecordedSend = {
  content: string
  discordChannelId: string
  discordMessageId: string
  replyToDiscordMessageId: string | null
}

type RecordedThread = {
  anchorDiscordMessageId: string | null
  autoArchiveDuration: number
  discordThreadId: string
  name: string
  parentDiscordChannelId: string
  type: number | undefined
}

type RecordedRead = {
  discordChannelId: string
  discordMessageId: string
}

type LiveEmbed = {
  author?: { name: string }
  description?: string
  fields?: { name: string; value: string }[]
  footer?: { text: string }
  timestamp?: string
  title?: string
  url?: string
}

type LiveReaction = {
  botReacted?: boolean
  emoji: { animated?: boolean; id: string | null; name: string | null }
  reactorDiscordUserIds: string[]
  superReactorDiscordUserIds?: string[]
}

type LiveMessage = {
  answering?: { discordChannelId: string; discordMessageId: string }
  answeringAMessageDiscordDoesNotName?: { discordChannelId: string }
  attachments?: { filename: string; size: number; url: string }[]
  content?: string
  embeds?: LiveEmbed[]
  flags?: number
  forwarding?: { discordChannelId: string; discordMessageId: string }
  reactions?: LiveReaction[]
}

type HeldRole = {
  id: string
  mentionable: boolean
  name: string
  permissions: bigint
  position: number
}

type HeldOverwrite = {
  allow?: bigint
  deny?: bigint
  id: string
  member?: boolean
}

type HeldChannel = {
  id: string
  kind?: keyof typeof channelTypes
  name: string
  overwrites?: HeldOverwrite[]
  parentId?: string
  position: number
}

type HeldThread = {
  id: string
  name: string
  parentId: string
  private?: boolean
}

type HeldServer = {
  channels: HeldChannel[]
  memberRoleIds: Record<string, string[]>
  memberTimedOutUntil?: Record<string, string>
  ownerDiscordUserId: string
  roles: HeldRole[]
  threads: HeldThread[]
}

const replyMessageType = 19
const defaultMessageType = 0

function answer(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function messageTypeOf(held: LiveMessage) {
  return held.answering || held.answeringAMessageDiscordDoesNotName
    ? replyMessageType
    : defaultMessageType
}

function messageReferenceOf(held: LiveMessage) {
  const located = held.answering ?? held.forwarding

  if (located) {
    return {
      channel_id: located.discordChannelId,
      guild_id: serverEnvironment.DISCORD_GUILD_ID,
      message_id: located.discordMessageId,
    }
  }

  const unnamed = held.answeringAMessageDiscordDoesNotName

  if (!unnamed) return undefined

  return {
    channel_id: unnamed.discordChannelId,
    guild_id: serverEnvironment.DISCORD_GUILD_ID,
  }
}

function reactionAnswersTo({ emoji }: LiveReaction, key: string) {
  if (!emoji.id) return key === emoji.name

  return key.endsWith(`:${emoji.id}`)
}

async function startDiscordDouble() {
  const sends: RecordedSend[] = []
  const reads: RecordedRead[] = []
  const threads: RecordedThread[] = []
  const refusedChannelIds = new Set<string>()
  const refusedThreadChannelIds = new Set<string>()
  const alreadyThreadedMessageIds = new Set<string>()
  const heldMessages = new Map<string, LiveMessage>()
  const forgottenMessageIds = new Set<string>()
  const unlistableReactionMessageIds = new Set<string>()
  const serverReads: string[] = []
  let heldServer: HeldServer | undefined
  let refusingServerReads = false
  let beforeAnsweringSends = async () => {}

  function serveServerRead(
    response: ServerResponse,
    pathname: string,
    discordGuildId: string,
    answerFrom: (server: HeldServer) => void
  ) {
    serverReads.push(pathname)

    if (refusingServerReads) {
      return answer(response, 403, {
        message: 'Missing Access',
        code: missingAccessCode,
      })
    }

    if (!heldServer || discordGuildId !== serverEnvironment.DISCORD_GUILD_ID) {
      return answer(response, 404, {
        message: 'Unknown Guild',
        code: unknownGuildCode,
      })
    }

    answerFrom(heldServer)
  }

  function serveGuild(response: ServerResponse, server: HeldServer) {
    answer(response, 200, {
      id: serverEnvironment.DISCORD_GUILD_ID,
      name: 'The team server',
      owner_id: server.ownerDiscordUserId,
      roles: server.roles.map((role) => ({
        color: 0,
        flags: 0,
        hoist: false,
        id: role.id,
        managed: false,
        mentionable: role.mentionable,
        name: role.name,
        permissions: String(role.permissions),
        position: role.position,
      })),
    })
  }

  function serveGuildMember(
    response: ServerResponse,
    server: HeldServer,
    discordUserId: string
  ) {
    const roleIds = server.memberRoleIds[discordUserId]

    if (!roleIds) {
      return answer(response, 404, {
        message: 'Unknown Member',
        code: unknownMemberCode,
      })
    }

    answer(response, 200, {
      communication_disabled_until:
        server.memberTimedOutUntil?.[discordUserId] ?? null,
      deaf: false,
      flags: 0,
      joined_at: '2026-01-05T09:00:00.000Z',
      mute: false,
      roles: roleIds,
      user: { id: discordUserId, username: `member-${discordUserId}` },
    })
  }

  function serveGuildChannels(response: ServerResponse, server: HeldServer) {
    answer(
      response,
      200,
      server.channels.map((channel) => ({
        guild_id: serverEnvironment.DISCORD_GUILD_ID,
        id: channel.id,
        name: channel.name,
        parent_id: channel.parentId ?? null,
        permission_overwrites: (channel.overwrites ?? []).map(
          ({ allow = 0n, deny = 0n, id, member }) => ({
            allow: String(allow),
            deny: String(deny),
            id,
            type: member ? memberOverwriteType : roleOverwriteType,
          })
        ),
        position: channel.position,
        type: channelTypes[channel.kind ?? 'text'],
      }))
    )
  }

  function serveGuildActiveThreads(
    response: ServerResponse,
    server: HeldServer
  ) {
    answer(response, 200, {
      members: [],
      threads: server.threads.map((thread) => ({
        guild_id: serverEnvironment.DISCORD_GUILD_ID,
        id: thread.id,
        name: thread.name,
        parent_id: thread.parentId,
        type: thread.private ? privateThreadType : publicThreadType,
      })),
    })
  }

  async function serveSend(
    response: ServerResponse,
    discordChannelId: string,
    body: Buffer
  ) {
    await beforeAnsweringSends()

    if (refusedChannelIds.has(discordChannelId)) {
      return answer(response, 403, {
        message: 'Missing Permissions',
        code: 50013,
      })
    }

    const sent = JSON.parse(body.toString('utf8')) as {
      content: string
      message_reference?: { message_id: string }
    }
    const discordMessageId = nextDiscordId()

    sends.push({
      content: sent.content,
      discordChannelId,
      discordMessageId,
      replyToDiscordMessageId: sent.message_reference?.message_id ?? null,
    })

    answer(response, 200, {
      id: discordMessageId,
      channel_id: discordChannelId,
      content: sent.content,
    })
  }

  // Discord gives a thread anchored on a message the message's own snowflake as
  // its channel id; a thread of its own gets a fresh one.
  function serveThread(
    response: ServerResponse,
    parentDiscordChannelId: string,
    anchorDiscordMessageId: string | null,
    body: Buffer
  ) {
    if (refusedThreadChannelIds.has(parentDiscordChannelId)) {
      return answer(response, 403, {
        message: 'Missing Permissions',
        code: 50013,
      })
    }

    if (
      anchorDiscordMessageId &&
      forgottenMessageIds.has(anchorDiscordMessageId)
    ) {
      return answer(response, 404, {
        message: 'Unknown Message',
        code: unknownMessageCode,
      })
    }

    if (
      anchorDiscordMessageId &&
      alreadyThreadedMessageIds.has(anchorDiscordMessageId)
    ) {
      return answer(response, 400, {
        message: 'A thread has already been created for this message',
        code: threadAlreadyCreatedCode,
      })
    }

    const asked = JSON.parse(body.toString('utf8')) as {
      auto_archive_duration: number
      name: string
      type?: number
    }
    const discordThreadId = anchorDiscordMessageId ?? nextDiscordId()

    threads.push({
      anchorDiscordMessageId,
      autoArchiveDuration: asked.auto_archive_duration,
      discordThreadId,
      name: asked.name,
      parentDiscordChannelId,
      type: asked.type,
    })

    answer(response, 200, {
      id: discordThreadId,
      name: asked.name,
      parent_id: parentDiscordChannelId,
      type: publicThreadType,
    })
  }

  function serveMessage(
    response: ServerResponse,
    discordChannelId: string,
    discordMessageId: string
  ) {
    reads.push({ discordChannelId, discordMessageId })

    if (forgottenMessageIds.has(discordMessageId)) {
      return answer(response, 404, {
        message: 'Unknown Message',
        code: unknownMessageCode,
      })
    }

    const held = heldMessages.get(discordMessageId)

    if (!held) {
      return answer(response, 404, {
        message: 'Unknown Channel',
        code: unknownChannelCode,
      })
    }

    answer(response, 200, {
      id: discordMessageId,
      channel_id: discordChannelId,
      content: held.content ?? '',
      attachments: held.attachments ?? [],
      embeds: held.embeds ?? [],
      flags: held.flags ?? 0,
      type: messageTypeOf(held),
      message_reference: messageReferenceOf(held),
      reactions: (held.reactions ?? []).map((reaction) => ({
        count:
          reaction.reactorDiscordUserIds.length +
          (reaction.superReactorDiscordUserIds ?? []).length,
        count_details: {
          burst: (reaction.superReactorDiscordUserIds ?? []).length,
          normal: reaction.reactorDiscordUserIds.length,
        },
        me: reaction.botReacted ?? false,
        emoji: reaction.emoji,
      })),
    })
  }

  function serveReactors(
    response: ServerResponse,
    discordMessageId: string,
    emoji: string,
    query: URLSearchParams
  ) {
    if (unlistableReactionMessageIds.has(discordMessageId)) {
      return answer(response, 403, { message: 'Missing Access', code: 50001 })
    }

    const reaction = (heldMessages.get(discordMessageId)?.reactions ?? []).find(
      (candidate) => reactionAnswersTo(candidate, emoji)
    )

    if (!reaction) {
      return answer(response, 404, {
        message: `The Discord double holds no ${emoji} reaction on message ${discordMessageId}`,
        code: 0,
      })
    }

    const reactors =
      query.get('type') === '1'
        ? (reaction.superReactorDiscordUserIds ?? [])
        : reaction.reactorDiscordUserIds
    const after = query.get('after')
    const limit = Number(query.get('limit') ?? '25')
    const resumeAt = after ? reactors.indexOf(after) : -1

    if (after && resumeAt === -1) {
      return answer(response, 400, {
        message: `The Discord double has no reactor ${after} to page after`,
        code: 0,
      })
    }

    const start = resumeAt + 1

    answer(
      response,
      200,
      reactors.slice(start, start + limit).map((id) => ({ id }))
    )
  }

  const server = createServer((request, response) => {
    const chunks: Buffer[] = []

    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const { pathname, searchParams } = new URL(
        request.url ?? '',
        'http://discord.double'
      )
      const posted =
        request.method === 'POST' ? pathname.match(channelMessagesPath) : null
      const read =
        request.method === 'GET' ? pathname.match(channelMessagePath) : null
      const reactors =
        request.method === 'GET' ? pathname.match(messageReactionPath) : null
      const threaded =
        request.method === 'POST' ? pathname.match(channelThreadsPath) : null
      const anchored =
        request.method === 'POST' ? pathname.match(messageThreadsPath) : null
      const guild = request.method === 'GET' ? pathname.match(guildPath) : null
      const guildMember =
        request.method === 'GET' ? pathname.match(guildMemberPath) : null
      const guildChannels =
        request.method === 'GET' ? pathname.match(guildChannelsPath) : null
      const guildActiveThreads =
        request.method === 'GET' ? pathname.match(guildActiveThreadsPath) : null

      if (posted) {
        return serveSend(response, posted[1], Buffer.concat(chunks))
      }

      if (threaded) {
        return serveThread(response, threaded[1], null, Buffer.concat(chunks))
      }

      if (anchored) {
        return serveThread(
          response,
          anchored[1],
          anchored[2],
          Buffer.concat(chunks)
        )
      }

      if (read) return serveMessage(response, read[1], read[2])

      if (guild) {
        return serveServerRead(response, pathname, guild[1], (server) =>
          serveGuild(response, server)
        )
      }

      if (guildMember) {
        return serveServerRead(response, pathname, guildMember[1], (server) =>
          serveGuildMember(response, server, guildMember[2])
        )
      }

      if (guildChannels) {
        return serveServerRead(response, pathname, guildChannels[1], (server) =>
          serveGuildChannels(response, server)
        )
      }

      if (guildActiveThreads) {
        return serveServerRead(
          response,
          pathname,
          guildActiveThreads[1],
          (server) => serveGuildActiveThreads(response, server)
        )
      }

      if (reactors) {
        return serveReactors(
          response,
          reactors[2],
          decodeURIComponent(reactors[3]),
          searchParams
        )
      }

      answer(response, 404, {
        message: `The Discord double serves no ${request.method} ${request.url}`,
        code: 0,
      })
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })

  const { port } = server.address() as AddressInfo

  return {
    acceptSendsTo(discordChannelId: string) {
      refusedChannelIds.delete(discordChannelId)
    },
    baseUrl: `http://127.0.0.1:${port}`,
    beforeAnsweringSends(happen: () => Promise<void>) {
      beforeAnsweringSends = happen
    },
    forgetsMessage(discordMessageId: string) {
      heldMessages.delete(discordMessageId)
      forgottenMessageIds.add(discordMessageId)
    },
    holdsServer(server: HeldServer) {
      heldServer = server
    },
    holdsMessage(discordMessageId: string, live: LiveMessage) {
      forgottenMessageIds.delete(discordMessageId)
      heldMessages.set(discordMessageId, live)
    },
    reads,
    refuseReactorListingsOf(discordMessageId: string) {
      unlistableReactionMessageIds.add(discordMessageId)
    },
    refuseServerReads() {
      refusingServerReads = true
    },
    refuseSendsTo(discordChannelId: string) {
      refusedChannelIds.add(discordChannelId)
    },
    refuseThreadsIn(discordChannelId: string) {
      refusedThreadChannelIds.add(discordChannelId)
    },
    refuseThreadsOn(discordMessageId: string) {
      alreadyThreadedMessageIds.add(discordMessageId)
    },
    sends,
    serverReads,
    threads,
    async stop() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    },
  }
}

type ToolErrors = {
  errors: { message: string; name: string; path: string[] }[]
}

type McpSession = {
  call: <Payload>(
    name: string,
    input?: Record<string, unknown>
  ) => Promise<Payload>
  callExpectingRefusal: (
    name: string,
    input?: Record<string, unknown>
  ) => Promise<ToolErrors>
  close: () => Promise<void>
  discord: DiscordDouble
  listTools: () => Promise<Tool[]>
}

type DiscordDouble = Awaited<ReturnType<typeof startDiscordDouble>>

const openSessions = new Set<McpSession>()

async function openSession(transport: Transport, discord: DiscordDouble) {
  const client = new Client({
    name: 'discord-manager-end-to-end',
    version: '0.1.0',
  })

  await client.connect(transport)

  async function readToolResult(name: string, input: Record<string, unknown>) {
    const result = await client.callTool({ arguments: input, name })

    recordToolCall(name)
    await waitForTheStoreClockToTick()

    const content = result.content as { text?: string }[]
    const text = content.map((part) => part.text ?? '').join('')

    return { isError: result.isError === true, payload: JSON.parse(text), text }
  }

  const session: McpSession = {
    async call<Payload>(name: string, input: Record<string, unknown> = {}) {
      const { isError, payload, text } = await readToolResult(name, input)

      if (isError) {
        throw new Error(`The tool ${name} answered with an error: ${text}`)
      }

      return payload as Payload
    },
    async callExpectingRefusal(
      name: string,
      input: Record<string, unknown> = {}
    ) {
      const { isError, payload, text } = await readToolResult(name, input)

      if (!isError) {
        throw new Error(
          `The tool ${name} was expected to refuse, but answered: ${text}`
        )
      }

      return payload as ToolErrors
    },
    discord,
    async listTools() {
      const { tools } = await client.listTools()

      return tools
    },
    async close() {
      openSessions.delete(session)
      await client.close()
      await discord.stop()
    },
  }

  openSessions.add(session)

  return session
}

async function openMcpSession(environment: Record<string, string> = {}) {
  const discord = await startDiscordDouble()

  return await openSession(
    new StdioClientTransport({
      args: ['run', 'mcp'],
      command: 'pnpm',
      cwd: repositoryRoot,
      env: {
        ...getDefaultEnvironment(),
        ...serverEnvironment,
        DISCORD_API_BASE_URL: discord.baseUrl,
        ...environment,
      },
      stderr: 'inherit',
    }),
    discord
  )
}

const runningHttpServers = new Map<number, () => Promise<void>>()

function signalProcessGroup(leader: number, signal: NodeJS.Signals | 0) {
  try {
    return process.kill(-leader, signal)
  } catch {
    return false
  }
}

process.once('exit', () => {
  for (const leader of runningHttpServers.keys()) {
    signalProcessGroup(leader, 'SIGKILL')
  }
})

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => process.exit(1))
}

async function waitUntil(
  isTrue: () => boolean | Promise<boolean>,
  complaint: string
) {
  const deadline = Date.now() + httpServerPatienceMilliseconds

  while (!(await isTrue())) {
    if (Date.now() > deadline) throw new Error(complaint)

    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function launchHttpServer(environment: Record<string, string>) {
  const server = spawn('pnpm', ['run', 'mcp:http'], {
    cwd: repositoryRoot,
    detached: true,
    env: {
      ...getDefaultEnvironment(),
      ...serverEnvironment,
      MCP_HTTP_HOST: '127.0.0.1',
      MCP_HTTP_PORT: '0',
      MCP_HTTP_TOKEN: httpServerToken,
      ...environment,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const leader = server.pid

  if (!leader) throw new Error('This machine cannot run pnpm')

  const stop = async () => {
    signalProcessGroup(leader, 'SIGTERM')

    try {
      await waitUntil(
        () => !signalProcessGroup(leader, 0),
        'The HTTP server outlived its SIGTERM'
      )
    } catch (error) {
      signalProcessGroup(leader, 'SIGKILL')
      throw error
    } finally {
      runningHttpServers.delete(leader)
    }
  }

  runningHttpServers.set(leader, stop)

  let output = ''

  const outcome = await new Promise<{
    exitCode: number | null
    origin?: string
  }>((resolve) => {
    for (const stream of [server.stdout, server.stderr]) {
      stream.on('data', (chunk: Buffer) => {
        output += chunk

        const origin = output.match(/serving MCP at (\S+)\/mcp\n/)?.[1]

        if (origin) resolve({ exitCode: null, origin })
      })
    }

    server.once('close', (exitCode) => resolve({ exitCode }))
  })

  return { ...outcome, output, stop }
}

async function startHttpServer(environment: Record<string, string> = {}) {
  const { origin, output, stop } = await launchHttpServer(environment)

  if (!origin) throw new Error(`The HTTP server never started: ${output}`)

  return {
    origin,
    port: new URL(origin).port,
    stop,
    async stopsAccepting() {
      await waitUntil(
        () =>
          fetch(origin).then(
            () => false,
            () => true
          ),
        'The HTTP server still accepts connections'
      )
    },
    async stopsAnswering() {
      await waitUntil(
        () =>
          fetch(origin, { signal: AbortSignal.timeout(250) }).then(
            () => false,
            () => true
          ),
        'The HTTP server still answers'
      )
    },
  }
}

async function startHttpServerExpectingRefusal(
  environment: Record<string, string>
) {
  const { exitCode, origin, output } = await launchHttpServer(environment)

  if (origin) {
    throw new Error(
      `The HTTP server was expected to refuse to start, but said: ${output}`
    )
  }

  return { exitCode, output }
}

function httpClientTransport(origin: string, headers: Record<string, string>) {
  return new StreamableHTTPClientTransport(new URL('/mcp', origin), {
    requestInit: { headers },
  })
}

async function openHttpMcpSession() {
  const discord = await startDiscordDouble()
  const server = await startHttpServer({
    DISCORD_API_BASE_URL: discord.baseUrl,
  })
  const session = await openSession(
    httpClientTransport(server.origin, {
      authorization: `Bearer ${httpServerToken}`,
    }),
    discord
  )

  return { ...session, server }
}

async function stopHttpServers() {
  for (const stop of [...runningHttpServers.values()]) await stop()
}

async function closeOpenSessions() {
  for (const session of [...openSessions]) await session.close()
}

export {
  closeOpenSessions,
  httpClientTransport,
  httpServerToken,
  openHttpMcpSession,
  openMcpSession,
  repositoryRoot,
  serverEnvironment,
  startHttpServer,
  startHttpServerExpectingRefusal,
  stopHttpServers,
}
export type { HeldChannel, HeldServer }
