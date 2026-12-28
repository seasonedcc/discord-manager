import assert from 'node:assert/strict'
import { startHttpServerExpectingRefusal } from './mcp-client'
import { test } from './spec'

test('serving over HTTP needs a token before it starts', async () => {
  for (const token of [
    '',
    'easy-to-guess',
    'long enough but written with spaces',
  ]) {
    const { exitCode, output } = await startHttpServerExpectingRefusal({
      MCP_HTTP_TOKEN: token,
    })

    assert.equal(exitCode, 1)
    assert.match(output, /MCP_HTTP_TOKEN/)
    assert.match(output, /at least 32 characters/)
    assert.match(output, /openssl rand -hex 32/)
    assert.ok(token === '' || !output.includes(token))
  }
})
