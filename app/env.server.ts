import { makeTypedEnv } from 'make-typed-env'
import { camelKeys } from 'string-ts'
import { z } from 'zod'

const loopbackHostnames = ['localhost', '127.0.0.1', '[::1]']

function reachesDiscordSafely(value: string) {
  if (!URL.canParse(value)) return false

  const { hostname, protocol } = new URL(value)

  if (protocol === 'https:') return true

  return protocol === 'http:' && loopbackHostnames.includes(hostname)
}

const environmentSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),
  DATABASE_PATH: z.string().default('./data/discord-manager.db'),
  DISCORD_BOT_TOKEN: z.string().min(1),
  DISCORD_OWNER_USER_ID: z.string().min(1),
  DISCORD_GUILD_ID: z.string().min(1),
  DISCORD_API_BASE_URL: z
    .url()
    .refine(reachesDiscordSafely, {
      error:
        'DISCORD_API_BASE_URL must be an https URL, or http on localhost for a local test double. Leave it unset to talk to Discord itself.',
    })
    .default('https://discord.com/api'),
})

function unsetWhenBlank(value: unknown) {
  return typeof value === 'string' && value.trim() === '' ? undefined : value
}

const httpPortMessage =
  'MCP_HTTP_PORT must be a whole number from 0 to 65535. Leave it unset to use 4141.'

const httpTokenMessage =
  'MCP_HTTP_TOKEN must hold the secret every client sends: at least 32 characters, using letters, digits and - . _ ~ + / only, with no spaces. Make one with "openssl rand -hex 32" and put it in .env.'

const httpEnvironmentSchema = z.object({
  MCP_HTTP_HOST: z.preprocess(unsetWhenBlank, z.string().default('127.0.0.1')),
  MCP_HTTP_PORT: z.preprocess(
    unsetWhenBlank,
    z.coerce
      .number({ error: httpPortMessage })
      .int(httpPortMessage)
      .min(0, httpPortMessage)
      .max(65535, httpPortMessage)
      .default(4141)
  ),
  MCP_HTTP_TOKEN: z.preprocess(
    unsetWhenBlank,
    z
      .string({ error: httpTokenMessage })
      .regex(/^[A-Za-z0-9\-._~+/]{32,}=*$/, httpTokenMessage)
  ),
})

const getEnvironment = makeTypedEnv(environmentSchema, { transform: camelKeys })

const env = () => getEnvironment(process.env)

function requireEnvironment() {
  try {
    return env()
  } catch {
    console.error(
      'Discord Manager cannot start without DISCORD_BOT_TOKEN, DISCORD_OWNER_USER_ID and DISCORD_GUILD_ID. Copy .env.example to .env and fill those three in.'
    )
    process.exit(1)
  }
}

function requireHttpEnvironment() {
  const environment = httpEnvironmentSchema.safeParse(process.env)

  if (!environment.success) {
    for (const { message } of environment.error.issues) console.error(message)
    process.exit(1)
  }

  return camelKeys(environment.data)
}

export {
  env,
  environmentSchema,
  httpEnvironmentSchema,
  requireEnvironment,
  requireHttpEnvironment,
}
