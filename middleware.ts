import { NextRequest, NextResponse } from 'next/server'
import { verifyToken } from '@/lib/auth'

// Paths that bypass the auth check. The login page + auth callbacks are
// obvious. /wl-logo.png is added so the login page can render the brand
// mark before the user is authenticated (without this, the middleware
// redirected the image request to /login and the browser got HTML back
// in place of PNG bytes - logo silently failed to render).
//
// /api/cron/ is here because Vercel Cron requests don't carry our session
// cookie - middleware would redirect them to /login (returning HTML to a
// JSON consumer). Each cron route does its own auth check via the
// vercel-cron user-agent OR a CRON_SECRET bearer token, so it's safe to
// let middleware pass them through.
const PUBLIC_PATHS = ['/login', '/api/auth/', '/api/cron/', '/api/log-error', '/wl-logo.png', '/wl-logo', '/manifest.json']

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl

  if (PUBLIC_PATHS.some(p => pathname.startsWith(p))) {
    return NextResponse.next()
  }

  const token = req.cookies.get('wl_token')?.value
  if (!token) {
    return NextResponse.redirect(new URL('/login', req.url))
  }

  const session = await verifyToken(token)
  if (!session) {
    return NextResponse.redirect(new URL('/login', req.url))
  }

  return NextResponse.next()
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
}
