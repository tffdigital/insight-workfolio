# Reduced Motion CSS fix: implementation and verification report

**Date:** 2026-12-03 · **Branch:** `fix/reduced-motion-zero-duration` (local only, from `origin/main` dd62da6, no upstream set)
**Worktree:** `insight-workfolio-reduced-motion`
**Status:** IMPLEMENTED AND VERIFIED LOCALLY. Not committed, not pushed. macOS CI run PENDING (needs a pushed branch, so it needs approval).
**Root cause:** `THEME-CI-ROOT-CAUSE.md` (same folder)

---

## 1. Files changed

| File | Change |
|---|---|
| `apps/dashboard/src/app/globals.css` | Reduced-motion `transition-duration` changed from `0.01ms` to `0s`, plus a 2-line comment explaining why |
| `apps/dashboard/scripts/verify-web-app.mjs` | One theme check replaced by 10 checks (5 without a motion preference, 5 with reduced motion) |
| `docs/audits/ci-theme-flakiness/THEME-CI-ROOT-CAUSE.md` | Copy of the root-cause report (the original is untracked in the PR #12 worktree, left as is) |
| `docs/audits/ci-theme-flakiness/THEME-CI-FIX-REPORT.md` | This report |

`git diff --stat` (code): `verify-web-app.mjs | 49 +++---`, `globals.css | 4 ++-`. No other files changed. No theme logic (`theme-toggle.tsx`, `theme.ts`, `layout.tsx`), CI workflow or configuration changed.

## 2. CSS before and after

```diff
+/* Reduced motion: 0s, not 0.01ms. transition-property defaults to `all`, so any non-zero duration here would give every
+   property of every element a transition (computed styles lag a frame behind, e.g. the theme background). */
 @media (prefers-reduced-motion: reduce) {
   *,
   *::before,
   *::after {
     animation-duration: 0.01ms !important;
-    transition-duration: 0.01ms !important;
+    transition-duration: 0s !important;
   }
 }
```

- **Selector and `!important` kept.** `!important` is still needed so the rule beats Tailwind's `transition-colors` (`.15s`) and similar utilities.
- **`animation-duration: 0.01ms` kept.** `animation-name` defaults to `none`, so this setting doesn't create new animations. It only shortens declared ones (`animate-pulse`), and it keeps `animationend` behaviour. Nothing showed it needed to change.
- **Safe:** nothing in `apps/dashboard/src` listens for `transitionend`/`animationend`/`getAnimations`.
- **Compiled output checked:** `.next/static/chunks/*.css` contains `@media (prefers-reduced-motion:reduce){…transition-duration:0s!important…}`.

## 3. Regression tests (`verify-web-app.mjs`, section f)

The theme sequence runs twice. Round one sets `prefers-reduced-motion: no-preference` and round two sets `reduce`, both through CDP `Emulation.setEmulatedMedia`. Emulation is cleared afterwards, so later checks run as before.

Each round:
1. Clear `iw-theme` storage, open `/`, read the state.
2. **Toggle light → dark.** The click and the read happen in **one** `Runtime.evaluate`: `click()`, then `await Promise.resolve()` so React commits `aria-pressed`, then read the state. A microtask runs inside the same task, so no frame (and so no transition tick) can happen in between. A reduced-motion transition of any length would therefore return the old colour. This makes the test deterministic. It doesn't depend on timing between separate CDP calls.
3. Open `/attendance` (full reload), read the state.
4. **Toggle dark → light** the same way, then read `localStorage['iw-theme']`.

The state read: `data-theme`, computed `body` background, toggle `aria-pressed`, `matchMedia('(prefers-reduced-motion: reduce)')`, computed `transition-duration` of `body` and of the first `nav[aria-label="Main"] a`. That nav link declares `transition-colors`.

| # | Check (per round) | Required coverage item |
|---|---|---|
| 1 | Light by default; the media query matches the emulated mode in all 4 reads | 3 (reduced motion is actually on) |
| 2 | Light → dark: `data-theme=dark`, pressed `true`, background differs from light **and equals the background after reload**, all in the first read after the click | 1, 4, 6 |
| 3 | Dark persists across reload (`data-theme`, pressed) | 7 |
| 4 | Dark → light: `data-theme=light`, pressed `false`, background equals the original light background in the first read; `iw-theme` stored as `light` | 2, 4, 6 |
| 5 | Transitions: **reduce:** body and nav link both `0s` in all 4 reads. **No preference:** body `0s` and nav link not `0s`, which proves the probe really hits an element with a transition and that normal transitions aren't affected | 5 |

The expected colours aren't hard-coded. "Immediately correct" means "equal to the colour after a reload", so palette changes won't break the test. There are no sleeps. The only waits are the suite's existing `go()` conditions (heading present and sections loaded).

## 4. Local results (macOS 27.2, Chrome 158.0.8127.107, headless)

| Step | Command | Result |
|---|---|---|
| Lint | `pnpm --filter @workfolio/dashboard lint` | PASS (exit 0) |
| Typecheck | `pnpm --filter @workfolio/dashboard typecheck` | PASS (exit 0) |
| Unit tests | `pnpm --filter @workfolio/dashboard test:unit` | **134/134 PASS** (includes `theme.test.ts`) |
| Production build | `NEXT_PUBLIC_API_URL=http://localhost:4000 next build` | PASS |
| Full browser suite with fix, run 1 | `node scripts/verify-web-app.mjs` | **116/116 PASS** (was 107: 1 theme check became 10) |
| Full browser suite with fix, run 2 (stability) | same, after a fresh rebuild | **116/116 PASS** |
| Reduced-motion emulation (in suite) | the 5 `theme (reduced motion)` checks | **5/5 PASS**: body `0s`, nav link `0s`, background correct immediately |
| **Negative control:** old CSS (`0.01ms`), temporarily put back and rebuilt, then restored | full suite | **113/116**: exactly the 3 expected reduced-motion checks FAIL (light→dark stale `rgb(246, 247, 249)`, dark→light stale, transitions `1e-05s`). All no-preference checks pass, matching CI runs #57/#58 |

The negative control shows the new checks catch the exact defect seen on the macOS runner on any machine, Linux CI included, without needing the runner's OS setting. The `0.01ms` change was put back only for that control, and the file was restored and rebuilt afterwards (`git diff` shows only the fix).

Artifacts (session scratchpad, not committed): `fix-webapp/`, `fix-webapp-2/`, `neg-webapp/` under `/private/tmp/claude-501/s/277212538463/scratchpad/`.

## 5. macOS CI result

**PENDING. Not run.** The `Browser suites (manual)` job runs only on `workflow_dispatch` against a branch that exists on GitHub. This branch is local only, and pushing needs separate approval under this task's safety rules. After a push is approved:

```
git push -u origin fix/reduced-motion-zero-duration
gh workflow run ci.yml --repo tffdigital/insight-workfolio --ref fix/reduced-motion-zero-duration
```

Expected: `verify:web-app` 116/116 on `macos-latest` (macos-26-arm64, Reduce Motion on), other suites unchanged.

## 6. PR #12 and other branches untouched

| Item | Check | State |
|---|---|---|
| PR #12 | `gh pr view 12` | OPEN, head `7d2727d`, last updated 2026-12-03T11:04:13Z (before this work) |
| `feature/breaks-today-consolidated` (remote) | `git ls-remote` | `7d2727d`, unchanged |
| PR #12 worktree | `git log` / `status` | HEAD `7d2727d`; only change is the untracked root-cause doc from the earlier read-only task |
| `main` (remote) | `git ls-remote` | `dd62da6`, unchanged |
| Q8 branch and other worktrees | not opened for writing | untouched |
| Fix branch on remote | `git ls-remote 'refs/heads/fix/reduced-motion*'` | none (not pushed) |

No commit, push, merge, deploy, VPS, database, environment, backup or deployment-file changes. Phase 0 freeze respected.

## 7. Decisions needed

- **R-1:** Review the diff (`git -C insight-workfolio-reduced-motion diff`).
- **R-2:** Approve commit and push of `fix/reduced-motion-zero-duration`, then the manual macOS browser-suite run (§5).
- **R-3:** After that run is green, open a PR. PR #12 needs nothing from this fix: once this lands on main, a rebase or a re-run of its browser suites picks it up.
