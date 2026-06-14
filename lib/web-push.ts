/**
 * Server-side Web Push wrapper.
 *
 * Sends an encrypted notification payload to each of a user's PushSubscription
 * rows. Stale endpoints (410 Gone or 404 from the browser's push service)
 * are automatically pruned so we don't keep retrying them.
 *
 * Required env vars:
 *   VAPID_PUBLIC_KEY  - VAPID public key (also served to the client at
 *                       /api/push/vapid-public so the SubscribeOptions
 *                       can include it).
 *   VAPID_PRIVATE_KEY - VAPID private key, server-only.
 *   VAPID_SUBJECT     - mailto:..., per spec.
 *
 * If the keys aren't set, sendWebPush is a soft no-op (logs a warning).
 * That way builds and tests don't crash in environments without push.
 */

import webpush, { type PushSubscription as WPSubscription } from 'web-push'
import { prisma } from './prisma'

let configured = false

function configure(): boolean {
  if (configured) return true
  const pub = process.env.VAPID_PUBLIC_KEY
  const priv = process.env.VAPID_PRIVATE_KEY
  const sub = process.env.VAPID_SUBJECT || 'mailto:noreply@shipyard.studio'
  if (!pub || !priv) {
    console.warn('[web-push] VAPID keys missing - push sends will be skipped.')
    return false
  }
  webpush.setVapidDetails(sub, pub, priv)
  configured = true
  return true
}

export interface PushPayload {
  title: string
  body: string
  // Where the SW should navigate when the user taps the notification.
  // Relative path inside the app, e.g. '/workspace.html?task=t1'.
  url?: string
  // For grouping/dedupe in the OS notification tray. Same tag = replaces
  // the previous one (useful for daily-digest replacements).
  tag?: string
  // Optional icon path. Defaults to /wl-logo.png.
  icon?: string
}

/**
 * Send a payload to every PushSubscription belonging to userId.
 * Returns the count of successful + stale sends.
 */
export async function sendWebPushToUser(
  userId: string,
  payload: PushPayload,
): Promise<{ sent: number; pruned: number; failed: number }> {
  if (!configure()) return { sent: 0, pruned: 0, failed: 0 }

  const subs = await prisma.pushSubscription.findMany({ where: { userId } })
  if (!subs.length) return { sent: 0, pruned: 0, failed: 0 }

  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: payload.url || '/workspace',
    tag: payload.tag,
    icon: payload.icon || '/wl-logo.png',
  })

  let sent = 0
  let pruned = 0
  let failed = 0

  await Promise.all(
    subs.map(async row => {
      const sub: WPSubscription = {
        endpoint: row.endpoint,
        keys: { p256dh: row.p256dh, auth: row.auth },
      }
      try {
        await webpush.sendNotification(sub, body)
        sent++
      } catch (e: unknown) {
        const code = (e as { statusCode?: number })?.statusCode
        // 404 = endpoint never existed, 410 = endpoint expired
        // (user uninstalled the PWA or disabled notifications). Both
        // mean we should drop the row so we don't keep retrying.
        if (code === 404 || code === 410) {
          await prisma.pushSubscription
            .delete({ where: { endpoint: row.endpoint } })
            .catch(() => undefined)
          pruned++
        } else {
          console.error('[web-push] send failed', { endpoint: row.endpoint, err: e })
          failed++
        }
      }
    }),
  )

  return { sent, pruned, failed }
}

export function vapidPublicKey(): string | null {
  return process.env.VAPID_PUBLIC_KEY || null
}
