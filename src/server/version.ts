import type { FastifyInstance } from "fastify";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { rename, mkdtemp, readFile, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { apiSuccess } from "../shared/api";
import { makeAuthenticate, requireCurrentUser } from "./auth";
import type { UserRole } from "./auth";
import type { AppConfig } from "./config";
import type { Database } from "./db";
import {
  assertCanAddMarkdownNotes,
  ensureUserGitWorkspace,
  normalizeApiPath,
  getFileVersion,
  readEmptyFolderPaths,
  removeEmptyFolderPath,
  resolveWorkspacePath,
  type WorkspacePath,
  writeEmptyFolderPaths,
  WorkspaceError
} from "./workspace";

const execFileAsync = promisify(execFile);
const gitMaxBuffer = 20 * 1024 * 1024;
const gitGlobalOptions = ["-c", "core.quotepath=false"];
const protectedPathSegments = new Set([".git", ".notes-meta"]);

type Scope = { paths?: unknown; all?: unknown };
type CommitBody = Scope & {
  message?: unknown;
};

type ShowQuery = {
  paths?: string | string[];
  path?: string;
  limit?: string;
  cursor?: string;
  format?: string;
  maxBytes?: string;
  commit?: unknown;
  commitSha?: unknown;
};

type RestoreBody = {
  dryRun?: boolean;
  commit?: unknown;
  commitSha?: unknown;
  path?: unknown;
  type?: unknown;
};

type GitStatusChange = {
  path: string;
  changeType: "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked" | "unknown";
  indexStatus: string;
  worktreeStatus: string;
  oldPath?: string;
};

type RestoreType = "file" | "folder";

export function registerVersionRoutes(app: FastifyInstance, config: AppConfig, db: Database): void {
  const authenticate = makeAuthenticate(config, db);

  app.get<{ Querystring: ShowQuery }>(
    "/api/version/status",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      return apiSuccess({
        changes: await statusDetails(userWorkspacePath, request.query)
      });
    }
  );

  app.get<{ Querystring: ShowQuery }>(
    "/api/version/diff",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      return apiSuccess({
        ...(await workspaceDiff(userWorkspacePath, request.query))
      });
    }
  );

  app.post<{ Body: CommitBody }>(
    "/api/version/commit",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      rejectUnknown(request.body, ["message", "all", "paths"]);
      const message = readCommitMessage(request.body);
      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      return apiSuccess(await commitWorkspace(userWorkspacePath, message, request.body));
    }
  );

  app.get<{ Querystring: ShowQuery }>(
    "/api/version/history",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      return apiSuccess({
        ...(await getGitHistory(userWorkspacePath, request.query))
      });
    }
  );

  app.get<{ Querystring: ShowQuery }>(
    "/api/version/show",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const requestedCommitSha = readCommitSha(request.query);
      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const commitSha = await resolveCommitSha(userWorkspacePath, requestedCommitSha);

      return apiSuccess({
        show: await getGitCommitDetail(userWorkspacePath, commitSha, request.query)
      });
    }
  );

  app.post<{ Body: Scope & { dryRun?: boolean } }>(
    "/api/version/discard",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      rejectUnknown(request.body, ["all", "paths", "dryRun"]);
      const selected = await readScope(userWorkspacePath, request.body);
      const paths = await changedPaths(userWorkspacePath, selected);
      if (request.body.dryRun === true) return apiSuccess({ ok: true, paths, dryRun: true });
      if (request.body.dryRun !== undefined && request.body.dryRun !== false)
        throw new WorkspaceError("VALIDATION_ERROR", "dryRun must be boolean.");
      const headFolders = await readEmptyFolderPathsFromCommit(userWorkspacePath, "HEAD");
      if (!selected) {
        if (await hasHeadCommit(userWorkspacePath))
          await runGit(userWorkspacePath, ["reset", "--hard", "HEAD"]);
        await runGit(userWorkspacePath, ["clean", "-fd"]);
        for (const folder of headFolders)
          await mkdir(resolveWorkspacePath(userWorkspacePath, folder).absolutePath, {
            recursive: true
          });
      } else {
        for (const target of selected) {
          const location = resolveWorkspacePath(userWorkspacePath, target);
          if (
            (await getCommitObjectType(userWorkspacePath, "HEAD", location.relativePath)) ||
            headFolders.some((folder) => isApiPathWithin(folder, target))
          ) {
            await restoreFromHistory(userWorkspacePath, user.role, "HEAD", target);
          } else {
            await rm(location.absolutePath, { recursive: true, force: true });
            await removeEmptyFolderPath(userWorkspacePath, target, { includeChildren: true });
          }
        }
      }
      return apiSuccess({ ok: true, paths, dryRun: false });
    }
  );

  app.post<{ Body: { path: string } }>(
    "/api/version/revert",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) return;
      const target = request.body?.path;
      if (typeof target !== "string" || !target.endsWith(".md"))
        throw new WorkspaceError("PATH_INVALID", "Expected a Markdown note path.");
      const workspace = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      return apiSuccess({
        restored: await restoreFromHistory(workspace, user.role, "HEAD", target, "file")
      });
    }
  );

  app.post<{ Body: RestoreBody }>(
    "/api/version/restore",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      rejectUnknown(request.body, ["commit", "commitSha", "path", "type", "dryRun"]);
      const restoreRequest = readRestoreBody(request.body);
      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const commitSha = await resolveCommitSha(userWorkspacePath, restoreRequest.commitSha);
      if (request.body.dryRun !== undefined && typeof request.body.dryRun !== "boolean")
        throw new WorkspaceError("VALIDATION_ERROR", "Invalid dryRun.");
      if (request.body.dryRun) {
        const scope = resolveWorkspacePath(userWorkspacePath, restoreRequest.path);
        const snapshot = (await listFilesInCommit(userWorkspacePath, commitSha, scope.relativePath))
          .filter((p) => !hasProtectedPathSegment(p))
          .map(gitPathToApiPath);
        const folders = (await readEmptyFolderPathsFromCommit(userWorkspacePath, commitSha)).filter(
          (p) => isApiPathWithin(p, scope.apiPath)
        );
        if (!snapshot.length && !folders.length && scope.apiPath !== "/")
          throw new WorkspaceError("PATH_NOT_FOUND", "Path not found in commit.", 404);
        const objectType = await getCommitObjectType(
          userWorkspacePath,
          commitSha,
          scope.relativePath
        );
        if (
          restoreRequest.type &&
          restoreRequest.type !== inferRestoreType(objectType, folders.length > 0)
        )
          throw new WorkspaceError(
            "PATH_INVALID",
            "Restore type does not match the committed path."
          );
        const paths = new Set([scope.apiPath, ...snapshot, ...folders]);
        async function visit(p: string) {
          const info = await stat(resolveWorkspacePath(userWorkspacePath, p).absolutePath).catch(
            (error) => {
              if (isNodeError(error, "ENOENT")) return null;
              throw error;
            }
          );
          if (!info) return;
          paths.add(p);
          if (info.isDirectory())
            for (const entry of await readdir(
              resolveWorkspacePath(userWorkspacePath, p).absolutePath
            ))
              if (!protectedPathSegments.has(entry)) await visit(path.posix.join(p, entry));
        }
        await visit(scope.apiPath);
        return apiSuccess({ paths: [...paths].sort() });
      }
      const restored = await restoreFromHistory(
        userWorkspacePath,
        user.role,
        commitSha,
        restoreRequest.path,
        restoreRequest.type
      );

      return apiSuccess({
        restored
      });
    }
  );
}

