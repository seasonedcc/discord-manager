import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  httpClientTransport,
  httpServerToken,
  startHttpServer,
} from './mcp-client'
import { test } from './spec'

test('a client without the token gets nothing over HTTP', async () => {
  const { origin } = await startHttpServer()
  const uninvited: Record<string, string>[] = [
    {},
    { authorization: 'Bearer a-token-nobody-issued' },
    { authorization: `Basic ${httpServerToken}` },
  ]

  for (const headers of uninvited) {
    const client = new Client({ name: 'an-uninvited-client', version: '0.1.0' })

    await assert.rejects(
      client.connect(httpClientTransport(origin, headers)),
      (error: Error & { code?: number }) => {
        assert.equal(error.code, 401)
        assert.match(error.message, /Authorization: Bearer <token>/)
        assert.match(error.message, /MCP_HTTP_TOKEN/)
        assert.ok(!error.message.includes(httpServerToken))

        return true
      }
    )
  }

  const invited = new Client({ name: 'an-invited-client', version: '0.1.0' })

  await invited.connect(
    httpClientTransport(origin, { authorization: `Bearer ${httpServerToken}` })
  )
  await invited.close()
})
