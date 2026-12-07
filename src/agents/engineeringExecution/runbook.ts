import { runBackendSync, type BackendSyncRunner } from './backendSync.js';
import { cleanupAssetBranches, type AssetBranchGitHub } from './assetBranchCleanup.js';
import { eq } from 'drizzle-orm';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { AnyDb } from '../../db/index.js';
import { executionTasks } from '../../db/schema.js';
import type { WorkAgentConfig } from '../../config/index.js';
import { AuditLog } from '../../pipeline/audit.js';
import { ApprovalsStore } from '../../shared/approvals.js';
import { evaluateGate, type GateConfig } from './gate.js';
import { runChecks, DEFAULT_COMMANDS } from './checks.js';
import { readCodeReviewRecord, discardCodeReviewRecord, describeCodeReview } from './codeReview.js';
import { writeExecutionState } from './executionState.js';
import type { ClaudeCodeRunner, RunOutcome } from './claudeRunner.js';
import type { GitOps, AssetFile } from './gitOps.js';
import type { ExecutionResult, RepoInfo, TaskContext } from './models.js';
import { repoFullName, baseRemote, baseRef, pushRemote, pushRepoFullName, isGitHubIssueTask } from './models.js';
import type { PullRequestCreator } from './prOps.js';
import { buildImplementationPrompt } from './prompt.js';
import type { AutonomyPolicy } from './policy.js';
import { resolveRepo, prScreenshotsEnabled } from './repoResolver.js';
import { selectTask } from './selector.js';
import { WorktreeManager, materializeRealNodeModules } from './worktree.js';
import { formatMinutes } from '../workLog/timeEntry.js';
import type { JiraIssueUpdater } from '../../integrations/jira/issueUpdater.js';
import type { FigmaClient } from '../../integrations/figma/client.js';
import { collectFigmaReferences } from './figmaReference.js';
import {
  PlaywrightScreenshotCapture,
  readScreenshotSteps,
  cleanupScreenshotSteps,
  resolvePreviewRecipe,
  SCREENSHOT_STEPS_PATH,
  type ScreenshotCapture,
  type CapturedScreenshot,
} from './screenshot.js';

// Every real Jira project names its own workflow statuses differently, so
// these are candidates tried in order via JiraIssueUpdater.transitionToStatus
// — whichever one the issue's live workflow actually offers right now wins;
// none of them is ever forced onto a workflow that doesn't have it.
export const IN_PROGRESS_STATUS_CANDIDATES = ['In Progress', 'In Development', 'Development', 'Doing'];
export const IN_REVIEW_STATUS_CANDIDATES = [
  'In Review',
  'PR Review', // op-intelligence's own real workflow uses this name — confirmed live, not a guess
  'Code Review',
  'Ready For Review',
  'Review',
  'Peer Review',
];

// Shared by startExecution and finishExecution — when the ticket being
// worked is a story, every sub-task bundled into its branch gets the same
// best-effort Jira status transition the story itself gets, so the board
// doesn't show the story "In Progress"/"In Review" while every sub-task
// underneath it still silently sits in "To Do." One sub-task's Jira
// hiccup is logged and skipped, same as the story's own — it never stops
// the rest.
async function transitionSubtasks(
  updater: JiraIssueUpdater,
  subtasks: TaskContext[],
  candidates: string[],
  audit: AuditLog,
  report: (message: string) => void,
  stage: 'start' | 'finish',
): Promise<void> {
  for (const sub of subtasks) {
    try {
      const movedTo = await updater.transitionToStatus(sub.key, candidates);
      await audit.log('execution_status_transitioned', { key: sub.key, to: movedTo, partOfStory: true });
      if (movedTo) report(`Moved ${sub.key} to "${movedTo}" in Jira.`);
    } catch (err) {
      await audit.log('execution_status_transition_failed', { key: sub.key, stage, error: String(err) });
    }
  }
}

async function upsertTask(db: AnyDb, id: string, fields: Partial<typeof executionTasks.$inferInsert>): Promise<void> {
  const existing = await db.select().from(executionTasks).where(eq(executionTasks.id, id));
  const now = new Date();
  if (existing.length === 0) {
    await db.insert(executionTasks).values({
      id,
      repo: '',
      status: 'selected',
      createdAt: now,
      updatedAt: now,
      ...fields,
    } as typeof executionTasks.$inferInsert);
  } else {
    await db.update(executionTasks).set({ ...fields, updatedAt: now }).where(eq(executionTasks.id, id));
  }
}