function rejectUnknown(input: object | undefined, allowed: string[]) {
  if (input && Object.keys(input).some((key) => !allowed.includes(key)))
    throw new WorkspaceError("VALIDATION_ERROR", "Unknown request parameter.");
}

async function readScope(workspace: string, scope?: Scope): Promise<string[] | undefined> {
  if (scope?.all === true && scope.paths === undefined) return undefined;
  if (
    (scope?.all !== false && scope?.all !== undefined) ||
    !Array.isArray(scope?.paths) ||
    !scope.paths.length
  ) {
    throw new WorkspaceError("VALIDATION_ERROR", "Supply paths or all: true.");
  }
  const paths = new Set<string>();
  for (const item of scope.paths) {
    if (typeof item === "object" && item !== null) {
      rejectUnknown(item, ["path", "fileVersion"]);
      if (typeof item.fileVersion !== "string" || !/^[0-9a-f]{64}$/.test(item.fileVersion))
        throw new WorkspaceError("VERSION_INVALID", "Expected the reviewed version for this note.");
    }
    const target = typeof item === "string" ? item : item?.path;
    if (typeof target !== "string")
      throw new WorkspaceError("VALIDATION_ERROR", "Expected an absolute workspace path.");
    const resolved = resolveWorkspacePath(workspace, target);
    if (resolved.apiPath === "/")
      throw new WorkspaceError("VALIDATION_ERROR", "Use all: true for the workspace root.");
    if (
      item?.fileVersion !== undefined &&
      item.fileVersion !==
        (await readFile(resolved.absolutePath, "utf8")
          .then(getFileVersion)
          .catch((error) => {
            if (isNodeError(error, "ENOENT") || isNodeError(error, "EISDIR")) return null;
            throw error;
          }))
    ) {
      throw new WorkspaceError("EDIT_CONFLICT", "Selected file changed.", 409);
    }
    paths.add(resolved.apiPath);
  }
  return [...paths];
}

