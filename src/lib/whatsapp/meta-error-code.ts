/**
 * Meta's numeric error code from a `throwMetaError` message
 * ("… (code 131047)"), or null. Kept dependency-free so the inbox
 * client can use it too.
 */
export function metaErrorCode(message: string): number | null {
  const m = /\(code (\d+)\)\s*$/.exec(message)
  return m ? Number(m[1]) : null
}

/** The send route prefixes Meta failures with this; the stored reason
 *  doesn't carry it. */
export function stripMetaErrorPrefix(message: string): string {
  return message.replace(/^Meta API error:\s*/, '')
}
