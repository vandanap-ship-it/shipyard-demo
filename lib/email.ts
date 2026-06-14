import { Resend } from 'resend'

// Sender address. Defaults to Resend's testing sender (which only sends to
// the Resend account owner's email). Override via env var EMAIL_FROM once a
// domain is verified, e.g. 'Shipyard <noreply@shipyard.studio>'.
const FROM_DEFAULT = process.env.EMAIL_FROM || 'Shipyard <onboarding@resend.dev>'

function getResend(): Resend | null {
  const key = process.env.RESEND_API_KEY
  if (!key) return null
  return new Resend(key)
}

// Resolve the public origin we link to from emails. NEXTAUTH_URL is
// authoritative, but we strip any path/query/hash so a misconfigured value
// like 'https://shipyard-demo.example.com/login' (which actually happened in
// production and caused every email button to 404 at /login/workspace) can't
// poison the link. We only keep the scheme + host.
function appUrl(): string {
  const raw = process.env.NEXTAUTH_URL || 'https://shipyard-demo.example.com'
  try {
    const u = new URL(raw)
    return u.origin
  } catch {
    // Last-resort fallback if NEXTAUTH_URL isn't a valid URL at all.
    return 'https://shipyard-demo.example.com'
  }
}

function workspaceUrl(taskId?: string | null): string {
  const base = appUrl() + '/workspace'
  if (!taskId) return base
  return base + '?task=' + encodeURIComponent(taskId)
}

// --- Brand tokens (mirrors public/workspace.html :root variables) ----------
const TOKEN = {
  ferrous:   '#965532',
  sandstone: '#FAE1C8',
  charcoal:  '#161926',
  cement:    '#A0A09B',
  white:     '#FFFEF8',
  ivory:     '#FFFAF0',
  grey:      '#DCE1E1',
  green:     '#73823C',
  gold:      '#CA9F49',
  solidGrey: '#4C4C4C',
}

// In-app uses: DM Serif Display (display) + Open Sans (body). We load them via
// Google Fonts in the <head> for clients that allow remote fonts (Gmail web,
// Apple Mail). Outlook desktop ignores them - the Georgia / system-ui
// fallbacks ensure the message still feels close to the brand.
const FONT_DISPLAY = `'DM Serif Display', Georgia, 'Times New Roman', serif`
const FONT_BODY = `'Open Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`
const FONTS_LINK = `<link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=Open+Sans:wght@300;400;500;600&display=swap" rel="stylesheet">`

