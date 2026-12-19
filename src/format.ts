/** Small formatting helpers. Output is read by a language model, so it is short and unambiguous. */

export function bytes(value: number | undefined): string | undefined {
  if (value === undefined || value < 0 || !Number.isFinite(value)) return undefined
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let v = value
  let unit = 0
  while (v >= 1024 && unit < units.length - 1) {
    v /= 1024
    unit++
  }
  return `${v.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

export function percent(ratio: number | undefined): string | undefined {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio < 0) return undefined
  return `${(ratio * 100).toFixed(1)}%`
}

export function seconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  if (value < 1) return `${Math.round(value * 1000)} ms`
  if (value < 120) return `${value.toFixed(1)} s`
  if (value < 7200) return `${(value / 60).toFixed(1)} min`
  return `${(value / 3600).toFixed(1)} h`
}

/** Parses ISO-8601 durations as used by Actuator's httpexchanges ("PT0.015S", "PT1M2.5S"). */
export function isoDurationSeconds(value: string | undefined): number | undefined {
  if (!value) return undefined
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(value)
  if (!match) return undefined
  const [, h, m, s] = match
  return Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0)
}

const MAX_TEXT = 24_000

/** Serialises a result for the assistant, dropping undefined fields and capping the size. */
export function toText(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value, (_, v) => (v === undefined ? undefined : v), 2)
  return text.length > MAX_TEXT
    ? text.slice(0, MAX_TEXT) + `\n… (truncated, ${text.length - MAX_TEXT} more characters; narrow the request with a filter)`
    : text
}
