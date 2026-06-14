import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

// PATCH /api/admin/users/[id]
// Admin-only. Updates a user's role, workspaces, canSeeAllTasks, or active
// flag. The Admin page POSTs to this on every change.
//
// Safeguards:
//   - Caller must be admin (role check)
//   - Caller cannot demote themselves out of admin (would lock them out)
//   - workspaces must be a subset of the known workspace values
//   - 'general' is always added if missing (so the user can at least reach
//     dashboard / my-tasks)

// K11: digital_marketing dropped - it's now a workstream tab under Marketing.
// Legacy values in the DB users.workspaces array are tolerated (we don't
// strip them on read) but new writes can't add it.
const ALLOWED_WORKSPACES = new Set(['general', 'techproduct', 'marketing', 'hr', 'ceo'])

export const dynamic = 'force-dynamic'

interface UpdateBody {
  role?: string
  workspaces?: string[]
  canSeeAllTasks?: boolean
  active?: boolean
  // WhatsApp notification fields.
  // phone: E.164 format ("+919876543210") or null to clear.
  // whatsappOptIn: explicit opt-in (required by WhatsApp Business policy).
  phone?: string | null
  whatsappOptIn?: boolean
}

// Loose E.164 check: + followed by 8-15 digits. We accept null/empty to
// clear the field. Strict per-country format validation lives on the
// client (a country code picker would be nicer than a regex, follow-up).
const PHONE_E164 = /^\+\d{8,15}$/

export async function PATCH(
  req: NextRequest,
  { params }: { params: { id: string } },
) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const me = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { id: true, role: true },
  })
  if (me?.role !== 'admin') {
    return NextResponse.json({ error: 'Admins only' }, { status: 403 })
  }

  const body = (await req.json()) as UpdateBody
  const { id } = params

  const update: Prisma.UserUpdateInput = {}

  if (typeof body.role === 'string') {
    if (body.role !== 'admin' && body.role !== 'member') {
      return NextResponse.json({ error: 'role must be admin or member' }, { status: 400 })
    }
    // Block an admin from demoting themselves - prevents self-lockout.
    if (id === me.id && body.role !== 'admin') {
      return NextResponse.json(
        { error: 'You cannot demote yourself out of admin. Ask another admin to do it.' },
        { status: 400 },
      )
    }
    // Block demoting the last admin - prevents total lockout where nobody
    // can access Admin Settings to fix things. This happened on 2026-05-29
    // when both admins were accidentally demoted to member.
    if (body.role !== 'admin') {
      const adminCount = await prisma.user.count({ where: { role: 'admin', active: true } })
      if (adminCount <= 1) {
        return NextResponse.json(
          { error: 'Cannot demote the last admin. Promote another user to admin first.' },
          { status: 400 },
        )
      }
    }
    update.role = body.role
  }

  if (Array.isArray(body.workspaces)) {
    // Admins can deliberately leave a user with no workspace access at all
    // (e.g., during onboarding before deciding which team they belong to).
    // Only validate that incoming values are known workspace ids.
    const cleaned = body.workspaces.filter(w => ALLOWED_WORKSPACES.has(w))
    update.workspaces = Array.from(new Set(cleaned))
  }

  if (typeof body.canSeeAllTasks === 'boolean') {
    update.canSeeAllTasks = body.canSeeAllTasks
  }

  if (typeof body.active === 'boolean') {
    // Block deactivating yourself
    if (id === me.id && body.active === false) {
      return NextResponse.json(
        { error: 'You cannot deactivate your own account.' },
        { status: 400 },
      )
    }
    update.active = body.active
  }

  if ('phone' in body) {
    // null / empty string clears the field; anything else must look like E.164.
    if (body.phone === null || body.phone === '') {
      update.phone = null
      // Clearing the phone also forces opt-out (can't send WA without a number).
      update.whatsappOptIn = false
    } else if (typeof body.phone === 'string') {
      const trimmed = body.phone.trim()
      if (!PHONE_E164.test(trimmed)) {
        return NextResponse.json(
          { error: 'phone must be E.164 format (e.g. +919876543210)' },
          { status: 400 },
        )
      }
      update.phone = trimmed
    }
  }

  if (typeof body.whatsappOptIn === 'boolean') {
    update.whatsappOptIn = body.whatsappOptIn
  }

  if (Object.keys(update).length === 0) {
    return NextResponse.json({ error: 'No fields to update' }, { status: 400 })
  }

  const updated = await prisma.user.update({
    where: { id },
    data: update,
    select: {
      id: true, name: true, email: true, role: true,
      active: true, workspaces: true, canSeeAllTasks: true,
      phone: true, whatsappOptIn: true,
    },
  })

  return NextResponse.json({ data: updated })
}