// Status pills in the app are OUTLINED (transparent background, coloured text
// + border). Priority pills are FILLED. Exact colours copied from
// renderTpMilestones() in workspace.html so the emails read as the same UI.
const STATUS_STYLE: Record<string, { fg: string; border: string; label: string }> = {
  todo:       { fg: '#6B7280', border: '#D1D5DB', label: 'Not started' },
  inprogress: { fg: '#2980b9', border: '#93C5FD', label: 'In progress' },
  review:     { fg: '#CA9F49', border: '#FDE68A', label: 'In review' },
  done:       { fg: '#73823C', border: '#A7F3D0', label: 'Done' },
}
const PRIORITY_STYLE: Record<string, { bg: string; fg: string; label: string }> = {
  urgent: { bg: '#991B1B', fg: '#FFFFFF', label: 'Urgent' },
  high:   { bg: '#FEE2E2', fg: '#991B1B', label: 'High' },
  medium: { bg: '#FEF3C7', fg: '#92400E', label: 'Medium' },
  low:    { bg: '#F3F4F6', fg: '#6B7280', label: 'Low' },
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function fmtDate(iso?: string | null): string {
  if (!iso) return ''
  try {
    const d = new Date(iso + 'T00:00:00Z')
    if (isNaN(d.getTime())) return iso
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
    return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`
  } catch { return iso }
}

// Matches .tp-status-pill in workspace.html (outlined).
function statusPill(status?: string | null): string {
  if (!status) return ''
  const s = STATUS_STYLE[status]
  if (!s) return ''
  return `<span style="display:inline-block;font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:3px 9px;border-radius:20px;border:1.5px solid ${s.border};color:${s.fg};background:transparent;margin-right:6px;line-height:1.4;white-space:nowrap">${s.label}</span>`
}

// Matches .tp-pri-badge in workspace.html (filled).
function priorityPill(priority?: string | null): string {
  if (!priority) return ''
  const p = PRIORITY_STYLE[priority]
  if (!p) return ''
  return `<span style="display:inline-block;font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:3px 9px;border-radius:20px;background:${p.bg};color:${p.fg};margin-right:6px;line-height:1.4;white-space:nowrap">${p.label}</span>`
}

function dueDateChip(iso?: string | null): string {
  if (!iso) return ''
  return `<span style="display:inline-block;font-size:11px;color:${TOKEN.solidGrey};padding:3px 10px;border-radius:20px;border:1px solid ${TOKEN.grey};margin-right:6px;line-height:1.4;white-space:nowrap">Due ${fmtDate(iso)}</span>`
}

function overduePill(days: number): string {
  if (days < 1) return ''
  const label = days === 1 ? '1 day overdue' : `${days} days overdue`
  return `<span style="display:inline-block;font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:3px 9px;border-radius:20px;background:#991B1B;color:#FFFFFF;margin-right:6px;line-height:1.4;white-space:nowrap">${label}</span>`
}

// Matches .btn-p in workspace.html exactly.
function primaryButton(label: string, href: string): string {
  return `<a href="${href}" style="display:inline-block;background:${TOKEN.ferrous};color:${TOKEN.white};padding:8px 18px;border-radius:4px;text-decoration:none;font-weight:500;font-size:12px;letter-spacing:.06em;text-transform:uppercase;font-family:${FONT_BODY}">${escapeHtml(label)}</a>`
}

// Small "label" pattern - matches .nav-label / form labels in the app.
function eyebrow(text: string, color: string = TOKEN.cement): string {
  return `<div style="font-size:10px;font-weight:600;letter-spacing:.16em;text-transform:uppercase;color:${color};margin:0 0 12px">${escapeHtml(text)}</div>`
}

interface ShellArgs {
  eyebrowText: string         // Small uppercase label above the title
  eyebrowColor?: string
  greetingItalic?: string     // The italic serif line (e.g. "you've been mentioned.")
  greetingPlain?: string      // The non-italic line that follows the greeting
  taskTitle?: string          // Optional - the digest doesn't use this
  status?: string | null
  priority?: string | null
  dueDate?: string | null
  daysOverdue?: number | null
  projectName?: string | null
  bodyHtml?: string           // Optional extra block (mention quote, digest sections)
  ctaLabel: string
  ctaUrl: string
  subjectPreview?: string
}

function shell(args: ShellArgs): string {
  const pillsRow = (args.status || args.priority || args.dueDate || (args.daysOverdue && args.daysOverdue > 0))
    ? `<div style="margin:0 0 14px;line-height:1.8">${statusPill(args.status)}${priorityPill(args.priority)}${dueDateChip(args.dueDate)}${args.daysOverdue && args.daysOverdue > 0 ? overduePill(args.daysOverdue) : ''}</div>`
    : ''
  const projectLine = args.projectName
    ? `<div style="font-size:12px;color:${TOKEN.cement};margin:0 0 4px;letter-spacing:.04em"><span style="text-transform:uppercase;font-weight:600;font-size:10px;letter-spacing:.10em;margin-right:8px">Project</span><span style="color:${TOKEN.solidGrey}">${escapeHtml(args.projectName)}</span></div>`
    : ''
  const titleBlock = args.taskTitle
    ? `<h2 style="font-family:${FONT_DISPLAY};font-weight:400;font-size:22px;line-height:1.35;margin:6px 0 14px;color:${TOKEN.charcoal}">${escapeHtml(args.taskTitle)}</h2>`
    : ''
  const greetingBlock = args.greetingItalic || args.greetingPlain
    ? `<div style="margin:0 0 6px">
         ${args.greetingItalic ? `<div style="font-family:${FONT_DISPLAY};font-style:italic;font-size:24px;color:${TOKEN.ferrous};line-height:1.2;margin-bottom:4px">${escapeHtml(args.greetingItalic)}</div>` : ''}
         ${args.greetingPlain ? `<div style="font-size:13px;color:${TOKEN.solidGrey};line-height:1.55">${escapeHtml(args.greetingPlain)}</div>` : ''}
       </div>`
    : ''
  const preview = args.subjectPreview
    ? `<div style="display:none;font-size:1px;color:${TOKEN.ivory};line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden">${escapeHtml(args.subjectPreview)}</div>`
    : ''

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="color-scheme" content="light only">
    <meta name="supported-color-schemes" content="light">
    <title>Shipyard</title>
    ${FONTS_LINK}
  </head>
  <body style="margin:0;padding:0;background:${TOKEN.ivory};font-family:${FONT_BODY};font-size:14px;line-height:1.6;color:${TOKEN.charcoal};-webkit-font-smoothing:antialiased">
    ${preview}
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${TOKEN.ivory};padding:36px 16px">
      <tr><td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="580" style="max-width:580px;width:100%">

          <!-- Wordmark -->
          <tr><td style="padding:0 4px 18px 4px">
            <span style="font-family:${FONT_DISPLAY};font-size:18px;color:${TOKEN.charcoal};font-weight:400">Shipyard</span>
            <span style="color:${TOKEN.cement};margin:0 8px;font-size:13px">·</span>
            <span style="font-family:${FONT_BODY};font-size:10px;color:${TOKEN.ferrous};font-weight:600;letter-spacing:.22em;text-transform:uppercase">Shipyard</span>
          </td></tr>

          <!-- Card -->
          <tr><td style="background:${TOKEN.white};border:1px solid ${TOKEN.grey};border-radius:4px;padding:28px 30px">
            ${eyebrow(args.eyebrowText, args.eyebrowColor || TOKEN.cement)}
            ${greetingBlock}
            ${titleBlock}
            ${pillsRow}
            ${projectLine}
            ${args.bodyHtml || ''}
            <div style="margin:22px 0 0">${primaryButton(args.ctaLabel, args.ctaUrl)}</div>
          </td></tr>

          <!-- Footer -->
          <tr><td style="padding:18px 4px 0 4px;font-size:11px;color:${TOKEN.cement};line-height:1.6">
            You're receiving this because you're a member of the Shipyard workspace at Shipyard.<br>
            <a href="${appUrl()}/workspace" style="color:${TOKEN.cement};text-decoration:underline">shipyard-demo.example.com</a>
          </td></tr>

        </table>
      </td></tr>
    </table>
  </body>
</html>`
}

// --- Public email APIs -----------------------------------------------------
interface BaseEmailArgs {
  to: string
  taskTitle: string
  projectName: string
  dueDate?: string | null
  taskId?: string
  status?: string | null
  priority?: string | null
}

export async function sendAssignmentEmail(args: BaseEmailArgs): Promise<void> {
  const resend = getResend()
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set; skipping assignment email to', args.to)
    return
  }
  const html = shell({
    eyebrowText: 'New task assigned',
    greetingItalic: 'A new task is on your plate.',
    greetingPlain: 'Open it in Shipyard to add subtasks, leave comments, or update the status.',
    taskTitle: args.taskTitle,
    status: args.status,
    priority: args.priority,
    dueDate: args.dueDate,
    projectName: args.projectName,
    ctaLabel: 'Open in Shipyard',
    ctaUrl: workspaceUrl(args.taskId),
    subjectPreview: `New task: ${args.taskTitle}`,
  })
  try {
    await resend.emails.send({
      from: FROM_DEFAULT,
      to: args.to,
      subject: `New task: ${args.taskTitle}`,
      html,
    })
  } catch (e) {
    console.error('[email] sendAssignmentEmail failed', e)
  }
}

interface MentionEmailArgs {
  to: string
  taskTitle: string
  commenterName: string
  commentBody: string
  taskId?: string
  projectName?: string | null
  status?: string | null
  priority?: string | null
  dueDate?: string | null
}

export async function sendMentionEmail(args: MentionEmailArgs): Promise<void> {
  const resend = getResend()
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set; skipping mention email to', args.to)
    return
  }
  const snippet = args.commentBody.length > 600
    ? args.commentBody.slice(0, 600) + '…'
    : args.commentBody
  const escaped = escapeHtml(snippet)
  const initials = (args.commenterName || '?')
    .split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase()
  // Avatar matches .user-av (32px, ferrous bg, white text, 600 weight) and the
  // comment thread styling in the side panel.
  const quoteBlock = `
    <div style="margin:18px 0 4px;padding:14px 16px;background:${TOKEN.ivory};border-left:3px solid ${TOKEN.ferrous};border-radius:0 4px 4px 0">
      <div style="margin:0 0 8px">
        <span style="display:inline-block;width:28px;height:28px;border-radius:50%;background:${TOKEN.ferrous};color:${TOKEN.white};font-size:10px;font-weight:600;text-align:center;line-height:28px;vertical-align:middle;margin-right:10px">${initials}</span>
        <span style="font-size:13px;font-weight:500;color:${TOKEN.charcoal};vertical-align:middle">${escapeHtml(args.commenterName)}</span>
      </div>
      <div style="font-size:13px;line-height:1.65;color:${TOKEN.solidGrey};white-space:pre-wrap">${escaped}</div>
    </div>`
  const html = shell({
    eyebrowText: 'You were mentioned',
    greetingItalic: `${args.commenterName} tagged you.`,
    greetingPlain: 'A short note - see the comment below for the full context.',
    taskTitle: args.taskTitle,
    status: args.status,
    priority: args.priority,
    dueDate: args.dueDate,
    projectName: args.projectName,
    bodyHtml: quoteBlock,
    ctaLabel: 'Reply in Shipyard',
    ctaUrl: workspaceUrl(args.taskId),
    subjectPreview: `${args.commenterName}: ${snippet.slice(0, 80)}`,
  })
  try {
    await resend.emails.send({
      from: FROM_DEFAULT,
      to: args.to,
      subject: `${args.commenterName} mentioned you: ${args.taskTitle}`,
      html,
    })
  } catch (e) {
    console.error('[email] sendMentionEmail failed', e)
  }
}

