import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { describeEntries, isPathPresentAtHead, readNoteLines, readReadQuery } from "./extensions";
import path from "node:path";
import { apiSuccess } from "../shared/api";
import { makeAuthenticate, requireCurrentUser } from "./auth";
import type { AppConfig } from "./config";
import type { Database } from "./db";
import {
  assertCanAddMarkdownNotes,
  assertWorkspacePathAvailable,
  ensureUserGitWorkspace,
  getFileVersion,
  splitContentLines,
  rememberVersion,
  moveEmptyFolderPaths,
  normalizeApiPath,
  readMergedFolderEntries,
  readWorkspaceTree,
  recordEmptyFolderPath,
  removeEmptyFolderPath,
  resolveWorkspacePath,
  WorkspaceError
} from "./workspace";

const deletionWarning = "Deleted uncommitted content cannot be recovered from version history.";

type PathBody = {
  path?: unknown;
};

type NoteBody = PathBody & {
  returnContent?: boolean;
  content?: unknown;
};

type ReplaceNoteBody = {
  returnContent?: boolean;
  content?: unknown;
  ifMatch?: unknown;
};

type EditNoteBody = ReplaceNoteBody & {
  oldText?: unknown;
  newText?: unknown;
  replaceAll?: boolean;
  edits?: EditNoteBody[];
  insertAfter?: number;
  append?: boolean;
  fromLine?: unknown;
  toLine?: unknown;
};

type MoveBody = {
  ifMatch?: unknown;
  fromPath?: unknown;
  toPath?: unknown;
};

type PathQuery = {
  dryRun?: string;
  full?: string;
  limit?: string;
  offset?: string;
  depth?: string;
  ifMatch?: unknown;
  path?: unknown;
};

type NoteResponse = {
  path: string;
  content: string;
  fileVersion: string;
};

