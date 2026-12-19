# spring-actuator-mcp

[![CI](https://github.com/ARDAVAN39/spring-actuator-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ARDAVAN39/spring-actuator-mcp/actions/workflows/ci.yml)
![Spring Boot 3.5 and 4.1](https://img.shields.io/badge/Spring%20Boot-3.5%20%7C%204.1-6db33f)
![MCP](https://img.shields.io/badge/MCP-server-blue)

**Ask your AI assistant why your Spring Boot app is slow, and let it look for itself.**

An [MCP](https://modelcontextprotocol.io) server that gives Claude, Cursor, VS Code Copilot and
other MCP clients a read-only view into running Spring Boot applications through
[Spring Boot Actuator](https://docs.spring.io/spring-boot/reference/actuator/index.html): health,
metrics, thread dumps, recent HTTP traffic, routes and log levels.

It does not just forward Actuator's JSON. A thread dump is often several hundred kilobytes, far
too much to paste into a chat. The server condenses it into what an engineer looks for: deadlocks,
blocked threads and who holds their lock, where busy threads are stuck, and how full the thread
pools are. Metrics become one overview with the findings that stand out.

```
You:    The checkout service hangs since this morning. What's going on?

Claude: [get_health] [get_jvm_overview] [get_thread_dump_summary]
        Two threads are deadlocked: transfer-1 holds Object@66f5cb3 and waits for
        Object@3f7d90f0, which transfer-2 holds while waiting for the first one.
        Both are at DemoApplication.java:80, which takes the two account locks in
        opposite order. Lock them in a fixed order (for example by account id) ...
```

*Illustrative conversation. The tool output it is based on is real; see [Example output](#example-output).*

## Tools

| Tool | What the assistant gets |
|---|---|
| `list_apps` | Configured applications, whether they are reachable, which endpoints they expose |
| `get_health` | Overall status and every health component; the ones not `UP` are listed as problems |
| `get_jvm_overview` | Heap, CPU, GC pauses, threads, HTTP count, error rate and latency, database pool, error logs, plus **findings** such as "Database connection pool is exhausted" |
| `get_thread_dump_summary` | **Deadlocks** with the locks involved, blocked threads and their lock owner, hotspots, thread pools |
| `get_thread_stacks` | Full stacks of the threads the summary pointed at |
| `get_http_traffic` | Recent requests: status codes, slowest requests, busiest paths, latest 5xx errors |
| `list_metrics`, `get_metric` | Any Micrometer metric, drill-down by tags such as `uri:/api/orders` or `status:500` |
| `get_routes` | The app's HTTP endpoints, as `GET /api/orders/{id} -> OrderController#get` |
| `get_loggers` | Configured log levels, or the levels of matching loggers |
| `get_config_property` | A configuration value and where it comes from (masked by Spring Boot unless allowed) |
| `get_info` | Version, git commit, build time |
| `set_log_level` | Change a log level at runtime. **Only with `--allow-writes`** |

There is also a `diagnose` prompt that walks the assistant through an investigation in the order
an experienced on-call engineer would follow.

## Quick start

1. In the Spring Boot app, add Actuator and expose the endpoints (only on an internal port or
   network, see [Security](#security)):

   ```yaml
   management:
     endpoints:
       web:
         exposure:
           include: health,info,metrics,threaddump,loggers,httpexchanges,mappings,env
     endpoint:
       health:
         show-details: always
   ```

   For `get_http_traffic`, also declare an `HttpExchangeRepository` bean, for example
   `new InMemoryHttpExchangeRepository()`.

2. Add the server to your MCP client. You need Node.js 20 or newer.

   **Claude Code**

   ```bash
   claude mcp add spring-boot -- npx -y github:ARDAVAN39/spring-actuator-mcp http://localhost:8080/actuator
   ```

   **Claude Desktop** (`claude_desktop_config.json`), **Cursor** (`~/.cursor/mcp.json`) and
   similar clients:

   ```json
   {
     "mcpServers": {
       "spring-boot": {
         "command": "npx",
         "args": ["-y", "github:ARDAVAN39/spring-actuator-mcp", "http://localhost:8080/actuator"]
       }
     }
   }
   ```

   **VS Code** (`.vscode/mcp.json`):

   ```json
   {
     "servers": {
       "spring-boot": {
         "type": "stdio",
         "command": "npx",
         "args": ["-y", "github:ARDAVAN39/spring-actuator-mcp", "http://localhost:8080/actuator"]
       }
     }
   }
   ```

3. Ask: *"Is my app healthy?"*, *"Why are requests to /api/checkout failing?"*, *"Is anything
   deadlocked?"*

### Several applications

```bash
spring-actuator-mcp orders=http://localhost:8080/actuator billing=http://localhost:8081/actuator
```

Or with a config file, which also carries credentials. Header values can reference environment
variables, so secrets stay out of the file:

```json
{
  "apps": [
    { "name": "orders", "url": "https://orders.internal/actuator", "headers": { "Authorization": "Bearer ${ORDERS_TOKEN}" } },
    { "name": "billing", "url": "http://localhost:8081/actuator" }
  ]
}
```

```bash
spring-actuator-mcp --config actuator-mcp.json
```

| Option | |
|---|---|
| `--config <file>` | Applications and headers from a JSON file |
| `--allow-writes` | Offer `set_log_level`. Off by default |
| `--timeout <ms>` | Timeout per Actuator request (default 10000) |
| `ACTUATOR_APPS` | Same as the arguments, comma separated |

## Example output

From the end-to-end test in CI: the server, started over stdio like a real client starts it,
pointed at a [demo app](e2e/demo-app) that has just been told to deadlock two threads.

<details>
<summary><code>get_thread_dump_summary</code> (shortened)</summary>

```json
{
  "totalThreads": 34,
  "byState": { "RUNNABLE": 7, "WAITING": 2, "TIMED_WAITING": 23, "BLOCKED": 2 },
  "deadlocks": [
    {
      "threads": [
        {
          "name": "transfer-1",
          "waitsFor": "java.lang.Object@3f7d90f0",
          "heldBy": "transfer-2",
          "stack": ["demo.DemoApplication$DemoController.lambda$start$0(DemoApplication.java:80)", "..."]
        },
        {
          "name": "transfer-2",
          "waitsFor": "java.lang.Object@66f5cb3",
          "heldBy": "transfer-1",
          "stack": ["demo.DemoApplication$DemoController.lambda$start$0(DemoApplication.java:80)", "..."]
        }
      ]
    }
  ],
  "blocked": [],
  "pools": [{ "name": "http-nio-8080-exec", "threads": 20, "states": { "RUNNABLE": 1, "TIMED_WAITING": 19 } }]
}
```

</details>

<details>
<summary><code>get_jvm_overview</code></summary>

```json
{
  "app": "demo",
  "findings": ["2 of 17 HTTP requests failed with 5xx"],
  "memory": { "heapUsed": "18.0 MiB", "heapMax": "3.9 GiB", "heapUsage": "0.4%", "nonHeapUsed": "58.3 MiB" },
  "cpu": { "process": "0.0%", "system": "0.0%", "cores": 4 },
  "uptime": "6.7 s",
  "gc": { "pauses": 2, "totalPauseTime": "17 ms", "longestRecentPause": "9 ms" },
  "threads": { "live": 30, "peak": 28, "blocked": 0 },
  "http": { "requests": 17, "serverErrors": 2, "clientErrors": 0, "averageTime": "46 ms", "slowestRecent": "610 ms" },
  "logs": { "errors": 0, "warnings": 0 }
}
```

</details>

## Security

Actuator endpoints reveal a lot about an application, and a thread dump or the environment can
contain sensitive data. This server is built to add as little risk as possible:

- **Read-only by default.** The only tool that changes anything, `set_log_level`, does not exist
  unless you start the server with `--allow-writes`. Every other tool is marked read-only.
- **No arbitrary URLs.** Tools take the *name* of an application you configured, never a URL, so
  an assistant (or a prompt injection in its context) cannot point the server at another host.
  Path segments such as metric and logger names are validated and URL-encoded.
- **Secrets stay in the environment.** Credentials for protected Actuator endpoints come from
  environment variables referenced in the config file.
- **Spring Boot's own masking applies.** Configuration values are only visible if the app allows
  it (`management.endpoint.env.show-values`).

Do not expose Actuator to the internet. Run it on a management port or an internal network, and
protect it with Spring Security in production.

## How it is tested

- **Unit tests** (Vitest): deadlock detection (two- and three-thread cycles, and waiting chains
  that are *not* deadlocks), the summaries, configuration parsing, and every tool, called through
  a real MCP client against a fake Actuator. They also cover the security rules: unknown
  applications, path escapes, writes switched off.
- **End-to-end tests** in CI, once against **Spring Boot 4.1** and once against **3.5**: a demo app
  is started for real, gets some traffic and failing requests, then deadlocks two threads. The
  built server, started over stdio, has to find all of it.

```bash
npm install
npm test
```

## Development

```bash
npm run build                      # compile to dist/
npm run typecheck
node dist/index.js --help

# end to end, with Java 21 and Maven
(cd e2e/demo-app && mvn -q package && java -jar target/demo-app.jar) &
DEMO_APP_URL=http://localhost:8080 npm run test:e2e
```

To try it in the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector node dist/index.js http://localhost:8080/actuator
```

## Roadmap

- Heap histogram summary (top classes by retained size) for memory leaks
- Scheduled tasks and their last run
- Flyway and Liquibase migration status
- Streamable HTTP transport, to run the server next to the applications

Ideas and pull requests are welcome.

## License

[MIT](LICENSE)