// --- Daily digest ----------------------------------------------------------
export interface DigestTaskLine {
  id: string
  title: string
  projectName: string | null
  status: string | null
  priority: string | null
  dueDate: string | null
  daysOverdue: number
}

interface DigestArgs {
  to: string
  recipientName: string
  dueToday: DigestTaskLine[]
  overdue: DigestTaskLine[]
}

// Single row inside the digest body. Designed to look like a list row in the
// in-app kanban-list view: title in solid-grey, small pills below, project
// name in cement uppercase eyebrow.
function digestRow(line: DigestTaskLine): string {
  const overdueLabel = line.daysOverdue >= 1 ? overduePill(line.daysOverdue) : ''
  return `<tr>
    <td style="padding:14px 0;border-top:1px solid ${TOKEN.grey}">
      <div style="font-size:14px;font-weight:500;color:${TOKEN.charcoal};margin-bottom:6px;line-height:1.4">
        <a href="${workspaceUrl(line.id)}" style="color:${TOKEN.charcoal};text-decoration:none">${escapeHtml(line.title)}</a>
      </div>
      <div style="margin:0 0 4px;line-height:1.9">
        ${statusPill(line.status)}${priorityPill(line.priority)}${dueDateChip(line.dueDate)}${overdueLabel}
      </div>
      ${line.projectName ? `<div style="font-size:10px;color:${TOKEN.cement};letter-spacing:.10em;text-transform:uppercase;font-weight:600;margin-top:4px">${escapeHtml(line.projectName)}</div>` : ''}
    </td>
  </tr>`
}