export function registerContentRoutes(app: FastifyInstance, config: AppConfig, db: Database): void {
  const authenticate = makeAuthenticate(config, db);

  app.post<{ Body: PathBody }>(
    "/api/folders",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const folderPath = readBodyPath(request.body);
      const workspacePath = await assertWorkspacePathAvailable(userWorkspacePath, folderPath);
      assertNotRoot(workspacePath.apiPath);
      await assertParentFolderExists(userWorkspacePath, workspacePath.apiPath);

      await mkdir(workspacePath.absolutePath, { recursive: true });
      await removeEmptyFolderPath(userWorkspacePath, getParentApiPath(workspacePath.apiPath));
      await recordEmptyFolderPath(userWorkspacePath, workspacePath.apiPath);

      void reply.status(201).send(
        apiSuccess({
          folder: {
            name: getApiPathName(workspacePath.apiPath),
            path: workspacePath.apiPath,
            type: "folder" as const
          }
        })
      );
    }
  );

  app.get<{ Querystring: PathQuery }>(
    "/api/folders",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const folderPath = readQueryPath(request.query, "/");
      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const workspacePath = resolveWorkspacePath(userWorkspacePath, folderPath);
      const entries = await readMergedFolderEntries(userWorkspacePath, workspacePath.apiPath);

      return apiSuccess({
        path: workspacePath.apiPath,
        entries: await describeEntries(userWorkspacePath, entries)
      });
    }
  );

  app.get<{ Querystring: PathQuery }>(
    "/api/tree",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const depth = request.query.depth === undefined ? Infinity : Number(request.query.depth);
      if (request.query.depth !== undefined && (!Number.isInteger(depth) || depth < 0))
        throw new WorkspaceError("VALIDATION_ERROR", "Invalid depth.");
      return apiSuccess({
        tree: (
          await describeEntries(userWorkspacePath, [
            await readWorkspaceTree(userWorkspacePath, readQueryPath(request.query, "/"), depth)
          ])
        )[0]
      });
    }
  );

  app.patch<{ Body: MoveBody }>(
    "/api/folders/move",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const { fromPath, toPath } = readMoveBody(request.body);
      const fromWorkspacePath = resolveWorkspacePath(userWorkspacePath, fromPath);
      const toWorkspacePath = await assertWorkspacePathAvailable(userWorkspacePath, toPath);
      assertNotRoot(fromWorkspacePath.apiPath);
      assertNotRoot(toWorkspacePath.apiPath);
      await assertExistingFolder(userWorkspacePath, fromWorkspacePath.apiPath);
      await assertParentFolderExists(userWorkspacePath, toWorkspacePath.apiPath);

      if (toWorkspacePath.apiPath.startsWith(`${fromWorkspacePath.apiPath}/`)) {
        throw new WorkspaceError("PATH_INVALID", "Folder cannot be moved into itself.");
      }

      const toParentPath = getParentApiPath(toWorkspacePath.apiPath);
      await mkdir(path.dirname(toWorkspacePath.absolutePath), { recursive: true });
      if (await physicalPathExists(fromWorkspacePath.absolutePath)) {
        await rename(fromWorkspacePath.absolutePath, toWorkspacePath.absolutePath);
      }

      await moveEmptyFolderPaths(
        userWorkspacePath,
        fromWorkspacePath.apiPath,
        toWorkspacePath.apiPath
      );
      await refreshEmptyFolderRecord(
        userWorkspacePath,
        getParentApiPath(fromWorkspacePath.apiPath)
      );
      await removeEmptyFolderPath(userWorkspacePath, toParentPath);

      return apiSuccess({
        folder: {
          name: getApiPathName(toWorkspacePath.apiPath),
          path: toWorkspacePath.apiPath,
          type: "folder" as const
        }
      });
    }
  );

  app.delete<{ Querystring: PathQuery }>(
    "/api/folders",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      if (Object.keys(request.query).some((key) => !["path", "dryRun"].includes(key)))
        throw new WorkspaceError("VALIDATION_ERROR", "Unknown deletion parameter.");
      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const folderPath = readQueryPath(request.query);
      const workspacePath = resolveWorkspacePath(userWorkspacePath, folderPath);
      assertNotRoot(workspacePath.apiPath);
      await assertExistingFolder(userWorkspacePath, workspacePath.apiPath);

      if (request.query.dryRun !== undefined && !["true", "false"].includes(request.query.dryRun))
        throw new WorkspaceError("VALIDATION_ERROR", "Invalid dryRun.");
      const paths: string[] = [];
      async function collect(folder: string) {
        paths.push(folder);
        for (const entry of await readMergedFolderEntries(userWorkspacePath, folder)) {
          if (entry.type === "folder") await collect(entry.path);
          else paths.push(entry.path);
        }
      }
      await collect(folderPath);
      const receipt = {
        ok: true,
        path: folderPath,
        paths,
        dryRun: request.query.dryRun === "true",
        warning: deletionWarning
      };
      if (receipt.dryRun) return apiSuccess(receipt);
      if (await physicalPathExists(workspacePath.absolutePath)) {
        await rm(workspacePath.absolutePath, { recursive: true, force: true });
      }

      await removeEmptyFolderPath(userWorkspacePath, workspacePath.apiPath, {
        includeChildren: true
      });
      await refreshEmptyFolderRecord(userWorkspacePath, getParentApiPath(workspacePath.apiPath));

      return apiSuccess(receipt);
    }
  );

  app.post<{ Body: NoteBody }>(
    "/api/notes",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const notePath = readBodyPath(request.body);
      const content = readOptionalContent(request.body?.content);
      assertMarkdownNotePath(notePath);
      const workspacePath = await assertWorkspacePathAvailable(userWorkspacePath, notePath);
      await assertParentFolderExists(userWorkspacePath, workspacePath.apiPath);
      await assertCanAddMarkdownNotes(user.role, userWorkspacePath, 1);

      await mkdir(path.dirname(workspacePath.absolutePath), { recursive: true });
      await writeNote(workspacePath.absolutePath, content);
      await removeEmptyFolderPath(userWorkspacePath, getParentApiPath(workspacePath.apiPath));

      void reply.status(201).send(
        apiSuccess({
          note: await writeReceipt(
            userWorkspacePath,
            workspacePath.apiPath,
            content,
            request.body.returnContent,
            ""
          )
        })
      );
    }
  );

  app.get<{ Querystring: PathQuery }>(
    "/api/notes",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const notePath = readQueryPath(request.query);
      const page = readReadQuery(request.query);
      const note = await readNoteLines(
        userWorkspacePath,
        notePath,
        request.query.full === "true" ? { limit: Number.MAX_SAFE_INTEGER } : page
      );

      return apiSuccess({ note });
    }
  );

  app.put<{ Querystring: PathQuery; Body: ReplaceNoteBody }>(
    "/api/notes",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const content = readRequiredContent(request.body?.content);
      const ifMatch = readIfMatch(request.body?.ifMatch);
      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const notePath = readQueryPath(request.query);
      const currentNote = await readExistingNote(userWorkspacePath, notePath);
      await checkVersion(userWorkspacePath, currentNote, ifMatch);
      const workspacePath = resolveWorkspacePath(userWorkspacePath, notePath);
      await writeNote(workspacePath.absolutePath, content);

      return apiSuccess({
        note: await writeReceipt(
          userWorkspacePath,
          workspacePath.apiPath,
          content,
          request.body.returnContent,
          currentNote.content
        )
      });
    }
  );

  app.patch<{ Querystring: PathQuery; Body: EditNoteBody }>(
    "/api/notes",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const ifMatch = readIfMatch(request.body?.ifMatch);
      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const notePath = readQueryPath(request.query);
      const currentNote = await readExistingNote(userWorkspacePath, notePath);
      await checkVersion(userWorkspacePath, currentNote, ifMatch);
      const workspacePath = resolveWorkspacePath(userWorkspacePath, notePath);
      const edit = editContent(currentNote.content, request.body, ifMatch);
      const content = edit.content;
      await writeNote(workspacePath.absolutePath, content);

      return apiSuccess({
        note: {
          ...(await writeReceipt(
            userWorkspacePath,
            workspacePath.apiPath,
            content,
            request.body.returnContent,
            currentNote.content,
            edit.fromLine,
            edit.toLine
          )),
          ...edit.details
        }
      });
    }
  );

  app.patch<{ Body: MoveBody }>(
    "/api/notes/move",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const { fromPath, toPath } = readMoveBody(request.body);
      assertMarkdownNotePath(fromPath);
      assertMarkdownNotePath(toPath);
      const fromWorkspacePath = resolveWorkspacePath(userWorkspacePath, fromPath);
      const toWorkspacePath = await assertWorkspacePathAvailable(userWorkspacePath, toPath);
      await assertExistingNotePath(fromWorkspacePath.absolutePath);
      if (request.body.ifMatch !== undefined)
        await checkVersion(
          userWorkspacePath,
          await readExistingNote(userWorkspacePath, fromPath),
          readIfMatch(request.body.ifMatch),
          "Review the current note before retrying the move."
        );
      await assertParentFolderExists(userWorkspacePath, toWorkspacePath.apiPath);

      await mkdir(path.dirname(toWorkspacePath.absolutePath), { recursive: true });
      await rename(fromWorkspacePath.absolutePath, toWorkspacePath.absolutePath);
      await refreshEmptyFolderRecord(
        userWorkspacePath,
        getParentApiPath(fromWorkspacePath.apiPath)
      );
      await removeEmptyFolderPath(userWorkspacePath, getParentApiPath(toWorkspacePath.apiPath));

      const content = await readFile(toWorkspacePath.absolutePath, "utf8");
      return apiSuccess({
        note: await writeReceipt(
          userWorkspacePath,
          toWorkspacePath.apiPath,
          content,
          false,
          content
        )
      });
    }
  );

  app.delete<{ Querystring: PathQuery }>(
    "/api/notes",
    {
      preHandler: [authenticate]
    },
    async (request, reply) => {
      const user = requireCurrentUser(request, reply);
      if (!user) {
        return;
      }

      if (Object.keys(request.query).some((key) => !["path", "ifMatch"].includes(key)))
        throw new WorkspaceError("VALIDATION_ERROR", "Unknown deletion parameter.");
      const userWorkspacePath = await ensureUserGitWorkspace(config.workspaceRoot, user.id);
      const notePath = readQueryPath(request.query);
      assertMarkdownNotePath(notePath);
      const workspacePath = resolveWorkspacePath(userWorkspacePath, notePath);
      await assertExistingNotePath(workspacePath.absolutePath);
      if (request.query.ifMatch !== undefined)
        await checkVersion(
          userWorkspacePath,
          await readExistingNote(userWorkspacePath, notePath),
          readIfMatch(request.query.ifMatch),
          "Review the current note before retrying deletion."
        );
      await rm(workspacePath.absolutePath, { force: true });
      await refreshEmptyFolderRecord(userWorkspacePath, getParentApiPath(workspacePath.apiPath));

      return apiSuccess({
        ok: true,
        path: notePath,
        paths: [notePath],
        dryRun: false,
        warning: deletionWarning
      });
    }
  );
}

