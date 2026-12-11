import { execFile, spawn } from "node:child_process";
import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, parse, relative, sep } from "node:path";

export type Result = "initialized" | "existing" | "busy" | "skipped" | "warning";
type Input = {
  root: string;
  directory: string;
  env?: NodeJS.ProcessEnv;
  stopped?: () => boolean;
  log?: (message: string) => void;
};
const LOCK = "opencode-codegraph-autoinit.lock";
const DATA = ".codegraph";

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code) : undefined;
}

async function entry(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function environment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, CODEGRAPH_TELEMETRY: "0" };
  // Ambient Git redirections and relative PATH entries must not select
  // another repository or an executable from the opened workspace.
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env.PATH = (source.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  return env;
}

function output(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(command, args, {
      cwd, env, encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.end();
  });
}

function within(root: string, directory: string) {
  const path = relative(root, directory);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
}

async function workspace(input: Input, env: NodeJS.ProcessEnv) {
  if (!isAbsolute(input.root) || !isAbsolute(input.directory)) return;
  const root = await realpath(input.root);
  const directory = await realpath(input.directory);
  const home = await realpath(homedir());
  if (root === home || root === parse(root).root || !within(root, directory)) return;
  // Conservative v0.1 scope: Linux and macOS, no WSL Windows-drive mounts.
  // CodeGraph can choose a different index directory on those mounts.
  if (!["linux", "darwin"].includes(process.platform) ||
      (process.platform === "linux" && /^\/mnt\/[a-z](\/|$)/i.test(root))) return;
  const marker = await entry(join(root, ".git"));
  if (!marker || (!marker.isDirectory() && !marker.isFile())) return;
  const git = (await output("git", ["rev-parse", "--show-toplevel", "--absolute-git-dir"], directory, env))
    .trimEnd().split("\n");
  if (git.length !== 2 || !git.every(isAbsolute)) return;
  if (await realpath(git[0]) !== root) return;
  const gitDir = await realpath(git[1]);
  if (!(await lstat(gitDir)).isDirectory()) return;
  // Verify a linked worktree's own metadata, not the common Git directory.
  return { root, gitDir };
}

// Presence only: never run a CodeGraph command against pre-existing data.
async function inspectExisting(root: string, warn: (s: string) => Result): Promise<Result | undefined> {
  const data = await entry(join(root, DATA));
  if (!data) return undefined;
  if (!data.isDirectory()) return warn("existing .codegraph is not a regular directory; left untouched");
  const db = await entry(join(root, DATA, "codegraph.db"));
  if (!db?.isFile() || db.size === 0) return warn("existing .codegraph has no regular nonempty database; left untouched");
  // Existence is not a statement about schema, completeness or health.
  return "existing";
}

// Called only after our own init child exits successfully. Upstream status
// can create or update .gitignore even when the database is opened read-only.
async function verifyNewIndex(root: string, env: NodeJS.ProcessEnv, warn: (s: string) => Result): Promise<Result> {
  if (await inspectExisting(root, warn) !== "existing") return "warning";
  try {
    const status = JSON.parse(await output("codegraph", ["status", "--json", root], root, env));
    if (status.initialized !== true || status.projectPath !== root ||
        status.indexPath !== join(root, DATA) || status.worktreeMismatch) {
      return warn("new CodeGraph identity or state is unverified");
    }
    if (status.rebuildInProgress === true) return "busy";
    if (status.index?.state !== "complete") return warn("new index is incomplete or unknown; no automatic repair");
    return "existing";
  } catch {
    return warn("new index status unavailable; no automatic repair");
  }
}

// Inspect this Worktree's index before permitting any CodeGraph CLI.
async function initializationGuard(root: string, env: NodeJS.ProcessEnv, warn: (s: string) => Result): Promise<Result | undefined> {
  const existing = await inspectExisting(root, warn);
  if (existing) return existing;
  try {
    const tracked = await output("git", ["ls-files", "-z", "--", DATA], root, env);
    if (tracked.length !== 0) return warn("Git index contains .codegraph paths; left untouched");
    // A staged deletion is absent from ls-files but is still a user deletion.
    const deleted = await output("git", ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "--diff-filter=D", "-z", "--", DATA], root, env);
    if (deleted.length !== 0) return warn("Git index contains staged .codegraph deletions; left untouched");
  } catch {
    return warn("Git tracked-path check failed; initialization skipped");
  }
  // Recheck filesystem after Git queries, still holding the Worktree lock.
  return inspectExisting(root, warn);
}

function initialize(root: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("codegraph", ["init", "--yes", "--local-only", root], {
      cwd: root, env, shell: false, stdio: "ignore",
    });
    let failed = false;
    child.once("error", () => { failed = true; });
    // close, not error, is the point at which the child has exited.
    child.once("close", (code, signal) => resolve(!failed && code === 0 && signal === null));
  });
}

export async function autoinit(input: Input): Promise<Result> {
  const log = input.log ?? ((s: string) => console.error("[codegraph-autoinit] " + s));
  const warn = (s: string): Result => { log(s); return "warning"; };
  const stopped = input.stopped ?? (() => false);
  const env = environment(input.env ?? process.env);
  if (!env.PATH || stopped()) return "skipped";
  // Unknown index directory or disabled watching can change CLI side effects.
  // In particular --yes installs Git sync hooks when watch is disabled.
  if (env.CODEGRAPH_DIR?.trim() || env.CODEGRAPH_NO_WATCH === "1") return "skipped";
  try {
    const scope = await workspace(input, env);
    if (!scope || stopped()) return "skipped";
    const { root, gitDir } = scope;
    const lock = join(gitDir, LOCK);
    try { await mkdir(lock, { mode: 0o700 }); }
    catch (error) {
      if (errorCode(error) === "EEXIST") return "busy";
      throw error;
    }
    try {
      if (stopped()) return "skipped";
      const after = await initializationGuard(root, env, warn);
      if (after) return after;
      let help: string;
      try { help = await output("codegraph", ["init", "--help"], root, env); }
      catch (error) {
        return errorCode(error) === "ENOENT" ? "skipped" : warn("CodeGraph CLI capability check failed");
      }
      if (!/(^|\s)--yes(?=\s|,|$)/m.test(help) ||
          !/(^|\s)--local-only(?=\s|,|$)/m.test(help)) return warn("CodeGraph CLI lacks required flags");
      if (stopped()) return "skipped";
      // Recheck both Git index and filesystem after the capability probe.
      const recheck = await initializationGuard(root, env, warn);
      if (recheck) return recheck;
      if (stopped()) return "skipped";
      log("initializing CodeGraph for current Worktree");
      if (!await initialize(root, env)) return warn("CodeGraph init failed; no automatic repair");
      const verified = await verifyNewIndex(root, env, warn);
      if (verified !== "existing") return warn("init exited successfully but completed index is not verified");
      log("CodeGraph initialization complete");
      return "initialized";
    } finally {
      // Only remove an empty directory; never recursively remove anything.
      // A hard-killed process leaves a conservative manual-recovery lock.
      try { await rmdir(lock); }
      catch { log("could not remove initialization lock; manual inspection required"); }
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "skipped";
    return warn("workspace or initialization state unavailable; no automatic repair");
  }
}