function digestSection(title: string, accentColor: string, lines: DigestTaskLine[]): string {
  if (!lines.length) return ''
  return `<div style="margin:22px 0 0">
    <div style="font-size:10px;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:${accentColor};margin:0 0 4px">${escapeHtml(title)} <span style="color:${TOKEN.cement};margin-left:6px;font-weight:500">${lines.length}</span></div>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
      ${lines.map(digestRow).join('')}
    </table>
  </div>`
}

export async function sendDailyDigestEmail(args: DigestArgs): Promise<void> {
  const resend = getResend()
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set; skipping digest email to', args.to)
    return
  }
  const dueCount = args.dueToday.length
  const overdueCount = args.overdue.length
  if (dueCount + overdueCount === 0) return

  let subject: string
  let eyebrowText: string
  let italic: string
  let plain: string
  if (dueCount > 0 && overdueCount === 0) {
    subject = dueCount === 1 ? `1 task due today` : `${dueCount} tasks due today`
    eyebrowText = 'Today in Shipyard'
    italic = dueCount === 1 ? '1 task is due today.' : `${dueCount} tasks are due today.`
    plain = 'Here\'s what needs your attention this morning.'
  } else if (overdueCount > 0 && dueCount === 0) {
    subject = overdueCount === 1 ? `1 task overdue` : `${overdueCount} tasks overdue`
    eyebrowText = 'Today in Shipyard'
    italic = overdueCount === 1 ? '1 task is overdue.' : `${overdueCount} tasks are overdue.`
    plain = 'Move them to done or update the status so the team knows where things stand.'
  } else {
    subject = `${dueCount} due today, ${overdueCount} overdue`
    eyebrowText = 'Today in Shipyard'
    italic = `${dueCount + overdueCount} tasks need a look.`
    plain = `${dueCount} due today and ${overdueCount} still overdue from earlier.`
  }
  const recipient = args.recipientName ? `Good morning, ${args.recipientName}.` : 'Good morning.'
  // Use recipient line as a small lead-in above the italic. Render as the
  // greeting (italic line is the meaningful headline below it).
  const bodyHtml = `${digestSection('Due today', '#9A3412', args.dueToday)}${digestSection('Overdue', '#991B1B', args.overdue)}`
  const html = shell({
    eyebrowText,
    greetingItalic: italic,
    greetingPlain: `${recipient} ${plain}`,
    bodyHtml,
    ctaLabel: 'Open My Tasks',
    ctaUrl: appUrl() + '/workspace?view=mytasks',
    subjectPreview: subject,
  })
  try {
    await resend.emails.send({
      from: FROM_DEFAULT,
      to: args.to,
      subject,
      html,
    })
  } catch (e) {
    console.error('[email] sendDailyDigestEmail failed', e)
  }
}