function readBodyPath(body: PathBody | undefined): string {
  if (!body || typeof body.path !== "string") {
    throw new WorkspaceError("VALIDATION_ERROR", "Path is required.");
  }

  return normalizeApiPath(body.path);
}

function readQueryPath(query: PathQuery, defaultPath?: string): string {
  if (query.path === undefined && defaultPath !== undefined) {
    return normalizeApiPath(defaultPath);
  }

  if (typeof query.path !== "string") {
    throw new WorkspaceError("VALIDATION_ERROR", "Path is required.");
  }

  return normalizeApiPath(query.path);
}

function readMoveBody(body: MoveBody | undefined): { fromPath: string; toPath: string } {
  if (!body || typeof body.fromPath !== "string" || typeof body.toPath !== "string") {
    throw new WorkspaceError("VALIDATION_ERROR", "fromPath and toPath are required.");
  }

  return {
    fromPath: normalizeApiPath(body.fromPath),
    toPath: normalizeApiPath(body.toPath)
  };
}

function readOptionalContent(content: unknown): string {
  if (content === undefined) {
    return "";
  }

  return readRequiredContent(content);
}

function readRequiredContent(content: unknown): string {
  if (typeof content !== "string") {
    throw new WorkspaceError("VALIDATION_ERROR", "Content is required.");
  }

  return content;
}