export async function changedPaths(workspace: string, selected?: string[]) {
  const changes = await getGitStatusChanges(workspace);
  const oldFolders = await readEmptyFolderPathsFromCommit(workspace, "HEAD");
  const currentFolders = await readEmptyFolderPaths(workspace);
  const paths = new Set(
    changes
      .flatMap((c) => [c.path, ...(c.oldPath ? [c.oldPath] : [])])
      .filter((p) => !hasProtectedPathSegment(p))
  );
  for (const folder of [...oldFolders, ...currentFolders]) {
    if (oldFolders.includes(folder) !== currentFolders.includes(folder)) paths.add(folder);
  }
  return [...paths]
    .filter((p) => !selected || selected.some((target) => isApiPathWithin(p, target)))
    .sort();
}

export async function commitWorkspace(workspace: string, message: string, scope: Scope) {
  const selected = await readScope(workspace, scope);
  const files = await changedPaths(workspace, selected);
  if (!files.length || selected?.some((target) => !files.some((p) => isApiPathWithin(p, target))))
    throw new WorkspaceError("NO_CHANGES_TO_COMMIT", "No changes to commit.", 409);
  const dir = await mkdtemp(path.join(tmpdir(), "notes-commit-"));
  const index = path.join(dir, "index");
  const git = (args: string[]) => runGit(workspace, args, [0], index);
  try {
    const head = (await hasHeadCommit(workspace))
      ? (await git(["rev-parse", "HEAD"])).trim()
      : undefined;
    if (head) await git(["read-tree", head]);
    const changes = await getGitStatusChanges(workspace);
    const targets = changes
      .flatMap((c) => [c.path, ...(c.oldPath ? [c.oldPath] : [])])
      .filter((p) => files.includes(p))
      .map((p) => p.slice(1));
    if (!selected) await git(["add", "-A"]);
    else {
      if (targets.length) await git(["add", "-A", "--", ...targets]);
      const oldFolders = await readEmptyFolderPathsFromCommit(workspace, "HEAD");
      const current = await readEmptyFolderPaths(workspace);
      const inScope = (p: string) => selected.some((target) => isApiPathWithin(p, target));
      const merged = [...oldFolders.filter((p) => !inScope(p)), ...current.filter(inScope)].sort(
        (a, b) => a.localeCompare(b)
      );
      // A file commit can change whether an ancestor is empty.
      for (const parent of new Set([...oldFolders, ...current])) {
        if (!selected.some((target) => target.startsWith(parent + "/"))) continue;
        const tracked = await git(["ls-files", "-z", "--", parent.slice(1)]);
        const empty = !tracked && !merged.some((p) => p.startsWith(parent + "/"));
        const index = merged.indexOf(parent);
        if (index !== -1 && !empty) merged.splice(index, 1);
        if (index === -1 && empty && current.includes(parent)) merged.push(parent);
      }
      merged.sort((a, b) => a.localeCompare(b));
      if (JSON.stringify(merged) !== JSON.stringify(oldFolders)) {
        const temp = path.join(dir, "folders.json");
        await writeFile(temp, JSON.stringify(merged, null, 2) + "\n");
        const blob = (await git(["hash-object", "-w", temp])).trim();
        await git([
          "update-index",
          "--add",
          "--cacheinfo",
          "100644",
          blob,
          ".notes-meta/folders.json"
        ]);
      }
    }
    const tree = (await git(["write-tree"])).trim();
    const sha = (
      await git([
        "-c",
        "user.name=Cloud Markdown Notes",
        "-c",
        "user.email=notes@example.invalid",
        "commit-tree",
        tree,
        ...(head ? ["-p", head] : []),
        "-m",
        message
      ])
    ).trim();
    await git(["update-ref", "HEAD", sha, head ?? "0".repeat(40)]);
    await runGit(workspace, ["read-tree", sha]);
    return {
      commit: { sha, message },
      files,
      remainingChanges: (await changedPaths(workspace)).length
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function dirtyTimes(workspace: string): Promise<Record<string, string | null>> {
  try {
    return JSON.parse(await readFile(path.join(workspace, ".git", "notes-dirty-times"), "utf8"));
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return {};
    throw error;
  }
}
export async function recordDirtyTimes(workspace: string, before: string[]) {
  const prior = new Set(before);
  const known = await dirtyTimes(workspace);
  const after = await changedPaths(workspace);
  const now = new Date().toISOString();
  const next = Object.fromEntries(after.map((p) => [p, known[p] ?? (prior.has(p) ? null : now)]));
  const destination = path.join(workspace, ".git", "notes-dirty-times");
  await writeFile(destination + ".tmp", JSON.stringify(next));
  await rename(destination + ".tmp", destination);
}
async function statusDetails(workspace: string, query: ShowQuery) {
  const known = await dirtyTimes(workspace);
  const changes = (await getGitStatusChanges(workspace)).filter(
    (c) => !hasProtectedPathSegment(c.path)
  );
  const all = await changedPaths(workspace);
  const old = await readEmptyFolderPathsFromCommit(workspace, "HEAD");
  for (const p of all)
    if (!changes.some((c) => c.path === p))
      changes.push({
        path: p,
        changeType: old.includes(p) ? "deleted" : "untracked",
        indexStatus: " ",
        worktreeStatus: old.includes(p) ? "D" : "?"
      });
  const scope = queryPaths(query);
  return Promise.all(
    changes
      .filter((c) => matchesPaths(c.path, scope))
      .map(async (c) => {
        const location = path.join(workspace, c.path.slice(1));
        const info = await stat(location).catch((error) => {
          if (isNodeError(error, "ENOENT")) return null;
          throw error;
        });
        return {
          ...c,
          lastModified: info?.mtime.toISOString() ?? null,
          firstUncommittedAt: known[c.path] ?? null
        };
      })
  );
}

async function getGitStatusChanges(userWorkspacePath: string): Promise<GitStatusChange[]> {
  const output = await runGit(userWorkspacePath, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "-z"
  ]);

  return parseGitStatusOutput(output);
}

function queryPaths(query: ShowQuery): string[] {
  return (Array.isArray(query.paths) ? query.paths : query.paths ? [query.paths] : []).map(
    normalizeApiPath
  );
}
function matchesPaths(p: string, paths: string[]) {
  return !paths.length || paths.some((target) => isApiPathWithin(p, target));
}
function integerOption(value: string | undefined, fallback: number, max: number) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new WorkspaceError("VALIDATION_ERROR", "Numeric option outside supported range.");
  return n;
}
function diffOptions(query: ShowQuery) {
  const format = query.format ?? "stat";
  if (!["stat", "names", "patch"].includes(format))
    throw new WorkspaceError("VALIDATION_ERROR", "Expected stat, names or patch.");
  const filter = queryPaths(query);
  const paths = filter.includes("/") ? [] : filter.map((p) => p.slice(1));
  return {
    format,
    options:
      format === "stat"
        ? ["--numstat", "-z", "--shortstat"]
        : ["--patch", "--src-prefix=/", "--dst-prefix=/"],
    paths,
    maxBytes: integerOption(query.maxBytes, 65536, 1048576)
  };
}
function clip(text: string, limit: number) {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return { diff: text, truncated: false };
  let end = limit;
  while (end > 0 && (bytes[end] & 192) === 128) end--;
  return { diff: bytes.subarray(0, end).toString(), truncated: true };
}
async function workspaceDiff(workspace: string, query: ShowQuery) {
  const { format, maxBytes } = diffOptions(query);
  const files = (await getGitStatusChanges(workspace))
    .filter((c) => matchesPaths(c.path, queryPaths(query)))
    .map((c) => ({ path: c.path, status: c.changeType }));
  const text =
    format === "names" ? files.map((f) => f.path).join("\n") : await getGitDiff(workspace, query);
  return { ...clip(text, maxBytes), files, format };
}
async function boundedGitDiff(cwd: string, args: string[], budget: number, allowed = [0]) {
  const child = spawn("git", [...gitGlobalOptions, ...args], {
    cwd,
    env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
    stdio: ["ignore", "pipe", "ignore"]
  });
  const chunks: Buffer[] = [];
  // A numstat rename stores its counts before two Linux paths (up to 4096 bytes each).
  // Read the complete boundary record before formatting and clipping the displayed text.
  const isStat = args.includes("--numstat");
  let remaining = budget + (isStat ? 2 * 4096 + 64 : 4);
  child.stdout.on("data", (data: Buffer) => {
    if (remaining > 0) {
      const part = data.subarray(0, remaining);
      chunks.push(part);
      remaining -= part.length;
    }
  });
  const [code] = await once(child, "close");
  if (!allowed.includes(code)) throw new Error("Unable to read Git differences.");
  const output = Buffer.concat(chunks).toString("utf8");
  if (isStat) return formatDiffStat(output);
  // Git applies the requested prefixes to patch headers but omits them in rename/copy metadata.
  return output.replace(/^(rename from |rename to |copy from |copy to )("?)/gm, "$1$2/");
}

// With -z, Git separates paths with NUL. Renames have an empty path followed by both names.
function formatDiffStat(output: string) {
  const fields = output.split("\0");
  const lines: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const record = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]);
    if (!record) {
      // The trailing field holds Git's shortstat summary (or a partial record at the byte limit).
      if (fields[i]) lines.push(fields[i]);
      continue;
    }
    const [, added, removed, path] = record;
    let label = "/" + path;
    if (!path && i + 1 < fields.length) {
      const from = fields[++i];
      const to = fields[++i] ?? "";
      label = from === "/dev/null" ? "/dev/null => /" + to : "/" + from + " => /" + to;
    }
    lines.push(label + " | " + (added === "-" ? "binary" : "+" + added + " -" + removed));
  }
  return lines.join("\n");
}

