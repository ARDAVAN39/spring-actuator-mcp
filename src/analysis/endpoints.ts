/** Condensers for the remaining Actuator responses. */

export interface ActuatorLinks {
  _links: Record<string, { href: string; templated?: boolean }>
}

/** The endpoints an app exposes, from the Actuator root ("health", "metrics", ...). */
export function exposedEndpoints(root: ActuatorLinks): string[] {
  return Object.entries(root._links ?? {})
    .filter(([name, link]) => name !== 'self' && !link.templated)
    .map(([name]) => name)
    .sort()
}

export interface HealthComponent {
  status: string
  details?: Record<string, unknown>
  components?: Record<string, HealthComponent>
}

/** Health as a flat list ("db", "diskSpace", "redis") with the details that explain a DOWN. */
export function summariseHealth(health: HealthComponent) {
  const components: Record<string, { status: string; details?: Record<string, unknown> }> = {}
  const walk = (prefix: string, node: Record<string, HealthComponent> | undefined) => {
    for (const [name, component] of Object.entries(node ?? {})) {
      const key = prefix ? `${prefix}.${name}` : name
      if (component.components) {
        walk(key, component.components)
      } else {
        components[key] = { status: component.status, details: component.details }
      }
    }
  }
  walk('', health.components)
  const notUp = Object.entries(components).filter(([, c]) => c.status !== 'UP').map(([name]) => name)
  return {
    status: health.status,
    problems: notUp.length ? notUp : undefined,
    components: Object.keys(components).length
      ? components
      : 'Component details are hidden. Set management.endpoint.health.show-components=always (or show-details) to see them.',
  }
}

export interface LoggersResponse {
  levels: string[]
  loggers: Record<string, { configuredLevel?: string | null; effectiveLevel?: string | null }>
}

/** Explicitly configured loggers, or every logger whose name contains the filter. */
export function summariseLoggers(response: LoggersResponse, filter?: string, limit = 100) {
  const needle = filter?.toLowerCase()
  const entries = Object.entries(response.loggers ?? {}).filter(([name, logger]) =>
    needle ? name.toLowerCase().includes(needle) : name === 'ROOT' || !!logger.configuredLevel,
  )
  return {
    levels: response.levels,
    shown: Math.min(entries.length, limit),
    matching: entries.length,
    loggers: Object.fromEntries(
      entries.slice(0, limit).map(([name, l]) => [name, { configured: l.configuredLevel ?? null, effective: l.effectiveLevel ?? null }]),
    ),
  }
}

interface MappingEntry {
  handler?: string
  predicate?: string
  details?: {
    handlerMethod?: { className?: string; name?: string }
    requestMappingConditions?: { methods?: string[]; patterns?: string[] }
  } | null
}

export interface MappingsResponse {
  contexts: Record<string, { mappings?: { dispatcherServlets?: Record<string, MappingEntry[]> } }>
}

/** The application's own HTTP routes as "GET /api/orders/{id} -> OrderController#get". */
export function summariseMappings(response: MappingsResponse, filter?: string, limit = 200) {
  const routes: string[] = []
  for (const context of Object.values(response.contexts ?? {})) {
    for (const entries of Object.values(context.mappings?.dispatcherServlets ?? {})) {
      for (const entry of entries) {
        const method = entry.details?.handlerMethod
        const conditions = entry.details?.requestMappingConditions
        if (!method?.className || !conditions?.patterns?.length) continue
        if (method.className.startsWith('org.springframework.boot.')) continue // actuator and error endpoints
        const verbs = conditions.methods?.length ? conditions.methods.join(',') : 'ANY'
        const shortClass = method.className.split('.').pop()
        for (const pattern of conditions.patterns) routes.push(`${verbs} ${pattern} -> ${shortClass}#${method.name}`)
      }
    }
  }
  const needle = filter?.toLowerCase()
  const matching = [...new Set(routes)].filter((r) => !needle || r.toLowerCase().includes(needle)).sort()
  return { routes: matching.slice(0, limit), total: matching.length }
}
