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
  const cliLog = join(base, "cli-calls");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: bin + ":" + process.env.PATH, CALLS: logFile, CLI_CALLS: cliLog };
  delete env.CODEGRAPH_DIR;
  delete env.CODEGRAPH_NO_WATCH;
  const cli = join(bin, "codegraph");
  await writeFile(cli, `#!/bin/sh
set -eu
test "$CODEGRAPH_TELEMETRY" = 0
printf '%s %s\\n' "$1" "$2" >> "$CLI_CALLS"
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
    # Model upstream validateDirectory()/ensureGitignore() writes.
    printf 'status-side-effect' > .codegraph/.gitignore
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
  const cliCalls = async () => {
    try { return (await readFile(cliLog, "utf8")).trim().split("\n").filter(Boolean); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  };
  return { base, root, bin, env, git, run, calls, cli, cliCalls };
};

test("initializes once at Worktree root and skips existing index", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.run(), "initialized");
    assert.deepEqual(await f.cliCalls(), ["init --help", "init --yes", "status --json"]);
    assert.equal(await readFile(join(f.root, ".codegraph/.gitignore"), "utf8"), "status-side-effect");
    assert.equal(await f.run(), "existing");
    assert.deepEqual(await f.calls(), [f.root]);
    assert.deepEqual(await f.cliCalls(), ["init --help", "init --yes", "status --json"]);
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

test("existing data, incomplete DB and symlinks never invoke any CodeGraph CLI", async () => {
  const f = await fixture();
  try {
    const data = join(f.root, ".codegraph");
    const db = join(data, "codegraph.db");
    const ignore = join(data, ".gitignore");
    await mkdir(data);
    assert.equal(await f.run(), "warning");
    await writeFile(db, "");
    assert.equal(await f.run(), "warning");
    // A nonempty DB is only evidence of presence, even if corrupt or partial.
    await writeFile(db, "fixture-partial");
    assert.equal(await f.run({ env: { ...f.env, INDEX_STATE: "partial" } }), "existing");
    assert.equal(await readFile(db, "utf8"), "fixture-partial");
    await assert.rejects(readFile(ignore), { code: "ENOENT" });
    await writeFile(ignore, "user-owned ignore");
    assert.equal(await f.run(), "existing");
    assert.equal(await readFile(ignore, "utf8"), "user-owned ignore");
    assert.equal(await readFile(db, "utf8"), "fixture-partial");
    await rm(db);
    await symlink(ignore, db);
    assert.equal(await f.run(), "warning");
    assert.equal(await readFile(ignore, "utf8"), "user-owned ignore");
    await rm(data, { recursive: true });
    await writeFile(data, "user-owned file");
    assert.equal(await f.run(), "warning");
    assert.equal(await readFile(data, "utf8"), "user-owned file");
    await rm(data);
    await symlink(f.base, data);
    assert.equal(await f.run(), "warning");
    assert.deepEqual(await f.calls(), []);
    assert.deepEqual(await f.cliCalls(), []);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("fresh init still verifies completion and does not retry an incomplete index", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.run({ env: { ...f.env, INDEX_STATE: "partial" } }), "warning");
    assert.deepEqual(await f.cliCalls(), ["init --help", "init --yes", "status --json"]);
    assert.equal(await f.run(), "existing");
    assert.deepEqual(await f.cliCalls(), ["init --help", "init --yes", "status --json"]);
    assert.deepEqual(await f.calls(), [f.root]);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("tracked .codegraph deletion, unstaged or staged, is never recreated", async () => {
  const f = await fixture();
  try {
    const data = join(f.root, ".codegraph");
    await mkdir(data);
    await writeFile(join(data, ".gitignore"), "tracked\n");
    f.git("add", "--", ".codegraph");
    f.git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "track index metadata");
    await rm(data, { recursive: true });
    for (const staged of [false, true]) {
      if (staged) f.git("add", "-u", "--", ".codegraph");
      const index = await readFile(join(f.root, ".git/index"));
      const state = f.git("status", "--porcelain=v1", "-z");
      assert.equal(await f.run(), "warning");
      assert.deepEqual(await readFile(join(f.root, ".git/index")), index);
      assert.deepEqual(f.git("status", "--porcelain=v1", "-z"), state);
      await assert.rejects(readFile(join(data, ".gitignore")), { code: "ENOENT" });
      assert.deepEqual(await f.cliCalls(), []);
    }
    assert.deepEqual(await f.calls(), []);
  } finally { await rm(f.base, { recursive: true, force: true }); }
});

test("Git tracked-path query failure is fail-closed", async () => {
  const f = await fixture();
  try {
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    await writeFile(join(f.bin, "git"), '#!/bin/sh\nif [ "$1" = ls-files ]; then exit 17; fi\nexec "$REAL_GIT" "$@"\n', { mode: 0o700 });
    assert.equal(await f.run({ env: { ...f.env, REAL_GIT: realGit } }), "warning");
    assert.deepEqual(await f.cliCalls(), []);
    assert.deepEqual(await f.calls(), []);
    await assert.rejects(readFile(join(f.root, ".codegraph/codegraph.db")), { code: "ENOENT" });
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
