import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { copyFileSync, existsSync, writeFileSync } from 'node:fs'
import { type RequestOptions, request as sendRequest } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import * as path from 'node:path'
import { json, text } from 'node:stream/consumers'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { env } from '~/env.server'
import { newId } from '~/framework/db.server'
import { makeHttpServer } from '~/mcp/http.server'
import { listTools } from '~/mcp/server.server'
import { afterEach, db, describe, expect, it, vi } from '~/test/prelude'

const token = 'the-right-token'
const migratedStorePath = env().databasePath
const runningServers = new Set<ReturnType<typeof makeHttpServer>>()

async function serve() {
  const running = makeHttpServer(token)

  runningServers.add(running)
  running.server.listen(0, '127.0.0.1')
  await once(running.server, 'listening')

  const { port } = running.server.address() as AddressInfo

  return { ...running, origin: `http://127.0.0.1:${port}`, port }
}

function listToolsRequest(authorization = `Bearer ${token}`) {
  return {
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    headers: {
      accept: 'application/json, text/event-stream',
      authorization,
      'content-type': 'application/json',
    },
    method: 'POST',
  }
}

async function statusBeforeTheBodyArrives(options: RequestOptions) {
  const request = sendRequest(options)

  request.flushHeaders()

  const [response] = await once(request, 'response')

  request.on('error', () => {})
  request.destroy()

  return response.statusCode
}

function storePathOf(name: string) {
  return path.join(
    path.dirname(migratedStorePath),
    `${name}-${randomUUID()}.db`
  )
}

function pointAtStore(databasePath: string) {
  vi.stubEnv('DATABASE_PATH', databasePath)
  Reflect.deleteProperty(globalThis, '__appGlobals')
}

function pointAtAFreshStore() {
  const databasePath = storePathOf('fresh')

  copyFileSync(migratedStorePath, databasePath)
  pointAtStore(databasePath)
}

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60_000).toISOString()
}

async function readHealth() {
  const { origin } = await serve()
  const response = await fetch(`${origin}/health`)

  return { body: await response.json(), status: response.status }
}

const healthy = { body: { status: 'ok' }, status: 200 }
const unavailable = { body: { status: 'unavailable' }, status: 503 }

afterEach(() => {
  for (const { stop } of runningServers) stop()

  runningServers.clear()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('/mcp', () => {
  it('answers a client that sends the token, however it writes the scheme', async () => {
    const { origin } = await serve()

    for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
      const response = await fetch(
        `${origin}/mcp`,
        listToolsRequest(`${scheme} ${token}`)
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: listTools() },
      })
    }
  })

  it('refuses a missing token and every wrong one in the same words', async () => {
    const { origin } = await serve()
    const { authorization: _, ...withoutAuthorization } =
      listToolsRequest().headers

    const refusals = await Promise.all(
      [
        { ...listToolsRequest(), headers: withoutAuthorization },
        listToolsRequest(''),
        listToolsRequest('Bearer'),
        listToolsRequest('Bearer x'),
        listToolsRequest('Bearer the-other-token'),
        listToolsRequest(`Bearer ${token}-and-more`),
        listToolsRequest(`Bearer ${token} ${token}`),
        listToolsRequest(`Basic ${token}`),
        listToolsRequest(token),
      ].map(async (request) => {
        const response = await fetch(`${origin}/mcp`, request)

        return {
          body: await response.json(),
          challenge: response.headers.get('www-authenticate'),
          status: response.status,
        }
      })
    )

    expect(refusals).toHaveLength(9)

    for (const refusal of refusals) {
      expect(refusal).toEqual({
        body: {
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message:
              'Send the header "Authorization: Bearer <token>" with the MCP_HTTP_TOKEN this server was started with.',
          },
          id: null,
        },
        challenge: 'Bearer',
        status: 401,
      })
    }
  })

  it('checks the token before it judges the method or waits for the body', async () => {
    const { origin, port } = await serve()
    const read = await fetch(`${origin}/mcp`)

    expect(read.status).toBe(401)
    expect(
      await statusBeforeTheBodyArrives({
        headers: { 'content-length': 1000, 'content-type': 'application/json' },
        method: 'POST',
        path: '/mcp',
        port,
      })
    ).toBe(401)
  })

  it('takes nothing but POST', async () => {
    const { origin } = await serve()

    for (const method of ['GET', 'DELETE', 'PUT']) {
      const response = await fetch(`${origin}/mcp`, {
        headers: {
          accept: 'text/event-stream',
          authorization: `Bearer ${token}`,
        },
        method,
      })

      expect(response.status).toBe(405)
      expect(response.headers.get('allow')).toBe('POST')
    }
  })

  it('keeps the reason for an unexpected failure to its own log, and keeps serving', async () => {
    const { origin } = await serve()
    const failure = new Error('something only the operator should read')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    vi.spyOn(
      StreamableHTTPServerTransport.prototype,
      'handleRequest'
    ).mockRejectedValueOnce(failure)

    const failed = await fetch(`${origin}/mcp`, listToolsRequest())

    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'The server failed on this request. Its own log says why.',
      },
      id: null,
    })
    expect(logged).toHaveBeenCalledWith(failure)

    const next = await fetch(`${origin}/mcp`, listToolsRequest())

    expect(next.status).toBe(200)
  })
})