// ---------------------------------------------------------------------------
// Part 1: everything up to "here's the prompt, go implement it." Entirely
// deterministic — no live agent needed for any of this.
// ---------------------------------------------------------------------------

export interface StartExecutionDeps {
  db: AnyDb;
  config: WorkAgentConfig;
  candidates: TaskContext[];
  policy: AutonomyPolicy;
  hasExistingPr?: (key: string) => boolean;
  worktreeManagerFactory?: (localPath: string) => WorktreeManager;
  // A factory, not an instance — mirrors getWorklogWriter in cli.ts: a live
  // updater throws in its constructor without real Jira creds, so it's
  // only ever constructed when there's an issue to actually update.
  getIssueUpdater?: () => JiraIssueUpdater;
  // Same reasoning as getIssueUpdater above — a live client throws without
  // FIGMA_ACCESS_TOKEN set, so it's only ever constructed when a ticket
  // actually has a Figma link to resolve. Defaults to a real
  // LiveFigmaClient (see figmaReference.ts); tests inject a MockFigmaClient.
  figmaClientFactory?: () => FigmaClient;
  // Real-time progress for the CLI (see cli.ts) — a silent multi-minute
  // run with no output feels indistinguishable from a hang. No-op by
  // default so tests stay quiet; the audit log remains the durable record
  // either way, this is purely "something is happening" feedback.
  onProgress?: (message: string) => void;
  // Test seam for github.backendSync — production runs the real command.
  backendSyncRunner?: BackendSyncRunner;
  // When given (the CLI passes the real gh-backed one), exec-start also
  // removes this repo's screenshot asset branches whose PRs are all merged
  // or closed — housekeeping, so it never blocks or fails the task.
  assetBranchGitHub?: AssetBranchGitHub;
}

export type StartExecutionStatus = 'started' | 'stopped_ambiguous' | 'stopped_backend_sync' | 'no_eligible_task';

export interface StartExecutionResult {
  status: StartExecutionStatus;
  task?: TaskContext;
  repo?: RepoInfo;
  worktreePath?: string;
  prompt?: string;
  startedAt?: Date;
  reasons: string[];
  /** Set when the repo has a github.backendSync entry and it ran. */
  backendSync?: { ok: boolean; outputTail: string };
}

