import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { Resend } from 'resend'

// Lightweight client-side error reporting. The bridge + workspace.html POST
// here whenever window.onerror or unhandledrejection fires. Server:
//   1. Logs to console (Vercel captures these)
//   2. Stores the last N errors in PrototypeData key 'error_log'
//   3. Emails admin on the FIRST occurrence of a new error message per day
//      (so we know about new bugs without getting spammed on repeats)
//
// No Sentry. No SDKs. No DSN env var. Just a self-contained endpoint that
// gives us enough visibility to catch the bugs we'd otherwise only learn
// about from users complaining.

export const dynamic = 'force-dynamic'

// Bumped 200 -> 500 to absorb higher-volume put-attempt-failure entries
// from the bridge's per-attempt diagnostic logger. 500 entries is still
// trivial JSON (a few hundred KB) and keeps the trailing-window long
// enough to see patterns across an hour of multi-user activity.
const MAX_LOG_ENTRIES = 500

// Server-side rate limit for noDedupe entries: at most one entry per
// (userId|key|status) bucket per minute. Prevents a flapping endpoint
// from filling error_log in seconds while still letting through enough
// volume to see the failure pattern.
const NODEDUPE_BUCKET_WINDOW_MS = 60 * 1000

interface ClientErrorBody {
  message?: string
  stack?: string
  url?: string
  userAgent?: string
  userId?: string
  // 'error' for window.onerror, 'unhandled' for unhandled promise rejection,
  // 'bridge' for bridge-specific failures, 'manual' for ones we throw on purpose.
  kind?: string
  meta?: Record<string, unknown>
  // Diagnostic-volume opt-ins. Used by per-attempt PUT failure logging in
  // wl-bridge.js where we want every entry recorded (no message-shape
  // dedup) but don't want an email per entry (that would flood admins).
  noEmail?: boolean
  noDedupe?: boolean
}

interface StoredError extends ClientErrorBody {
  ts: string
  ip?: string | null
}

function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10) // YYYY-MM-DD UTC
}

export async function POST(req: NextRequest) {
  let body: ClientErrorBody = {}
  try { body = await req.json() } catch { /* tolerate malformed */ }

  const entry: StoredError = {
    ts: new Date().toISOString(),
    message: typeof body.message === 'string' ? body.message.slice(0, 1000) : 'unknown',
    stack: typeof body.stack === 'string' ? body.stack.slice(0, 5000) : undefined,
    url: typeof body.url === 'string' ? body.url.slice(0, 500) : undefined,
    userAgent: typeof body.userAgent === 'string' ? body.userAgent.slice(0, 300) : undefined,
    userId: typeof body.userId === 'string' ? body.userId.slice(0, 100) : undefined,
    kind: typeof body.kind === 'string' ? body.kind.slice(0, 30) : 'error',
    meta: body.meta && typeof body.meta === 'object' ? body.meta : undefined,
  }

  console.error('[client-error]', entry.kind, '|', entry.message, '|', entry.url || '', '|', entry.userId || '')

  // Append to rolling log in PrototypeData
  try {
    const row = await prisma.prototypeData.findUnique({ where: { key: 'error_log' } })
    const existing = Array.isArray(row?.data) ? (row!.data as unknown as StoredError[]) : []

    // Server-side rate-limit for noDedupe entries. We want every PUT-attempt
    // failure recorded so we can see distribution, but a flapping Neon
    // endpoint would otherwise fire one log per request - tens per second.
    // Cap to one entry per (userId|key|status) bucket per minute.
    if (body.noDedupe) {
      const status = (entry.meta as { status?: number } | undefined)?.status ?? 'na'
      const metaKey = (entry.meta as { key?: string } | undefined)?.key ?? 'na'
      const bucketKey = `${entry.userId || 'anon'}|${metaKey}|${status}`
      const nowMs = Date.parse(entry.ts)
      const recent = existing.find(e => {
        if (e.kind !== entry.kind) return false
        const eStatus = (e.meta as { status?: number } | undefined)?.status ?? 'na'
        const eKey = (e.meta as { key?: string } | undefined)?.key ?? 'na'
        const eBucket = `${e.userId || 'anon'}|${eKey}|${eStatus}`
        if (eBucket !== bucketKey) return false
        const eMs = Date.parse(e.ts)
        return Number.isFinite(eMs) && nowMs - eMs < NODEDUPE_BUCKET_WINDOW_MS
      })
      if (recent) {
        // Inside rate-limit window for this bucket - swallow silently.
        return NextResponse.json({ ok: true, suppressed: 'rate-limit' })
      }
    }

    const next = existing.concat([entry]).slice(-MAX_LOG_ENTRIES)
    await prisma.prototypeData.upsert({
      where: { key: 'error_log' },
      create: { key: 'error_log', data: next as unknown as Prisma.InputJsonValue },
      update: { data: next as unknown as Prisma.InputJsonValue },
    })

    // Caller can opt out of email entirely - used for high-volume diagnostic
    // entries (e.g. per-PUT-attempt failures) where one email per occurrence
    // would flood inboxes. The entry still goes to error_log for analysis.
    if (body.noEmail) {
      return NextResponse.json({ ok: true })
    }

    // Dedup-by-day email: only email if this exact message hasn't been
    // emailed today. Prevents flooding admins when a single bug fires
    // 1000 times across browser tabs.
    const today = dayKey(new Date())
    const alreadyEmailedToday = existing.some(e =>
      e.message === entry.message &&
      e.meta &&
      (e.meta as { emailedDay?: string }).emailedDay === today,
    )
    if (!alreadyEmailedToday && process.env.RESEND_API_KEY) {
      const recipients = (process.env.ERROR_ALERT_TO || 'alerts@shipyard.studio')
        .split(',').map(s => s.trim()).filter(Boolean)
      try {
        const resend = new Resend(process.env.RESEND_API_KEY)
        await resend.emails.send({
          from: process.env.EMAIL_FROM || 'Shipyard <onboarding@resend.dev>',
          to: recipients,
          subject: `[Shipyard error] ${entry.kind}: ${(entry.message || '').slice(0, 80)}`,
          text:
            `New client error reported.\n\n` +
            `  Kind:    ${entry.kind}\n` +
            `  Message: ${entry.message}\n` +
            `  URL:     ${entry.url || '(none)'}\n` +
            `  User:    ${entry.userId || '(unknown)'}\n` +
            `  Time:    ${entry.ts}\n` +
            `  Agent:   ${entry.userAgent || '(unknown)'}\n` +
            `\n` +
            `Stack:\n${entry.stack || '(none)'}\n` +
            `\n` +
            `--\n` +
            `You'll only get one email per unique error message per day.\n` +
            `Full log is in PrototypeData key 'error_log' (last ${MAX_LOG_ENTRIES} entries).`,
        })
        // Mark as emailed-today by mutating the last entry's meta.
        const lastIdx = next.length - 1
        if (next[lastIdx]) {
          next[lastIdx].meta = { ...(next[lastIdx].meta || {}), emailedDay: today }
          await prisma.prototypeData.update({
            where: { key: 'error_log' },
            data: { data: next as unknown as Prisma.InputJsonValue },
          })
        }
      } catch (e) {
        console.error('[log-error] email send failed (non-fatal)', e)
      }
    }
  } catch (e) {
    // Don't propagate - this endpoint must be best-effort
    console.error('[log-error] store failed (non-fatal)', e)
  }

  return NextResponse.json({ ok: true })
}
