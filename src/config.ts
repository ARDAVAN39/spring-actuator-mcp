import { readFileSync } from 'node:fs'

/** One Spring Boot application, reached at its Actuator base URL. */
export interface AppConfig {
  name: string
  /** Actuator base URL without trailing slash, e.g. http://localhost:8080/actuator */
  url: string
  /** Extra request headers, typically Authorization. */
  headers: Record<string, string>
}

export interface Config {
  apps: AppConfig[]
  /** Tools that change the application (log levels) are only registered when this is true. */
  allowWrites: boolean
  timeoutMs: number
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/

export const USAGE = `Usage: spring-actuator-mcp [options] [name=]<actuator-url> ...

Examples:
  spring-actuator-mcp http://localhost:8080/actuator
  spring-actuator-mcp orders=http://localhost:8080/actuator billing=http://localhost:8081/actuator
  spring-actuator-mcp --config actuator-mcp.json

Options:
  --config <file>   JSON file: { "apps": [{ "name", "url", "headers" }], "allowWrites" }
                    Header values may use \${ENV_VAR}.
  --allow-writes    Also offer tools that change the app (log levels). Off by default.
  --timeout <ms>    Timeout for each Actuator request (default 10000).
  --help            Show this help.

Environment:
  ACTUATOR_APPS          Same as the positional arguments, comma separated.
  ACTUATOR_ALLOW_WRITES  "true" to allow writes.`

/** Builds the configuration from command-line arguments, an optional config file and the environment. */
export function loadConfig(argv: string[], env: NodeJS.ProcessEnv = process.env): Config {
  const apps: AppConfig[] = []
  let allowWrites = env.ACTUATOR_ALLOW_WRITES === 'true'
  let timeoutMs = 10_000

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--allow-writes') {
      allowWrites = true
    } else if (arg === '--config') {
      const file = argv[++i]
      if (!file) throw new ConfigError('--config needs a file name')
      const fromFile = readConfigFile(file, env)
      apps.push(...fromFile.apps)
      allowWrites = allowWrites || fromFile.allowWrites
    } else if (arg === '--timeout') {
      timeoutMs = Number(argv[++i])
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new ConfigError('--timeout needs a positive number of milliseconds')
    } else if (arg.startsWith('--')) {
      throw new ConfigError(`Unknown option ${arg}`)
    } else {
      apps.push(parseAppSpec(arg, apps.length))
    }
  }

  if (env.ACTUATOR_APPS) {
    for (const spec of env.ACTUATOR_APPS.split(',').map((s) => s.trim()).filter(Boolean)) {
      apps.push(parseAppSpec(spec, apps.length))
    }
  }

  if (apps.length === 0) {
    throw new ConfigError('No application configured. Pass an Actuator URL, --config, or set ACTUATOR_APPS.')
  }
  const names = new Set<string>()
  for (const app of apps) {
    if (names.has(app.name)) throw new ConfigError(`Application name "${app.name}" is used twice`)
    names.add(app.name)
  }
  return { apps, allowWrites, timeoutMs }
}

/** "orders=http://host/actuator" or just "http://host/actuator" (named app, app2, ...). */
export function parseAppSpec(spec: string, index: number): AppConfig {
  const eq = spec.indexOf('=')
  const hasName = eq > 0 && !spec.slice(0, eq).includes('/')
  const name = hasName ? spec.slice(0, eq) : index === 0 ? 'app' : `app${index + 1}`
  const url = hasName ? spec.slice(eq + 1) : spec
  return makeApp(name, url, {})
}

function readConfigFile(file: string, env: NodeJS.ProcessEnv): { apps: AppConfig[]; allowWrites: boolean } {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    throw new ConfigError(`Cannot read config file ${file}: ${(e as Error).message}`)
  }
  const data = raw as { apps?: unknown; allowWrites?: unknown }
  if (!Array.isArray(data.apps)) throw new ConfigError(`${file}: "apps" must be an array`)
  const apps = data.apps.map((entry: unknown, i: number) => {
    const app = entry as { name?: unknown; url?: unknown; headers?: unknown }
    if (typeof app.name !== 'string' || typeof app.url !== 'string') {
      throw new ConfigError(`${file}: apps[${i}] needs a "name" and a "url"`)
    }
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries((app.headers ?? {}) as Record<string, unknown>)) {
      if (typeof value !== 'string') throw new ConfigError(`${file}: header ${key} of ${app.name} must be a string`)
      headers[key] = substituteEnv(value, env, `${file}: header ${key} of ${app.name}`)
    }
    return makeApp(app.name, app.url, headers)
  })
  return { apps, allowWrites: data.allowWrites === true }
}

/** Replaces ${VAR} with the environment variable, so secrets stay out of the config file. */
export function substituteEnv(value: string, env: NodeJS.ProcessEnv, where: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const resolved = env[name]
    if (resolved === undefined) throw new ConfigError(`${where} uses \${${name}}, which is not set`)
    return resolved
  })
}

function makeApp(name: string, url: string, headers: Record<string, string>): AppConfig {
  if (!NAME_PATTERN.test(name)) {
    throw new ConfigError(`Invalid application name "${name}": use letters, digits, - and _`)
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ConfigError(`Invalid URL for ${name}: ${url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`URL for ${name} must use http or https: ${url}`)
  }
  return { name, url: url.replace(/\/+$/, ''), headers }
}
