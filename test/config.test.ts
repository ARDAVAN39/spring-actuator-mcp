import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../src/config.js'

describe('loadConfig', () => {
  it('takes a single URL and names the app "app"', () => {
    const config = loadConfig(['http://localhost:8080/actuator/'], {})

    expect(config.apps).toEqual([{ name: 'app', url: 'http://localhost:8080/actuator', headers: {} }])
    expect(config.allowWrites).toBe(false)
  })

  it('takes named apps from arguments and the environment', () => {
    const config = loadConfig(['orders=http://localhost:8080/actuator', '--allow-writes'], {
      ACTUATOR_APPS: 'billing=http://localhost:8081/actuator, stock=https://stock.internal/actuator',
    })

    expect(config.apps.map((a) => a.name)).toEqual(['orders', 'billing', 'stock'])
    expect(config.allowWrites).toBe(true)
  })

  it('reads a config file and fills headers from the environment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'actuator-mcp-'))
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({
      apps: [{ name: 'orders', url: 'https://orders.internal/actuator', headers: { Authorization: 'Bearer ${ORDERS_TOKEN}' } }],
    }))

    const config = loadConfig(['--config', file], { ORDERS_TOKEN: 's3cret' })

    expect(config.apps[0]!.headers).toEqual({ Authorization: 'Bearer s3cret' })
  })

  it('fails clearly when a header variable is not set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'actuator-mcp-'))
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({ apps: [{ name: 'orders', url: 'http://x/actuator', headers: { Authorization: 'Bearer ${MISSING}' } }] }))

    expect(() => loadConfig(['--config', file], {})).toThrow(/MISSING/)
  })

  it.each([
    [[], /No application configured/],
    [['ftp://example.com/actuator'], /http or https/],
    [['not a url'], /Invalid URL/],
    [['bad name!=http://x/actuator'], /Invalid application name/],
    [['a=http://x/actuator', 'a=http://y/actuator'], /used twice/],
    [['--bogus'], /Unknown option/],
  ])('rejects %j', (argv, message) => {
    expect(() => loadConfig(argv as string[], {})).toThrow(ConfigError)
    expect(() => loadConfig(argv as string[], {})).toThrow(message)
  })
})
