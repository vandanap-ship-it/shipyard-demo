import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

export async function GET(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const projects = await prisma.project.findMany({
    where: {
      OR: [
        { members: { some: { userId: session.userId } } },
        { members: { none: {} } }, // show projects with no members to all
      ],
    },
    include: {
      department: true,
      members: { include: { user: { select: { id: true, name: true, avatar: true } } } },
      _count: { select: { tasks: true } },
    },
    orderBy: { createdAt: 'desc' },
  })

  return NextResponse.json({ projects })
}

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const { name, description, color, departmentId } = body

  if (!name) return NextResponse.json({ error: 'Name is required' }, { status: 400 })

  const project = await prisma.project.create({
    data: {
      name,
      description,
      color: color || '#965532',
      departmentId,
      members: {
        create: { userId: session.userId, role: 'owner' },
      },
      statuses: {
        create: [
          { name: 'To Do', color: '#A0A09B', order: 0 },
          { name: 'In Progress', color: '#2980b9', order: 1 },
          { name: 'Review', color: '#CA9F49', order: 2 },
          { name: 'Done', color: '#73823C', order: 3 },
        ],
      },
    },
    include: { department: true, members: true },
  })

  return NextResponse.json({ project }, { status: 201 })
}