function readIfMatch(ifMatch: unknown): string {
  if (typeof ifMatch !== "string" || !ifMatch) {
    throw new WorkspaceError("VALIDATION_ERROR", "ifMatch is required.");
  }

  return ifMatch;
}

async function checkVersion(
  workspace: string,
  note: NoteResponse,
  expected: string,
  conflictMessage = "Read the changed range and reconcile the edit."
) {
  const versions = path.join(workspace, ".git", "notes-versions", getFileVersion(note.path));
  const hashes = splitContentLines(note.content).map(getFileVersion);
  if (expected !== note.fileVersion) {
    if (!/^[a-f0-9]{64}$/.test(expected))
      throw new WorkspaceError("VERSION_INVALID", "Expected a fileVersion returned for this note.");
    let old: string[];
    try {
      old = JSON.parse(await readFile(path.join(versions, expected), "utf8"));
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
      throw new WorkspaceError("VERSION_INVALID", "Unknown version for this note.");
    }
    let start = 0,
      suffix = 0;
    while (start < old.length && start < hashes.length && old[start] === hashes[start]) start++;
    while (
      suffix < old.length - start &&
      suffix < hashes.length - start &&
      old[old.length - 1 - suffix] === hashes[hashes.length - 1 - suffix]
    )
      suffix++;
    throw new WorkspaceError("EDIT_CONFLICT", conflictMessage, 409, {
      currentFileVersion: note.fileVersion,
      totalLines: hashes.length,
      changedRange: { fromLine: start + 1, toLine: hashes.length - suffix }
    });
  }
  await rememberVersion(workspace, note.path, note.content);
}

