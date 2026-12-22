type RouteAccount = { id?: string | null; username?: string | null }

export function matchesUserRoute(routeUser: string, account?: RouteAccount | null): boolean {
  return !!routeUser && !!account && (
    routeUser === account.id || routeUser.toLowerCase() === account.username?.toLowerCase()
  )
}

export function canonicalOwnUserPath(pathname: string, account: RouteAccount): string | null {
  const match = /^\/u\/([A-Za-z0-9_-]+)(?=\/|$)/.exec(pathname)
  if (!match || !account.username || match[1] === account.username || !matchesUserRoute(match[1], account)) return null
  return `/u/${encodeURIComponent(account.username)}${pathname.slice(match[0].length)}`
}
