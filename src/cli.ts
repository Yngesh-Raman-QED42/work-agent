import 'dotenv/config';
import { getDb, closeDb } from './db/index.js';
import { loadConfig } from './config/index.js';
import { runPipeline } from './pipeline/run.js';
import { runSlackIntelligence } from './agents/slackIntelligence/runbook.js';
import { generateEndOfDay } from './agents/endOfDay/runbook.js';
import { generateWeeklySummary } from './agents/weeklySummary/runbook.js';
import { ApprovalsStore } from './shared/approvals.js';
import { buildConnectors, type ConnectorMode } from './integrations/factory.js';
import { logTime } from './agents/workLog/timeEntry.js';
import { LiveJiraWorklogReader, LiveJiraWorklogWriter } from './integrations/jira/worklogWriter.js';
import { applyPlan, localParts, previewPlan, toExisting } from './agents/workLog/logDay.js';
import type { PlanFile } from './agents/workLog/dayPlan.js';
import { readFile, writeFile } from 'node:fs/promises';
import { executeApprovedAction } from './shared/executeApproval.js';
import { LiveJiraConnector } from './integrations/jira/live.js';
import { AutonomyPolicy } from './agents/engineeringExecution/policy.js';
import { startExecution, finishExecution } from './agents/engineeringExecution/runbook.js';
import { writeExecutionState, readExecutionState } from './agents/engineeringExecution/executionState.js';
import { GitCliOps } from './agents/engineeringExecution/gitOps.js';
import { GhCliPullRequestCreator } from './agents/engineeringExecution/prOps.js';
import { PlaywrightScreenshotCapture } from './agents/engineeringExecution/screenshot.js';
import { LiveJiraIssueUpdater } from './integrations/jira/issueUpdater.js';
import { executionTasks } from './db/schema.js';
import { eq } from 'drizzle-orm';
import { cleanupAssetBranches, GhCliAssetBranchGitHub } from './agents/engineeringExecution/assetBranchCleanup.js';
import { GhCliIssueReader, looksLikeGitHubIssue, parseGitHubIssueRef } from './integrations/github/issueDetail.js';
import { isGitHubIssueTask } from './integrations/jira/detail.js';
import type { WorkAgentConfig } from './config/index.js';

/** A GitHub-issue ticket may be given as "SHADCN-12", "shadcn-ui/ui#12" or its
 * URL; every form becomes the one key exec-start/exec-finish store it under. */
function normalizeTicketKey(config: WorkAgentConfig, input: string): string {
  return parseGitHubIssueRef(config, input)?.key ?? input;
}

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function cmdRun(args: string[]) {
  const mode = (flagValue(args, '--mode') ?? process.env.WORK_AGENT_MODE ?? 'auto') as ConnectorMode;
  const config = loadConfig(); // validated eagerly so config errors surface before touching the DB
  const db = getDb();
  const { connectors, resolved } = buildConnectors(config, mode);
  console.log(`[connectors: jira=${resolved.jira}, github=${resolved.github}, slack=${resolved.slack}]`);

  const result = await runPipeline(db, connectors, { ignoredKeys: config.jira.ignoredKeys });
  console.log(result.briefing);
  console.log(`[approval queue: ${result.approvalQueue.length} item(s)]`);
  console.log(`[work items tracked: ${result.items.length}]`);

  // Slack Intelligence classifies the same collected messages into the 8
  // categories and persists only the real signal (see slack_signals table /
  // dashboard) — separate from the Jira/PR-correlated work items above,
  // since a Slack message can matter without linking to any ticket at all.
  const messages = await connectors.slack.fetchRelevantMessages({ lookbackHours: 24 });
  const slackResult = await runSlackIntelligence(db, messages);
  console.log('\n--- Slack ---');
  console.log(slackResult.summary);
}

async function cmdEndOfDay() {
  const db = getDb();
  const result = await generateEndOfDay(db);
  console.log(result.content);
}

async function cmdWeeklySummary() {
  const db = getDb();
  const result = await generateWeeklySummary(db);
  console.log(result.content);
}

async function cmdApprovalsList() {
  const db = getDb();
  const pending = await new ApprovalsStore(db).listPending();
  if (pending.length === 0) {
    console.log('No pending approvals.');
    return;
  }
  for (const a of pending) {
    console.log(`\n[${a.id}] (${a.riskLevel}) ${a.action} — ${a.target}`);
    console.log(`  source: ${a.source}`);
    console.log(`  reasoning: ${a.reasoning}`);
    console.log(`  if approved: ${a.consequenceIfApproved}`);
    console.log(`  recommended: ${a.recommendedAction}`);
  }
}

