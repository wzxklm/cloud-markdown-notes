import type { FastifyInstance } from "fastify";
import { hasMcpLink, makeAuthenticate, mcpToolCall } from "./auth";
import type { AppConfig } from "./config";
import type { Database } from "./db";

type Tool = {
  name: string;
  description: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  inputSchema: Record<string, unknown>;
};
const string = (description: string) => ({ type: "string", description });
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false
});
const scope = {
  paths: {
    type: "array",
    items: {
      oneOf: [
        { type: "string" },
        schema({ path: string("Workspace path"), fileVersion: string("Reviewed version") }, [
          "path",
          "fileVersion"
        ])
      ]
    }
  },
  all: { type: "boolean" }
};
const tools: Tool[] = [
  {
    name: "tree",
    description:
      "Read the complete workspace tree. Use this first when you need to discover note or folder paths.",
    method: "GET",
    path: "/api/tree",
    inputSchema: schema({ path: string("Root folder"), depth: { type: "integer", minimum: 0 } })
  },
  {
    name: "folder_list",
    description:
      "List folders, notes, and files under a workspace path. Paths begin with /. Use tree or this tool to locate content.",
    method: "GET",
    path: "/api/folders",
    inputSchema: schema({ path: string("Folder path beginning with /; defaults to /") })
  },
  {
    name: "folder_create",
    description:
      "Create an empty folder. The parent folder must already exist. Empty folders are preserved in version history and exports.",
    method: "POST",
    path: "/api/folders",
    inputSchema: schema({ path: string("New folder path beginning with /") }, ["path"])
  },
  {
    name: "folder_move",
    description:
      "Move a folder to a new path. Both paths must begin with /; the destination parent must exist and cannot be inside the source.",
    method: "PATCH",
    path: "/api/folders/move",
    inputSchema: schema(
      { fromPath: string("Existing folder path"), toPath: string("Destination folder path") },
      ["fromPath", "toPath"]
    )
  },
  {
    name: "folder_delete",
    description:
      "Delete the folder and all its contents from the workspace. Inspect the target subtree before deleting.",
    method: "DELETE",
    path: "/api/folders",
    inputSchema: schema(
      { dryRun: { type: "boolean" }, path: string("Folder path beginning with /") },
      ["path"]
    )
  },
  {
    name: "note_read",
    description:
      "Read a Markdown note and its fileVersion. Returns up to 200 lines by default, totalLines, nextOffset and fileVersion. Use full only for complete content.",
    method: "GET",
    path: "/api/notes",
    inputSchema: schema(
      {
        full: { type: "boolean" },
        offset: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1 },
        path: string("Note path beginning with / and ending in .md")
      },
      ["path"]
    )
  },
  {
    name: "note_create",
    description:
      "Save a new Markdown note in the workspace. Its parent folder must exist and its destination path must be unused. Returns path, fileVersion, line counts and commit state.",
    method: "POST",
    path: "/api/notes",
    inputSchema: schema(
      {
        returnContent: { type: "boolean", description: "Include the complete note in the receipt" },
        path: string("New note path beginning with / and ending in .md"),
        content: string("Complete Markdown content")
      },
      ["path", "content"]
    )
  },
  {
    name: "note_replace",
    description:
      "Overwrite the entire note using the fileVersion of the content you reviewed. On EDIT_CONFLICT, read again and reconcile the replacement with the newer content. Returns path, fileVersion, line counts and commit state.",
    method: "PUT",
    path: "/api/notes",
    inputSchema: schema(
      {
        returnContent: { type: "boolean", description: "Include the complete note in the receipt" },
        path: string("Note path beginning with / and ending in .md"),
        content: string("Complete replacement Markdown content"),
        ifMatch: string(
          "fileVersion from note_read, search_read, a grep file group or the previous write"
        )
      },
      ["path", "content", "ifMatch"]
    )
  },
  {
    name: "note_replace_text",
    description:
      "Replace a literal string in a cloud note. Multiple occurrences require replaceAll. Returns replacementCount, changedRanges and fileVersion.",
    method: "PATCH",
    path: "/api/notes",
    inputSchema: schema(
      {
        path: string("Absolute .md path"),
        oldText: string("Literal to find"),
        newText: string("Replacement"),
        ifMatch: string("Reviewed fileVersion"),
        replaceAll: { type: "boolean" },
        returnContent: { type: "boolean" }
      },
      ["path", "oldText", "newText", "ifMatch"]
    )
  },
  {
    name: "note_revert",
    description: "Restore one note from HEAD. Returns the restored path and commit.",
    method: "POST",
    path: "/api/version/revert",
    inputSchema: schema({ path: string("Absolute .md path") }, ["path"])
  },
  {
    name: "share_update",
    description:
      "Update an existing share to its latest committed snapshot. Returns share metadata.",
    method: "POST",
    path: "/api/shares",
    inputSchema: schema({ shareId: string("Owned share ID") }, ["shareId"])
  },
  {
    name: "note_edit",
    description:
      "Replace a 1-based inclusive line range using the fileVersion you reviewed. On EDIT_CONFLICT, read again and locate the intended lines in the newer version. Returns path, fileVersion, line counts and commit state.",
    method: "PATCH",
    path: "/api/notes",
    inputSchema: schema(
      {
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              fromLine: { type: "integer" },
              toLine: { type: "integer" },
              insertAfter: { type: "integer" },
              append: { type: "boolean" },
              content: { type: "string" }
            }
          }
        },
        insertAfter: { type: "integer" },
        append: { type: "boolean" },
        returnContent: { type: "boolean", description: "Include the complete note in the receipt" },
        path: string("Note path beginning with / and ending in .md"),
        content: string("Replacement text; empty text deletes the selected lines"),
        fromLine: { type: "integer", minimum: 1, description: "First line, inclusive" },
        toLine: { type: "integer", minimum: 1, description: "Last line, inclusive" },
        ifMatch: string(
          "fileVersion from note_read, search_read, a grep file group or the previous write"
        )
      },
      ["path", "ifMatch"]
    )
  },
  {
    name: "note_move",
    description:
      "Move or rename a Markdown note. The destination must be an unused .md path in an existing folder.",
    method: "PATCH",
    path: "/api/notes/move",
    inputSchema: schema(
      {
        ifMatch: string("Reviewed fileVersion"),
        fromPath: string("Existing note path"),
        toPath: string("Destination note path ending in .md")
      },
      ["fromPath", "toPath"]
    )
  },
  {
    name: "note_delete",
    description:
      "Delete one Markdown note from the workspace. Check the target path before deleting.",
    method: "DELETE",
    path: "/api/notes",
    inputSchema: schema(
      {
        ifMatch: string("Reviewed fileVersion"),
        path: string("Note path beginning with / and ending in .md")
      },
      ["path"]
    )
  },
  {
    name: "search_glob",
    description:
      "Find paths matching a glob, newest modifications first. Globs match from the workspace root with optional leading /. A single * stays within a directory, ** crosses directories. Returns bounded entries with modifiedAt and truncated.",
    method: "POST",
    path: "/api/search/glob",
    inputSchema: schema(
      {
        pattern: string("Glob such as **/*.md"),
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 1000,
          default: 100,
          description: "Maximum matching paths to return"
        }
      },
      ["pattern"]
    )
  },
  {
    name: "search_grep",
    description:
      "Search Markdown contents by literal text or regex. Returns bounded file groups with fileVersion, line numbers, glob, filesScanned, totalMatches and truncated. Use search_read for a longer passage around a match.",
    method: "POST",
    path: "/api/search/grep",
    inputSchema: schema(
      {
        pattern: string("Text or regular expression to search"),
        regex: { type: "boolean", description: "Treat pattern as a regular expression" },
        ignoreCase: { type: "boolean", description: "Ignore letter case" },
        limit: { type: "integer", minimum: 1, maximum: 1000 },
        maxPerFile: { type: "integer", minimum: 1, maximum: 1000 },
        glob: string("Workspace-rooted file glob, such as /docs/**/*.md"),
        context: {
          type: "integer",
          minimum: 0,
          maximum: 10,
          default: 0,
          description: "Lines to include on each side of a match"
        }
      },
      ["pattern"]
    )
  },
  {
    name: "search_read",
    description:
      "Read a selected line range from a Markdown note. Use note_read for the complete document and this tool for targeted inspection.",
    method: "GET",
    path: "/api/search/read",
    inputSchema: schema(
      {
        path: string("Absolute note path, e.g. /notes/plan.md"),
        offset: { type: "integer", minimum: 1, description: "First line to return" },
        limit: { type: "integer", minimum: 1, description: "Maximum lines to return" }
      },
      ["path"]
    )
  },
  {
    name: "version_status",
    description:
      "List uncommitted changes across the workspace. Use before commit or discard to check every affected path.",
    method: "GET",
    path: "/api/version/status",
    inputSchema: schema({ paths: { type: "array", items: { type: "string" } } })
  },
  {
    name: "version_diff",
    description: "Show the current uncommitted diff so you can review edits before committing.",
    method: "GET",
    path: "/api/version/diff",
    inputSchema: schema({
      paths: { type: "array", items: { type: "string" } },
      format: { enum: ["stat", "names", "patch"] },
      maxBytes: { type: "integer" }
    })
  },
  {
    name: "version_commit",
    description:
      "Record selected paths, or explicitly set all to record every change in one history entry. Edits are already saved. Review version_status and commit only when the requested task includes all affected paths.",
    method: "POST",
    path: "/api/version/commit",
    inputSchema: schema({ ...scope, message: string("Commit message describing the changes") }, [
      "message"
    ])
  },
  {
    name: "version_history",
    description:
      "List commits for the current workspace. Use version_show to inspect a specific commit.",
    method: "GET",
    path: "/api/version/history",
    inputSchema: schema({
      path: string("Filter path"),
      limit: { type: "integer" },
      cursor: string("nextCursor from previous page")
    })
  },
  {
    name: "version_show",
    description: "Show a commit and its diff. Provide a commit SHA from version_history.",
    method: "GET",
    path: "/api/version/show",
    inputSchema: schema(
      {
        paths: { type: "array", items: { type: "string" } },
        format: { enum: ["stat", "names", "patch"] },
        maxBytes: { type: "integer" },
        commit: string("Commit SHA")
      },
      ["commit"]
    )
  },
  {
    name: "version_discard",
    description:
      "Discard changes within paths, or explicitly set all for the entire workspace, including untracked files and folders. Review version_status and version_diff before discarding.",
    method: "POST",
    path: "/api/version/discard",
    inputSchema: schema({ ...scope, dryRun: { type: "boolean" } })
  },
  {
    name: "version_restore",
    description:
      "Replace the target file or folder with its contents from the specified commit. Restoring a folder removes current descendants absent from that snapshot. The result is a workspace change.",
    method: "POST",
    path: "/api/version/restore",
    inputSchema: schema(
      {
        dryRun: { type: "boolean" },
        commit: string("Source commit SHA"),
        path: string("Workspace path to restore"),
        type: {
          type: "string",
          enum: ["note", "file", "folder"],
          description: "Restore a file or folder"
        }
      },
      ["commit", "path", "type"]
    )
  },
  {
    name: "share_publish",
    description:
      "Create a public URL for a snapshot of the target Markdown note at HEAD. The target must be committed and have no pending changes. Unrelated drafts can remain. Later edits do not update this link.",
    method: "POST",
    path: "/api/shares",
    inputSchema: schema(
      {
        commit: schema({ message: string("Commit only the target note") }, ["message"]),
        path: string("Committed Markdown note path")
      },
      ["path"]
    )
  },
  {
    name: "share_list",
    description: "List active public shares owned by the current user, including their URLs.",
    method: "GET",
    path: "/api/shares",
    inputSchema: schema({})
  },
  {
    name: "share_unpublish",
    description: "Disable an active public share. Get the share id from share_list.",
    method: "DELETE",
    path: "/api/shares",
    inputSchema: schema({ shareId: string("Share id from share_list") }, ["shareId"])
  },
  {
    name: "export",
    description:
      "Export a note, folder or workspace. Returns an authenticated ZIP download URL valid for 15 minutes.",
    method: "POST",
    path: "/api/export",
    inputSchema: schema({ path: string("Absolute note or folder path") })
  },
  {
    name: "import_dry_run",
    description: "Inspect an uploaded ZIP using its uploadId. Returns planId, paths and conflicts.",
    method: "POST",
    path: "/api/import/dry-run",
    inputSchema: schema({ uploadId: string("Handle from notes import --upload") }, ["uploadId"])
  },
  {
    name: "import",
    description: "Apply a previously inspected import plan. Returns imported paths.",
    method: "POST",
    path: "/api/import",
    inputSchema: schema({ planId: string("Handle returned by import_dry_run") }, ["planId"])
  }
];

