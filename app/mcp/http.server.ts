import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
  createServer,
} from 'node:http'
import { Server as NetworkServer, type Socket } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { fromSuccess } from 'composable-functions'
import { ownerContext } from '~/business/auth.server'
import { readGatewayActivity } from '~/business/ingestion-status.server'
import { env } from '~/env.server'
import { makeMcpServer } from '~/mcp/server.server'

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

function carriesToken({ headers }: IncomingMessage, token: string) {
  const [, presented = ''] =
    headers.authorization?.match(/^bearer +(\S+)$/i) ?? []

  return timingSafeEqual(digest(presented), digest(token))
}

function answer(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: OutgoingHttpHeaders = {}
) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(JSON.stringify(body))
}

function refuse(
  response: ServerResponse,
  status: number,
  message: string,
  headers?: OutgoingHttpHeaders
) {
  answer(
    response,
    status,
    { jsonrpc: '2.0', error: { code: -32000, message }, id: null },
    headers
  )
}

async function answerMcp(
  request: IncomingMessage,
  response: ServerResponse,
  token: string
) {
  if (!carriesToken(request, token)) {
    return refuse(
      response,
      401,
      'Send the header "Authorization: Bearer <token>" with the MCP_HTTP_TOKEN this server was started with.',
      { 'www-authenticate': 'Bearer' }
    )
  }

  if (request.method !== 'POST') {
    return refuse(
      response,
      405,
      'This server answers every MCP message on its own POST: it keeps no session and opens no stream.',
      { allow: 'POST' }
    )
  }

  const server = makeMcpServer()
  const transport = new StreamableHTTPServerTransport({
    enableJsonResponse: true,
    sessionIdGenerator: undefined,
  })

  response.once('close', () => server.close())

  await server.connect(transport)
  await transport.handleRequest(request, response)
}

async function isReceivingFromDiscord() {
  if (!existsSync(env().databasePath)) return false

  const { gateway } = await fromSuccess(readGatewayActivity)({}, ownerContext())

  return gateway.activity === 'receiving'
}

async function answerHealth(
  { method = '' }: IncomingMessage,
  response: ServerResponse
) {
  if (!['GET', 'HEAD'].includes(method)) {
    return refuse(response, 405, 'Ask for /health with GET or HEAD.', {
      allow: 'GET, HEAD',
    })
  }

  const isHealthy = await isReceivingFromDiscord().catch(() => false)

  if (isHealthy) return answer(response, 200, { status: 'ok' })

  answer(response, 503, { status: 'unavailable' })
}

function makeHttpServer(token: string) {
  const unanswered = new Map<Socket, Set<ServerResponse>>()

  function hangUpWhereAnswered() {
    for (const [connection, responses] of unanswered) {
      if (responses.size === 0) connection.destroy()
    }
  }

  const server = createServer(async (request, response) => {
    if (!server.listening) return

    const responses = unanswered.get(request.socket)

    responses?.add(response)
    response.once('close', () => {
      responses?.delete(response)

      if (!server.listening) hangUpWhereAnswered()
    })

    const [path] = (request.url ?? '').split('?')

    try {
      if (path === '/mcp') return await answerMcp(request, response, token)
      if (path === '/health') return await answerHealth(request, response)

      refuse(
        response,
        404,
        'Nothing is served here. Point your MCP client at /mcp.'
      )
    } catch (error) {
      console.error(error)

      if (response.headersSent) return response.destroy()

      refuse(
        response,
        500,
        'The server failed on this request. Its own log says why.'
      )
    }
  })

  server.on('connection', (connection) => {
    unanswered.set(connection, new Set())
    connection.once('close', () => unanswered.delete(connection))
  })

  function stop() {
    NetworkServer.prototype.close.call(server)
    hangUpWhereAnswered()
  }

  return { server, stop }
}

export { makeHttpServer }
