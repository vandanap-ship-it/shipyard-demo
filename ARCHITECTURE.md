# Shipyard — System Architecture

This document explains how Shipyard is built and the deliberate trade-offs behind it.

## 1. Big picture

Shipyard is a Next.js 14 app wrapping a fast, prototype-style UI with a real backend. The UI is a single self-contained HTML/JS application that talks to Postgres through a **sync bridge** rather than a conventional React data layer — chosen for iteration speed. Auth, data sync, the AI assistant, uploads, and email are Next.js API routes.

```mermaid
flowchart TB
  subgraph Client
    UI["workspace.html<br/>(views, state object S)"]
    BR["wl-bridge.js<br/>localStorage ↔ server sync"]
    UI <--> BR
  end
  subgraph Edge
    MW["middleware.ts<br/>JWT verify + redirect to /login"]
  end
  subgraph Server["Next.js API routes"]
    BOOT["/api/wl-data/bootstrap<br/>one-shot hydrate (per-user filtered)"]
    KEY["/api/wl-data/[key]<br/>GET/PUT per snapshot"]
    AI["/api/ai/ask<br/>workspace-grounded assistant"]
    AUTH["/api/auth/*<br/>session, demo-login, OAuth"]
    CRON["/api/cron/*<br/>daily backup + overdue digest"]
  end
  subgraph Data
    NEON[("Neon Postgres<br/>PrototypeData (JSONB) + User")]
    BLOB[("Blob storage<br/>30-day backups")]
  end
  CLAUDE["Claude API<br/>claude-opus-4-8"]

  BR -->|"GET/PUT + ETag"| MW --> KEY --> NEON
  BR --> BOOT --> NEON
  UI --> AI --> NEON
  AI --> CLAUDE
  AUTH --> NEON
  CRON --> NEON
  CRON --> BLOB
  NEON -. "copy-on-write branch for safe demo/staging" .-> NEON
```

## 2. Data model: snapshots, not rows

The UI reads and writes whole arrays per domain key. The backend stores each array as a JSON document:

```
PrototypeData(key TEXT PRIMARY KEY, data JSONB, updatedAt TIMESTAMP)
```

Syncable keys: `projects`, `tasks`, `comments`, `tp_products`, `tp_versions`, `tp_milestones`, `mt_items`. Users are derived from a normalized `User` table.

**Why:** it let the clickable prototype become collaborative without porting every interaction to a relational schema first — maximum product velocity.

**Trade-off (and the roadmap):** a JSON-document-per-key model has no per-row concurrency, so the system invests heavily in the safety layer below. A normalized relational schema (`Task`, `Project`, `Comment`, `Subtask`, …) **already exists in `prisma/schema.prisma`** as the migration target; the move to per-row writes is incremental.

## 3. Sync & concurrency (the reliability core)

The bridge (`public/wl-bridge.js`) keeps the UI responsive (localStorage-first) while converging with the server:

- **Optimistic concurrency** — every GET returns an `ETag` from the row's `updatedAt`; the bridge sends it as `If-Match` on the next PUT. A stale write gets a **412**, and the loser refreshes instead of clobbering.
- **Last-write-wins merge with tombstones** — on a 412, server and client arrays are merged per-item by timestamp; locally-deleted IDs are tracked as tombstones so a merge can't resurrect them.
- **Anti-regression guard** — the server rejects any PUT that would shrink an array beyond a threshold, turning a class of "mass delete" bugs into a safe 409 + client refresh.
- **Durable retry queue** — failed writes are parked in `localStorage` and replayed on next boot, surviving tab/device restarts; stale entries are pruned.
- **Per-user scoping** — `/api/wl-data/bootstrap` filters projects/tasks/roadmap/marketing by the requester's role and workspace access server-side.

## 4. Reliability & operations

- **Neon database branching** — copy-on-write branches give isolated demo/staging databases forked from production in seconds, so experiments never touch live data.
- **Daily backups** — a Vercel cron dumps every `PrototypeData` row + the `User` table to blob storage with 30-day retention, independent of the database provider.
- **Migration safety check** — destructive migrations (`DROP`, `TRUNCATE`, unscoped `DELETE`) are blocked at build time unless explicitly whitelisted.

## 5. Auth

Custom JWT session cookies (`jose`), verified in `middleware.ts` which gates every non-public route and redirects to `/login`. Google OAuth (NextAuth) is the production path; a demo account-picker login is available in non-production only.

## 6. AI layer

```mermaid
sequenceDiagram
  participant U as User
  participant API as /api/ai/ask
  participant DB as Neon Postgres
  participant C as Claude (opus-4-8)
  U->>API: question (+ short history)
  API->>DB: read User table + all snapshots
  API->>API: buildWorkspaceContext() → compact, name-resolved snapshot
  API->>C: system(instructions + snapshot) + messages
  C-->>API: grounded answer
  API-->>U: answer
```

`lib/ai.ts` resolves assignee IDs to names and flattens the whole workspace into a token-efficient snapshot; `app/api/ai/ask/route.ts` sends it to Claude as cached system context. Because every workspace shares one data model, the assistant reasons across silos (eng + design + marketing + leadership) in a single call — something per-feature AI add-ons structurally cannot do. The current design sends the full snapshot per request (simple and fast at team scale); retrieval/tool-use is the path to larger orgs.

## 7. Notable trade-offs

| Decision | Benefit | Cost / roadmap |
|---|---|---|
| JSON-snapshot data model | Prototype → collaborative fast | No per-row concurrency → heavy sync guards; relational schema is the migration target |
| Single-file HTML UI | Zero build step, instant iteration | Harder to maintain at scale; component migration is future work |
| localStorage-first bridge | Snappy, offline-tolerant | Needs the concurrency/merge guards above to stay safe |
| Full-context AI per request | Cross-workspace reasoning, simple | Won't scale to very large orgs → RAG/tool-use next |
