# Theme browser check failing on GitHub macOS runners: root cause

**Date:** 2026-12-03 · **Mode:** read-only investigation (no code, test, workflow, branch or PR changes)
**Scope:** `verify:web-app` check "theme: light by default; Dark toggles, persists across reload, Light restores"
**Status:** ROOT CAUSE CONFIRMED (reproduced locally, byte-identical to CI). Fix proposed, awaiting approval.

---

## 1. Summary

The macOS runner image turns on **Reduce Motion** at the OS level. Under `prefers-reduced-motion: reduce`, the reduced-motion rule in `globals.css` sets `transition-duration: .01ms !important` on every element. The default `transition-property` is `all`, so that rule doesn't shorten transitions. It **creates** a 10 µs transition on every property of every element, including `body { background }`.

When the toggle flips `data-theme`, the body's background goes through a transition. Chrome only advances transitions on an animation frame. So `getComputedStyle(document.body).backgroundColor`, read right after the click, returns the transition's **start** value: the old colour. `data-theme` and `aria-pressed` are already correct, because they're DOM state, not animated style.

Two notes on the label:

- **Not flaky. It fails every time on the macOS runner:** 2 out of 2 runs.
- **Not caused by PR #12:** PR #12 doesn't touch any theme file. Main fails the same way.

## 2. Exact failing assertion

`apps/dashboard/scripts/verify-web-app.mjs:491-505`

```js
const themeOf = () => js(`({ theme: document.documentElement.dataset.theme,
  bg: getComputedStyle(document.body).backgroundColor,
  pressed: document.querySelector('[data-testid="theme-toggle"]')?.getAttribute('aria-pressed') })`);
...
await click(`document.querySelector('[data-testid="theme-toggle"]')`);
const dark = await themeOf();          // read immediately after the click, no wait
...
check("theme: ...",
  ... && dark.bg !== light.bg && ... && back.bg === light.bg && ...)
```

The parts that fail are `dark.bg !== light.bg` and `back.bg === light.bg`. CI output was identical in run #57 (PR, 7d2727d) and run #58 (main, dd62da6):

```
light    {"theme":"light","bg":"rgb(246, 247, 249)","pressed":"false"}
dark     {"theme":"dark", "bg":"rgb(246, 247, 249)","pressed":"true"}   <- bg still light
reloaded {"theme":"dark", "bg":"rgb(12, 14, 19)",  "pressed":"true"}   <- correct after reload
back     {"theme":"light","bg":"rgb(12, 14, 19)",  "pressed":"false"}  <- bg still dark
106/107 passed
```

The stale read goes both ways (light→dark and dark→light) and only appears right after a click. A fresh page load is always correct, because transitions don't run on the first style computation.

## 3. Root cause and evidence

### 3.1 The CSS rule

