// CLI history can contain ISO dates or Unix timestamps in seconds or milliseconds.
export function messageTime(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) value = Date.parse(value)
  else if (typeof value === 'number' && value < 1e12) value *= 1000
  if (typeof value !== 'number' || value <= 0 || !Number.isFinite(new Date(value).getTime())) return undefined
  return Math.trunc(value)
}
