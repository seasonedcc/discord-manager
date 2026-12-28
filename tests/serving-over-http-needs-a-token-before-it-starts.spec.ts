import assert from 'node:assert/strict'
import { startHttpServerExpectingRefusal } from './mcp-client'
import { test } from './spec'

test('serving over HTTP needs a token before it starts', async () => {
  const withoutToken = await startHttpServerExpectingRefusal({
    MCP_HTTP_TOKEN: '',
  })
  const unusable = await startHttpServerExpectingRefusal({
    MCP_HTTP_TOKEN: 'two secret words',
  })

  for (const { exitCode, output } of [withoutToken, unusable]) {
    assert.equal(exitCode, 1)
    assert.match(output, /MCP_HTTP_TOKEN/)
    assert.match(output, /openssl rand -hex 32/)
  }

  assert.ok(!unusable.output.includes('two secret words'))
})
