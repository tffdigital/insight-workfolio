#!/usr/bin/env python3
"""Static guarantees of .github/workflows/desktop-build.yml, above all of its manual build-only mode:
staging only, read-only token, no publishing path of any kind, signing key still mandatory, artifact verified
before upload. Run: python3 deploy/scripts/desktop-build-workflow-test.py (needs PyYAML). Exit 1 on failure."""
import pathlib
import re
import sys

import yaml

root = pathlib.Path(__file__).resolve().parents[2]
wf_dir = root / ".github/workflows"
load = lambda name: yaml.safe_load((wf_dir / name).read_text())
# Comments stripped: the header describes what the file must NOT contain.
build_text = "\n".join(l for l in (wf_dir / "desktop-build.yml").read_text().splitlines() if not l.lstrip().startswith("#"))
build = load("desktop-build.yml")
on = build.get("on", build.get(True))  # PyYAML reads the bare key `on` as True
failures = []


def check(msg, cond):
    print(("  PASS: " if cond else "  FAIL: ") + msg)
    if not cond:
        failures.append(msg)


# Triggers
check("manual trigger exists", "workflow_dispatch" in on)
check("manual run takes only version and macos_universal (no environment choice)",
      set((on["workflow_dispatch"] or {}).get("inputs", {})) == {"version", "macos_universal"})
check("manual run: version required", on["workflow_dispatch"]["inputs"]["version"].get("required") is True)
check("still callable by desktop-release.yml / desktop-publish.yml",
      set(on["workflow_call"]["inputs"]) == {"environment", "version", "macos_universal"})
check("no push/tag/schedule trigger", set(on) == {"workflow_dispatch", "workflow_call"})

# Permissions and environment
check("token is read-only", build.get("permissions") == {"contents": "read"})
check("no job widens permissions", all("permissions" not in j for j in build["jobs"].values()))
check("one job only (build)", list(build["jobs"]) == ["build"])
job = build["jobs"]["build"]
check("environment falls back to staging, never production",
      job["environment"] == "${{ inputs.environment || 'staging' }}")
check("WORKFOLIO_ENV matches the environment", job["env"]["WORKFOLIO_ENV"] == job["environment"])

# Nothing that can publish
steps = job["steps"]
uses = [s["uses"] for s in steps if "uses" in s]
check("only checkout/toolchain/cache/upload-artifact actions",
      all(re.match(r"(actions/(checkout|setup-node|upload-artifact)|pnpm/action-setup|dtolnay/rust-toolchain|Swatinem/rust-cache)@", u) for u in uses))
forbidden = re.compile(r"\b(ssh|scp|rsync|sftp|gh\s+release|gh\s+api|git\s+push|git\s+tag|curl\s+[^\n]*(-T|--upload-file|-X\s*(PUT|POST)))\b|DESKTOP_PUBLISH|DESKTOP_DOWNLOADS|desktop-publish\.sh|contents:\s*write")
check("no ssh/scp/rsync/release/tag/push/upload command or publishing credential anywhere",
      not forbidden.search(build_text))
secrets = set(re.findall(r"secrets\.([A-Z0-9_]+)", build_text))
check("secrets used are signing secrets only",
      all(re.match(r"(TAURI_SIGNING_|APPLE_|AZURE_)", s) for s in secrets) and "TAURI_SIGNING_PRIVATE_KEY" in secrets)

# Signing is still mandatory
first = steps[1]["run"]
check("build stops when the updater key pair is missing",
      'if [ -z "$WORKFOLIO_UPDATER_PUBKEY" ] || [ -z "$TAURI_SIGNING_PRIVATE_KEY" ]' in first and "exit 1" in first)
check("version must equal tauri.conf.json/package.json/Cargo.toml",
      all(x in first for x in ("tauri.conf.json", "package.json", "Cargo.toml")))

# Verification order: verify-desktop-artifact.mjs runs right before the upload, after both installer checks
names = [s.get("name", s.get("uses", "")) for s in steps]
i_verify = next(i for i, s in enumerate(steps) if "verify-desktop-artifact.mjs" in s.get("run", ""))
i_upload = next(i for i, s in enumerate(steps) if s.get("uses", "").startswith("actions/upload-artifact@"))
check("artifact verified before upload", i_verify == i_upload - 1)
check("installer version/arch checks run before", all(n in names[:i_verify] for n in ("Verify installer (macOS)", "Verify installer (Windows)")))
check("upload fails when nothing was built", steps[i_upload]["with"].get("if-no-files-found") == "error")
check("artifact name carries environment, version and os",
      steps[i_upload]["with"]["name"] == "desktop-${{ inputs.environment || 'staging' }}-${{ inputs.version }}-${{ matrix.os }}")

# Callers unchanged
pub = load("desktop-publish.yml")["jobs"]["build"]
check("desktop-publish.yml still builds production, universal", pub["with"] == {
    "environment": "production", "version": "${{ needs.guard.outputs.version }}", "macos_universal": True})
rel = load("desktop-release.yml")["jobs"]["build"]
check("desktop-release.yml still passes its chosen environment", rel["with"]["environment"] == "${{ inputs.environment }}")

print(f"desktop-build workflow test: {len(failures)} failed")
sys.exit(1 if failures else 0)
