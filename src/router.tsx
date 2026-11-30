import { createRouter as createTanStackRouter } from '@tanstack/react-router'
import { routeTree } from './routeTree.gen'
import { NotFound } from '#/components/not-found'
import { RouteError } from '#/components/route-error'

export function getRouter() {
  const router = createTanStackRouter({
    routeTree,
    scrollRestoration: true,
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
    // Router-level, so every unmatched URL is covered without each route opting
    // in. Without it TanStack logs a startup warning and renders its bare
    // `<p>Not Found</p>`.
    defaultNotFoundComponent: NotFound,
    // Same reasoning for thrown loaders/server functions: without this a lost
    // backend connection renders TanStack's bare error page instead of a state
    // that tells the user what actually happened.
    defaultErrorComponent: RouteError,
  })

  return router
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
