# Shipyard

**An AI-native work OS for product teams.** Tasks, a product-delivery roadmap, and a marketing pipeline in one workspace — with an assistant that has full context across all of it.

Most project tools were built before AI and bolt it on as features. Shipyard makes the AI the primary surface: ask your workspace a question in plain English and get a grounded answer about status, risk, and workload — across engineering, design, marketing, and leadership at once.

---

## Highlights

- **Shipyard AI** — an in-app assistant that reads your live workspace (projects, tasks, roadmap, marketing, people) and answers questions like *"what's at risk this week, who's overloaded, and what should we cut?"* in one shot. Powered by the Claude API (`claude-opus-4-8`).
- **Unified, opinionated workspaces** — general projects + kanban, a software-delivery roadmap (products → versions → milestones), and a marketing pipeline (social / PR / events / BAU) with multi-round reviews. Less setup than a generic tool.
- **Real-time sync with serious reliability engineering** — optimistic concurrency (ETag / `If-Match` → 412 merge), last-write-wins reconciliation with delete tombstones, an anti-regression guard, a cross-device retry queue, and daily independent backups.
- **Safe demo/staging via Neon database branching** — copy-on-write DB branches isolate experiments from production.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design.

---

## Architecture at a glance

```mermaid
flowchart LR
  U["Browser UI<br/>workspace.html + sync bridge"] -->|HTTPS| MW["Next.js middleware<br/>JWT auth + route gating"]
  MW --> API["API routes"]
  API --> WL["/api/wl-data<br/>GET/PUT snapshots<br/>ETag + 412 LWW merge"]
  API --> AI["/api/ai/ask<br/>Shipyard AI"]
  API --> AUTH["/api/auth<br/>JWT session + demo login"]
  WL --> DB[("PostgreSQL / Neon<br/>PrototypeData JSONB + Users")]
  AI --> DB
  AI --> CLAUDE["Claude API<br/>claude-opus-4-8"]
  DB -. "daily backup" .-> BLOB[("Blob storage")]
  DB -. "copy-on-write branch" .-> DEMO[("Neon demo branch")]
```

## Tech stack

| Layer | Choice |
|---|---|
| Frontend | Vanilla HTML/CSS/JS prototype (`public/workspace.html`) + a localStorage↔Postgres **sync bridge** (`public/wl-bridge.js`) |
| Framework | Next.js 14 (App Router) — auth, data-sync API, AI, uploads, email |
| Database | PostgreSQL on **Neon** (with database branching), via Prisma |
| AI | Claude API (`@anthropic-ai/sdk`, `claude-opus-4-8`) |
| Auth | Custom JWT session cookies (`jose`) + NextAuth Google OAuth |
| Notifications | Email + Web Push (optional) |
| Hosting | Vercel (cron-driven daily backups + overdue-task digest) |

---

## Quickstart

```bash
npm install
cp .env.example .env.local   # fill in the values below
npm run dev                  # http://localhost:3000
```

Required environment variables (`.env.local`):

| Var | Purpose |
|---|---|
| `DATABASE_URL` / `DIRECT_URL` | Postgres (Neon) connection strings |
| `JWT_SECRET` | Signs session cookies (≥32 chars) |
| `NEXTAUTH_SECRET` / `NEXTAUTH_URL` | NextAuth |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth |
| `ANTHROPIC_API_KEY` | **Enables Shipyard AI** (the assistant degrades to a "not configured" message without it) |

Optional (features degrade gracefully if unset): `RESEND_API_KEY`, `EMAIL_FROM`, `BLOB_READ_WRITE_TOKEN`, `VAPID_*`.

### Demo login

In non-production, the login page offers a one-click **"Sign in as…"** account picker that mints a session without Google OAuth — convenient for local development and demos. It is hard-disabled in production builds.

---

## The AI layer

`lib/ai.ts` builds a compact, name-resolved snapshot of the entire workspace (people, projects, tasks, roadmap, marketing). `app/api/ai/ask/route.ts` sends that snapshot as context to Claude with the user's question and returns a concise, grounded answer. Because the data model is unified, the assistant can reason *across* workspaces in a single query — the core architectural advantage over per-feature AI add-ons.