async function cmdApprovalsResolve(args: string[], status: 'approved' | 'rejected') {
  const id = args[0];
  if (!id) {
    console.error(`Usage: work-agent approvals ${status === 'approved' ? 'approve' : 'reject'} <id>`);
    process.exit(1);
  }
  const db = getDb();
  const store = new ApprovalsStore(db);
  const existing = await store.get(id);
  if (!existing) {
    console.error(`No such approval: ${id}`);
    process.exit(1);
  }

  if (status === 'approved') {
    try {
      await executeApprovedAction(db, existing, { getWorklogWriter: () => new LiveJiraWorklogWriter() });
    } catch (err) {
      console.error(`Could not complete the approved action: ${err}`);
      console.error(`${id} left pending — fix the issue and approve again.`);
      process.exit(1);
    }
  }

  await store.resolve(id, status);
  console.log(`${id} marked ${status}.`);
}

async function cmdLogTime(args: string[]) {
  const minutesFlag = flagValue(args, '--minutes');
  const hoursFlag = flagValue(args, '--hours');
  const ticket = flagValue(args, '--ticket');
  const note = flagValue(args, '--note');
  const date = flagValue(args, '--date') ?? new Date().toISOString().slice(0, 10);
  const toJira = args.includes('--jira');

  const minutes = minutesFlag ? Number(minutesFlag) : hoursFlag ? Math.round(Number(hoursFlag) * 60) : NaN;
  if (!Number.isFinite(minutes) || minutes <= 0) {
    console.error('Usage: work-agent log-time (--minutes <n>|--hours <n>) [--ticket KEY] [--note "..."] [--date YYYY-MM-DD] [--jira]');
    process.exit(1);
  }
  if (toJira && !ticket) {
    console.error('--jira requires --ticket <KEY> — a Jira worklog must attach to a real issue.');
    process.exit(1);
  }

  const db = getDb();
  await logTime(db, { date, minutes, jiraKey: ticket, note });
  console.log(`Logged ${minutes}m on ${date}${ticket ? ` for ${ticket}` : ''}.`);

  // Ad-hoc, explicitly requested — treated as already-approved by the
  // person asking, unlike the automatic path, which always waits in the
  // approval queue regardless of this flag.
  if (toJira && ticket) {
    try {
      await new LiveJiraWorklogWriter().logWork(ticket, minutes, { comment: note, date });
      console.log(`Also logged ${minutes}m to Jira on ${ticket}, dated ${date}.`);
    } catch (err) {
      console.error(`Local entry saved, but the Jira write failed: ${err}`);
      process.exit(1);
    }
  }
}

/**
 * A whole day (or several) of worklogs from a plan file: see src/agents/workLog/dayPlan.ts for
 * the rules (8h+ varying totals, real descriptions, entries spread through the day) and
 * CLAUDE.md for how a session writes the plan. Without --apply it only previews and saves the
 * worked-out minutes into the file; --apply logs exactly that preview to Jira.
 */