async function getGitDiff(userWorkspacePath: string, query: ShowQuery): Promise<string> {
  const { options, paths, maxBytes } = diffOptions(query);
  const parts: string[] = [];
  const cachedDiff = await boundedGitDiff(
    userWorkspacePath,
    ["diff", "--cached", ...options, "--", ...paths],
    maxBytes
  );
  const workingTreeDiff = await boundedGitDiff(
    userWorkspacePath,
    ["diff", ...options, "--", ...paths],
    maxBytes
  );

  if (cachedDiff) {
    parts.push(cachedDiff.trimEnd());
  }

  if (workingTreeDiff) {
    parts.push(workingTreeDiff.trimEnd());
  }

  let remaining = maxBytes - Buffer.byteLength(parts.join("\n"));
  for (const filePath of await listUntrackedFiles(userWorkspacePath)) {
    if (remaining < 0) break;
    if (!matchesPaths(gitPathToApiPath(filePath), queryPaths(query))) continue;
    const untrackedDiff = await boundedGitDiff(
      userWorkspacePath,
      ["diff", "--no-index", ...options, "--", "/dev/null", filePath],
      remaining,
      [0, 1]
    );
    if (untrackedDiff) {
      parts.push(untrackedDiff.trimEnd());
      remaining -= Buffer.byteLength(untrackedDiff.trimEnd()) + 1;
    }
  }

  return parts.join("\n");
}