describe('/health', () => {
  it('answers 200 without a token while the bot is receiving', async () => {
    pointAtAFreshStore()
    await db().insertInto('gatewayHeartbeats').values({ id: newId() }).execute()

    expect(await readHealth()).toEqual(healthy)
  })

  it('answers a HEAD with the status alone', async () => {
    pointAtAFreshStore()
    await db().insertInto('gatewayHeartbeats').values({ id: newId() }).execute()

    const { origin } = await serve()
    const response = await fetch(`${origin}/health`, { method: 'HEAD' })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('')
  })

  it('answers 503 once the bot has gone quiet', async () => {
    pointAtAFreshStore()
    await db()
      .insertInto('gatewayConnections')
      .values({ id: newId(), createdAt: minutesAgo(6) })
      .execute()

    expect(await readHealth()).toEqual(unavailable)
  })

  it('answers 503 for a bot that never connected', async () => {
    pointAtAFreshStore()

    expect(await readHealth()).toEqual(unavailable)
  })

  it('answers 503 for a store that does not exist, without creating it', async () => {
    const databasePath = storePathOf('missing')

    pointAtStore(databasePath)

    expect(await readHealth()).toEqual(unavailable)
    expect(existsSync(databasePath)).toBe(false)
  })

  it('answers 503 for a file that is not a store', async () => {
    const databasePath = storePathOf('broken')

    writeFileSync(databasePath, 'not a database '.repeat(100))
    pointAtStore(databasePath)

    expect(await readHealth()).toEqual(unavailable)
    expect(() => db()).toThrow('file is not a database')
  })

  it('answers 503 for a store no migration has touched', async () => {
    const databasePath = storePathOf('unmigrated')

    writeFileSync(databasePath, '')
    pointAtStore(databasePath)

    expect(await readHealth()).toEqual(unavailable)
  })

  it('takes nothing but GET and HEAD', async () => {
    const { origin } = await serve()
    const response = await fetch(`${origin}/health`, { method: 'POST' })

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET, HEAD')
  })
})

describe('makeHttpServer', () => {
  it('serves nothing on any other path', async () => {
    const { port } = await serve()

    for (const unknown of ['/', '//', '/mcp/', '/healthz']) {
      expect(await statusBeforeTheBodyArrives({ path: unknown, port })).toBe(
        404
      )
    }
  })

  it('stops while a connection that asked for nothing is still open', async () => {
    const { port, server, stop } = await serve()
    const connection = connect(port, '127.0.0.1')

    await Promise.all([once(connection, 'connect'), once(server, 'connection')])

    const closed = once(server, 'close')

    stop()

    await closed
  })

  it('stops while a connection it already answered is kept open', async () => {
    const { origin, server, stop } = await serve()
    const response = await fetch(`${origin}/mcp`, listToolsRequest())

    await response.json()

    const closed = once(server, 'close')

    stop()

    await closed
  })

  it('delivers an answer still being downloaded before it stops', async () => {
    const { port, server, stop } = await serve()
    const { headers, method } = listToolsRequest()
    const request = sendRequest({ headers, method, path: '/mcp', port })

    request.end(
      JSON.stringify(
        Array.from({ length: 500 }, (_, id) => ({
          jsonrpc: '2.0',
          id,
          method: 'tools/list',
        }))
      )
    )

    const [response] = await once(request, 'response')
    const closed = once(server, 'close')

    stop()

    expect(await json(response)).toHaveLength(500)

    await closed
  })

  it('answers all a connection had asked for, and nothing it asks once stopping', async () => {
    const { port, server, stop } = await serve()
    const { body, headers } = listToolsRequest()
    const asked = [
      'POST /mcp HTTP/1.1',
      'host: 127.0.0.1',
      `content-length: ${body.length}`,
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      '',
      body,
    ].join('\r\n')
    const connection = connect(port, '127.0.0.1')
    const answers = text(connection)
    const requests = on(server, 'request')

    connection.write(asked + asked.slice(0, -1))

    await requests.next()
    await requests.next()

    stop()
    connection.write(asked.slice(-1) + asked)

    expect((await answers).match(/HTTP\/1\.1 200 OK/g)).toHaveLength(2)
  })
})
