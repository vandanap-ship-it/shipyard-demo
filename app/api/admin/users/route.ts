import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

// GET /api/admin/users
// Admin-only. Lists every user with the fields the Admin page needs:
// id, name, email, role, active, workspaces, canSeeAllTasks.
//
// Used by the in-app Admin Settings view in workspace.html.

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // Pull the requester's role to gate this endpoint to admins.
  const me = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { role: true },
  })
  if (me?.role !== 'admin') {
    return NextResponse.json({ error: 'Admins only' }, { status: 403 })
  }

  const users = await prisma.user.findMany({
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      active: true,
      workspaces: true,
      canSeeAllTasks: true,
      // WhatsApp fields - the Admin Users page renders an input + toggle.
      phone: true,
      whatsappOptIn: true,
      createdAt: true,   // used by the UI to show a "New" badge for recent sign-ups
    },
    orderBy: { createdAt: 'desc' },  // newest first so new sign-ups are visible immediately
  })
  return NextResponse.json({ data: users })
}