function editContent(current: string, body: EditNoteBody, ifMatch: string) {
  if (
    [
      body.oldText !== undefined,
      body.edits !== undefined,
      body.insertAfter !== undefined,
      body.append !== undefined,
      body.fromLine !== undefined || body.toLine !== undefined
    ].filter(Boolean).length !== 1
  )
    throw new WorkspaceError("VALIDATION_ERROR", "Choose exactly one edit form.");
  const lines = splitContentLines(current);
  const details: Record<string, unknown> = {};
  if (body.oldText !== undefined) {
    const { oldText, newText, replaceAll } = body;
    if (
      typeof oldText !== "string" ||
      !oldText.length ||
      typeof newText !== "string" ||
      (replaceAll !== undefined && typeof replaceAll !== "boolean")
    )
      throw new WorkspaceError(
        "VALIDATION_ERROR",
        "Provide nonempty oldText and a string newText."
      );
    const pieces = current.split(oldText);
    const count = pieces.length - 1;
    if (!count || (count > 1 && !replaceAll))
      throw new WorkspaceError(
        "VALIDATION_ERROR",
        count ? "Multiple matches. Set replaceAll to replace each occurrence." : "Text not found."
      );
    let line = 1;
    const ranges = pieces.slice(0, -1).map((piece) => {
      line += piece.split("\n").length - 1;
      const fromLine = line;
      line += oldText.split("\n").length - 1;
      return { fromLine, toLine: line };
    });
    return {
      content: pieces.join(newText),
      fromLine: ranges[0].fromLine,
      toLine: ranges[count - 1].toLine,
      details: { replacementCount: count, changedRanges: ranges }
    };
  }
  if (body.edits === undefined && body.insertAfter === undefined && body.append === undefined) {
    const edit = readEditNoteBody(body);
    return { ...edit, content: applyLineEdit(current, edit), details };
  }
  const edits = body.edits ?? [body];
  if (!Array.isArray(edits) || !edits.length)
    throw new WorkspaceError("VALIDATION_ERROR", "Provide at least one edit.");
  const operations = edits
    .map((item) => {
      if (!item || typeof item !== "object")
        throw new WorkspaceError("VALIDATION_ERROR", "Expected an edit object.");
      const replacement = readRequiredContent(item.content);
      if (
        [
          item.append === true,
          item.insertAfter !== undefined,
          item.fromLine !== undefined || item.toLine !== undefined
        ].filter(Boolean).length !== 1
      )
        throw new WorkspaceError("VALIDATION_ERROR", "Choose one operation per edit.");
      if (item.append === true || item.insertAfter !== undefined) {
        const at = item.append === true ? lines.length : item.insertAfter;
        if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || at > lines.length)
          throw new WorkspaceError("VALIDATION_ERROR", "Insertion point is outside the note.");
        return { start: at, end: at, replacement };
      }
      const edit = readEditNoteBody({ ...item, ifMatch });
      return { start: edit.fromLine - 1, end: edit.toLine, replacement };
    })
    .sort((a, b) => a.start - b.start);
  const next: string[] = [];
  let cursor = 0;
  details.ranges = operations.map(({ start, end, replacement }, i) => {
    if (start < cursor || end > lines.length || (i > 0 && start === operations[i - 1].start))
      throw new WorkspaceError("VALIDATION_ERROR", "Ranges overlap or exceed the note.");
    for (const line of lines.slice(cursor, start)) next.push(line);
    const from = next.length + 1;
    for (const line of splitContentLines(replacement)) next.push(line);
    cursor = end;
    return {
      old: { fromLine: start + 1, toLine: end },
      updated: { fromLine: from, toLine: next.length }
    };
  });
  for (const line of lines.slice(cursor)) next.push(line);
  const trailing =
    current.endsWith("\n") ||
    (cursor === lines.length && operations[operations.length - 1].replacement.endsWith("\n"));
  return {
    content: next.join("\n") + (next.length && trailing ? "\n" : ""),
    fromLine: operations[0].start + 1,
    toLine: cursor,
    details
  };
}

function readEditNoteBody(body: EditNoteBody | undefined): {
  ifMatch: string;
  fromLine: number;
  toLine: number;
  content: string;
} {
  const fromLine = readLineNumber(body?.fromLine, "fromLine");
  const toLine = readLineNumber(body?.toLine, "toLine");
  if (fromLine > toLine) {
    throw new WorkspaceError("VALIDATION_ERROR", "fromLine must be less than or equal to toLine.");
  }

  return {
    ifMatch: readIfMatch(body?.ifMatch),
    fromLine,
    toLine,
    content: readRequiredContent(body?.content)
  };
}

function readLineNumber(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new WorkspaceError("VALIDATION_ERROR", `${fieldName} must be a positive integer.`);
  }

  return value;
}

function applyLineEdit(
  currentContent: string,
  edit: { fromLine: number; toLine: number; content: string }
): string {
  const currentLines = splitContentLines(currentContent);
  if (edit.fromLine > currentLines.length || edit.toLine > currentLines.length) {
    throw new WorkspaceError("VALIDATION_ERROR", "Line range is outside the current note.");
  }

  const replacementLines = edit.content === "" ? [] : splitContentLines(edit.content);
  const nextLines = [
    ...currentLines.slice(0, edit.fromLine - 1),
    ...replacementLines,
    ...currentLines.slice(edit.toLine)
  ];
  if (nextLines.length === 0) {
    return "";
  }

  const preservesFinalLineEnding =
    currentContent.endsWith("\n") ||
    (edit.toLine === currentLines.length && edit.content.endsWith("\n"));
  return `${nextLines.join("\n")}${preservesFinalLineEnding ? "\n" : ""}`;
}