async function cmdLogDay(args: string[]) {
  const path = args.find((a) => !a.startsWith('--'));
  if (!path) {
    console.error('Usage: work-agent log-day <plan.json> [--apply]');
    process.exit(1);
  }
  try {
    const file = JSON.parse(await readFile(path, 'utf8')) as PlanFile;
    // The offset on that date (not today's), in case of a daylight saving change in between.
    const utcOffsetOn = (date: string) => -new Date(`${date}T12:00:00`).getTimezoneOffset();
    const reader = new LiveJiraWorklogReader();
    const writer = new LiveJiraWorklogWriter();
    const db = getDb();
    const deps = {
      existingOn: async (date: string) =>
        toExisting(
          await reader.ownWorklogsOn(date, (started) => localParts(started, utcOffsetOn(date)).date === date),
          utcOffsetOn(date),
        ),
      writer,
      recordLocally: (e: { date: string; minutes: number; jiraKey: string; note: string }) => logTime(db, e),
      save: (plan: PlanFile) => writeFile(path, JSON.stringify(plan, null, 2) + '\n'),
      rng: Math.random,
      utcOffsetOn,
      print: (line: string) => console.log(line),
      projectDayCaps: loadConfig().workLog?.projectDayCaps ?? {},
    };
    if (args.includes('--apply')) await applyPlan(file, deps);
    else {
      await previewPlan(file, deps);
      console.log(`\nSaved to ${path}. Run again with --apply to log exactly this.`);
    }
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}

/**
 * The two halves of Engineering Execution, split around the one step that
 * genuinely needs a live coding agent — see CLAUDE.md. Everything on
 * either side of that step is deterministic, tested code, not something a
 * live session has to reconstruct from a prose description each time.
 */
async function cmdExecStart(args: string[]) {
  if (!args[0]) {
    console.error('Usage: work-agent exec-start <TICKET_KEY | owner/repo#N | GitHub issue URL>');
    process.exit(1);
  }
  const config = loadConfig();
  const db = getDb();
  const key = normalizeTicketKey(config, args[0]);
  if (looksLikeGitHubIssue(key)) {
    console.error(`${args[0]} is a GitHub issue of a repo that isn't a GitHub-issue project: add its repoMap key to github.githubIssueProjects in work-agent.config.json.`);
    process.exit(1);
  }

  // A GitHub-issue project's tickets are read from GitHub and never touch Jira.
  const issueRef = parseGitHubIssueRef(config, key);
  const task = issueRef
    ? await new GhCliIssueReader().fetchIssueDetail(issueRef)
    : await new LiveJiraConnector().fetchIssueDetail(key); // throws a clear error if Jira creds aren't set
  const started = await startExecution({
    db,
    config,
    candidates: [task],
    // A person chose this ticket and reviews the PR: no sensitive-keyword scan here.
    policy: new AutonomyPolicy({ checkSensitiveKeywords: false }),
    ...(issueRef ? {} : { getIssueUpdater: () => new LiveJiraIssueUpdater() }),
    assetBranchGitHub: new GhCliAssetBranchGitHub(),
    onProgress: (msg) => console.log(`[${new Date().toLocaleTimeString()}] ${msg}`),
  });

  if (started.status !== 'started') {
    console.error(`Not starting ${key}: ${started.reasons.join('; ')}`);
    process.exit(1);
  }

  await writeExecutionState({
    task: started.task!,
    repo: started.repo!,
    worktreePath: started.worktreePath!,
    startedAt: started.startedAt!.toISOString(),
    prompt: started.prompt!,
  });

  console.log(`Worktree ready: ${started.worktreePath}`);
  console.log(`\nImplement the ticket there now (inspect first, smallest change that satisfies it, run its own tests/lint/build as you go).`);
  console.log(`\n--- Prompt ---\n${started.prompt}\n--- end prompt ---`);
  console.log(
    issueRef
      ? `\nWhen done: work-agent exec-finish ${key} --title "<PR title, in the repo's own convention>" --summary "<what you changed and why>"`
      : `\nWhen done: work-agent exec-finish ${key} --summary "<what you changed and why>"`,
  );
  console.log(`If you have to stop early: work-agent exec-finish ${key} --failed "<why>"`);
}

/** Removes PR screenshot asset branches whose PRs are all merged/closed, across approved repos. */
async function cmdCleanupAssetBranches(args: string[]) {
  const config = loadConfig();
  const dryRun = args.includes('--dry-run');
  const github = new GhCliAssetBranchGitHub();
  if (dryRun) github.deleteBranch = async () => {}; // report what would be deleted, touch nothing
  const decisions = await cleanupAssetBranches(config.github.approvedRepos, github);
  if (dryRun) console.log('Dry run: nothing is deleted. "deleted" below means "would be deleted".');
  if (decisions.length === 0) console.log('No screenshot asset branches found.');
  for (const d of decisions) console.log(`${d.action.padEnd(7)} ${d.repo}  ${d.branch}  (${d.reason})`);
}

async function cmdExecFinish(args: string[]) {
  if (!args[0]) {
    console.error('Usage: work-agent exec-finish <TICKET_KEY> [--title "..."] (--summary "..." | --failed "...")');
    process.exit(1);
  }
  const config = loadConfig();
  const db = getDb();
  const key = normalizeTicketKey(config, args[0]);

  const rows = await db.select().from(executionTasks).where(eq(executionTasks.id, key));
  const worktreePath = rows[0]?.worktreePath;
  if (!worktreePath) {
    console.error(`No exec-start record found for ${key} — run "work-agent exec-start ${key}" first.`);
    process.exit(1);
  }
  const state = await readExecutionState(worktreePath);
  if (!state) {
    console.error(`Execution state missing or unreadable at ${worktreePath} — run "work-agent exec-start ${key}" again.`);
    process.exit(1);
  }

  const failed = flagValue(args, '--failed');
  const summary = flagValue(args, '--summary');
  const title = flagValue(args, '--title');
  // A GitHub issue's PR goes to that repo's maintainers, whose repos usually
  // have a title convention (e.g. "fix(button): ..."), so it's asked for
  // before anything is checked or pushed rather than guessed.
  if (!failed && isGitHubIssueTask(state.task) && !title?.trim()) {
    console.error(`${key} is a GitHub issue: pass --title "<PR title in the repo's own convention>" as well as --summary.`);
    process.exit(1);
  }
  const outcome = failed ? { success: false, summary: failed } : { success: true, summary: summary ?? 'Implemented the requested change.' };

  const result = await finishExecution({
    db,
    config,
    task: state.task,
    repo: state.repo,
    worktreePath: state.worktreePath,
    startedAt: new Date(state.startedAt),
    outcome,
    gitOps: new GitCliOps(),
    prCreator: new GhCliPullRequestCreator(),
    screenshotCapture: new PlaywrightScreenshotCapture(),
    ...(isGitHubIssueTask(state.task) ? {} : { getIssueUpdater: () => new LiveJiraIssueUpdater() }),
    onProgress: (msg) => console.log(`[${new Date().toLocaleTimeString()}] ${msg}`),
    title,
  });

  console.log(`Status: ${result.status}`);
  if (result.checks?.length) console.log('Checks:', result.checks.map((c) => `${c.name}=${c.passed ? 'pass' : 'FAIL'}`).join(', '));
  if (result.prUrl) console.log(`Draft/real PR: ${result.prUrl}`);
  if (result.screenshots?.length) console.log(`Screenshots: ${result.screenshots.length}${result.gifPath ? ' + GIF' : ''}`);
  if (result.screenshotError) console.log(`\nScreenshot capture failed (PR still opened without one):\n${result.screenshotError}`);
  if (result.reasons.length) console.log('Reasons:', result.reasons.join('; '));
  if (result.status === 'opened_pr' && !isGitHubIssueTask(state.task)) {
    console.log('\nA log_execution_time approval is now pending — review it with "work-agent approvals list".');
  }
  if (result.status === 'stopped_needs_code_review') process.exitCode = 1;
}

async function cmdStatus() {
  const db = getDb();
  const pending = await new ApprovalsStore(db).listPending();
  const byRisk = new Map<string, number>();
  for (const a of pending) byRisk.set(a.riskLevel, (byRisk.get(a.riskLevel) ?? 0) + 1);
  console.log(`Pending approvals: ${pending.length}`);
  for (const [risk, count] of byRisk) console.log(`  ${risk}: ${count}`);
}

async function main() {
  const [, , command, ...rest] = process.argv;

  switch (command) {
    case 'run':
      await cmdRun(rest);
      break;
    case 'end-of-day':
      await cmdEndOfDay();
      break;
    case 'weekly-summary':
      await cmdWeeklySummary();
      break;
    case 'status':
      await cmdStatus();
      break;
    case 'log-time':
      await cmdLogTime(rest);
      break;
    case 'log-day':
      await cmdLogDay(rest);
      break;
    case 'cleanup-asset-branches':
      await cmdCleanupAssetBranches(rest);
      break;
    case 'exec-start':
      await cmdExecStart(rest);
      break;
    case 'exec-finish':
      await cmdExecFinish(rest);
      break;
    case 'approvals': {
      const [sub, ...subRest] = rest;
      if (sub === 'list') await cmdApprovalsList();
      else if (sub === 'approve') await cmdApprovalsResolve(subRest, 'approved');
      else if (sub === 'reject') await cmdApprovalsResolve(subRest, 'rejected');
      else {
        console.error('Usage: work-agent approvals <list|approve <id>|reject <id>>');
        process.exit(1);
      }
      break;
    }
    default:
      console.error(
        'Usage: work-agent <run [--mode auto|mock|live]|end-of-day|weekly-summary|status|log-time (--minutes <n>|--hours <n>) [--ticket KEY] [--jira]|log-day <plan.json> [--apply]|exec-start <KEY|owner/repo#N>|exec-finish <KEY> [--title "..."] (--summary "..."|--failed "...")|cleanup-asset-branches [--dry-run]|approvals list|approvals approve <id>|approvals reject <id>>',
      );
      process.exit(1);
  }

  await closeDb();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
