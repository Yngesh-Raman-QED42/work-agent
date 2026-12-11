---
name: work-ticket
description: Work on (implement) a ticket end to end through work-agent exec-start / exec-finish, including GitHub-issue projects of open-source repos. Use when the user says "work on ticket <KEY>", "work on task <KEY>", "pick up <KEY>", gives an issue URL or owner/repo#N to implement, or the dashboard's work button opens a session.
---

# If asked to work on a ticket: run the real commands, don't freelance it

**Use exactly these two CLI commands.** They are real, tested code (`src/agents/engineeringExecution/`,
`tests/engineeringExecution/`) — not a checklist for you to reconstruct by hand. A prose
description of a 9-step process, read fresh each time, is exactly how steps get skipped,
reordered, or half-done. These two commands can't skip a step; they either run it or don't
compile.

```bash
work-agent exec-start <TICKET_KEY>
```
This alone: reads `work-agent.config.json` for the repo mapping (never guesses, never searches
the filesystem for a checkout — if the mapping is missing it tells you and stops), checks
eligibility against the real autonomy policy, brings the project's local backend up to date if
the repo has a `github.backendSync` entry (e.g. latest dev pull + containers started), removes
screenshot asset branches of PRs that are already merged/closed, creates an
isolated git worktree off the *correct* base branch from config, and prints the exact worktree
path plus the implementation prompt. If the ticket isn't eligible, it says why and stops — nothing
else happens.

**Then implement the fix yourself**, directly, in that exact worktree path — inspect existing
code first, smallest change that satisfies the ticket, nothing else. This is the one step that
genuinely can't be a script: it needs you, actually reasoning about the code. If the change is
UI-visible and the prompt told you a screenshot recipe is available, write
`.work-agent/screenshot-steps.json` in the worktree as instructed in the prompt — the next
command picks it up automatically, you don't have to invoke the screenshot mechanism yourself.

**Then review your own change with `/code-review` before finishing.** Point it explicitly at
the worktree (this session's own directory is the work-agent repo, so a bare `/code-review`
reviews the wrong code), e.g. `/code-review <worktree path> (review the uncommitted changes,
git diff HEAD plus untracked files, excluding .work-agent/, run inside that directory)`. Fix every real finding, re-run
the project's checks, and record the outcome in `.work-agent/code-review.json` as
`{"findings":[{"summary":"...","outcome":"fixed"|"not_fixed","reason":"why, if not_fixed"}]}`
(an empty array if it found nothing). `exec-finish` refuses to open a PR without that file
(status `stopped_needs_code_review`, nothing committed or filed), so just add it and re-run.
If an attempt stops on failed checks or the gate, the record is discarded: once you've changed
the code, review again before re-running. The automated PR-feedback fixer
(`monitorPr`) follows the same rule and won't push a fix without a review.

```bash
work-agent exec-finish <TICKET_KEY> --summary "<what you changed and why>"
```
This `--summary` text goes verbatim into the PR description and the Jira comment — write it the
way a person would describe their own change (what changed, why), never as a report about an AI
having done it. No "I implemented this using...", no mentioning Claude/an agent/automation at
all — it should read exactly like any other engineer's PR/commit summary.

This alone does everything else, in order, automatically: confirms the code review above was
recorded, independently re-runs
tests/lint/typecheck/build (never trusts your own claim), checks the safety gate (diff ≤15
files, no forbidden paths), captures the screenshot/GIF if you wrote the steps file, then
branches, commits, pushes, and opens the PR (draft or real, per
`config.engineeringExecution.openPrAsDraft`), then files the real-elapsed-time approval. **Do
not** hand-write any of this yourself, and do not edit anything under `src/` in *this* repo to
make it happen — that's already-built, already-tested code; running it is the whole point. If
you got stuck instead of finishing, run `work-agent exec-finish <KEY> --failed "<why>"` instead —
that correctly stops the pipeline and files the right approval, rather than you leaving it
half-done or trying to patch around it.

If either command errors or behaves unexpectedly, **stop and tell the user** what it actually
said — don't work around it by doing the step manually instead.

**GitHub-issue projects (open source, e.g. shadcn-ui/ui).** A project listed in
`github.githubIssueProjects` has no Jira: its tickets are the repo's own GitHub issues, keyed like
`SHADCN-1234` (issue #1234). `exec-start` also accepts `shadcn-ui/ui#1234` or the issue URL. The
same two commands apply, with these differences, all handled by the commands themselves: the
worktree is based on the upstream remote (`github.forks`), dependencies are installed with the
repo's own command and checked with its own checks (`github.repoSetup`), the branch is pushed to
the fork and the PR opened upstream from `<fork owner>:<branch>` with `Closes #N`, and nothing is
written to Jira (no status moves, comments or time approval). `exec-finish` needs
`--title "<conventional commit, e.g. fix(select): ...>"` as well as `--summary`. The PR carries
only what the project's own contributing guide asks for: no screenshots/GIF or other pipeline
extras unless `repoSetup.prScreenshots` is true for that repo (don't write a screenshot steps file;
the prompt won't ask for one). Follow the repo
conventions printed at the end of the prompt (changesets, every registry base, docs). Nothing in
the code, changeset, title or summary may mention AI, Claude or automation.

The hard constraints in this repo's `CLAUDE.md` (never merge, deploy, push to a base branch, send Slack messages, etc.) apply throughout.