function assertMarkdownNotePath(apiPath: string): void {
  const normalizedApiPath = normalizeApiPath(apiPath);
  if (!normalizedApiPath.endsWith(".md")) {
    throw new WorkspaceError("PATH_INVALID", "Note path must end with .md.");
  }
}

function assertNotRoot(apiPath: string): void {
  if (normalizeApiPath(apiPath) === "/") {
    throw new WorkspaceError("PATH_INVALID", "Root path cannot be modified.");
  }
}

async function assertParentFolderExists(userWorkspacePath: string, apiPath: string): Promise<void> {
  await assertExistingFolder(userWorkspacePath, getParentApiPath(apiPath));
}

async function assertExistingFolder(userWorkspacePath: string, apiPath: string): Promise<void> {
  await readMergedFolderEntries(userWorkspacePath, apiPath);
}

async function readExistingNote(userWorkspacePath: string, apiPath: string): Promise<NoteResponse> {
  assertMarkdownNotePath(apiPath);
  const workspacePath = resolveWorkspacePath(userWorkspacePath, apiPath);
  await assertExistingNotePath(workspacePath.absolutePath);
  const content = await readFile(workspacePath.absolutePath, "utf8");

  return toNoteResponse(workspacePath.apiPath, content);
}

async function assertExistingNotePath(absolutePath: string): Promise<void> {
  try {
    const noteStat = await stat(absolutePath);
    if (!noteStat.isFile()) {
      throw new WorkspaceError("PATH_INVALID", "Path is not a note.");
    }
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      throw new WorkspaceError("PATH_NOT_FOUND", "Note not found.", 404);
    }

    throw error;
  }
}

async function refreshEmptyFolderRecord(userWorkspacePath: string, apiPath: string): Promise<void> {
  const normalizedApiPath = normalizeApiPath(apiPath);
  if (normalizedApiPath === "/") {
    return;
  }

  try {
    const entries = await readMergedFolderEntries(userWorkspacePath, normalizedApiPath);
    if (entries.length === 0) {
      await recordEmptyFolderPath(userWorkspacePath, normalizedApiPath);
      return;
    }

    await removeEmptyFolderPath(userWorkspacePath, normalizedApiPath);
  } catch (error) {
    if (error instanceof WorkspaceError && error.code === "PATH_NOT_FOUND") {
      await removeEmptyFolderPath(userWorkspacePath, normalizedApiPath);
      return;
    }

    throw error;
  }
}

async function writeNote(destination: string, content: string) {
  const temp = destination + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, content, { flag: "wx", mode: 0o600 });
    await rename(temp, destination);
  } finally {
    await rm(temp, { force: true });
  }
}

async function writeReceipt(
  workspace: string,
  path: string,
  content: string,
  returnContent: boolean | undefined,
  previous: string,
  fromLine = 1,
  toLine = splitContentLines(previous).length
) {
  const totalLines = splitContentLines(content).length;
  const lineDelta = totalLines - splitContentLines(previous).length;
  const hasSnapshot = await isPathPresentAtHead(workspace, path);
  return {
    path,
    fileVersion: await rememberVersion(workspace, path, content),
    totalLines,
    lineDelta,
    changedRange: { fromLine, toLine: Math.max(fromLine, toLine + lineDelta) },
    committed: false,
    ...(!hasSnapshot && {
      hint: "No snapshot at HEAD. Commit this note to make this version recoverable."
    }),
    ...(returnContent === true && { content })
  };
}

function toNoteResponse(apiPath: string, content: string): NoteResponse {
  return {
    path: normalizeApiPath(apiPath),
    content,
    fileVersion: getFileVersion(content)
  };
}

function getParentApiPath(apiPath: string): string {
  const normalizedApiPath = normalizeApiPath(apiPath);
  const parentPath = path.posix.dirname(normalizedApiPath);
  return parentPath === "." ? "/" : parentPath;
}

function getApiPathName(apiPath: string): string {
  const normalizedApiPath = normalizeApiPath(apiPath);
  const index = normalizedApiPath.lastIndexOf("/");
  return normalizedApiPath.slice(index + 1);
}

async function physicalPathExists(absolutePath: string): Promise<boolean> {
  try {
    await stat(absolutePath);
    return true;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return false;
    }

    throw error;
  }
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