async function listUntrackedFiles(userWorkspacePath: string): Promise<string[]> {
  const output = await runGit(userWorkspacePath, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z"
  ]);

  return output.split("\0").filter(Boolean);
}

async function getGitHistory(userWorkspacePath: string, query: ShowQuery) {
  const limit = integerOption(query.limit, 30, 200);
  const target = query.path ? normalizeApiPath(query.path) : "/";
  if (!(await hasHeadCommit(userWorkspacePath))) {
    return { commits: [], nextCursor: null };
  }
  const cursor = query.cursor ? await resolveCommitSha(userWorkspacePath, query.cursor) : undefined;
  const output = await runGit(userWorkspacePath, [
    "log",
    "--date=iso-strict",
    "--pretty=format:%H%x00%cI%x00%s%x1e",
    "-n",
    String(limit + 1),
    ...(cursor ? [cursor] : []),
    "--",
    ...(target === "/" ? [] : [target.slice(1)])
  ]);

  const entries = output
    .split("\x1e")
    .map((record) => record.trimStart())
    .filter(Boolean)
    .map((record) => {
      const [sha, committedAt, message] = record.split("\0");
      return {
        sha,
        message,
        committedAt
      };
    });
  const commits = await Promise.all(
    entries.slice(0, limit).map(async (entry) => ({
      ...entry,
      files: await commitFiles(userWorkspacePath, entry.sha, [])
    }))
  );
  return { commits, nextCursor: entries[limit]?.sha ?? null };
}

async function commitFiles(workspace: string, sha: string, paths: string[]) {
  const raw = await runGit(workspace, [
    "diff-tree",
    "--root",
    "--no-commit-id",
    "-r",
    "--no-renames",
    "--name-status",
    "-z",
    sha,
    "--",
    ...paths
  ]);
  const parts = raw.split("\0"),
    files = [];
  for (let i = 0; i + 1 < parts.length; i += 2)
    files.push({ path: gitPathToApiPath(parts[i + 1]), status: parts[i] });
  return files;
}
async function getGitCommitDetail(userWorkspacePath: string, commitSha: string, query: ShowQuery) {
  const { options, paths, maxBytes, format } = diffOptions(query);
  const [metadata, files, diff] = await Promise.all([
    runGit(userWorkspacePath, [
      "show",
      "--no-patch",
      "--date=iso-strict",
      "--pretty=format:%H%x00%cI%x00%s",
      commitSha
    ]),
    commitFiles(userWorkspacePath, commitSha, paths),
    format === "names"
      ? ""
      : boundedGitDiff(
          userWorkspacePath,
          ["show", "--format=", ...options, "--find-renames", commitSha, "--", ...paths],
          maxBytes
        )
  ]);
  const [sha, committedAt, message] = metadata.split("\0");

  return {
    commit: {
      sha,
      message,
      committedAt
    },
    ...clip(
      format === "names" ? files.map((file) => file.path).join("\n") : diff.trimEnd(),
      maxBytes
    ),
    format,
    files
  };
}

