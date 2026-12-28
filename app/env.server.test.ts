import { environmentSchema, httpEnvironmentSchema } from '~/env.server'
import { describe, expect, it } from '~/test/prelude'

const configured = {
  DISCORD_BOT_TOKEN: 'bot-token',
  DISCORD_GUILD_ID: '1400000000000000001',
  DISCORD_OWNER_USER_ID: '1400000000000000002',
}

describe('environmentSchema', () => {
  it('sends the bot to Discord itself when no base url is configured', () => {
    const environment = environmentSchema.parse(configured)

    expect(environment.DISCORD_API_BASE_URL).toBe('https://discord.com/api')
  })

  it('accepts a loopback base url so a local test double can stand in', () => {
    const environment = environmentSchema.parse({
      ...configured,
      DISCORD_API_BASE_URL: 'http://127.0.0.1:51234',
    })

    expect(environment.DISCORD_API_BASE_URL).toBe('http://127.0.0.1:51234')
  })

  it('refuses to send the bot token over plain http to another host', () => {
    const result = environmentSchema.safeParse({
      ...configured,
      DISCORD_API_BASE_URL: 'http://discord-proxy.example.com/api',
    })

    expect(result.success).toBe(false)
    expect(result.error?.issues[0].message).toBe(
      'DISCORD_API_BASE_URL must be an https URL, or http on localhost for a local test double. Leave it unset to talk to Discord itself.'
    )
  })

  it('refuses a base url that is not a url at all', () => {
    const result = environmentSchema.safeParse({
      ...configured,
      DISCORD_API_BASE_URL: 'discord.com/api',
    })

    expect(result.success).toBe(false)
  })
})

describe('httpEnvironmentSchema', () => {
  const token = 'abcdefghijklmnopqrstuvwxyz012345'

  it('listens on this machine alone, on port 4141, unless told otherwise', () => {
    expect(httpEnvironmentSchema.parse({ MCP_HTTP_TOKEN: token })).toEqual({
      MCP_HTTP_HOST: '127.0.0.1',
      MCP_HTTP_PORT: 4141,
      MCP_HTTP_TOKEN: token,
    })
  })

  it('reads a blank setting as one nobody set', () => {
    expect(
      httpEnvironmentSchema.parse({
        MCP_HTTP_HOST: '',
        MCP_HTTP_PORT: ' ',
        MCP_HTTP_TOKEN: token,
      })
    ).toEqual({
      MCP_HTTP_HOST: '127.0.0.1',
      MCP_HTTP_PORT: 4141,
      MCP_HTTP_TOKEN: token,
    })
  })

  it.each([
    ['0', 0],
    ['65535', 65535],
  ])('takes %s as a port', (written, port) => {
    const environment = httpEnvironmentSchema.parse({
      MCP_HTTP_PORT: written,
      MCP_HTTP_TOKEN: token,
    })

    expect(environment.MCP_HTTP_PORT).toBe(port)
  })

  it.each(['-1', '65536', '41.5', 'http'])(
    'refuses %s as a port',
    (written) => {
      const result = httpEnvironmentSchema.safeParse({
        MCP_HTTP_PORT: written,
        MCP_HTTP_TOKEN: token,
      })

      expect(result.error?.issues.map(({ message }) => message)).toEqual([
        'MCP_HTTP_PORT must be a whole number from 0 to 65535. Leave it unset to use 4141.',
      ])
    }
  )

  it.each([
    token,
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ-._~+/',
    `${token}==`,
    '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  ])('takes %s as a token', (written) => {
    const environment = httpEnvironmentSchema.parse({ MCP_HTTP_TOKEN: written })

    expect(environment.MCP_HTTP_TOKEN).toBe(written)
  })

  it.each([
    undefined,
    '',
    '   ',
    'changeme',
    token.slice(1),
    `${token.slice(1)}=`,
    '='.repeat(32),
    `${token} ${token}`,
    `${token}\n`,
    `${token}=b`,
    `${token}é`,
  ])('refuses %j as a token and says how to make one', (written) => {
    const result = httpEnvironmentSchema.safeParse({ MCP_HTTP_TOKEN: written })

    expect(result.error?.issues.map(({ message }) => message)).toEqual([
      'MCP_HTTP_TOKEN must hold the secret every client sends: at least 32 characters, using letters, digits and - . _ ~ + / only, with no spaces. Make one with "openssl rand -hex 32" and put it in .env.',
    ])
  })
})