export async function startExecution(deps: StartExecutionDeps): Promise<StartExecutionResult> {
  const { db, config, candidates, policy } = deps;
  const hasExistingPr = deps.hasExistingPr ?? (() => false);
  const report = deps.onProgress ?? (() => {});
  const audit = new AuditLog(db);
  const approvals = new ApprovalsStore(db);

  report('Evaluating ticket eligibility against the autonomy policy...');
  await audit.log('execution_run_started', { candidate_count: candidates.length });

  const selection = selectTask(candidates, policy, hasExistingPr);
  await audit.log('execution_candidates_evaluated', {
    evaluations: selection.evaluations.map((e) => ({ key: e.task.key, eligible: e.eligible, reasons: e.reasons })),
  });

  if (!selection.picked) {
    await audit.log('execution_no_eligible_task', {});
    // The specific per-candidate reasons (e.g. "status In Progress is not
    // eligible...") already exist on each evaluation — surfacing only a
    // generic "no candidate satisfied the policy" here was the actual bug:
    // exec-start would refuse a ticket with no way to tell why. Only
    // prefixed with the ticket key when there's more than one candidate to
    // tell apart — exec-start's single-ticket case reads cleanly without it.
    const reasons =
      selection.evaluations.length > 1
        ? selection.evaluations.flatMap((e) => e.reasons.map((r) => `${e.task.key}: ${r}`))
        : selection.evaluations.flatMap((e) => e.reasons);
    return { status: 'no_eligible_task', reasons: reasons.length > 0 ? reasons : ['no candidate satisfied the autonomy policy'] };
  }

  const task = selection.picked;
  const startedAt = new Date();
  await audit.log('execution_task_selected', { key: task.key, summary: task.summary });
  await upsertTask(db, task.key, { jiraKey: task.key, status: 'selected' });

  const repo = resolveRepo(config, task.project);
  if (!repo) {
    const reason = `no approved/mapped repository found for project ${task.project}`;
    await approvals.file({
      id: `exec-ambiguous:${task.key}`,
      source: 'engineering_execution',
      action: 'manual_review_no_repo_mapping',
      target: task.key,
      targetUrl: task.url,
      context: { task },
      reasoning: reason,
      riskLevel: 'low',
      consequenceIfApproved: 'Nothing automated happens until you add a repoMap entry in work-agent.config.json.',
      recommendedAction: `Add ${task.project} to github.repoMap in work-agent.config.json, or handle ${task.key} manually.`,
    });
    await audit.log('execution_stopped_ambiguous', { key: task.key, reason });
    await upsertTask(db, task.key, { status: 'failed' });
    return { status: 'stopped_ambiguous', task, reasons: [reason] };
  }

  // Bring this repo's local backend up to date before any work starts (only
  // when configured — see backendSync.ts). Runs before the worktree and the
  // Jira transition, so a "stop" failure leaves nothing half-started.
  const backendRecipe = config.github.backendSync?.[repoFullName(repo)];
  let backendSync: StartExecutionResult['backendSync'];
  if (backendRecipe) {
    const label = backendRecipe.description ?? 'backend';
    report(`Updating the local ${label} to its latest code before starting (${backendRecipe.command.join(' ')})...`);
    const sync = await runBackendSync(backendRecipe, deps.backendSyncRunner);
    backendSync = { ok: sync.ok, outputTail: sync.outputTail };
    await audit.log(sync.ok ? 'execution_backend_synced' : 'execution_backend_sync_failed', {
      key: task.key,
      command: backendRecipe.command,
      duration_ms: sync.durationMs,
      output_tail: sync.outputTail,
    });
    if (sync.ok) {
      report(`Local ${label} is up to date (${Math.round(sync.durationMs / 1000)}s).`);
    } else if (backendRecipe.onFailure === 'stop') {
      const reason = `updating the local ${label} failed, so ${task.key} was not started:\n${sync.outputTail}`;
      await audit.log('execution_stopped_backend_sync', { key: task.key });
      await upsertTask(db, task.key, { status: 'failed' });
      return { status: 'stopped_backend_sync', task, repo, reasons: [reason], backendSync };
    } else {
      report(`WARNING: updating the local ${label} failed; continuing against whatever is running now:\n${sync.outputTail}`);
    }
  }

  // A fork's asset branches live in the fork while the PRs that link them
  // live upstream, which this cleanup doesn't pair up, so it's skipped there.
  if (deps.assetBranchGitHub && !repo.fork) {
    try {
      const decisions = await cleanupAssetBranches([repoFullName(repo)], deps.assetBranchGitHub);
      const deleted = decisions.filter((d) => d.action === 'deleted');
      if (decisions.length > 0) await audit.log('execution_asset_branches_cleaned', { repo: repoFullName(repo), decisions });
      if (deleted.length > 0) {
        report(`Removed ${deleted.length} screenshot branch(es) of merged/closed PRs: ${deleted.map((d) => d.branch).join(', ')}.`);
      }
    } catch (err) {
      await audit.log('execution_asset_branch_cleanup_failed', { repo: repoFullName(repo), error: String(err) });
    }
  }

  const setup = config.github.repoSetup?.[repoFullName(repo)];
  report(
    `Selected ${task.key}. Creating an isolated git worktree off ${baseRef(repo)}` +
      `${setup?.installCommand ? ` and installing dependencies (${setup.installCommand.join(' ')})` : ''}...`,
  );
  const wtManager = deps.worktreeManagerFactory ? deps.worktreeManagerFactory(repo.localPath) : new WorktreeManager(repo.localPath);
  let worktreePath: string;
  try {
    worktreePath = await wtManager.create(task.key.toLowerCase(), repo.defaultBranch, {
      baseRemote: baseRemote(repo),
      installCommand: setup?.installCommand,
    });
  } catch (err) {
    // e.g. a failed dependency install: the task never really started.
    await audit.log('execution_worktree_failed', { key: task.key, error: String(err) });
    await upsertTask(db, task.key, { status: 'failed' });
    throw err;
  }
  await audit.log('execution_worktree_created', { path: worktreePath, base_branch: baseRef(repo) });
  await upsertTask(db, task.key, { repo: repoFullName(repo), worktreePath, status: 'implementing' });
  report(`Worktree ready at ${worktreePath}.`);

  // Best-effort, same as the screenshot step: real work is genuinely
  // starting now, so the ticket should say so — but a Jira hiccup here
  // must never stop the worktree that's already been created. A GitHub-issue
  // ticket has no Jira issue to move, so nothing is written for it.
  if (deps.getIssueUpdater && !isGitHubIssueTask(task)) {
    const updater = deps.getIssueUpdater();
    try {
      const movedTo = await updater.transitionToStatus(task.key, IN_PROGRESS_STATUS_CANDIDATES);
      await audit.log('execution_status_transitioned', { key: task.key, to: movedTo });
      if (movedTo) report(`Moved ${task.key} to "${movedTo}" in Jira.`);
    } catch (err) {
      await audit.log('execution_status_transition_failed', { key: task.key, stage: 'start', error: String(err) });
    }
    if (task.subtasks && task.subtasks.length > 0) {
      await transitionSubtasks(updater, task.subtasks, IN_PROGRESS_STATUS_CANDIDATES, audit, report, 'start');
    }
  }

  // Entirely content-driven — most tickets have no Figma link at all, in
  // which case this returns [] immediately and the prompt reads exactly
  // as it always has. See figmaReference.ts for the best-effort/never-
  // blocks-exec-start reasoning (same as the screenshot step).
  const figmaReferences = await collectFigmaReferences(task, worktreePath, audit, deps.figmaClientFactory);
  if (figmaReferences.length > 0) report(`Found ${figmaReferences.length} linked Figma design reference(s).`);

  // No screenshot recipe in the prompt when the PR mustn't carry screenshots.
  const previewRecipe = prScreenshotsEnabled(config, repo)
    ? await resolvePreviewRecipe(config.github.previewRecipes[repoFullName(repo)], repo.localPath)
    : null;
  const prompt = buildImplementationPrompt(task, worktreePath, previewRecipe, figmaReferences, setup?.implementationNotes);

  return { status: 'started', task, repo, worktreePath, prompt, startedAt, reasons: [], backendSync };
}

