# Work Agent

Personal AI work orchestration system. TypeScript/Node.js/PostgreSQL, matching
the conventions already used in this codebase's real product
(`operational-intelligence`): Drizzle ORM + `pg`, `@electric-sql/pglite` for
dependency-free tests, Vitest, `typescript-eslint`, `tsx`. The original Python
prototype (Phases 1–2's first pass) lives in `legacy-python/` as reference;
its design carried over, its code did not.

## This is a general-purpose system, not project-specific

Nothing in `src/` has a project or repo name hardcoded anywhere. The Jira
query is `assignee = currentUser() AND statusCategory != Done` — no project
filter. `github.repoMap`/`repoLocalPaths`/`approvedRepos` in
`work-agent.config.json` are user-maintained data, not app defaults — an
unmapped project always means "stop and ask," never a guess. See
`tests/engineeringExecution/repoResolver.test.ts` and
`tests/orchestrator/index.test.ts`'s "brand new project" cases for the
regression tests that enforce this.

## Architecture

```
Central Orchestrator (src/orchestrator)
  1. Observation           — Slack/Jira/GitHub collect -> correlate -> classify -> briefing (Phase 1)
  2. Slack Intelligence    — classify messages into 8 categories, thread-aware, only persists real signal
  3. Task Intelligence     — for a detected assignment: fetch full Jira context, decide clear-enough-to-start
  4. Engineering Execution — policy -> worktree -> implement -> independently re-verify -> gate -> branch/commit/push -> draft PR (Phase 2)
                             optional screenshot + GIF capture (src/agents/engineeringExecution/screenshot.ts), opt-OUT per repo via config
  5. PR Monitoring         — classify review feedback, auto-fix straightforward stuff on the existing branch, escalate the rest (Phase 3)
Communication              — draft replies, risk-gated send, never auto-sends anything consequential (Phase 4)
Work Memory                — facts (from systems) vs. conclusions (from AI), timestamped, sourced
Work Log                   — projected from the audit log, never fabricated
Daily/End-of-Day/Weekly     — reporting agents over Work Log + approvals; weekly never invents hours
Human Approval              — ONE shared queue (src/shared/approvals.ts) every agent files into
Scheduler                   — persisted, restart-safe job state (src/scheduler) — not auto-started, see below
Dashboard + CLI              — read-only web view + `work-agent <command>`
```

## Guardrails, enforced structurally, not by convention

- No method anywhere merges a PR, deploys anything, or force-pushes.
- Every PR is opened as a draft by default (`config.engineeringExecution.openPrAsDraft`, default
  `true`) — flip it locally once you're ready to skip that step yourself; merging remains
  something this system never does, regardless of that flag.
- All autonomous file changes happen inside an isolated `git worktree`, never the caller's checkout.
- A consequential communication draft (commitment/deadline/decision/client/conflict/sensitive) is
  **never** auto-sent, regardless of config.
- Anything ambiguous (unmapped repo, sensitive keywords, explicit "hold" instructions, failing
  checks, an implementer that stops itself) goes to the approval queue, not a guess. The
  sensitive-keyword scan applies to unattended runs only: `exec-start` (a ticket a person chose,
  whose PR a person reviews) skips it, since a substring scan refused ordinary tickets ("author"
  matched "auth", "design tokens" matched "token"). Hold instructions still apply everywhere.
- Work Log/Weekly Summary only ever report what was actually logged — no invented hours, no
  invented activity.

## Running it

```bash
npm install
docker compose up -d           # dedicated Postgres on port 5433 — NOT 5432 (operational-intelligence's own)
cp .env.example .env
cp work-agent.config.json.example work-agent.config.json   # then fill in your own project/repo mapping
npx drizzle-kit generate       # only after a schema change
npm run db:migrate
npm link                       # one-time — makes the `work-agent` command below actually resolve

npm run cli run                        # observation cycle (mock mode by default)
npm run cli status                     # pending-approval counts
npm run cli approvals list             # full detail on each pending approval
npm run cli approvals approve <id>     # or `reject`
npm run cli end-of-day
npm run cli weekly-summary
npm run dashboard                      # http://localhost:4180 — read-only except the "Start" button below
npm run scheduler                      # NOT started automatically — see below

work-agent exec-start <TICKET_KEY>     # Engineering Execution, part 1 — see "Working a ticket" below
work-agent exec-finish <TICKET_KEY> --summary "..."    # part 2, after you've implemented it
# (equivalently: npm run cli -- exec-start <TICKET_KEY>, if you skipped npm link)
```

### Working a ticket — exec-start / exec-finish, not a hand-run checklist

Engineering Execution is deliberately split into two CLI commands around the one step that
genuinely needs a live coding agent (spawning a subagent only works from a live Claude Code
session — never from a plain script; an unattended `claude -p --permission-mode
bypassPermissions` subprocess was tried and is blocked by this environment's own safety
classifier). Everything on either side of that step is real, tested, deterministic code — not a
prose process for a session to reconstruct by hand each time (see `CLAUDE.md`, which is what a
live session actually reads).

1. `exec-start <KEY>` — resolves the repo from config, checks eligibility, creates the isolated
   worktree off the correct base branch, prints the implementation prompt. If the repo has a
   `github.backendSync` entry, it first runs that command to bring the project's local backend
   up to date (latest dev code, containers started) — see the config section below. It also
   removes that repo's PR screenshot branches (`work-agent/screenshots/*`, `pr-assets/*`) once
   every PR linking to them is merged or closed (`assetBranchCleanup.ts`; best-effort, never
   blocks the task). The same cleanup runs as a 6-hourly scheduler job and on demand with
   `work-agent cleanup-asset-branches [--dry-run]`. Persists everything
   `exec-finish` needs as `.work-agent/execution-state.json` inside the worktree itself (see
   `src/agents/engineeringExecution/executionState.ts`) — no database schema needed for the
   handoff. Also moves the Jira ticket to whatever "in progress"-equivalent status its own
   workflow currently offers (`IN_PROGRESS_STATUS_CANDIDATES` in `runbook.ts` — tried in order,
   first one the real workflow has wins; never forces one that doesn't exist).
2. You (or the live session) implement the fix in that worktree, then run Claude Code's
   `/code-review` on it (pointed at the worktree path), fix the real findings, and record the
   outcome in `.work-agent/code-review.json` (`src/agents/engineeringExecution/codeReview.ts`).
   The implementation prompt spells this out for every project.
3. `exec-finish <KEY> --summary "..."` — refuses to continue without that review record
   (`stopped_needs_code_review`: nothing committed or filed, just add it and re-run), then
   independently re-verifies, checks the gate (retrying each
   check up to twice more on failure first — see "Known simplifications" below), captures a
   screenshot/GIF if you wrote the steps file, branches/commits/pushes, opens the PR, posts a Jira
   comment linking the PR, moves the ticket to whatever "in review"-equivalent status is available
   (`IN_REVIEW_STATUS_CANDIDATES`), and files the real-elapsed-time approval. All of the Jira
   writes are best-effort (`src/integrations/jira/issueUpdater.ts`) — a Jira hiccup never undoes or
   blocks a PR that's already open. If you had to stop early: `exec-finish <KEY> --failed "..."`
   instead, which correctly stops the pipeline rather than leaving it half-done.

Both commands print real-time progress to the terminal as each stage happens (`onProgress` in
`runbook.ts`) — `exec-finish` in particular can run for several minutes (independently re-running
the full test suite, then booting a real dev server for screenshots), and a silently frozen
terminal for that long is indistinguishable from a hang. The dashboard (`npm run dashboard`,
`http://localhost:4180`) reflects the same underlying `execution_tasks` row too, live on refresh —
useful to have open in a second tab while a long run is in progress.

`runExecution()` (the original single-call function, used by tests and the orchestrator when a
real `ClaudeCodeRunner` is already available) is unchanged — it's just `startExecution()` →
`claudeRunner.run()` → `finishExecution()` wired together internally, not a different code path.

### Stories: one branch/PR for the whole story, not one per sub-task

`exec-start <STORY_KEY>` also accepts a story-level ticket (`User Story`/`Story` — whichever name
the project's own Jira scheme uses), not just a `Task`/`Bug`. The motivating case: a story whose
sub-tasks genuinely depend on each other (a later one needs an earlier one's code) is actively
harmed by a separate branch per sub-task — each branch starts fresh off the base branch, so a
dependent sub-task's branch wouldn't even contain its predecessor's code until that PR merges, and
you'd end up with several small PRs that can't be meaningfully reviewed or tested alone (e.g. a
UI with no API behind it yet).

So a story is handled as one coherent unit instead:

- `LiveJiraConnector.fetchIssueDetail` fetches a story's sub-tasks' full detail too (not just
  Jira's own lightweight `{key, summary}` reference), attached as `task.subtasks` — absent/empty
  for an ordinary Task/Bug, so every existing single-ticket code path is unaffected.
- `AutonomyPolicy.isEligible` evaluates the story together with every sub-task under it: a
  sensitive-keyword or explicit-hold match in *any* sub-task's own text blocks the whole story,
  not just that sub-task (confirmed against the real case this was built for — a utilization
  story whose own text is clean but one sub-task is genuinely permission/RBAC-related; that
  sub-task's match is what excludes the story, named explicitly in the eligibility reason). The
  minimum-description-length check also considers the sub-tasks' combined description, since a
  story's own text is often just "As a user, I want X" with the real acceptance criteria living
  in its sub-tasks.
- The implementation prompt (`buildImplementationPrompt`) lists every sub-task's own summary,
  description, and comments in full, explicitly framed as one branch of coherent work, not a
  sub-task-by-sub-task checklist.
- The branch/PR/commit still key off the story's own ticket key exactly like a plain ticket would
  (e.g. `work-agent/qed42opsin-96`) — nothing special needed there, a story key is just a key.
  `exec-finish`'s PR body additionally names every sub-task it covers, and — the same best-effort,
  never-blocks-the-PR treatment the story's own Jira comment/status-move already gets — posts a
  comment linking the PR and moves each sub-task through the same "in progress"/"in review"
  transitions as the story, both at `exec-start` and `exec-finish`. Otherwise a reviewer opening a
  sub-task directly would see no sign the work behind it is already up for review.

### Figma design references — pixel-perfect, generically

Not every project needs this, so there's nothing to turn on or configure per-project: it's purely
content-driven. If a ticket's description/comments (or, for a story, any of its sub-tasks') link
a Figma frame, `exec-start` picks it up automatically; a ticket with no Figma link is completely
unaffected.

- `extractFigmaRefs` (`src/models/types.ts`, same pattern as the existing Jira-key/GitHub-PR-ref
  extractors) finds every `figma.com/(file|design|proto)/...` URL in the ticket's full text. A
  link naming one specific frame (a `node-id` in the URL) is renderable; a bare whole-file link
  isn't, but still gets passed through as a reference.
- `collectFigmaReferences` (`src/agents/engineeringExecution/figmaReference.ts`) renders each
  renderable ref to a PNG via the Figma REST API and saves it inside that ticket's own worktree at
  `.work-agent/figma-reference/` — a real file the implementing session can view directly, not
  something described in prose. Labeled by the frame's own Figma name (e.g. "Homepage / Desktop"),
  which is how a ticket linking separate desktop and mobile frames for the same page reads as
  exactly that, rather than this code trying to guess breakpoints from a URL. Entirely best-effort,
  same philosophy as the screenshot-capture step: no `FIGMA_ACCESS_TOKEN` configured, a bad/expired
  token, or a single ref failing to render (deleted node, network hiccup) is logged and skipped —
  `exec-start` never stops over a design reference failing, the raw link still reaches the prompt
  either way.
- `buildImplementationPrompt` lists each reference and is explicit that pixel-perfect means the
  *rendered result* matches — not hardcoded pixel/hex values. It tells the implementer to inspect
  this specific project's own existing design-token/component layer first and express the design
  through that (extend/reuse what's there; only add a new token/component at the same level of
  generality as the existing ones if nothing already covers it). This is stated outright because
  "pixel-perfect," left unqualified, nudges toward exactly the kind of inline magic-value styling
  this is meant to avoid — "pixel-perfect" is about the visual result, never the implementation
  technique.

**Setup:** generate a read-only Figma personal access token (Figma → account settings → "Personal
access tokens") and set `FIGMA_ACCESS_TOKEN` in `.env` (see `.env.example`) — not in
`work-agent.config.json`, same as every other credential in this project. One token covers two
separate things: `collectFigmaReferences` above uses it server-side to pre-render images, and
because the dashboard launches `claude` as a child process of the same shell
(`cd <dir> && claude "<prompt>"` — see `launchSession.ts`), the implementing session inherits it
too and can call Figma's REST API directly for exact spacing/color/typography values instead of
estimating from an image, with no separate setup. Leave it blank if no project you work on uses
Figma — nothing else about Work Agent changes either way.

### The dashboard's "Start" button

Every ticket card has a "▶ Start" button — it's the same thing as opening a terminal, `cd`-ing
into this repo, and running `claude "work on task <KEY>"` by hand, just automated. This is
different from (and not blocked by) the unattended-agent restriction above: it opens a real,
interactive `claude` session in a real terminal window on your own machine — nothing runs headless.
The dashboard is a local Node process, not a hosted web app, so the button's backend
(`POST /start-task` in `server.ts`) has normal OS-level privileges to spawn that terminal directly.

Which terminal-launch command it uses is a per-machine fact, set via `dashboard.terminalOs` in
`work-agent.config.json` — `"ubuntu"` (default), `"mac"`, or `"windows"` (see
`src/dashboard/launchSession.ts` for the exact command each one runs; Windows is best-effort,
unverified against a real Windows machine). The button itself doesn't decide whether a ticket is
actually eligible for autonomous work — it just starts the session; `exec-start`'s own policy check
still has the final say once you ask it to work on the ticket.

The "⏱ Estimate" button next to it opens the same kind of session, but with a read-only prompt: no
code, no branch, no PR, no writes anywhere — just a full-lifecycle time estimate (development,
review, QA, deployment, plus a deliberately generous buffer), calibrated to this being AI-assisted
implementation rather than manual coding (see `CLAUDE.md`'s "If asked to estimate a ticket"
section). The estimate is printed in the opened terminal only, for now — nothing is written back to
Jira or the dashboard yet; that's deliberately deferred until the estimation approach itself is
proven good.

### Ticket detail dialog — click any ticket card

Clicking a ticket card in "Active work items" opens a dialog with the full Jira issue: description
(rendered from real ADF to HTML — headings, links, lists, tables; see `adfToHtml` in
`src/integrations/jira/adf.ts`), assignee/reporter/dates, original/remaining estimate and time
spent, attachments (proxied through `GET /jira-attachment` so the browser never needs its own Jira
credentials), every comment, and the full worklog. Backed by
`src/integrations/jira/issueFullDetail.ts` (`LiveJiraFullDetailReader`) and `GET /ticket-detail` in
`server.ts` — a separate, richer read path from `detail.ts`'s `TaskContext` (which Task
Intelligence/Engineering Execution use and only ever need summary + description + comments for).

The dialog can also write back to the real ticket, immediately, the moment you submit:
- **Log time** — a minutes + optional comment form, writing a real Jira worklog
  (`POST /ticket-log-time`, reusing the same `LiveJiraWorklogWriter` the CLI's `log-time --jira`
  path uses) and a matching local time entry, so it shows up in the dashboard's own "Today" panel
  too.
- **Add a comment** — `POST /ticket-comment`, via the same `LiveJiraIssueUpdater.addComment` that
  Engineering Execution itself uses to post its own PR-link comments.
- **Edit the description** — `POST /ticket-description`
  (`LiveJiraIssueUpdater.updateDescription`, new). Deliberately lossy: the edit box is pre-filled
  from a *plain-text* flatten of the current description, and saving replaces the whole field with
  plain text — any existing rich formatting (headings, links, lists) is gone once you save. The
  dialog says this explicitly before you save. A full rich-text round trip was out of scope; this
  exists for a quick "fix a typo"/"add a line" edit without opening Jira, not to replace Jira's own
  editor for anything elaborate.

None of these writes go through the approval queue — same reasoning as `log-time --jira`: you,
clicking a button in your own dashboard about your own ticket, *is* the approval. Nothing here can
merge a PR, deploy anything, or send a Slack message — those guardrails live entirely outside this
feature and aren't affected by it.

The dashboard's old blunt `<meta http-equiv="refresh" content="60">` would have blown away an open
dialog (and anything half-typed in it) every 60 seconds with no way to prevent it — replaced with a
small JS-driven refresh that checks whether the ticket dialog is open first, and just waits and
checks again shortly if it is, instead of reloading out from under you.

### Project tabs — working across more than one project at once

A ticket's project key gets its own tab the moment it has a real mapped repo
(`config.github.repoMap`) — there's an actual codebase, something to point "Active work items"/
"Recently merged"/"Needs your decision"/"Archived" at for that project specifically. A project key
with Jira tickets but no mapped repo (used purely for tracking/logging, not real delivery work —
the two real examples this was built against: QGP, QCBP) falls into one shared "Miscellaneous" tab
instead. This is the *only* rule, derived from config that already exists for an unrelated reason
(repo resolution for Engineering Execution) — there's nothing to configure specifically for this,
and a brand new real project gets its own tab automatically the moment someone adds it to
`repoMap`. With nothing mapped at all (a fresh config), no tab bar renders and the page looks
exactly like it did before this feature existed — see `projectKeyForWorkItem`/
`projectKeyForApprovalTarget`/`projectKeyFromTicketKeyString` in `render.ts` for the actual
bucketing (a standalone PR item with no Jira ticket behind it still lands in the right tab via its
PR's own repo, not just via a Jira project key).

Each real project's tab opens with a **"Project structure"** card — real, observed facts about
that project, never a guess (`src/dashboard/projectOverview.ts`):
- **Tech stack** — read directly from that repo's own `package.json` dependencies (a curated map
  of well-known package names to labels — Next.js, Drizzle ORM, Tailwind, etc.); nothing here is
  inferred or configured by hand, so it stays accurate as the project's own dependencies change.
- **Local dev URL** — `http://localhost:<port>` from the repo's own `previewRecipes` entry (the
  same config Engineering Execution's screenshot step already uses), with a real TCP probe at
  render time to show whether something is actually listening right now, not just whether a port
  is configured.
- **Docker containers** — one `docker ps` for the whole dashboard render (never one per project),
  matched three independent ways: the frontend repo's own directory name; the backend's own
  directory name, when `backendSync[repo].localPath` says where that is (a headless setup's
  backend is almost always a separate checkout, unrelated to the frontend's own path); and, when
  that backend path has a `.ddev/config.yaml`, an *exact* match against DDEV's own configured
  project name rather than a directory-name guess — DDEV always names its containers
  `ddev-<project>-<service>`, and that project name is frequently not the checkout's own directory
  name at all (confirmed live: UNLSD's backend checkout is `drupal-headless-portal-cb5`, its real
  DDEV project is `learningskillsdata`, and only the config-file match finds
  `ddev-learningskillsdata-web`/`-db`; the directory-name heuristic alone never would have).
  Everything's deduped by container name and still purely best-effort — a repo with no
  `backendSync.localPath` and no directory-name match just shows nothing, never a wrong guess.
- **Backend description** — `config.github.backendSync[repo].description` when present (e.g.
  `"Drupal backend (DDEV)"`), shown as a second box in a simple Browser → Frontend → Backend
  diagram; only ever as many boxes as there's real config for, never a fabricated layer.

Which tab is open is remembered client-side (sessionStorage, same mechanism as the per-panel
search boxes above), so it survives the 60s auto-refresh instead of snapping back to the first tab
every minute.

Tests (no Docker needed — pglite is in-memory):

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

## Configuring `work-agent.config.json`

Every field is keyed by Jira project key or `"owner/repo"` — nothing is inferred, an unmapped
project always means "stop and ask" (see above). This file is per-person and gitignored on
purpose (`work-agent.config.json.example` is what actually ships) — your local clone paths and
test accounts aren't the same as a teammate's. Here's what each field is for, with a worked
example:

- **`github.approvedRepos`** — an explicit allowlist. A repo not in this array is never touched
  by Engineering Execution, even if `repoMap` below resolves to it. You opt in per repo, on
  purpose — nothing is ever inferred from "a ticket looked like it belonged here."
  ```json
  "approvedRepos": ["your-org/your-repo"]
  ```

- **`github.repoMap`** — Jira project key → `"owner/repo"`. How a ticket like `PROJ-56` gets
  matched to an actual GitHub repo.
  ```json
  "repoMap": { "PROJ": "your-org/your-repo" }
  ```

- **`github.repoLocalPaths`** — `"owner/repo"` → where that repo is cloned **on your own
  machine**. This is exactly why the file is per-person: your clone lives somewhere different
  from a teammate's.
  ```json
  "repoLocalPaths": { "your-org/your-repo": "/Users/you/code/your-repo" }
  ```

- **`github.repoDefaultBranches`** — the branch a worktree is built off *and* the PR targets.
  **Don't assume this is GitHub's own "default branch" setting** — check what your team's real
  feature PRs actually target (`gh pr list --state all --json baseRefName`). A repo's technical
  default can be `main` while every real feature branch is based on and merged into
  `development`, with `main` reserved for releases — exactly that mismatch caused a real PR to
  target the wrong branch once already.
  ```json
  "repoDefaultBranches": { "your-org/your-repo": "main" }
  ```

- **`github.backendSync`** *(optional)* — for a frontend that needs a local backend (e.g. a
  headless CMS in Docker): the command that brings that backend up to date. `exec-start` runs it
  before every new task for that repo — after the eligibility check, before the worktree and the
  Jira transition — so work never starts against a stale or stopped backend. The command is
  entirely yours (a script, `make`, `docker compose ...`); nothing about the backend is inferred.
  `onFailure: "warn"` (default) reports a failure and carries on; `"stop"` doesn't start the task.
  ```json
  "backendSync": {
    "your-org/your-repo": {
      "command": ["/absolute/path/to/update-backend.sh"],
      "timeoutMs": 900000,
      "onFailure": "warn",
      "description": "CMS backend (Docker)"
    }
  }
  ```

- **`github.githubIssueProjects`**, **`github.forks`**, **`github.repoSetup`** *(optional)* — for
  an open-source repo you contribute to from a fork, with no Jira. List a `repoMap` key in
  `githubIssueProjects` and its tickets become that repo's GitHub issues (`OSS-1234` is issue
  #1234; `exec-start` also takes `owner/repo#1234` or the issue URL), read with `gh`, with nothing
  ever written to Jira. `forks` says which local remote is your fork (pushed to) and which is the
  real repo (worktrees are based on it); the PR opens upstream from `<owner>:<branch>` with
  `Closes #1234`, titled by `exec-finish --title`. `repoSetup` gives the repo its own install
  command (run in each worktree, e.g. for pnpm workspaces), its own checks in place of the npm
  defaults, and conventions appended to the implementation prompt. Any repo can use `repoSetup`.
  A fork's PR carries only what that project's own contributing guide asks for: pipeline extras
  (today, screenshots/GIF in the description and the assets branch hosting them) are off for a
  fork unless `"prScreenshots": true` says that project wants them; your own repos keep them on.
  ```json
  "repoMap": { "OSS": "upstream-org/repo" },
  "githubIssueProjects": ["OSS"],
  "forks": { "upstream-org/repo": { "owner": "your-login", "remote": "origin", "baseRemote": "upstream" } },
  "repoSetup": {
    "upstream-org/repo": {
      "installCommand": ["pnpm", "install", "--frozen-lockfile"],
      "checkCommands": [{ "name": "lint", "command": ["pnpm", "lint"] }],
      "implementationNotes": "PR titles are conventional commits."
    }
  }
  ```

- **`github.previewRecipes`** *(optional)* — how to boot that repo's own dev server for the
  Engineering Execution screenshot/GIF step. You can leave this out entirely: it auto-detects
  from the repo's own `package.json` (`npm run dev`, port 3000). You only need an entry here to
  override the command/port, to disable it for one repo (`"your-org/your-repo": false`), or to
  add a test-login for an app that requires signing in:
  ```json
  "previewRecipes": {
    "your-org/your-repo": {
      "startCommand": ["npm", "run", "dev"],
      "port": 3000,
      "readyPath": "/",
      "testLogin": {
        "emailSelector": "input[name=\"email\"]",
        "email": "your-test-account@example.com",
        "submitSelector": "text=Sign in (test)"
      }
    }
  }
  ```
  `testLogin` only applies to an app with its own dev-mode auth bypass (like op-intelligence's
  "Test Environment Bypass" on `/login`) — give it the real selector and a real test account your
  app actually accepts, so the implementer never has to guess at one blind.

  Two more gitignored things a fresh worktree doesn't have that a real dev server can need, both
  handled automatically, worth knowing about if screenshots still fail to boot:
  - `.env`/`.env.local` are copied from the primary checkout into every worktree
    (`WorktreeManager.copyEnvFiles`) — an app that reads `DATABASE_URL` or similar at boot
    otherwise fails or errors on every request, which looks identical to "dev server never became
    ready" from the outside.
  - `node_modules` is normally symlinked from the primary checkout for speed (see below), but
    Turbopack (Next.js's dev bundler) refuses to resolve a package through a symlink that leads
    outside the project directory — `[project]/node_modules is invalid, it points out of the
    filesystem root`. Right before booting the preview server specifically,
    `materializeRealNodeModules` swaps the symlink for a real `npm ci`/`install` (with
    `--legacy-peer-deps --ignore-scripts`, since a fresh install can re-surface a peer conflict an
    already-installed checkout tolerated), never touching package-lock.json. Every check
    (test/lint/typecheck/build) already ran fine before this point — this only matters for
    Turbopack/webpack-style dev servers specifically.
  - The spawned preview server never inherits Work Agent's own env vars (`DATABASE_URL`,
    `JIRA_*`, `SLACK_*`, `GITHUB_TOKEN`, etc. — see `WORK_AGENT_OWN_ENV_KEYS` in `screenshot.ts`).
    Without this, Work Agent's own already-set `DATABASE_URL` silently wins over the target app's
    own copied `.env` (an already-set process env var always beats one loaded from a `.env` file),
    pointing the target app at Work Agent's database instead of its own — every page then 500s
    against a schema that doesn't match, which again looks identical to a readiness problem from
    the outside. Confirmed as the real cause of a live failure, not a hypothetical.

  `readyTimeoutMs` (default 60s when auto-detected) is how long to wait for the dev server to come
  up before giving up on screenshots for that run. Every worktree is a cold checkout with no build
  cache of its own (no `.next`, no `.turbo` — same reason `node_modules` needs handling; see
  `WorktreeManager.ensureDependencies`), so a framework's very first compile in a fresh worktree is
  often much slower than the same app already running in your primary checkout. Set this generously
  (2+ minutes for a real Next.js app) — too low and every screenshot attempt fails with "dev server
  did not become ready," never a partial/blurry capture, since `runChecks`/the PR itself are
  unaffected either way (screenshot failure is always best-effort, never gates the PR).

- **`jira.ignoredKeys`** — the one deliberate exception to "everything assigned to you shows up."
  Every ticket assigned to you appears on the dashboard by default, with no allowlist — this is
  purely an opt-*out*, for a specific ticket you already know about and don't want cluttering it.
  Filtered out before correlation or classification ever runs, so it never even becomes a work
  item, not just hidden in the UI.
  ```json
  "ignoredKeys": ["PROJ-999"]
  ```

- **`jira.myProjects`** and **`slack.relevantChannels`** — reserved for future filtering; safe to
  leave as `[]`. Observation already pulls every ticket assigned to you and every Slack message
  that mentions you or links to one of your tickets, with no allowlist required.

- **`engineeringExecution.openPrAsDraft`** *(default `true`)* — whether `exec-finish` opens a
  draft PR or a real one. Set `false` once you're ready to skip the draft step yourself; merging
  remains something this system never does either way, regardless of this flag.
  ```json
  "engineeringExecution": {
    "openPrAsDraft": false
  }
  ```

- **`dashboard.terminalOs`** *(default `"ubuntu"`)* — which terminal-launch command the
  dashboard's "▶ Start" button uses (see "The dashboard's Start button" above). A per-machine
  fact — set it to whatever you actually run this on.
  ```json
  "dashboard": {
    "terminalOs": "mac"
  }
  ```

## What's NOT wired to run unattended, and why

- **The scheduler** (`npm run scheduler`) is real, tested, and restart-safe (state lives in
  Postgres, not memory), but nothing in this codebase starts it automatically. Standing up
  actual recurring automation is a deliberate decision for you to make, not something to
  silently enable.
- **Engineering Execution's implementer step** needs a live, properly-permissioned coding agent
  (see `agents/engineeringExecution/claudeRunner.ts`) — an unattended `claude -p
  --permission-mode bypassPermissions` subprocess was tried and blocked by this environment's own
  safety classifier. The correct live path is the orchestrating Claude Code session spawning a
  scoped subagent itself, which is what actually happened in this session's real PR (see below).
  `runOrchestratorCycle`/`runExecution` accept an injected `ClaudeCodeRunner` for exactly this
  reason — there's no unattended "Live" implementation to fake.

## Live-mode credential gaps

- **Jira**: needs `JIRA_BASE_URL`/`JIRA_EMAIL`/`JIRA_API_TOKEN` — not yet provisioned (the Jira
  access used elsewhere in this environment is a live Claude Code MCP session, not a portable
  token). `fetchIssueDetail` (used by Task Intelligence) is implemented and ready once it is.
- **GitHub**: works today. Shells out to the `gh` CLI (real org access) rather than the GitHub
  MCP plugin's PAT, which is scoped to personal repos only.
- **Slack reading**: needs `SLACK_USER_TOKEN`/`SLACK_USER_ID` — a **user** token (xoxp-), not a
  bot token (earlier guidance in this README said bot token; that was wrong — Slack's search API
  only works with a user token, and a bot can't see your DMs with other people at all). Only
  needed if you want the scheduler gathering Slack data unattended; not needed if Slack activity
  only gets gathered while chatting with a live Claude Code session, which already has read
  access today via the OAuth connection completed this session.
- **Slack sending**: separate, optional, off by default (`config.communication.autoSendRoutine`).
  Needs its own `SLACK_BOT_TOKEN` scoped to only `chat:write` — deliberately a narrower,
  different credential from the reading one, so it can never read anything. Not required at all;
  the project's current stance is no automated Slack sending, period.

## Known simplifications (stated, not hidden)

- PR Monitoring can't see per-thread "resolved" state (`gh pr view` doesn't expose it without a
  separate GraphQL query) — every comment is treated as unresolved each run. Idempotent, not
  unsafe, just occasionally re-classifies something already handled.
- Weekly Summary can currently only group by ticket when an event's audit details include a
  `key` field (only task-selection does today) — most events don't yet carry a Jira/project tag.
  Stated in the generated summary itself, not glossed over.
- Communication and Work Memory (`src/agents/communication`, `src/agents/workMemory`) exist as
  real, tested modules but aren't called from anywhere in the live flow — not the Orchestrator,
  not the CLI, not the scheduler. They're capabilities-in-waiting, not part of what actually runs
  today; don't describe them as active in anything user-facing until they're actually wired up.
- Screenshot capture in Engineering Execution (`src/agents/engineeringExecution/screenshot.ts`)
  needs `npx playwright install chromium` run once (browser binary isn't installed by `npm
  install` alone). It's opt-OUT, not opt-in: any approved repo gets a best-effort attempt using
  an auto-detected recipe (its own package.json "dev"/"start" script, port 3000) unless
  `github.previewRecipes[repo]` is explicitly set to `false`, or a real recipe object overrides
  the command/port/env — e.g. a `testLogin` entry when the app needs signing in to reach a
  meaningful page. Everything else (test/lint/typecheck/build, the safety gate) runs identically
  with or without it, and capture failing never blocks a PR.
- When 2+ screenshot steps are captured, an animated GIF ("feature-in-action.gif", assembled from
  the same frames via `gifenc`/`pngjs`, both pure-JS with no native deps) is embedded above the
  individual stills in the PR body — a quick "see it in action" preview, not a screen recording.
- Screenshots/GIFs never ship as files in the code PR's own diff. They're published to a
  standalone `work-agent/screenshots/<key>` branch via git plumbing (`GitOps.publishAssetBranch`
  — `git hash-object`/`mktree`/`commit-tree`, pushed as its own ref; never touches the code
  branch's working tree, index, or commit history) and linked into the PR description via
  `github.com/OWNER/REPO/raw/REF/PATH` — deliberately **not**
  `raw.githubusercontent.com/OWNER/REPO/REF/PATH`. The latter is a separate, cookie-less origin
  that requires its own bearer token; a viewer's browser rendering a PR's `![]()` image never
  sends one, so it 404s for anyone on a private repo regardless of their GitHub permissions
  (confirmed against a real private repo). The `github.com/.../raw/...` alias is same-origin with
  the PR page itself, so it authenticates via the viewer's normal github.com session. The PR diff
  is code only; the images live only in the description.
- Booting the real dev server for screenshots can make the target app itself write to disk as a
  side effect (a runtime cache, a generated file — op-intelligence's own avatar-image route did
  exactly this) — none of that is part of the implementer's actual change. `finishExecution` snapshots
  untracked files right before capture and removes anything new right after, so only the
  implementer's real diff reaches the eventual commit. Work Agent's own bookkeeping under
  `.work-agent/` (execution-state.json, the screenshot steps file) is removed unconditionally
  before every commit, whether or not a screenshot was even attempted.
