/**
 * Server-side Twilio WhatsApp wrapper.
 *
 * Sends WhatsApp messages via Twilio's sandbox (today) and Meta-approved
 * production sender (later). The helper is gated on the recipient having
 * BOTH a phone number AND whatsappOptIn=true on their User row -
 * WhatsApp Business policy requires explicit consent before any send.
 *
 * Required env vars:
 *   TWILIO_ACCOUNT_SID - "AC..." from twilio.com/console
 *   TWILIO_AUTH_TOKEN  - account secret, server-only
 *   TWILIO_WA_FROM     - sender in WhatsApp format, e.g.
 *                        "whatsapp:+14155238886" (sandbox)
 *                        "whatsapp:+919876543210" (production sender)
 *
 * If any of the three is missing, sendWhatsAppToUser is a soft no-op
 * (logs a warning once). Builds, tests, and production runs without
 * Twilio configured all work - sends are just skipped.
 *
 * Sandbox vs. production note:
 *   In the sandbox, free-form `body` messages work as long as the
 *   recipient has joined the sandbox by sending the join code from
 *   their personal WhatsApp.
 *   In production, every outbound message MUST use a Meta-approved
 *   template (unless inside the 24-hour conversation window the user
 *   opened by messaging us). The helper here currently sends free-form
 *   bodies; a `template` overload will be added when production
 *   templates are approved.
 */

import twilio from 'twilio'
import type { Twilio } from 'twilio'
import { prisma } from './prisma'

let client: Twilio | null = null
let configured = false

function configure(): boolean {
  if (configured) return client !== null
  configured = true
  const sid = process.env.TWILIO_ACCOUNT_SID
  const token = process.env.TWILIO_AUTH_TOKEN
  if (!sid || !token) {
    console.warn('[twilio] credentials missing - WhatsApp sends will be skipped.')
    return false
  }
  client = twilio(sid, token)
  return true
}

export interface WhatsAppPayload {
  /** Free-form body. Truncated to ~1600 chars by WhatsApp anyway. */
  body: string
}

export interface WhatsAppSendResult {
  sent: boolean
  /** When sent === false: short machine reason. */
  reason?:
    | 'not_configured'
    | 'no_sender'
    | 'user_not_found'
    | 'no_phone'
    | 'not_opted_in'
    | 'send_failed'
  twilioCode?: number
}

/**
 * Send a WhatsApp message to a user.
 * Returns { sent: true } only when Twilio accepted the message for delivery.
 * Soft-fails (logs + returns sent:false) on every error - the caller never
 * needs to handle a thrown exception.
 */
export async function sendWhatsAppToUser(
  userId: string,
  payload: WhatsAppPayload,
): Promise<WhatsAppSendResult> {
  if (!configure() || !client) return { sent: false, reason: 'not_configured' }

  const from = process.env.TWILIO_WA_FROM
  if (!from) return { sent: false, reason: 'no_sender' }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { phone: true, whatsappOptIn: true, name: true },
  })
  if (!user) return { sent: false, reason: 'user_not_found' }
  if (!user.phone) return { sent: false, reason: 'no_phone' }
  if (!user.whatsappOptIn) return { sent: false, reason: 'not_opted_in' }

  // E.164 is already enforced by the admin PATCH route - the column never
  // holds anything that doesn't start with +. Twilio wants the WhatsApp
  // prefix on top of that.
  const to = 'whatsapp:' + user.phone

  try {
    await client.messages.create({
      from,
      to,
      body: payload.body,
    })
    return { sent: true }
  } catch (e: unknown) {
    const err = e as { code?: number; message?: string }
    console.error('[twilio] send failed', {
      userId,
      code: err.code,
      msg: err.message,
    })
    return { sent: false, reason: 'send_failed', twilioCode: err.code }
  }
}
