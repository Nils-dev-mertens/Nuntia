import { Link, useRouter } from '@tanstack/react-router'
import { useEffect } from 'react'
import { RefreshCw, WifiOff } from 'lucide-react'

import { Button } from '#/components/ui/button'
import { isConnectionLossError } from '#/lib/errors'

/**
 * How often a lost connection re-checks the backend while the error screen is
 * up. Invalidating re-runs the loaders, and a successful run clears the error
 * and puts the real page back — the user never has to reload by hand.
 */
const RETRY_MS = 5_000

/**
 * Shown when a loader or server function throws.
 *
 * Without this the router renders its bare error UI, which is a raw
 * "there has been an error" page. A lost backend connection is the common
 * case for a self-hosted instance, so it gets its own state that says so and
 * retries on its own; anything else still shows the message, but framed.
 */
export function RouteError({
  error,
  reset,
}: {
  error: unknown
  reset: () => void
}) {
  const router = useRouter()
  const connectionLost = isConnectionLossError(error)

  useEffect(() => {
    if (!connectionLost) return
    const timer = setInterval(() => void router.invalidate(), RETRY_MS)
    const onOnline = () => void router.invalidate()
    window.addEventListener('online', onOnline)
    return () => {
      clearInterval(timer)
      window.removeEventListener('online', onOnline)
    }
  }, [router, connectionLost])

  const retry = () => {
    reset()
    void router.invalidate()
  }

  return (
    <div className="mx-auto max-w-2xl p-8">
      {connectionLost ? (
        <>
          <WifiOff className="size-8 text-muted-foreground" />
          <h1 className="mt-4 text-3xl font-bold">
            Lost connection to the server
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Nuntia cannot reach its backend right now. Retrying automatically —
            this page comes back on its own once the connection is restored.
          </p>
        </>
      ) : (
        <>
          <h1 className="text-3xl font-bold">Something went wrong</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {error instanceof Error && error.message
              ? error.message
              : 'An unexpected error occurred.'}
          </p>
        </>
      )}
      <div className="mt-6 flex items-center gap-3">
        <Button onClick={retry}>
          <RefreshCw />
          Try again
        </Button>
        <Link
          to="/"
          className="inline-flex h-9 items-center rounded-md border border-border px-4 text-sm font-medium hover:bg-muted"
        >
          Back to the inbox
        </Link>
      </div>
    </div>
  )
}
