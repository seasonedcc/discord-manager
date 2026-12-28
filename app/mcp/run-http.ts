import { once } from 'node:events'
import { existsSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { requireEnvironment, requireHttpEnvironment } from '~/env.server'
import { makeHttpServer } from './http.server'

if (existsSync('.env')) process.loadEnvFile()

requireEnvironment()

const { mcpHttpHost, mcpHttpPort, mcpHttpToken } = requireHttpEnvironment()

const listenFailureCopy: Record<string, string> = {
  EACCES: `This user may not listen on port ${mcpHttpPort}. Set MCP_HTTP_PORT to 1024 or higher.`,
  EADDRINUSE: `Port ${mcpHttpPort} on ${mcpHttpHost} is already taken. Stop whatever is using it, or set MCP_HTTP_PORT to a free port.`,
  EADDRNOTAVAIL: `This machine has no address ${mcpHttpHost}. Set MCP_HTTP_HOST to one of its own, or leave it unset to use 127.0.0.1.`,
  ENOTFOUND: `This machine cannot resolve ${mcpHttpHost}. Set MCP_HTTP_HOST to one of its own addresses, or leave it unset to use 127.0.0.1.`,
}

const { server, stop } = makeHttpServer(mcpHttpToken)

server.listen(mcpHttpPort, mcpHttpHost)

try {
  await once(server, 'listening')
} catch (error) {
  const { code = 'unknown error' } = error as NodeJS.ErrnoException

  console.error(
    listenFailureCopy[code] ??
      `Discord Manager could not listen on ${mcpHttpHost} port ${mcpHttpPort} (${code}). Check MCP_HTTP_HOST and MCP_HTTP_PORT.`
  )
  process.exit(1)
}

process.on('SIGINT', stop)
process.on('SIGTERM', stop)

const { address, family, port } = server.address() as AddressInfo
const hostname = family === 'IPv6' ? `[${address}]` : address

console.log(`Discord Manager is serving MCP at http://${hostname}:${port}/mcp`)
