import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { resolveDoubaoCliCommand } from "../../lib/adapters/doubao/cli-paths.js";
import { createDoubaoCliInstaller } from "../../lib/services/setup/doubao-installer.js";

test("Windows npm 安装的 doubao.cmd 经 Node 启动官方入口", () => {
  const dir = "C:\\Users\\Test User\\AppData\\Roaming\\npm";
  const entry = dir + "\\node_modules\\@bytedance\\doubao-cli\\scripts\\run.cjs";
  assert.deepEqual(resolveDoubaoCliCommand({
    env: { Path: dir }, homeDir: "C:\\Users\\Test User", platform: "win32", nodePath: "node.exe", cliArgs: ["--version"],
    existsFile: file => file === dir + "\\doubao.cmd" || file === entry,
  }), { command: "node.exe", args: [entry, "--version"], found: true });
});

test("豆包安装器在 npm 缺失或指定路径无效时不修改系统", () => {
  const env = {};
  const job = createDoubaoCliInstaller({
    env, includeStandardFallbacks: false, existsFile: () => false,
    runCli: () => assert.fail("不应启动 CLI"), invalidate() {},
  });
  assert.equal(job.status().stage, "idle");
  assert.match(job.start().message, /未找到 npm/);
  env.DSH_DOUBAO_BIN = "/missing/bin";
  assert.match(job.start().message, /DSH_DOUBAO_BIN/);
});

test("豆包安装器通过隔离 npm 验证安装参数、防重、下载进度、失败重试及版本检测", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "conch cli test-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const bin = join(root, "bin");
  const win = process.platform === "win32";
  const npmCli = join(win ? bin : join(root, "lib"), "node_modules", "npm", "bin", "npm-cli.js");
  mkdirSync(dirname(npmCli), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, win ? "npm.cmd" : "npm"), "");
  writeFileSync(npmCli, `
    const fs = require("node:fs");
    const env = process.env;
    if (process.argv[2] === "prefix") { console.log(env.DEMO_ROOT); process.exit(0); }
    fs.appendFileSync(env.DEMO_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
    process.stderr.write("\\r 42 65.9M   4");
    setTimeout(() => {
      process.stderr.write("2 27.6M  0 0  0  0");
      if (env.DEMO_FAIL) {
        process.stderr.write("EACCES mock-sensitive-output");
        process.exitCode = 1;
      }
    }, 10);
    const timer = setInterval(() => {
      if (fs.existsSync(env.DEMO_FINISH)) clearInterval(timer);
    }, 20);
    setTimeout(() => clearInterval(timer), 5000).unref();
  `);
  const env = { PATH: bin, DEMO_ROOT: root, DEMO_LOG: join(root, "log"), DEMO_FINISH: join(root, "finish"),
    DEMO_FAIL: "1", ...(win ? { SystemRoot: process.env.SystemRoot } : {}) };
  let valid = false;
  let installed = false;
  const job = createDoubaoCliInstaller({
    env, homeDir: root, nodePath: process.execPath, includeStandardFallbacks: false,
    existsFile: file => (file.startsWith(root) && existsSync(file)) ||
      (installed && file === join(bin, win ? "doubao.exe" : "doubao")),
    runCli: async args => {
      assert.deepEqual(args, ["--version"]);
      return { code: 0, stdout: valid ? "doubao 2.42.1" : "unknown", stderr: "", timedOut: false };
    },
    invalidate() {},
  });
  async function until(done) {
    for (let n = 0; n < 500 && !done(); n++) await wait(10);
    assert.ok(done(), JSON.stringify(job.status()));
  }
  assert.equal(job.start().stage, "checking");
  await until(() => job.status().downloadPercent === 42);
  assert.equal(job.start().stage, "installing");
  writeFileSync(env.DEMO_FINISH, "");
  await until(() => !job.running());
  assert.match(job.status().message, /写入权限/);
  assert.doesNotMatch(JSON.stringify(job.status()), /mock-sensitive/);
  delete env.DEMO_FAIL;
  job.start();
  await until(() => !job.running());
  assert.match(job.status().message, /未能验证/);
  valid = true;
  job.start();
  await until(() => !job.running());
  assert.equal(job.status().stage, "done");
  installed = true;
  assert.equal(job.start().stage, "verifying");
  await until(() => !job.running());
  const calls = readFileSync(env.DEMO_LOG, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(calls, Array(3).fill(["install", "-g", "@bytedance/doubao-cli", "--foreground-scripts"]));
});