async function restoreFromHistory(
  userWorkspacePath: string,
  userRole: UserRole,
  commitSha: string,
  apiPath: string,
  requestedType?: RestoreType
) {
  const workspacePath = resolveWorkspacePath(userWorkspacePath, apiPath);
  const commitEmptyFolderPaths = await readEmptyFolderPathsFromCommit(userWorkspacePath, commitSha);
  const objectType = await getCommitObjectType(
    userWorkspacePath,
    commitSha,
    workspacePath.relativePath
  );
  const metadataHasFolder = commitEmptyFolderPaths.some((folderPath) =>
    isApiPathWithin(folderPath, workspacePath.apiPath)
  );
  const inferredType = inferRestoreType(objectType, metadataHasFolder);

  if (!inferredType) {
    throw new WorkspaceError("PATH_NOT_FOUND", "Path not found in commit.", 404);
  }

  if (requestedType && requestedType !== inferredType) {
    throw new WorkspaceError("PATH_INVALID", "Restore type does not match the committed path.");
  }

  if (inferredType === "file") {
    await restoreFileFromHistory(userWorkspacePath, userRole, commitSha, workspacePath);
  } else {
    await restoreFolderFromHistory(
      userWorkspacePath,
      userRole,
      commitSha,
      workspacePath,
      objectType === "tree",
      commitEmptyFolderPaths
    );
  }

  return {
    path: workspacePath.apiPath,
    type: inferredType,
    commitSha
  };
}

async function restoreFileFromHistory(
  userWorkspacePath: string,
  userRole: UserRole,
  commitSha: string,
  workspacePath: WorkspacePath
): Promise<void> {
  if (!workspacePath.relativePath) {
    throw new WorkspaceError("PATH_INVALID", "Root cannot be restored as a file.");
  }

  const restoredNoteCount = workspacePath.apiPath.endsWith(".md") ? 1 : 0;
  const currentNoteCount = await countMarkdownNotesAtPath(workspacePath.absolutePath);
  await assertCanAddMarkdownNotes(
    userRole,
    userWorkspacePath,
    Math.max(0, restoredNoteCount - currentNoteCount)
  );

  const content = await runGit(userWorkspacePath, [
    "show",
    `${commitSha}:${workspacePath.relativePath}`
  ]);

  await rm(workspacePath.absolutePath, { recursive: true, force: true });
  await mkdir(path.dirname(workspacePath.absolutePath), { recursive: true });
  await writeFile(workspacePath.absolutePath, content, "utf8");
  await removeEmptyFolderPath(userWorkspacePath, workspacePath.apiPath, {
    includeChildren: true
  });
  await removeEmptyFolderPath(userWorkspacePath, getParentApiPath(workspacePath.apiPath));
}

async function restoreFolderFromHistory(
  userWorkspacePath: string,
  userRole: UserRole,
  commitSha: string,
  workspacePath: WorkspacePath,
  hasCommittedTree: boolean,
  commitEmptyFolderPaths: string[]
): Promise<void> {
  const files = hasCommittedTree
    ? (await listFilesInCommit(userWorkspacePath, commitSha, workspacePath.relativePath)).filter(
        (filePath) => !hasProtectedPathSegment(filePath)
      )
    : [];
  const restoredNoteCount = files.filter((filePath) => filePath.endsWith(".md")).length;
  const currentNoteCount = await countMarkdownNotesAtPath(workspacePath.absolutePath);
  await assertCanAddMarkdownNotes(
    userRole,
    userWorkspacePath,
    Math.max(0, restoredNoteCount - currentNoteCount)
  );

  await clearWorkspacePath(userWorkspacePath, workspacePath);

  for (const filePath of files) {
    const absolutePath = path.join(userWorkspacePath, ...filePath.split("/"));
    const content = await runGit(userWorkspacePath, ["show", `${commitSha}:${filePath}`]);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content, "utf8");
  }

  await restoreEmptyFolderMetadata(
    userWorkspacePath,
    workspacePath.apiPath,
    commitEmptyFolderPaths
  );
}

async function restoreEmptyFolderMetadata(
  userWorkspacePath: string,
  restoredApiPath: string,
  commitEmptyFolderPaths: string[]
): Promise<void> {
  const currentEmptyFolderPaths = await readEmptyFolderPaths(userWorkspacePath);
  const restoredEmptyFolderPaths = commitEmptyFolderPaths.filter((folderPath) =>
    isApiPathWithin(folderPath, restoredApiPath)
  );
  const nextEmptyFolderPaths = [
    ...currentEmptyFolderPaths.filter(
      (folderPath) => !isApiPathWithin(folderPath, restoredApiPath)
    ),
    ...restoredEmptyFolderPaths
  ];

  await writeEmptyFolderPaths(userWorkspacePath, nextEmptyFolderPaths);

  for (const folderPath of restoredEmptyFolderPaths) {
    const workspacePath = resolveWorkspacePath(userWorkspacePath, folderPath);
    await mkdir(workspacePath.absolutePath, { recursive: true });
  }
}

