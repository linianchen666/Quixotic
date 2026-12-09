const assert = require("node:assert/strict");
const { test } = require("node:test");
const { decide, readWorkspace } = require("./ci-changes.cjs");

const workspace = readWorkspace();
const server = workspace.find((pkg) => pkg.dir === "apps/server").name;
const route = (files, full = false) => decide(files, workspace, full).outputs;

test("server source and its runtime dependencies run in dedicated shards, never generic Test", () => {
  for (const file of [
    "apps/server/src/cloud/ConnectReachability.ts",
    "packages/provider-core/src/modelShortName.ts",
  ]) {
    const outputs = route([file]);
    assert.equal(outputs.test_server, true, file);
    assert.equal(outputs.build, true, file);
    const generic = outputs.test_packages.split(" ");
    assert.ok(!generic.includes(server), file);
    assert.ok(generic.includes("@t3tools/evals"), file);
    assert.ok(generic.includes("@t3tools/scripts"), file);
  }
});

test("web's build-only edge does not select either form of server testing", () => {
  const outputs = route(["apps/web/src/AppRoot.tsx"]);
  assert.equal(outputs.test_web, true);
  assert.equal(outputs.test_server, false);
  assert.ok(!outputs.test_packages.split(" ").includes(server));
});

test("implicit server inputs select the actual workspace package", () => {
  for (const file of [
    "scripts/lib/build-target-arch.ts",
    "docs/user/t3-connect-troubleshooting.md",
  ]) {
    const result = decide([file], workspace, false);
    assert.ok(result.affected.includes(server), file);
    assert.equal(result.outputs.test_server, true, file);
    assert.ok(!result.outputs.test_packages.split(" ").includes(server), file);
  }
});

test("full push, unknown paths and unavailable diffs keep the server and ordinary tests enabled", () => {
  for (const outputs of [route(["README.md"], true), route(["new-tool.config.mjs"]), route(null)]) {
    assert.equal(outputs.test_server, true);
    assert.equal(outputs.test, true);
    assert.equal(outputs.test_packages, "");
  }
});

test("unrelated documentation deliberately skips both forms of server testing", () => {
  const outputs = route(["docs/user/install.md"]);
  assert.equal(outputs.test_server, false);
  assert.equal(outputs.test, false);
});
