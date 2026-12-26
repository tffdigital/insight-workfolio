#!/usr/bin/env bash
# Re-run a CI run whose only problem is that GitHub never gave a job a runner.
#
# Since 2026-12-15 the hosted macOS pool regularly gives a job no machine: GitHub cancels it after 15 minutes
# with no runner, no steps and the annotation "The job was not acquired by Runner of type hosted even after
# multiple attempts". Nothing was tested, so nothing failed; the run is red anyway. This script asks GitHub to
# re-run the failed jobs of such a run, and only of such a run:
#   - every job that did not pass is either one of those never-started jobs (proved by its annotation) or the
#     `installers` gate, and the gate only when a desktop job it waits for is one of them (it then fails
#     because that installer was never built; a gate that failed with both desktop jobs done is a real result);
#   - a job that ran and failed, for any reason, is never re-run here: the run stays red for a person to read;
#   - at most MAX_ATTEMPTS attempts per run in total, so it cannot loop.
# Every attempt stays in the run's history. Called by .github/workflows/ci-rerun-unacquired.yml.
#
#   ci-rerun-unacquired.sh <run id> [attempt]     needs gh, jq, GH_TOKEN and GITHUB_REPOSITORY (owner/name)
#   DRY_RUN=1 ...                                 decide and print, re-run nothing (attempt = which one to judge)
# Exit 0: re-run requested, or nothing to do (the reason is printed). Exit 1: could not read the run.
set -euo pipefail

run=${1:?run id}
repo=${GITHUB_REPOSITORY:?GITHUB_REPOSITORY}
readonly MAX_ATTEMPTS=3
GATE_JOB="Installers (Windows + macOS present and verified)"
NOT_ACQUIRED="was not acquired by Runner"
[[ $run =~ ^[0-9]+$ ]] || { echo "run id must be a number" >&2; exit 1; }

say() { echo "$*"; [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$*" >>"$GITHUB_STEP_SUMMARY"; }

latest=$(gh api "repos/$repo/actions/runs/$run" --jq .run_attempt)
attempt=${2:-$latest}
[[ $attempt =~ ^[0-9]+$ ]] || { echo "attempt must be a number" >&2; exit 1; }
if [ -z "${DRY_RUN:-}" ] && [ "$attempt" != "$latest" ]; then
  say "Run $run: attempt $attempt is not the latest ($latest); nothing to do."; exit 0
fi

# Jobs of this attempt that did not pass (skipped ones are not failures). A list that is longer than the page read,
# or that does not say how long it is: refuse to judge.
jobs=$(gh api "repos/$repo/actions/runs/$run/attempts/$attempt/jobs?per_page=100" --jq '
  if (.total_count | type) != "number" or .total_count > (.jobs | length) then error("incomplete job list") else
  [.jobs[] | select(.conclusion != "success" and .conclusion != "skipped")
   | {id, name, conclusion, started: ((.steps | length) > 0 or ((.runner_name // "") != ""))}] end')

# Fixed fields first, the free-text name last: an empty field can then never shift a job's "started" flag. Read
# into a variable, so that a jq error stops the script instead of looking like an empty list.
rows=$(jq -r '.[] | [.id, .started, (.conclusion // "none"), .name] | @tsv' <<<"$jobs")
unacquired=0; desktop_unacquired=0; gate_failed=0
while IFS=$'\t' read -r id started conclusion name; do
  [ -n "$id" ] || continue
  if [ "$name" = "$GATE_JOB" ]; then gate_failed=1; continue; fi
  if [ "$started" = true ]; then
    say "Run $run attempt $attempt: \"$name\" ran and ended $conclusion. A real result; not re-running."; exit 0
  fi
  # check-run id = job id. Only GitHub's own annotation proves the job was never given a runner
  # (a job cancelled by a person or by a concurrency group has no such annotation).
  # Read in full first: an API error stops the script (exit 1, no re-run) instead of reading as "no annotation".
  notes=$(gh api "repos/$repo/check-runs/$id/annotations" --jq '.[].message')
  if grep -qF "$NOT_ACQUIRED" <<<"$notes"; then
    unacquired=$((unacquired + 1)); echo "never given a runner: \"$name\" (job $id)"
    case $name in "macOS desktop"*|"Windows desktop"*) desktop_unacquired=1 ;; esac
  else
    say "Run $run attempt $attempt: \"$name\" ended $conclusion without a runner, but not for lack of one. Not re-running."; exit 0
  fi
done <<<"$rows"

if [ "$gate_failed" -eq 1 ] && [ "$desktop_unacquired" -eq 0 ]; then
  say "Run $run attempt $attempt: \"$GATE_JOB\" failed and no desktop job was left without a runner. A real result; not re-running."; exit 0
fi
if [ "$unacquired" -eq 0 ]; then say "Run $run attempt $attempt: no job was left without a runner; nothing to do."; exit 0; fi
if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
  say "Run $run: $unacquired job(s) got no runner on attempt $attempt, the last of $MAX_ATTEMPTS allowed. Not re-running; this needs a person."; exit 0
fi
if [ -n "${DRY_RUN:-}" ]; then say "DRY RUN: would re-run the failed jobs of run $run (attempt $attempt, $unacquired job(s) never given a runner)."; exit 0; fi
gh api -X POST "repos/$repo/actions/runs/$run/rerun-failed-jobs" >/dev/null
say "Run $run: $unacquired job(s) got no runner on attempt $attempt; re-run of the failed jobs requested (attempt $((attempt + 1)) of at most $MAX_ATTEMPTS)."
