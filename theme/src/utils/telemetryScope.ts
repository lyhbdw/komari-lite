import { readonly, ref } from 'vue'

// Only an in-memory cache boundary; this is not proof of server-side logout.
const epoch = ref(0)
let rejected = false
let controller = new AbortController()
export const telemetryEpoch = readonly(epoch)

export function isTelemetryRejection(error: unknown): boolean {
  return error instanceof Error && 'code' in error && typeof error.code === 'number'
    && [401, 403, -32040, -32041].includes(error.code)
    && !['2FA code is required', 'Invalid 2FA code'].includes(error.message)
}

export function getTelemetrySignal(): AbortSignal {
  return controller.signal
}

export function invalidateTelemetry(expected = epoch.value, rejection = false): boolean {
  if (expected !== epoch.value || (rejection && rejected))
    return false
  rejected = rejection
  const previous = controller
  controller = new AbortController()
  epoch.value++
  previous.abort()
  return true
}

export function acceptTelemetry(expected: number): void {
  if (expected === epoch.value)
    rejected = false
}