// Kept for backward compat - the cron no longer uses it, but external callers
// (or future ad-hoc triggers) may still need a per-task overdue email.
interface OverdueEmailArgs extends BaseEmailArgs {
  daysOverdue: number
}

// Admin alert when the server-side safety net rejects a would-be clobber.
// Fires on 409 (anti-regression: would shrink array by > threshold) and on
// 412 (ETag mismatch: stale write from a tab that hasn't caught up). Goes
// to the addresses in DATA_SAFETY_ALERT_TO (comma-separated env var), or
// the default alerts inbox as fallback.
interface SafetyAlertArgs {
  kind: 'anti-regression' | 'etag-mismatch'
  key: string
  userId: string
  userEmail?: string | null
  previousCount: number
  incomingCount: number
}
export async function sendDataSafetyAlertEmail(args: SafetyAlertArgs): Promise<void> {
  const resend = getResend()
  if (!resend) return
  const recipients = (process.env.DATA_SAFETY_ALERT_TO || 'alerts@shipyard.studio,alerts@shipyard.studio')
    .split(',').map(s => s.trim()).filter(Boolean)
  if (recipients.length === 0) return

  const drop = args.previousCount - args.incomingCount
  const subjLabel = args.kind === 'anti-regression'
    ? `Anti-regression triggered: ${args.key}`
    : `Stale write rejected (ETag): ${args.key}`
  const subject = `[Shipyard safety net] ${subjLabel}`

  const body =
    `The server's safety net just rejected a write that would have caused data loss.\n` +
    `\n` +
    `  Kind:           ${args.kind}\n` +
    `  Data key:       ${args.key}\n` +
    `  User:           ${args.userEmail || args.userId}\n` +
    `  Previous count: ${args.previousCount} items\n` +
    `  Incoming count: ${args.incomingCount} items\n` +
    (args.kind === 'anti-regression' ? `  Would have lost: ${drop} items\n` : '') +
    `\n` +
    `No data was actually lost. The client received a 409/412 and refreshed.\n` +
    `\n` +
    `If this happens repeatedly for the same user, their browser tab is likely stuck\n` +
    `on stale data - ask them to hard-refresh.`

  try {
    await resend.emails.send({
      from: FROM_DEFAULT,
      to: recipients,
      subject,
      text: body,
    })
  } catch (e) {
    console.error('[email] sendDataSafetyAlertEmail failed', e)
  }
}