async function readEmptyFolderPathsFromCommit(
  userWorkspacePath: string,
  commitSha: string
): Promise<string[]> {
  let raw: string;
  try {
    raw = await runGit(userWorkspacePath, ["show", `${commitSha}:.notes-meta/folders.json`]);
  } catch {
    return [];
  }

  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === "string")) {
    throw new WorkspaceError("PATH_INVALID", "Invalid folder metadata in commit.");
  }

  return [
    ...new Set(parsed.map((folderPath) => normalizeApiPath(folderPath)).filter((p) => p !== "/"))
  ].sort((left, right) => left.localeCompare(right));
}

async function listFilesInCommit(
  userWorkspacePath: string,
  commitSha: string,
  relativePath: string
): Promise<string[]> {
  const args = relativePath
    ? ["ls-tree", "-r", "-z", "--name-only", commitSha, "--", relativePath]
    : ["ls-tree", "-r", "-z", "--name-only", commitSha];
  const output = await runGit(userWorkspacePath, args);

  return output.split("\0").filter(Boolean);
}

async function getCommitObjectType(
  userWorkspacePath: string,
  commitSha: string,
  relativePath: string
): Promise<"blob" | "tree" | undefined> {
  if (!relativePath) {
    return "tree";
  }

  try {
    const output = await runGit(userWorkspacePath, [
      "cat-file",
      "-t",
      `${commitSha}:${relativePath}`
    ]);
    const objectType = output.trim();
    return objectType === "blob" || objectType === "tree" ? objectType : undefined;
  } catch {
    return undefined;
  }
}

async function resolveCommitSha(userWorkspacePath: string, commitSha: string): Promise<string> {
  if (!/^[0-9a-fA-F]{7,40}$/.test(commitSha)) {
    throw new WorkspaceError("VALIDATION_ERROR", "A valid commit sha is required.");
  }

  try {
    return (
      await runGit(userWorkspacePath, ["rev-parse", "--verify", `${commitSha}^{commit}`])
    ).trim();
  } catch {
    throw new WorkspaceError("PATH_NOT_FOUND", "Commit not found.", 404);
  }
}

async function hasHeadCommit(userWorkspacePath: string): Promise<boolean> {
  try {
    await runGit(userWorkspacePath, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

async function clearWorkspacePath(
  userWorkspacePath: string,
  workspacePath: WorkspacePath
): Promise<void> {
  if (workspacePath.apiPath !== "/") {
    await rm(workspacePath.absolutePath, { recursive: true, force: true });
    return;
  }

  const entries = await readdir(userWorkspacePath, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => entry.name !== ".git")
      .map((entry) =>
        rm(path.join(userWorkspacePath, entry.name), { recursive: true, force: true })
      )
  );
}

async function countMarkdownNotesAtPath(absolutePath: string): Promise<number> {
  let entryStat;
  try {
    entryStat = await stat(absolutePath);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return 0;
    }

    throw error;
  }

  if (entryStat.isFile()) {
    return absolutePath.endsWith(".md") ? 1 : 0;
  }

  if (!entryStat.isDirectory()) {
    return 0;
  }

  return countMarkdownNotesInDirectory(absolutePath);
}

async function countMarkdownNotesInDirectory(directoryPath: string): Promise<number> {
  const entries = await readdir(directoryPath, { withFileTypes: true });
  let count = 0;

  for (const entry of entries) {
    if (protectedPathSegments.has(entry.name)) {
      continue;
    }

    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      count += await countMarkdownNotesInDirectory(entryPath);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      count += 1;
    }
  }

  return count;
}

function readCommitMessage(body: CommitBody | undefined): string {
  if (!body || typeof body.message !== "string" || !body.message.trim()) {
    throw new WorkspaceError("COMMIT_MESSAGE_REQUIRED", "Commit message is required.");
  }

  return body.message.trim();
}

function readCommitSha(source: ShowQuery | undefined): string {
  const commitSha = typeof source?.commitSha === "string" ? source.commitSha : source?.commit;
  if (typeof commitSha !== "string" || !commitSha.trim()) {
    throw new WorkspaceError("VALIDATION_ERROR", "commitSha is required.");
  }

  return commitSha.trim();
}

function readRestoreBody(body: RestoreBody | undefined): {
  commitSha: string;
  path: string;
  type?: RestoreType;
} {
  const commitSha = typeof body?.commitSha === "string" ? body.commitSha : body?.commit;
  if (typeof commitSha !== "string" || !commitSha.trim()) {
    throw new WorkspaceError("VALIDATION_ERROR", "commitSha is required.");
  }

  if (typeof body?.path !== "string") {
    throw new WorkspaceError("VALIDATION_ERROR", "Path is required.");
  }

  if (
    body.type !== undefined &&
    body.type !== "note" &&
    body.type !== "file" &&
    body.type !== "folder"
  ) {
    throw new WorkspaceError("VALIDATION_ERROR", "Restore type must be file or folder.");
  }

  return {
    commitSha: commitSha.trim(),
    path: normalizeApiPath(body.path),
    type: body.type === "note" ? "file" : body.type
  };
}