const returnDescriptions: Record<string, string> = {
  tree: "a directory tree bounded by path and depth",
  folder_list: "immediate children with sizes, timestamps and commit state",
  folder_create: "the created folder",
  folder_move: "the destination folder",
  folder_delete: "a deletion receipt or affected paths for dryRun",
  note_read: "content, totalLines, nextOffset and fileVersion",
  note_create: "a compact write receipt",
  note_replace: "a compact write receipt",
  note_edit: "a compact receipt and range mappings for batch edits",
  note_replace_text: "replacementCount, ranges and version",
  note_delete: "a deletion receipt",
  note_move: "the destination note",
  note_revert: "the restored path and commit",
  search_glob: "bounded paths, modification times and truncated",
  search_grep: "bounded file groups with versions, counts and effective glob",
  search_read: "one page of content, totalLines, nextOffset and fileVersion",
  version_status: "changes for the selected paths",
  version_diff: "file statuses and byte-limited differences",
  version_commit: "commit SHA, files and remainingChanges",
  version_history: "one page of commits, their files and nextCursor",
  version_show: "commit details and byte-limited differences",
  version_discard: "the affected paths",
  version_restore: "the restored path or a dry-run inventory",
  share_publish: "the snapshot URL and commit",
  share_update: "the existing URL and its updated commit",
  share_list: "active share metadata",
  share_unpublish: "the disabled share",
  export: "an authenticated download link valid for 15 minutes",
  import_dry_run: "an import plan, conflicts and planId",
  import: "imported paths"
};
export function registerMcpRoutes(app: FastifyInstance, config: AppConfig, db: Database): void {
  const authenticate = makeAuthenticate(config, db);
  app.get("/mcp", (_request, reply) => reply.code(405).header("Allow", "POST").send());
  app.post(
    "/mcp",
    {
      preHandler: async (request, reply) => {
        if (hasMcpLink(request)) {
          reply.header("Cache-Control", "no-store");
          await authenticate(request, reply);
        }
      }
    },
    async (request, reply) => {
      const body = request.body as {
        jsonrpc?: string;
        id?: string | number;
        method?: string;
        params?: { name?: string; protocolVersion?: string; arguments?: Record<string, unknown> };
      };
      const id = body?.id ?? null;
      const result = (r: unknown) => reply.send({ jsonrpc: "2.0", id, result: r });
      if (body?.jsonrpc !== "2.0" || !body.method)
        return reply.send({
          jsonrpc: "2.0",
          id,
          error: { code: -32600, message: "Invalid Request" }
        });
      if (body.method === "initialize")
        return result({
          protocolVersion: body.params?.protocolVersion ?? "2025-03-26",
          capabilities: { tools: {} },
          instructions:
            "Cloud Markdown Notes uses absolute workspace paths. Notes end in .md. Globs match from the root. Use search_read for a small range, and use its fileVersion when editing. Writes save drafts immediately. Commit to record recoverable history. At task completion inspect version_status, then commit the task paths. Use all only for the whole workspace. Preview discard with dryRun. Untracked drafts cannot be restored after deletion.",
          serverInfo: { name: "cloud-markdown-notes", version: "0.4.0" }
        });
      if (body.method === "notifications/initialized") return reply.status(202).send();
      if (body.method === "tools/list")
        return result({
          tools: tools.map(({ name, description, inputSchema, method }) => ({
            name,
            description: description + " Returns: " + returnDescriptions[name] + ".",
            inputSchema,
            annotations: {
              readOnlyHint:
                method === "GET" || name.startsWith("search_") || name === "import_dry_run",
              destructiveHint: [
                "note_revert",
                "note_replace_text",
                "share_update",
                "folder_delete",
                "note_delete",
                "folder_move",
                "note_move",
                "note_replace",
                "note_edit",
                "version_discard",
                "version_restore",
                "share_unpublish"
              ].includes(name)
            }
          }))
        });
      if (body.method === "tools/call") {
        const name = body.params?.name as string;
        const tool = tools.find((t) => t.name === name);
        if (!tool)
          return reply.send({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Unknown tool" }
          });
        const args = body.params?.arguments ?? {};
        if (!args || typeof args !== "object" || Array.isArray(args))
          return reply.send({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Expected tool arguments" }
          });
        const properties = tool.inputSchema.properties as Record<string, unknown>;
        if (Object.keys(args).some((key) => !Object.hasOwn(properties, key)))
          return reply.send({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Unknown tool argument" }
          });
        const validate = request.compileValidationSchema(tool.inputSchema);
        if (!validate(args))
          return reply.send({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid tool arguments" }
          });
        const headers: Record<string, string> = {};
        const auth = request.headers.authorization;
        if (auth) headers.authorization = auth;
        const path = buildToolPath(name, tool.path, args);
        const payload: string | undefined =
          tool.method === "GET" || tool.method === "DELETE" ? undefined : JSON.stringify(args);
        if (payload !== undefined) headers["content-type"] = "application/json";
        // Start the lazy injection inside the authenticated dispatch context.
        const response = await mcpToolCall.run(
          { user: request.currentUser },
          async () => await app.inject({ method: tool.method, url: path, headers, payload })
        );
        let data: unknown;
        try {
          data = JSON.parse(response.body);
        } catch {
          data = response.body;
        }
        return result({
          content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data) }],
          isError: response.statusCode >= 400
        });
      }
      return reply.send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" }
      });
    }
  );
}
function query(args: Record<string, unknown>): string {
  const entries = Object.entries(args).filter(([, v]) => v !== undefined && typeof v !== "object");
  const q = new URLSearchParams(entries.map(([k, v]) => [k, String(v)]));
  const s = q.toString();
  return s ? `?${s}` : "";
}
function buildToolPath(name: string, basePath: string, args: Record<string, unknown>): string {
  if (name === "share_update")
    return basePath + "/" + encodeURIComponent(String(args.shareId)) + "/update";
  if (name === "share_unpublish")
    return `${basePath}/${encodeURIComponent(String(args.shareId ?? ""))}`;
  if (name === "note_read" || name === "tree") return basePath + query(args);
  if (
    name === "note_replace_text" ||
    name === "note_read" ||
    name === "note_replace" ||
    name === "note_edit" ||
    name === "note_delete" ||
    name === "search_read"
  ) {
    const paging =
      name === "note_delete"
        ? query({ ifMatch: args.ifMatch }).replace(/^\?/, "&")
        : name === "search_read"
          ? query({ offset: args.offset, limit: args.limit }).replace(/^\?/, "&")
          : "";
    return `${basePath}?path=${encodeURIComponent(String(args.path ?? ""))}${paging}`;
  }
  if (["version_show", "version_diff", "version_status", "version_history"].includes(name)) {
    const q = new URLSearchParams(query(args));
    if (Array.isArray(args.paths)) for (const p of args.paths) q.append("paths", String(p));
    return basePath + "?" + q;
  }
  return toolUsesQuery(name) ? basePath + query(args) : basePath;
}
function toolUsesQuery(name: string): boolean {
  return name === "folder_list" || name === "folder_delete" || name === "share_unpublish";
}
