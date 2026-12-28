import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
  createServer,
} from 'node:http'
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
  let unansweredCount = 0

  function hangUpWhereAnswered() {
    if (unansweredCount > 0) return server.closeIdleConnections()

    server.closeAllConnections()
  }

  const server = createServer(async (request, response) => {
    unansweredCount += 1
    response.once('close', () => {
      unansweredCount -= 1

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

  function stop() {
    server.close()
    hangUpWhereAnswered()
  }

  return { server, stop }
}

export { makeHttpServer }