export async function sendOverdueEmail(args: OverdueEmailArgs): Promise<void> {
  const resend = getResend()
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set; skipping overdue email to', args.to)
    return
  }
  let eyebrowText: string
  let italic: string
  let subject: string
  if (args.daysOverdue === 0) {
    eyebrowText = 'Due today'
    italic = 'This task is due today.'
    subject = `Due today: ${args.taskTitle}`
  } else if (args.daysOverdue === 1) {
    eyebrowText = '1 day overdue'
    italic = 'This task was due yesterday.'
    subject = `Overdue: ${args.taskTitle}`
  } else {
    eyebrowText = `${args.daysOverdue} days overdue`
    italic = `This task is ${args.daysOverdue} days overdue.`
    subject = `Overdue (${args.daysOverdue}d): ${args.taskTitle}`
  }
  const html = shell({
    eyebrowText,
    eyebrowColor: args.daysOverdue >= 1 ? '#991B1B' : '#9A3412',
    greetingItalic: italic,
    greetingPlain: 'Update the status in Shipyard to keep the team in the loop.',
    taskTitle: args.taskTitle,
    status: args.status,
    priority: args.priority,
    dueDate: args.dueDate,
    daysOverdue: args.daysOverdue,
    projectName: args.projectName,
    ctaLabel: 'Open in Shipyard',
    ctaUrl: workspaceUrl(args.taskId),
    subjectPreview: subject,
  })
  try {
    await resend.emails.send({
      from: FROM_DEFAULT,
      to: args.to,
      subject,
      html,
    })
  } catch (e) {
    console.error('[email] sendOverdueEmail failed', e)
  }
}

// --- Unlock request (K10) --------------------------------------------------
// Sent to all admins when a non-admin requests unlock on a locked Brief/Copy
// subtask. Once Done is clicked, only admins can unlock for further edits;
// this email closes the loop so the admin knows a request is pending.
interface UnlockRequestArgs {
  to: string                    // admin email
  adminName: string             // admin first name for the greeting
  requesterName: string         // user requesting unlock
  postTitle: string             // mt_item.title
  stageName: string             // 'Brief' or 'Copy'
  taskId: string                // mt_item.id, for the deep-link
  noteFromRequester?: string    // optional user-provided reason
}

