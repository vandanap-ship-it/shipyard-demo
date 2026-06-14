import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

export async function GET() {
  const session = await getSession()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const user = await prisma.user.findUnique({
    where: { id: session.userId },
    select: {
      id: true, name: true, email: true, role: true, avatar: true,
      workspaces: true, canSeeAllTasks: true,
    },
  })

  // Admins implicitly get general / BI / Marketing / HR. The CEO workspace
  // is opt-in for admins via their workspaces field, so an admin can hide
  // the CEO tab from their own sidebar via admin Settings without losing
  // any other admin powers. Members get whatever their workspaces field
  // says (defaults to ['general']).
  // K11: digital_marketing dropped from the workspace list - it now lives
  // as a workstream tab under Marketing. Granting Marketing implicitly
  // includes Digital Marketing.
  let effectiveWorkspaces: string[]
  if (user?.role === 'admin') {
    const base = ['general', 'techproduct', 'marketing', 'hr']
    const hasCeo = Array.isArray(user.workspaces) && user.workspaces.includes('ceo')
    effectiveWorkspaces = hasCeo ? [...base, 'ceo'] : base
  } else {
    effectiveWorkspaces = user?.workspaces ?? ['general']
  }

  return NextResponse.json({
    user: user ? {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      avatar: user.avatar,
      workspaces: effectiveWorkspaces,
      canSeeAllTasks: user.role === 'admin' || user.canSeeAllTasks === true,
    } : null,
  })
}