// ---------------------------------------------------------------------------
// Part 2: everything after the implementer reports back. Also entirely
// deterministic — verify, gate, optional screenshot, branch/commit/push,
// draft PR, real-elapsed-time approval. No live agent needed for any of
// this either; only the implementation step in between the two parts does.
// ---------------------------------------------------------------------------

export interface FinishExecutionDeps {
  db: AnyDb;
  config: WorkAgentConfig;
  task: TaskContext;
  repo: RepoInfo;
  worktreePath: string;
  startedAt: Date;
  outcome: RunOutcome;
  gitOps: GitOps;
  prCreator: PullRequestCreator;
  gateConfig?: GateConfig;
  checkCommands?: Array<[string, string[]]>;
  // Test seam — production always uses runChecks' own default (2 retries).
  // A real failure still reports failed after using all of them; this only
  // lets a test that deliberately fails a check skip the retry delay.
  checkRetries?: number;
  screenshotCapture?: ScreenshotCapture;
  getIssueUpdater?: () => JiraIssueUpdater;
  onProgress?: (message: string) => void;
  // PR (and commit) title. Defaults to "<KEY>: <summary>" for a Jira ticket
  // and to the issue's own title for a GitHub issue, whose repo usually has
  // its own title convention (exec-finish --title).
  title?: string;
}