export async function sendUnlockRequestEmail(args: UnlockRequestArgs): Promise<void> {
  const resend = getResend()
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set; skipping unlock-request email to', args.to)
    return
  }
  const noteBlock = args.noteFromRequester
    ? `<div style="margin:18px 0 4px;padding:14px 16px;background:${TOKEN.ivory};border-left:3px solid ${TOKEN.gold};border-radius:0 4px 4px 0">
         <div style="font-size:10px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:${TOKEN.cement};margin:0 0 6px">Note from ${escapeHtml(args.requesterName)}</div>
         <div style="font-size:13px;line-height:1.65;color:${TOKEN.solidGrey};white-space:pre-wrap">${escapeHtml(args.noteFromRequester)}</div>
       </div>`
    : ''
  const html = shell({
    eyebrowText: 'Unlock request',
    eyebrowColor: TOKEN.gold,
    greetingItalic: `${args.requesterName} wants to edit their locked ${args.stageName.toLowerCase()}.`,
    greetingPlain: `Open the post in Shipyard, review their note (if any), and click Unlock on the ${args.stageName} card if you approve.`,
    taskTitle: args.postTitle,
    bodyHtml: noteBlock,
    ctaLabel: `Review ${args.stageName} in Shipyard`,
    ctaUrl: workspaceUrl(args.taskId),
    subjectPreview: `${args.requesterName} wants to edit ${args.stageName.toLowerCase()} on ${args.postTitle}`,
  })
  try {
    await resend.emails.send({
      from: FROM_DEFAULT,
      to: args.to,
      subject: `Unlock requested: ${args.stageName} on ${args.postTitle}`,
      html,
    })
  } catch (e) {
    console.error('[email] sendUnlockRequestEmail failed', e)
  }
}

// ── New user sign-up alert ────────────────────────────────────────────────
// Sent to the admin when someone signs in for the first time (i.e. their
// Google account is new to Shipyard). Nudges the admin to open Admin Settings
// and grant the right workspace access before the user notices they're stuck
// on the "no workspaces" screen.
export interface NewUserAlertArgs {
  adminEmail: string
  newUserName: string | null
  newUserEmail: string | null
}

export async function sendNewUserAlertEmail(args: NewUserAlertArgs): Promise<void> {
  const resend = getResend()
  if (!resend) {
    console.warn('[email] RESEND_API_KEY not set; skipping new-user alert')
    return
  }
  const adminUrl = appUrl() + '/workspace'   // admin can navigate to Admin Settings from there
  const name = args.newUserName || args.newUserEmail || 'A new user'
  const html = shell({
    eyebrowText: 'New sign-up',
    eyebrowColor: TOKEN.green,
    greetingItalic: `${escapeHtml(name)} just signed in to Shipyard for the first time.`,
    greetingPlain:
      `They currently have no workspace access and will see the "contact your admin" screen. ` +
      `Open Admin Settings to grant them the right workspaces so they can get started.`,
    taskTitle: args.newUserName || args.newUserEmail || 'New user',
    bodyHtml:
      `<div style="margin:18px 0 4px;padding:12px 16px;background:${TOKEN.ivory};` +
      `border-radius:8px;font-size:13px;color:${TOKEN.solidGrey};line-height:1.65">` +
        `<strong>Email:</strong> ${escapeHtml(args.newUserEmail || '—')}<br/>` +
        `<strong>Name:</strong> ${escapeHtml(args.newUserName || '—')}` +
      `</div>`,
    ctaLabel: 'Open Admin Settings',
    ctaUrl: adminUrl,
    subjectPreview: `${name} needs workspace access in Shipyard`,
  })
  try {
    await resend.emails.send({
      from: FROM_DEFAULT,
      to: args.adminEmail,
      subject: `New Shipyard sign-up: ${name} needs workspace access`,
      html,
    })
  } catch (e) {
    console.error('[email] sendNewUserAlertEmail failed', e)
  }
}
