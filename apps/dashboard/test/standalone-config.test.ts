// Standalone output is for the Docker image only. The systemd dashboard (deploy/systemd/workfolio-dashboard.service)
// runs `next start`, which Next does not support on a standalone build.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { NextConfig } from "next";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

/** next.config.ts reads the variable when it is loaded: a fresh copy of the module per value. */
async function load(value: string | undefined): Promise<NextConfig> {
  const before = process.env.WORKFOLIO_DASHBOARD_STANDALONE;
  if (value === undefined) delete process.env.WORKFOLIO_DASHBOARD_STANDALONE;
  else process.env.WORKFOLIO_DASHBOARD_STANDALONE = value;
  try {
    const mod = (await import(`../next.config.ts?standalone=${value}`)) as { default: (phase: string) => NextConfig };
    return mod.default("phase-production-server");
  } finally {
    if (before === undefined) delete process.env.WORKFOLIO_DASHBOARD_STANDALONE;
    else process.env.WORKFOLIO_DASHBOARD_STANDALONE = before;
  }
}

test("next.config: no standalone output unless the Docker build asks for it", async () => {
  const systemd = await load(undefined);
  assert.equal("output" in systemd || "outputFileTracingRoot" in systemd, false);
  assert.equal("output" in (await load("0")), false);
  const docker = await load("1");
  assert.equal(docker.output, "standalone");
  assert.equal(docker.outputFileTracingRoot, new URL("../../../", import.meta.url).pathname);
});

test("each deployment builds what it runs", () => {
  const dockerfile = read("apps/dashboard/Dockerfile");
  assert.match(dockerfile, /WORKFOLIO_DASHBOARD_STANDALONE=1/);
  assert.match(dockerfile, /CMD \["node", "server\.js"\]/);
  assert.match(read("deploy/systemd/workfolio-dashboard.service"), /^ExecStart=.*next start /m);
  for (const f of ["deploy/scripts/deploy.sh", "deploy/env/dashboard.env.example"]) assert.doesNotMatch(read(f), /WORKFOLIO_DASHBOARD_STANDALONE/, f);
});