`apps/dashboard/src/app/globals.css:113-120` (unchanged since the theme toggle landed, 77b218e, 2026-11-20):

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
```

Compiled output (`.next/static/chunks/*.css`) is the same: `@media (prefers-reduced-motion:reduce){*,:before,:after{transition-duration:.01ms!important;...}}`.
`body { background: var(--background) }`, and `--background` is redefined under `:root[data-theme=dark]`.

What it does in practice: `transition-property` defaults to `all`, and the default duration of `0s` is the only thing that normally stops transitions. This rule overrides that duration, so every property change on every element becomes a 0.01 ms transition.

### 3.2 The macOS runner turns on Reduce Motion

`actions/runner-images` → `images/macos/scripts/build/configure-system.sh`:

```
echo "Disable graphic effects in System"
defaults write com.apple.universalaccess reduceMotion -bool true
```

The browser job runs on `macos-latest` = **macos-26-arm64**, image 20261123.0526. Headless Chrome on macOS reads this OS setting and reports `prefers-reduced-motion: reduce`.

### 3.3 Reproductions (local macOS, Chrome 158.0.8127.107; files in the session scratchpad only)

| # | Setup | Result |
|---|---|---|
| R1 | Minimal page, same `:root[data-theme]` / `body{background:var(--background)}` mechanism, no reduced-motion rule, reduce **emulated** | Always correct; body `transition: all 0s` |
| R2 | Same page with the **real compiled CSS** from `.next`, no emulation | Always correct; body `transition: all 0s` |
| R3 | Real compiled CSS, `prefers-reduced-motion: reduce` emulated (CDP `Emulation.setEmulatedMedia`) | Body `transition: all 1e-05s`. Read after toggle returned `theme: light, bg: rgb(12, 14, 19)`, a **stale read** |
| R4 | Full `verify:web-app` suite, unmodified, local macOS | **107/107 PASS**, theme check included |
| R5 | Full suite (scratchpad copy; only change: one `Emulation.setEmulatedMedia` reduce line after the timezone override) | **106/107, theme FAIL**, with **the exact same JSON colour values as CI runs #57/#58** |

R4 against R5 isolates the single variable: reduced motion on → fail, off → pass. Same OS, same Chrome, same build.

### 3.4 Points ruled out

| Hypothesis | Verdict | Evidence |
|---|---|---|
| PR #12 regression | No | `git diff dd62da6 7d2727d` is empty for globals.css, theme-toggle.tsx, theme.ts, layout.tsx and verify-web-app.mjs. Main run #58 fails the same way |
| React state not updated | No | `aria-pressed` flips correctly in the same read |
| DOM `data-theme` not updated | No | `toggle()` sets `document.documentElement.dataset.theme` synchronously in the click handler, and the read shows the new value |
| CSS variable not recalculated | No | R2: with no transition, `getComputedStyle` forces a synchronous, correct recalculation |
| Explicit transition on body/html, `startViewTransition`, inline style | No | None in `src/` or the compiled CSS (only `transition-colors` on nav links/cards, `animate-pulse` on skeletons) |
| Chrome version difference | No | Runner Chrome 158.0.8127.37 against local 158.0.8127.107 (same major). Local macOS reproduces once reduced motion is emulated |
| requestAnimationFrame / async rendering in app code | No | The theme path has none. The only frame dependency is Chrome's own transition timeline |
| Random flakiness | No | 2 out of 2 failures with identical values. Whether it passes depends on the environment, not on timing luck |

## 4. Why Linux (and local macOS) pass, and the macOS runner fails

| Environment | `prefers-reduced-motion` | Body transition | Result |
|---|---|---|---|
| Local Linux, Chrome 158 (main + PR) | `no-preference` (no OS setting) | `all 0s` (none) | 107/107 |
| Local macOS, Chrome 158 | `no-preference` (Reduce Motion off) | `all 0s` | 107/107 (R4) |
| GitHub `macos-26-arm64` runner | **`reduce`** (`reduceMotion -bool true` in image) | **`all 1e-05s`** | 106/107 |

The runner's operating system isn't really the cause. The cause is an accessibility preference that the runner image happens to turn on.

Also: this check has never run on a macOS runner before. The browser suites only run on `workflow_dispatch`, and the last manual runs before the theme check landed (2026-11-20) were #13/#16 on 2026-11-18. Runs #57 and #58 were its first CI runs, so it never passed in CI at all.

## 5. Product bug or test-only?

**The test failure is a test-synchronisation issue. It's triggered by a small, real CSS defect that users can't see.**

- **For users:** none visible. Someone with Reduce Motion on gets a 10 µs background transition that finishes on the next frame. The theme switch looks instant, and the stored choice and reload behaviour are correct.
- **The CSS is still wrong for what it means to do.** A rule meant to *reduce* motion *adds* a transition to every property of every element for those users. Every style change (theme toggle, hover, layout state) starts a transition and sends `transitionrun`/`transitionend` events across the whole tree, and `getComputedStyle` reads are stale for one frame. Nothing in `src/` listens for `transitionend`/`animationend`, so there's no functional fallout today.
- **The test has a latent weakness too.** It reads an animatable computed style right after a click, with no wait. Any future transition on `body` (for example a deliberate `transition-colors` on the page background) would break it on every platform.

## 6. Smallest safe fix (proposed, not applied)

**Recommended: one-line CSS change, which fixes the cause.**

`apps/dashboard/src/app/globals.css:118`

```diff
-    transition-duration: 0.01ms !important;
+    transition-duration: 0s !important;
```

- With a duration of 0, Chrome never starts a transition. Computed style updates synchronously, as it does with no preference, and the reduced-motion intent is fully kept.
- Safe because nothing in the app depends on `transitionend` (the usual reason for the `.01ms` trick).
- `animation-duration: .01ms` can stay. It only affects declared animations (`animate-pulse`), and `animation-name` defaults to `none`, so it doesn't create new animations.
- It requires changing theme-adjacent CSS, which this investigation was told not to do. **Needs approval.**

**Optional extra hardening (test, not needed for the fix):** in `verify-web-app.mjs`, after each toggle click, wait for the computed colour to change before reading it, for example
`await waitFor(\`getComputedStyle(document.body).backgroundColor !== ${JSON.stringify(light.bg)}\`, "dark background")`
(and the reverse for "back"). This protects the check from any future intended transition on `body`. On its own, without the CSS fix, it would hide the stale read rather than remove the extra transitions, so it shouldn't be the only change.

**Not recommended:**
- Forcing `prefers-reduced-motion: no-preference` in the harness or CI. It hides a real user configuration and leaves the CSS defect in place.
- Retrying or re-running the job. The failure is deterministic.
- Moving the browser job to Linux. That changes the environment instead of fixing anything, and the scripts hardcode the macOS Chrome path.

## 7. Regression tests required

1. **Theme check under reduced motion in `verify:web-app`.** Run the existing theme toggle sequence a second time with `Emulation.setEmulatedMedia({ features: [{ name: "prefers-reduced-motion", value: "reduce" }] })`, then clear it. This makes the macOS-runner condition reproducible on every machine and in Linux CI.
2. **No transitions created by the reduced-motion rule.** Under emulated `reduce`, assert `getComputedStyle(document.body).transitionDuration === "0s"`. Optionally also check one element that does declare `transition-colors` (a nav link) and assert `0s`. This guards the exact defect.
3. **Existing assertions unchanged.** Light default, Dark applies at once (`bg` changes in the first read after the click), persists across reload, Light restores, `localStorage['iw-theme'] === "light"`.
4. **CI confirmation.** One `workflow_dispatch` run of `Browser suites (manual)` on `macos-latest` with the fix. Expect `verify:web-app` at 107/107 (or 108+/108+ with the new checks) and no change to the other suites.

The regression check proven to fail before the fix is R5 in §3.3. It reproduces the CI failure exactly on a local machine.

## 8. Evidence index

- CI run #57: id 47095831261, job 144216412236 (PR branch `feature/breaks-today-consolidated`, 7d2727d)
- CI run #58: id 47099327647, job 144228619555 (`main`, dd62da6)
- Runner image: `macos-26-arm64` 20261123.0526; Chrome 158.0.8127.37 (release notes)
- Runner Reduce Motion: `actions/runner-images` `images/macos/scripts/build/configure-system.sh` (`defaults write com.apple.universalaccess reduceMotion -bool true`)
- Workflow: `.github/workflows/ci.yml` job `browser-suites` (`runs-on: macos-latest`, `workflow_dispatch` only)
- Local repro scripts and outputs: session scratchpad only (not committed). Nothing in the repository was modified apart from this report.

## 9. Decisions needed

- **D-1:** Approve the CSS fix (`transition-duration: 0s !important`), on its own branch rather than in PR #12.
- **D-2:** Approve regression checks 7.1 and 7.2 in `verify-web-app.mjs`, and optionally the wait-for-colour hardening.
- **D-3:** Whether PR #12 can merge with this known, pre-existing failure, given that main fails the same way.
