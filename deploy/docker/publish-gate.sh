#!/usr/bin/env bash
# Exit 0 only when commit $SHA may be published NOW. Used twice by .github/workflows/docker-publish.yml, each time from
# the workflow's own commit, never from the commit being published:
#   publish-gate.sh            job resolve, before the approval
#   publish-gate.sh approved   job image, after the approval, directly before the push (also on "Re-run failed jobs")
# Any other argument, an empty one or a second one refuses: a misspelt "approved" must never skip the approver check.
# Counted: push and schedule runs on main for exactly this commit. A manually started run never counts, nor does a pull
# request run (it tests the merge result). Of several runs the one that started last decides, re-runs included; a re-run
# keeps its event.
#   CI        every job of that run succeeded, with $DOCKER_STACK_JOB and the lint/test job among them. Four names are
#             the exceptions. The macOS, Windows and installer jobs do not count: nothing they build or test is in an
#             image (both Dockerfiles copy only apps/desktop/package.json, for the lockfile), and desktop-publish.yml has
#             its own tests. The manual browser suites may be skipped. A job added to ci.yml later counts by itself;
#   Security  that run succeeded, with every job successful and started in the last 24 hours: advisories appear without
#             a code change. Too old: re-run all jobs of that Security run (GitHub allows it for 30 days).
#   approved  somebody other than whoever started or re-ran this workflow approved it.
# A person starts and re-runs a publish, and a person approves it. Started or re-run by an app or a workflow
# (github-actions[bot], <app>[bot]), the reviewer behind that dispatch would be "somebody else" and could approve their
# own publish: refused in both modes, as is an approval by an app.
# One page of 100 is read per list, never more. A list the API says is longer (total_count) refuses: the deciding run
# or a failed job could be on the page that was not read. So does a list without a numeric total_count. The approvals
# are a plain list without a count: one entry per review of this run, far below a page.
# Anything missing, unfinished, unreadable or malformed refuses. Needs GH_TOKEN with actions: read.
set -euo pipefail
export SHA DOCKER_STACK_JOB
die() { echo "::error::$*" >&2; exit 1; }
case "$#:${1:-}" in 0:) ;; 1:approved) ;; *) die "usage: publish-gate.sh [approved]; any other argument refuses" ;; esac
[[ "${SHA:-}" =~ ^[0-9a-f]{40}$ ]] || die "SHA must be a full 40-hex commit"
# Unset is allowed before the approval only (a run by hand); after it, unset refuses below.
for who in "${GITHUB_ACTOR:-}" "${GITHUB_TRIGGERING_ACTOR:-}"; do
  case $who in *'['[bB][oO][tT]']') die "a publish must be started and re-run by a person, not by an app or a workflow ($who)" ;; esac
done
api="repos/$GITHUB_REPOSITORY/actions"

# Id of the deciding run of workflow file $1 (shown as $2), only if it finished with one of the conclusions $3.
passed_run() {
  local id
  id=$(gh api "$api/workflows/$1/runs?head_sha=$SHA&branch=main&per_page=100" --jq '
    if (.total_count | type) != "number" then error("no total_count")
    elif .total_count > (.workflow_runs | length) then "truncated" else
    [.workflow_runs[] | select(.head_sha == env.SHA and .head_branch == "main"
      and (.event == "push" or .event == "schedule"))]
    | max_by(.run_started_at | fromdateiso8601)
    | select(.status == "completed" and (.conclusion | IN('"$3"'))) | .id end') || die "could not read the $2 runs for $SHA"
  [ "$id" != truncated ] || die "more than 100 $2 runs on main for $SHA; cannot decide which one is the latest"
  [[ "$id" =~ ^[0-9]+$ ]] || die "the latest $2 run on main for $SHA is missing, unfinished or not successful"
  echo "$id"
}
# The jobs of run $1 satisfy the jq condition $2; otherwise refuse with $3.
jobs_ok() {
  local ok
  ok=$(gh api "$api/runs/$1/jobs?per_page=100" --jq "if (.total_count | type) != \"number\" then error(\"no total_count\")
    elif .total_count > (.jobs | length) then \"truncated\" else $2 end") || die "could not read the jobs of run $1"
  [ "$ok" != truncated ] || die "run $1 has more than 100 jobs; cannot decide whether every one passed"
  [ "$ok" = true ] || die "$3"
}

# A run is also "failure" when only a desktop job failed or got no runner: the job check below decides, never this line.
ci=$(passed_run ci.yml CI '"success", "failure"')
# The jobs that do not count. Names as in ci.yml; a rename there refuses here.
desktop='
    "macOS desktop (cargo test + clippy, unsigned universal DMG)",
    "Windows desktop (cargo test + clippy, unsigned NSIS installer)",
    "Installers (Windows + macOS present and verified)"'
jobs_ok "$ci" '[.jobs[] | select((.name | IN('"$desktop"') | not) and (.name != "Browser suites (manual)" or .conclusion != "skipped"))]
  | all(.[]; .conclusion == "success") and [env.DOCKER_STACK_JOB,
    "Lint, typecheck, tests, dashboard smoke"] - map(.name) == []' \
  "CI run $ci for $SHA: job '$DOCKER_STACK_JOB' or the lint and test job is missing, or a job did not pass (desktop jobs do not count)"
# Name the desktop jobs that did not pass, so that whoever approves sees that the run is not all green. Any other job
# here changed since the check above (re-run in between): refuse.
red=$(gh api "$api/runs/$ci/jobs?per_page=100" --jq '[.jobs[] | select(.conclusion != "success" and (.name | startswith("Browser suites") | not))
  | if .name | IN('"$desktop"') then "\(.name): \(.conclusion)" else error("a server job changed") end] | join("; ")') \
  || die "could not read the jobs of run $ci again, or a server job of it was re-run meanwhile"
security=$(passed_run security.yml Security '"success"')
jobs_ok "$security" '(.jobs | length > 0) and all(.jobs[]; .conclusion == "success" and (.started_at | fromdateiso8601) > now - 86400)' \
  "Security run $security for $SHA: a job did not pass or is older than 24 hours; re-run all its jobs"

if [ "${1:-}" = approved ]; then
  [ -n "${GITHUB_ACTOR:-}" ] && [ -n "${GITHUB_TRIGGERING_ACTOR:-}" ] || die "cannot tell who started or re-ran this run"
  ok=$(gh api "$api/runs/$GITHUB_RUN_ID/approvals" --jq '
    [.[] | select(.state == "approved" and any(.environments[]; .name == "docker-publish")) | .user
      | if has("type") and .type != "User" then "" else .login end | ascii_downcase]
    | length > 0 and all(.[]; length > 0 and (endswith("[bot]") | not) and . != (env.GITHUB_ACTOR | ascii_downcase) and . != (env.GITHUB_TRIGGERING_ACTOR | ascii_downcase))') \
    || die "could not read who approved this run"
  [ "$ok" = true ] || die "whoever starts or re-runs a publish cannot approve it; the approval must come from somebody else, a person and not an app"
fi
echo "the server jobs of CI run $ci and Security run $security passed for $SHA${red:+; NOT PASSED, not needed for server images: $red}"