function parseGitStatusOutput(output: string): GitStatusChange[] {
  const records = output.split("\0").filter(Boolean);
  const changes: GitStatusChange[] = [];

  for (let index = 0; index < records.length; index += 1) {
    const line = records[index] ?? "";
    const indexStatus = line[0] ?? " ";
    const worktreeStatus = line[1] ?? " ";
    const rawPath = line.slice(3);

    if (indexStatus === "R" || indexStatus === "C") {
      const oldPath = records[index + 1];
      if (oldPath === undefined) {
        changes.push(parseGitStatusLine(line));
      } else {
        changes.push({
          path: gitPathToApiPath(rawPath),
          oldPath: gitPathToApiPath(oldPath),
          changeType: indexStatus === "R" ? "renamed" : "copied",
          indexStatus,
          worktreeStatus
        });
        index += 1;
      }
      continue;
    }

    changes.push(parseGitStatusLine(line));
  }

  return changes;
}

function parseGitStatusLine(line: string): GitStatusChange {
  const indexStatus = line[0] ?? " ";
  const worktreeStatus = line[1] ?? " ";
  const rawPath = line.slice(3);
  const renameSeparator = " -> ";
  const renameIndex = rawPath.indexOf(renameSeparator);

  if (renameIndex >= 0) {
    const oldPath = rawPath.slice(0, renameIndex);
    const newPath = rawPath.slice(renameIndex + renameSeparator.length);
    return {
      path: gitPathToApiPath(newPath),
      oldPath: gitPathToApiPath(oldPath),
      changeType: "renamed",
      indexStatus,
      worktreeStatus
    };
  }

  return {
    path: gitPathToApiPath(rawPath),
    changeType: statusToChangeType(indexStatus, worktreeStatus),
    indexStatus,
    worktreeStatus
  };
}

function statusToChangeType(
  indexStatus: string,
  worktreeStatus: string
): GitStatusChange["changeType"] {
  const statuses = new Set([indexStatus, worktreeStatus]);

  if (statuses.has("?")) {
    return "untracked";
  }

  if (statuses.has("R")) {
    return "renamed";
  }

  if (statuses.has("C")) {
    return "copied";
  }

  if (statuses.has("D")) {
    return "deleted";
  }

  if (statuses.has("A")) {
    return "added";
  }

  if (statuses.has("M")) {
    return "modified";
  }

  return "unknown";
}

function inferRestoreType(
  objectType: "blob" | "tree" | undefined,
  metadataHasFolder: boolean
): RestoreType | undefined {
  if (objectType === "blob") {
    return "file";
  }

  if (objectType === "tree" || metadataHasFolder) {
    return "folder";
  }

  return undefined;
}

function gitPathToApiPath(gitPath: string): string {
  const normalized = path.posix.normalize(`/${gitPath.replaceAll("\\", "/")}`);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

function isApiPathWithin(candidatePath: string, parentPath: string): boolean {
  return parentPath === "/"
    ? candidatePath.startsWith("/")
    : candidatePath === parentPath || candidatePath.startsWith(`${parentPath}/`);
}

function hasProtectedPathSegment(relativePath: string): boolean {
  return relativePath.split("/").some((segment) => protectedPathSegments.has(segment));
}

function getParentApiPath(apiPath: string): string {
  const normalizedApiPath = normalizeApiPath(apiPath);
  const parentPath = path.posix.dirname(normalizedApiPath);
  return parentPath === "." ? "/" : parentPath;
}

async function runGit(
  cwd: string,
  args: string[],
  allowedExitCodes: readonly number[] = [0],
  index?: string
): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", [...gitGlobalOptions, ...args], {
      cwd,
      env: { ...process.env, GIT_LITERAL_PATHSPECS: "1", ...(index && { GIT_INDEX_FILE: index }) },
      maxBuffer: gitMaxBuffer,
      timeout: 10000
    });
    return stdout;
  } catch (error) {
    const exitCode = getExitCode(error);
    if (exitCode !== undefined && allowedExitCodes.includes(exitCode)) {
      return getProcessOutput(error, "stdout");
    }

    const stderr = getProcessOutput(error, "stderr");
    throw new Error(stderr || "Git command failed.");
  }
}

function getExitCode(error: unknown): number | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "number"
    ? error.code
    : undefined;
}

function getProcessOutput(error: unknown, key: "stdout" | "stderr"): string {
  if (!(error instanceof Error) || !(key in error)) {
    return "";
  }

  const output = error[key as keyof Error];
  return typeof output === "string"
    ? output
    : Buffer.isBuffer(output)
      ? output.toString("utf8")
      : "";
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