export async function finishExecution(deps: FinishExecutionDeps): Promise<ExecutionResult> {
  const { db, config, task, repo, worktreePath, startedAt, outcome, gitOps, prCreator } = deps;
  const report = deps.onProgress ?? (() => {});
  const audit = new AuditLog(db);
  const approvals = new ApprovalsStore(db);

  await audit.log('execution_implementation_finished', { success: outcome.success, summary: outcome.summary });

  if (!outcome.success) {
    await approvals.file({
      id: `exec-ambiguous:${task.key}`,
      source: 'engineering_execution',
      action: 'manual_review_implementation_stopped',
      target: task.key,
      targetUrl: task.url,
      context: { task, summary: outcome.summary },
      reasoning: outcome.summary,
      riskLevel: 'medium',
      consequenceIfApproved: 'Nothing automated happens — this just surfaces that the implementer stopped itself.',
      recommendedAction: `Read the implementer's explanation and decide how to proceed with ${task.key} manually.`,
    });
    await audit.log('execution_stopped_ambiguous', { key: task.key, reason: outcome.summary });
    await upsertTask(db, task.key, { status: 'failed' });
    return { status: 'stopped_ambiguous', task, checks: [], reasons: [outcome.summary], worktreePath };
  }

  // The implementer must have run /code-review on its own change first. Without
  // a record, stop before anything is checked, committed or filed: nothing has
  // happened yet, so exec-finish can simply be run again once it's done.
  const review = await readCodeReviewRecord(worktreePath);
  if (!review.ok) {
    await audit.log('execution_missing_code_review', { key: task.key, reason: review.reason });
    report(review.reason);
    await upsertTask(db, task.key, { status: 'gated_stop' });
    return { status: 'stopped_needs_code_review', task, checks: [], reasons: [review.reason], worktreePath };
  }
  await audit.log('execution_code_review', { key: task.key, findings: review.record.findings });
  // A review is now on record: an earlier "missing review" stop is settled.
  const missingReview = await approvals.get(`exec-missing-review:${task.key}`);
  if (missingReview?.status === 'pending') await approvals.resolve(missingReview.id, 'approved');
  report(describeCodeReview(review.record));

  report('Implementation reported done. Independently re-running tests/lint/typecheck/build (can take a few minutes)...');
  const configuredChecks = config.github.repoSetup?.[repoFullName(repo)]?.checkCommands?.map(
    (c) => [c.name, c.command] as [string, string[]],
  );
  const checks = await runChecks(worktreePath, deps.checkCommands ?? configuredChecks ?? DEFAULT_COMMANDS, undefined, deps.checkRetries);
  await audit.log('execution_checks_run', { results: checks.map((c) => ({ name: c.name, passed: c.passed })) });
  await upsertTask(db, task.key, { status: 'checking', validationStatus: checks });
  report(`Checks: ${checks.map((c) => `${c.name}=${c.passed ? 'pass' : 'FAIL'}`).join(', ')}`);

  // Against the commit the worktree started from, not the remote ref itself:
  // a later fetch (another exec-start on the same clone) moves the ref, and
  // every upstream commit since would otherwise count as part of this change.
  const diffStat = await gitOps.diffStat(worktreePath, await gitOps.mergeBase(worktreePath, baseRef(repo)));
  const gateDecision = evaluateGate(checks, diffStat, deps.gateConfig);
  await audit.log('execution_gate_decision', { proceed: gateDecision.proceed, reasons: gateDecision.reasons });

  if (!gateDecision.proceed) {
    await approvals.file({
      id: `exec-failed-checks:${task.key}`,
      source: 'engineering_execution',
      action: 'manual_review_failed_gate',
      target: task.key,
      targetUrl: task.url,
      context: { task, checks, diffStat },
      reasoning: gateDecision.reasons.join('; '),
      riskLevel: 'medium',
      consequenceIfApproved: 'Nothing automated happens — the change stays uncommitted in the worktree for manual review.',
      recommendedAction: `Inspect the worktree at ${worktreePath} and either fix it manually or discard it.`,
    });
    await audit.log('execution_stopped_failed_checks', { key: task.key, reasons: gateDecision.reasons });
    await upsertTask(db, task.key, { status: 'gated_stop' });
    // The code will change before the next attempt, so that attempt needs its own review.
    await discardCodeReviewRecord(worktreePath);
    return { status: 'stopped_failed_checks', task, checks, reasons: gateDecision.reasons, diffStat, worktreePath };
  }

  // Optional, best-effort, and skipped only if this repo explicitly opted
  // out — a failure here must never block the PR, since a screenshot is a
  // nice-to-have, never something the checks/gate above should be judged
  // against.
  let screenshots: CapturedScreenshot[] = [];
  let gifPath: string | undefined;
  let assetUrls: Record<string, string> = {}; // filename -> hosted raw URL
  // Surfaced in the CLI output (see cli.ts) — a screenshot failure must
  // never block the PR, but it must not be silently invisible either.
  let screenshotError: string | undefined;
  report('Gate passed. Checking for a screenshot/GIF to capture...');
  const previewRecipe = prScreenshotsEnabled(config, repo)
    ? await resolvePreviewRecipe(config.github.previewRecipes[repoFullName(repo)], repo.localPath)
    : null;
  if (previewRecipe) {
    const steps = await readScreenshotSteps(worktreePath);
    if (steps) {
      report('Booting the preview server and capturing screenshots (can take a minute or two)...');
      // Booting a real dev server and navigating real pages can make the
      // target app itself write to disk as a normal side effect (an image
      // cache, a generated file — op-intelligence's own /api/avatars route
      // did exactly this, writing into an `avatars/` dir at the repo root).
      // None of that is part of the implementer's actual change, so
      // anything untracked that appears between here and the commit below
      // that wasn't already untracked gets removed, not silently committed.
      const untrackedBefore = new Set(await gitOps.listUntrackedFiles(worktreePath));
      try {
        const capture = deps.screenshotCapture ?? new PlaywrightScreenshotCapture();
        if (capture instanceof PlaywrightScreenshotCapture) {
          // Only for the real Playwright capture — cli.ts passes one of
          // these explicitly (it's not just the `??` fallback), so this
          // has to check what capture actually IS, not whether the caller
          // bothered to pass one. See materializeRealNodeModules' own doc
          // for why a dev server needs this even though every check above
          // just ran fine without it.
          await materializeRealNodeModules(worktreePath);
        }
        const result = await capture.capture(worktreePath, previewRecipe, steps);
        screenshots = result.screenshots;
        gifPath = result.gifPath;
        await audit.log('execution_screenshots_captured', { key: task.key, count: screenshots.length, gif: !!gifPath });
        report(`Captured ${screenshots.length} screenshot(s)${gifPath ? ' + GIF' : ''}. Publishing to the assets branch...`);

        // Publish to a standalone assets branch — via git plumbing, so this
        // never touches the code branch's own commit history — then delete
        // the local files so the code commit below can never pick them up.
        // The screenshot belongs in the PR *description*, not the PR *diff*.
        const files: AssetFile[] = [
          ...screenshots.map((s) => ({ path: path.join(worktreePath, s.relativePath), name: path.basename(s.relativePath) })),
          ...(gifPath ? [{ path: path.join(worktreePath, gifPath), name: path.basename(gifPath) }] : []),
        ];
        if (files.length > 0) {
          const assetsBranch = `work-agent/screenshots/${task.key.toLowerCase()}`;
          try {
            await gitOps.publishAssetBranch(worktreePath, assetsBranch, files, pushRemote(repo));
            // github.com/OWNER/REPO/raw/REF/PATH, not
            // raw.githubusercontent.com/OWNER/REPO/REF/PATH — the latter is
            // a separate, cookie-less origin that 404s on anything but a
            // public repo (it needs its own bearer token; a viewer's
            // browser rendering a PR's ![]() image never sends one). The
            // github.com/.../raw/... alias is same-origin with the PR page
            // itself, so it works under the viewer's normal session
            // regardless of repo visibility.
            const rawBase = `https://github.com/${pushRepoFullName(repo)}/raw/${assetsBranch}`;
            assetUrls = Object.fromEntries(files.map((f) => [f.name, `${rawBase}/${f.name}`]));
            await audit.log('execution_screenshot_assets_published', { key: task.key, branch: assetsBranch, count: files.length });
          } catch (err) {
            // Publishing failed — screenshots simply won't appear in the PR
            // body. They must still never end up committed to the code
            // branch, so the cleanup below runs regardless.
            screenshotError = `captured but failed to publish to the assets branch: ${String(err)}`;
            await audit.log('execution_screenshot_assets_failed', { key: task.key, error: String(err) });
          }
        }
      } catch (err) {
        screenshotError = String(err);
        report(`Screenshot capture failed (continuing without one): ${String(err).split('\n')[0]}`);
        await audit.log('execution_screenshots_failed', { key: task.key, error: String(err) });
      }

      const untrackedAfter = await gitOps.listUntrackedFiles(worktreePath);
      const newSideEffects = untrackedAfter.filter((p) => !untrackedBefore.has(p) && p !== SCREENSHOT_STEPS_PATH && !p.startsWith('.work-agent/'));
      if (newSideEffects.length > 0) {
        await Promise.all(newSideEffects.map((p) => rm(path.join(worktreePath, p), { recursive: true, force: true })));
        await audit.log('execution_dev_server_side_effects_removed', { key: task.key, paths: newSideEffects });
      }
    }
    await cleanupScreenshotSteps(worktreePath);
  }
  // Entirely Work Agent's own bookkeeping (execution-state.json, and
  // anything the screenshot step above left behind) — never anything the
  // implementer is meant to intentionally create, so it's safe to remove
  // wholesale, unconditionally, right before the code commit below. Kept
  // outside the `if (previewRecipe)` block above: a repo that opts out of
  // screenshots entirely still needs this cleanup just as much.
  await rm(path.join(worktreePath, '.work-agent'), { recursive: true, force: true });

  report('Branching, committing, and pushing...');
  const branchName = `work-agent/${task.key.toLowerCase()}`;
  await gitOps.createBranch(worktreePath, branchName);
  const fromGitHubIssue = isGitHubIssueTask(task);
  const title = deps.title?.trim() || (fromGitHubIssue ? task.summary : `${task.key}: ${task.summary}`);
  const commitMessage = `${title}\n\n${outcome.summary}`;
  const committed = await gitOps.commitAll(worktreePath, commitMessage);
  if (!committed) {
    const reason = 'implementation reported success but produced no file changes';
    await approvals.file({
      id: `exec-empty-diff:${task.key}`,
      source: 'engineering_execution',
      action: 'manual_review_empty_diff',
      target: task.key,
      targetUrl: task.url,
      context: { task },
      reasoning: reason,
      riskLevel: 'medium',
      consequenceIfApproved: 'Nothing automated happens.',
      recommendedAction: `Investigate why ${task.key}'s implementation produced no diff.`,
    });
    await audit.log('execution_stopped_ambiguous', { key: task.key, reason });
    await upsertTask(db, task.key, { status: 'failed' });
    return { status: 'stopped_ambiguous', task, checks, reasons: [reason], worktreePath };
  }

  await gitOps.push(worktreePath, branchName, pushRemote(repo));
  await audit.log('execution_pushed', { branch: branchName });
  await upsertTask(db, task.key, { branch: branchName, status: 'monitoring' });

  const checksLine = checks.map((c) => `${c.name}=${c.passed ? 'pass' : 'FAIL'}`).join(', ');
  const gifUrl = gifPath ? assetUrls[path.basename(gifPath)] : undefined;
  const gifBlock = gifUrl ? `\n\n**Feature in action:**\n\n![feature in action](${gifUrl})\n` : '';
  const screenshotsWithUrls = screenshots.filter((s) => assetUrls[path.basename(s.relativePath)]);
  const screenshotsBlock =
    screenshotsWithUrls.length > 0
      ? `\n\n**Screenshots:**\n\n${screenshotsWithUrls.map((s) => `${s.label}\n\n![${s.label}](${assetUrls[path.basename(s.relativePath)]})`).join('\n\n')}\n`
      : '';
  const asDraft = config.engineeringExecution.openPrAsDraft;
  // A story's sub-tasks are named explicitly here — a reviewer looking at
  // one PR covering several sub-tasks needs to see exactly which ones it
  // claims to close, the same way "Fixes" names the story itself.
  const subtasksLine =
    task.subtasks && task.subtasks.length > 0
      ? `\n**Covers sub-tasks:** ${task.subtasks.map((s) => `[${s.key}](${s.url})`).join(', ')}\n`
      : '';
  // A GitHub issue's PR goes to that repo's own maintainers: it closes the
  // issue the way their repo expects and reads like any contributor's PR.
  const prBody = fromGitHubIssue
    ? `Closes #${task.issueNumber}\n\n${outcome.summary}\n` + gifBlock + screenshotsBlock
    : `Fixes [${task.key}](${task.url}).\n\n` +
      `**Summary of changes:** ${outcome.summary}\n\n` +
      `**Checks:** ${checksLine}\n` +
      subtasksLine +
      gifBlock +
      screenshotsBlock;
  const prUrl = await prCreator.createPr(repo, branchName, title, prBody, asDraft);
  await audit.log('execution_pr_opened', { url: prUrl });
  await upsertTask(db, task.key, { prUrl });
  report(`PR opened: ${prUrl}`);

  // Best-effort, same as the screenshot step and the start-of-work status
  // move above — the PR is already open regardless of whether either of
  // these succeeds, so a Jira hiccup here must never undo or block it.
  if (deps.getIssueUpdater && !fromGitHubIssue) {
    const updater = deps.getIssueUpdater();
    try {
      await updater.addComment(task.key, outcome.summary, [
        { label: `PR: ${task.key}: ${task.summary}`, url: prUrl },
      ]);
      await audit.log('execution_jira_comment_posted', { key: task.key });
      report(`Posted a comment on ${task.key} with the PR link.`);
    } catch (err) {
      await audit.log('execution_jira_comment_failed', { key: task.key, error: String(err) });
    }
    try {
      const movedTo = await updater.transitionToStatus(task.key, IN_REVIEW_STATUS_CANDIDATES);
      await audit.log('execution_status_transitioned', { key: task.key, to: movedTo });
      if (movedTo) report(`Moved ${task.key} to "${movedTo}" in Jira.`);
    } catch (err) {
      await audit.log('execution_status_transition_failed', { key: task.key, stage: 'finish', error: String(err) });
    }

    // One PR covers the whole story, so every sub-task bundled into it
    // gets its own comment with the same PR link and the same "in
    // review"-equivalent move — otherwise a reviewer opening a sub-task
    // directly would see no sign the work behind it is already done and
    // up for review, even though the story itself clearly says so.
    if (task.subtasks && task.subtasks.length > 0) {
      for (const sub of task.subtasks) {
        try {
          await updater.addComment(sub.key, `Implemented as part of ${task.key}: ${task.summary}.`, [
            { label: `PR: ${task.key}: ${task.summary}`, url: prUrl },
          ]);
          await audit.log('execution_jira_comment_posted', { key: sub.key, partOfStory: task.key });
          report(`Posted a comment on ${sub.key} with the PR link.`);
        } catch (err) {
          await audit.log('execution_jira_comment_failed', { key: sub.key, error: String(err) });
        }
      }
      await transitionSubtasks(updater, task.subtasks, IN_REVIEW_STATUS_CANDIDATES, audit, report, 'finish');
    }
  }

  // Real elapsed wall-clock time, from task selection to draft PR — never
  // an estimate. Logging it to Jira is still gated behind your approval:
  // this only files the request, it never posts on its own. A GitHub issue
  // has no Jira ticket to log against, so nothing is filed for one.
  if (!fromGitHubIssue) {
    const elapsedMinutes = Math.max(1, Math.round((Date.now() - startedAt.getTime()) / 60_000));
    await new ApprovalsStore(db).file({
      id: `exec-log-time:${task.key}`,
      source: 'engineering_execution',
      action: 'log_execution_time',
      target: task.key,
      targetUrl: task.url,
      context: { taskKey: task.key, minutes: elapsedMinutes, taskSummary: task.summary, workSummary: outcome.summary, prUrl },
      reasoning: `Work Agent spent ${formatMinutes(elapsedMinutes)} autonomously implementing this ticket (worktree creation through draft PR) — real elapsed time, not an estimate.`,
      riskLevel: 'low',
      consequenceIfApproved: `Logs ${formatMinutes(elapsedMinutes)} as a real Jira worklog on ${task.key}, visible on your timesheet.`,
      recommendedAction: 'Approve to log this time on Jira, or reject if you\'d rather log it yourself.',
    });
    await audit.log('execution_time_pending_approval', { key: task.key, minutes: elapsedMinutes });
  }

  return {
    status: 'opened_pr',
    task,
    branch: branchName,
    prUrl,
    checks,
    diffStat,
    worktreePath,
    reasons: gateDecision.reasons,
    screenshots,
    gifPath,
    screenshotError,
  };
}

