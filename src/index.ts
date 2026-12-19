#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ConfigError, loadConfig, USAGE } from './config.js'
import { createServer, VERSION } from './server.js'

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.error(USAGE)
    return
  }
  if (args.includes('--version')) {
    console.error(VERSION)
    return
  }

  const config = loadConfig(args)
  const server = createServer(config)
  await server.connect(new StdioServerTransport())
  // stdout carries the MCP protocol; anything for humans goes to stderr
  console.error(
    `spring-actuator-mcp ${VERSION}: ${config.apps.map((a) => `${a.name}=${a.url}`).join(', ')}` +
      (config.allowWrites ? ' (writes allowed)' : ' (read-only)'),
  )
}

main().catch((e) => {
  console.error(e instanceof ConfigError ? `${e.message}\n\n${USAGE}` : e)
  process.exit(1)
})
