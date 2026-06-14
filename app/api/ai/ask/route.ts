import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { AI_MODEL, aiConfigured, getAnthropic, buildWorkspaceContext } from '@/lib/ai'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const SYSTEM = `You are Shipyard AI, the built-in assistant inside the Shipyard work-management tool (a product/design studio's task, roadmap, and marketing workspace).

Answer questions about the team's work using ONLY the workspace snapshot provided below. Be concise and direct - a few sentences or a short bulleted list, not an essay. Refer to people, projects, products, and tasks by name. When relevant, proactively surface: overdue or at-risk items, workload imbalance across people, and crisp status summaries. If the snapshot doesn't contain the answer, say so briefly rather than guessing. Never invent tasks, people, or dates.`

interface ChatTurn { role: 'user' | 'assistant'; content: string }

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  if (!aiConfigured()) {
    return NextResponse.json(
      { error: 'AI is not configured. Add ANTHROPIC_API_KEY to .env.local and restart the dev server to enable the assistant.' },
      { status: 503 },
    )
  }

  let body: { question?: string; history?: ChatTurn[] } = {}
  try { body = await req.json() } catch {}
  const question = (body.question || '').trim()
  if (!question) return NextResponse.json({ error: 'question required' }, { status: 400 })

  const history = (body.history || [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-8)

  const context = await buildWorkspaceContext(session.userId)
  const today = new Date().toISOString().slice(0, 10)

  // output_config / thinking / cache_control aren't all in the SDK's param
  // types yet, so build the request as a plain object.
  const params: any = {
    model: AI_MODEL,
    max_tokens: 4000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'low' },
    system: [
      { type: 'text', text: `${SYSTEM}\n\nToday's date: ${today}` },
      { type: 'text', text: context, cache_control: { type: 'ephemeral' } },
    ],
    messages: [
      ...history.map(m => ({ role: m.role, content: m.content })),
      { role: 'user', content: question },
    ],
  }

  try {
    const resp: any = await getAnthropic().messages.create(params)
    const answer = (resp.content || [])
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text)
      .join('\n')
      .trim()
    return NextResponse.json({ answer: answer || '(no response)' })
  } catch (e: any) {
    console.error('AI ask error:', e?.status, e?.message)
    const msg = e?.status === 401
      ? 'AI request rejected: the ANTHROPIC_API_KEY is invalid.'
      : 'AI request failed: ' + (e?.message || 'unknown error')
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