// ---------------------------------------------------------------------------
// The original one-call entry point — kept working exactly as before for
// anything that already has a real, live ClaudeCodeRunner to inject (tests,
// the orchestrator). This is just startExecution -> claudeRunner.run() ->
// finishExecution wired together; it's not a different code path.
// ---------------------------------------------------------------------------

export interface RunExecutionDeps extends StartExecutionDeps {
  claudeRunner: ClaudeCodeRunner;
  gitOps: GitOps;
  prCreator: PullRequestCreator;
  gateConfig?: GateConfig;
  checkCommands?: Array<[string, string[]]>;
  checkRetries?: number;
  // Test seam only — production code lets each run construct its own real
  // PlaywrightScreenshotCapture.
  screenshotCapture?: ScreenshotCapture;
}

export async function runExecution(deps: RunExecutionDeps): Promise<ExecutionResult> {
  const started = await startExecution(deps);
  if (started.status !== 'started') {
    return { status: started.status, task: started.task, checks: [], reasons: started.reasons };
  }

  const outcome = await deps.claudeRunner.run(started.worktreePath!, started.prompt!);

  const result = await finishExecution({
    db: deps.db,
    config: deps.config,
    task: started.task!,
    repo: started.repo!,
    worktreePath: started.worktreePath!,
    startedAt: started.startedAt!,
    outcome,
    gitOps: deps.gitOps,
    prCreator: deps.prCreator,
    gateConfig: deps.gateConfig,
    checkCommands: deps.checkCommands,
    checkRetries: deps.checkRetries,
    screenshotCapture: deps.screenshotCapture,
    getIssueUpdater: deps.getIssueUpdater,
    onProgress: deps.onProgress,
  });

  // From the CLI a person sees this and simply re-runs exec-finish. Unattended,
  // nobody would: surface it like any other stop so the ticket doesn't stall.
  if (result.status === 'stopped_needs_code_review') {
    // Persist what exec-finish needs, so the recovery below actually works from
    // the CLI (only exec-start writes this otherwise).
    await writeExecutionState({
      task: started.task!,
      repo: started.repo!,
      worktreePath: started.worktreePath!,
      startedAt: started.startedAt!.toISOString(),
      prompt: started.prompt!,
    });
    await new ApprovalsStore(deps.db).file({
      id: `exec-missing-review:${started.task!.key}`,
      source: 'engineering_execution',
      action: 'manual_review_missing_code_review',
      target: started.task!.key,
      targetUrl: started.task!.url,
      context: { task: started.task, worktreePath: started.worktreePath },
      reasoning: result.reasons.join('; '),
      riskLevel: 'medium',
      consequenceIfApproved: 'Nothing automated happens — the change stays uncommitted in the worktree.',
      recommendedAction: `Run /code-review on ${started.worktreePath}, record it, then run exec-finish ${started.task!.key}.`,
    });
  }
  return result;
}
