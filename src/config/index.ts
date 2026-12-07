import { z } from 'zod';
import { readFileSync, existsSync } from 'node:fs';

const ConfigSchema = z.object({
  jira: z.object({
    // Reserved for future disambiguation (e.g. "which Jira projects count as
    // mine" if you're ever a watcher/stakeholder on someone else's project).
    // NOT used to filter what gets collected — the observation layer
    // deliberately pulls every open ticket assigned to you, in every
    // project, with no allowlist. That's the whole point: it has to work
    // the day you start on a project this config has never heard of.
    myProjects: z.array(z.string()).default([]),
    // Explicit per-ticket opt-out. Everything assigned to you shows up on
    // the dashboard by default — this is the one deliberate exception,
    // for a ticket you know about and don't want cluttering it (someone
    // else's placeholder assignment, something you're intentionally
    // ignoring). Add a key here and it's excluded before anything else
    // ever sees it — never inferred, always something you typed yourself.
    ignoredKeys: z.array(z.string()).default([]),
  }),
  github: z.object({
    // Repos where the Engineering Execution agent (Phase 2+) is allowed to
    // act autonomously at all. A resolved repo that isn't in this list is
    // treated the same as an unmapped one: stop, file to the approval
    // queue, ask. Empty on purpose — you opt a repo in explicitly, nothing
    // is ever inferred from "I saw a ticket that looked like it belonged
    // here."
    approvedRepos: z.array(z.string()).default([]),
    // Jira project key -> "owner/repo". How the execution layer finds the
    // right repo for a ticket. This is expected to grow over time as you
    // pick up new projects — it is NOT an assumption baked into the system
    // about what you work on, just the explicit mapping you've told it
    // about so far. An unmapped project key means "ambiguous, can't find
    // the repo" and stops for your input, it never guesses.
    repoMap: z.record(z.string(), z.string()).default({}),
    // "owner/repo" -> local filesystem path of an existing clone. Which
    // directory holds which repo is a per-machine fact, not something to
    // infer/search for — you tell it once here.
    repoLocalPaths: z.record(z.string(), z.string()).default({}),
    // Default branch per "owner/repo", if not "main".
    repoDefaultBranches: z.record(z.string(), z.string()).default({}),
    // repoMap keys whose tickets are that repo's own GitHub issues, not Jira
    // issues (e.g. an open-source project with no Jira at all). A key like
    // "SHADCN-1234" then means issue #1234 of repoMap.SHADCN: exec-start reads
    // it with `gh`, and nothing is ever written to Jira for it (no status
    // moves, comments or worklog approval). See integrations/github/issueDetail.ts.
    githubIssueProjects: z.array(z.string()).optional(),
    // "owner/repo" -> the fork you contribute from, for a repo you can't push
    // to. Work branches (and screenshot asset branches) are pushed to the
    // fork's remote in the local clone, the worktree is based on the base
    // remote's default branch (the fork's own copy is usually stale), and the
    // PR is opened against "owner/repo" from "<fork owner>:<branch>".
    forks: z
      .record(
        z.string(),
        z.object({
          owner: z.string(), // GitHub login/org that owns the fork, e.g. "jane-doe"
          remote: z.string().default('origin'), // local remote that points at the fork (pushed to)
          baseRemote: z.string().default('upstream'), // local remote that points at "owner/repo" (based on)
        }),
      )
      .optional(),
    // "owner/repo" -> how that repo installs dependencies, checks itself and
    // what an implementer must know about its conventions. All optional: a
    // repo without an entry keeps the defaults (a symlinked node_modules, the
    // npm test/lint/typecheck/build checks in checks.ts, no extra notes).
    repoSetup: z
      .record(
        z.string(),
        z.object({
          // Run inside each new worktree instead of symlinking the clone's
          // node_modules: needed for pnpm/yarn workspaces, whose per-package
          // node_modules are relative symlinks that break from another path.
          installCommand: z.array(z.string()).min(1).optional(),
          // Replaces the default checks exec-finish re-runs, in order.
          checkCommands: z
            .array(z.object({ name: z.string(), command: z.array(z.string()).min(1) }))
            .min(1)
            .optional(),
          // Appended to the implementation prompt, e.g. commit conventions or
          // files every change of a given kind must also touch.
          implementationNotes: z.string().optional(),
          // Whether the PR description gets screenshots/GIF (and an assets
          // branch to host them). Default: on for your own repos, OFF for a
          // repo contributed to from a fork (github.forks), where the
          // project's own contributing guide decides what a PR contains. Set
          // true only if that guide asks for screenshots.
          prScreenshots: z.boolean().optional(),
        }),
      )
      .optional(),
    // "owner/repo" -> the command that brings that repo's local backend up
    // to date (e.g. a frontend whose headless CMS runs in Docker: pull the
    // backend's latest dev branch, restart its containers, apply config).
    // exec-start runs it before every new task for that repo, so work never
    // starts against a stale or stopped backend. The command is yours to
    // choose — nothing is inferred about what or where the backend is.
    // Repos without an entry are unaffected. See backendSync.ts.
    backendSync: z
      .record(
        z.string(),
        z.object({
          command: z.array(z.string()).min(1), // e.g. ["/path/to/update-backend.sh"]
          cwd: z.string().optional(),
          timeoutMs: z.number().int().positive().default(600_000),
          // "warn" (default): report a failure and continue the task against
          // whatever backend is there. "stop": don't start the task.
          onFailure: z.enum(['warn', 'stop']).default('warn'),
          description: z.string().optional(), // shown in progress output, e.g. "Drupal backend (DDEV)"
          // The backend's own checkout, when it's a separate directory from
          // the frontend repo above (a headless setup usually is — e.g.
          // UNLSD's Drupal backend lives in its own directory, nothing to
          // do with repoLocalPaths' frontend checkout). Only used by the
          // dashboard's "Project structure" card to find the backend's own
          // running Docker containers (via its .ddev/config.yaml project
          // name, when it's a DDEV project) — optional, and nothing else
          // in Work Agent reads it.
          localPath: z.string().optional(),
        }),
      )
      .optional(),
    // "owner/repo" -> how to boot that app locally, for the optional
    // screenshot step in Engineering Execution. Screenshot capture is
    // opt-OUT, not opt-in: any approved/mapped repo gets a best-effort
    // auto-detected recipe (its own package.json "dev" script, default
    // port) unless it has an explicit entry here. An entry of `false`
    // disables it for that one repo; a real object overrides the
    // auto-detected command/port/env — e.g. when the app needs a specific
    // port, or a documented test-login step to reach an authenticated page.
    previewRecipes: z
      .record(
        z.string(),
        z.union([
          z.literal(false),
          z.object({
            startCommand: z.array(z.string()).min(1), // e.g. ["npm", "run", "dev"]
            port: z.number().int().positive(),
            readyPath: z.string().default('/'), // polled until it responds, to know the server is up
            readyTimeoutMs: z.number().int().positive().default(60_000),
            env: z.record(z.string(), z.string()).default({}), // extra env for the dev server only — never secrets checked into the repo
            // Only needed when the app requires sign-in to reach a
            // meaningful screenshot. Given to the implementer as an exact
            // recipe (see prompt.ts) rather than left for it to guess at
            // selectors on an app it can't actually see yet.
            testLogin: z
              .object({
                emailSelector: z.string(),
                email: z.string(),
                submitSelector: z.string(),
              })
              .optional(),
          }),
        ]),
      )
      .default({}),
  }),
  slack: z.object({
    relevantChannels: z.array(z.string()).default([]), // empty = not yet configured, treat all as candidate signal
  }),
  engineeringExecution: z.object({
    // true (default, safe) = every PR opens as a draft — a human decides
    // when it's ready. false = opens as a normal, real, reviewable PR
    // immediately, per your repo's own rules — this system still never
    // merges anything itself either way, that guardrail doesn't move.
    // Default stays true because this config is shared with anyone who
    // clones this repo; flip it locally once you're ready to skip the
    // draft step yourself.
    openPrAsDraft: z.boolean().default(true),
  }),
  communication: z.object({
    // Off by default, always. A "consequential" draft (commitment, deadline,
    // decision, client, conflict, sensitive info) is NEVER auto-sent
    // regardless of this flag — see communication/runbook.ts. This only
    // controls whether a *routine* draft can skip the approval queue.
    autoSendRoutine: z.boolean().default(false),
  }),
  dashboard: z.object({
    // Which terminal-launch command the dashboard's "Start" button uses
    // (src/dashboard/launchSession.ts) — opens a real terminal on your own
    // machine running a real, interactive `claude` session, exactly what
    // you'd type by hand. Per-machine fact, not something to detect/guess.
    terminalOs: z.enum(['ubuntu', 'mac', 'windows']).default('ubuntu'),
  }),
  workLog: z
    .object({
      // Most a day may hold per Jira project, in minutes, e.g. { "UNLSD": 245 } for "at most
      // 4h05 a day on UNLSD". `log-day` refuses a day that goes over (src/agents/workLog/dayPlan.ts).
      projectDayCaps: z.record(z.string(), z.number().int().positive()).default({}),
    })
    .optional(),
});

export type WorkAgentConfig = z.infer<typeof ConfigSchema>;

// Deliberately empty — see field comments above. Populate
// work-agent.config.json as you take on projects; nothing here should ever
// need a specific project/repo name hardcoded into the app itself.
const DEFAULT_CONFIG: WorkAgentConfig = {
  jira: { myProjects: [], ignoredKeys: [] },
  github: { approvedRepos: [], repoMap: {}, repoLocalPaths: {}, repoDefaultBranches: {}, previewRecipes: {} },
  slack: { relevantChannels: [] },
  engineeringExecution: { openPrAsDraft: true },
  communication: { autoSendRoutine: false },
  dashboard: { terminalOs: 'ubuntu' },
};

export function loadConfig(path = 'work-agent.config.json'): WorkAgentConfig {
  if (!existsSync(path)) return DEFAULT_CONFIG;
  const raw = JSON.parse(readFileSync(path, 'utf-8'));
  return ConfigSchema.parse({ ...DEFAULT_CONFIG, ...raw });
}
