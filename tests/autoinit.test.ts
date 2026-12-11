import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoinit } from "../src/autoinit.ts";
import plugin from "../src/index.ts";

const fixture = async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "codegraph-autoinit-")));
  const root = join(base, "repo");
  const bin = join(base, "bin");
  await mkdir(root);
  await mkdir(bin);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "initial");
  await mkdir(join(root, "src"));
  const logFile = join(base, "calls");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: bin + ":" + process.env.PATH, CALLS: logFile };
  delete env.CODEGRAPH_DIR;
  delete env.CODEGRAPH_NO_WATCH;
  const cli = join(bin, "codegraph");
  await writeFile(cli, `#!/bin/sh
set -eu
test "$CODEGRAPH_TELEMETRY" = 0
case "$1" in
  init)
    if [ "$2" = "--help" ]; then printf '%s\\n' ' -y, --yes   --local-only '; exit 0; fi
    test "$2" = "--yes" && test "$3" = "--local-only" && test "$4" = "$PWD"
    test ! -t 0
    printf '%s\\n' "$PWD" >> "$CALLS"
    sleep 0.2
    if [ "\${FAIL_INIT:-0}" = 1 ]; then exit 8; fi
    mkdir .codegraph
    printf fixture > .codegraph/codegraph.db
    ;;
  status)
    test "$2" = "--json" && test "$3" = "$PWD"
    printf '{"initialized":true,"projectPath":"%s","indexPath":"%s/.codegraph","index":{"state":"%s"}}\\n' "$PWD" "$PWD" "\${INDEX_STATE:-complete}"
    ;;
  *) exit 9 ;;
esac
`, { mode: 0o700 });
  const run = (options: Partial<Parameters<typeof autoinit>[0]> = {}) =>
    autoinit({ root, directory: join(root, "src"), env, log: () => {}, ...options });
  const calls = async () => {
    try { return (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  };
  return { base, root, bin, env, git, run, calls, cli };
};

test("initializes once at Worktree root and skips existing index", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.run(), "initialized");
    assert.equal(await f.run(), "existing");
    assert.deepEqual(await f.calls(), [f.root]);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("two independent processes contend for one Worktree lock", async () => {
  const f = await fixture();
  try {
    const worker = new URL("./worker.ts", import.meta.url).pathname;
    const child = () => new Promise<string>((resolve, reject) => {
      const args = ("bun" in process.versions) ? [worker, f.root] : ["--experimental-strip-types", worker, f.root];
      const p = spawn(process.execPath, args, { env: f.env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = "";
      p.stdout.on("data", (c) => { out += c; });
      p.stderr.on("data", (c) => { err += c; });
      p.on("error", reject);
      p.on("close", (code) => code === 0 ? resolve(out.trim()) : reject(new Error(err)));
    });
    const results = await Promise.all([child(), child()]);
    assert.equal(results.filter((x) => x === "initialized").length, 1);
    assert.ok(results.every((x) => ["initialized", "busy", "existing"].includes(x)));
    assert.deepEqual(await f.calls(), [f.root]);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("linked Worktree has its own index and lock", async () => {
  const f = await fixture();
  try {
    const linked = join(f.base, "linked");
    f.git("worktree", "add", "-q", "-b", "linked", linked);
    assert.equal(await f.run(), "initialized");
    assert.equal(await f.run({ root: linked, directory: linked }), "initialized");
    assert.deepEqual(await f.calls(), [f.root, linked]);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("existing partial or symlink index is never repaired", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, ".codegraph"));
    assert.equal(await f.run(), "warning");
    await writeFile(join(f.root, ".codegraph/codegraph.db"), "fixture");
    assert.equal(await f.run({ env: { ...f.env, INDEX_STATE: "partial" } }), "warning");
    await rm(join(f.root, ".codegraph"), { recursive: true });
    await symlink(f.base, join(f.root, ".codegraph"));
    assert.equal(await f.run(), "warning");
    assert.deepEqual(await f.calls(), []);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("unsupported environment, wrong root and unloaded setup skip", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.run({ env: { ...f.env, CODEGRAPH_NO_WATCH: "1" } }), "skipped");
    assert.equal(await f.run({ env: { ...f.env, CODEGRAPH_DIR: ".other" } }), "skipped");
    assert.equal(await f.run({ root: f.base }), "skipped");
    assert.equal(await f.run({ directory: f.base }), "skipped");
    assert.equal(await f.run({ stopped: () => true }), "skipped");
    assert.equal(plugin.id, "opencode-codegraph-autoinit");
    assert.deepEqual(await f.calls(), []);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("failed child releases lock; preexisting lock is never removed", async () => {
  const f = await fixture();
  try {
    const lock = join(f.root, ".git/opencode-codegraph-autoinit.lock");
    await mkdir(lock);
    assert.equal(await f.run(), "busy");
    await rm(lock, { recursive: true });
    assert.equal(await f.run({ env: { ...f.env, FAIL_INIT: "1" } }), "warning");
    assert.equal(await f.run(), "initialized");
    assert.deepEqual(await f.calls(), [f.root, f.root]);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("missing required CLI flags do not trigger init", async () => {
  const f = await fixture();
  try {
    await writeFile(f.cli, "#!/bin/sh\nprintf '%s\\n' --yes\n", { mode: 0o700 });
    assert.equal(await f.run(), "warning");
    assert.deepEqual(await f.calls(), []);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});
