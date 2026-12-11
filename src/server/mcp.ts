import { createHash, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import type { FastifyInstance } from "fastify";
import { hasMcpLink, makeAuthenticate, mcpToolCall } from "./auth";
import type { AppConfig } from "./config";
import { imageUploadSchema } from "./image-upload";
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
// Scope controls which drafts are changed. Validate the original JSON before Fastify coerces it.
function scopeArgumentError(args: Record<string, unknown>): string | undefined {
  for (const field of ["all", "dryRun"]) {
    if (args[field] !== undefined && typeof args[field] !== "boolean")
      return `${field} must be a JSON boolean.`;
  }
  if (args.paths === undefined) return;
  if (!Array.isArray(args.paths)) return "paths must be a JSON array.";
  for (const [index, item] of args.paths.entries()) {
    if (typeof item === "string") continue;
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      typeof item.path !== "string" ||
      typeof item.fileVersion !== "string" ||
      Object.keys(item).some((key) => key !== "path" && key !== "fileVersion")
    )
      return `paths[${index}] must be a path string or an object with string path and fileVersion fields.`;
  }
}

const editFields = {
  content: string("Replacement or inserted text"),
  fromLine: { type: "integer", minimum: 1 },
  toLine: { type: "integer", minimum: 1 },
  insertAfter: {
    type: "integer",
    minimum: 0,
    description: "Use 0 to insert before the first line"
  },
  append: { type: "boolean", const: true }
};
const singleEditForms = [
  {
    required: ["content", "fromLine", "toLine"],
    properties: { insertAfter: false, append: false }
  },
  {
    required: ["content", "insertAfter"],
    properties: { fromLine: false, toLine: false, append: false }
  },
  {
    required: ["content", "append"],
    properties: { fromLine: false, toLine: false, insertAfter: false }
  }
];

const tools: Tool[] = [
  {
    name: "image_prepare_upload",
    description: "For a local image, request a single-use upload URL. POST multipart form field image with the actual file from the local machine (curl -F image=@path). The upload response contains public NodeImage Markdown to insert with note_create or note_edit. For ChatGPT attachments use image_upload.",
    method: "POST",
    path: "/api/images/prepare",
    inputSchema: schema({ alt: imageUploadSchema.properties.alt })
  },
  {
    name: "image_upload",
    description: "Upload the selected image attachment to NodeImage. Anyone with the resulting link can view it. Use the Markdown in note_create or note_edit.",
    method: "POST",
    path: "/api/images/upload",
    inputSchema: imageUploadSchema
  },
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
      "Delete the folder and all its contents from the workspace. Preview the affected paths with dryRun. Uncommitted content cannot be recovered from version history.",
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
      "Read a Markdown note and its fileVersion. Reads up to 200 lines by default. Use full only for complete content.",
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
      "Save a new Markdown note in the workspace. Its parent folder must exist and its destination path must be unused.",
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
      "Overwrite the entire note using the fileVersion of the content you reviewed. On EDIT_CONFLICT, read again and reconcile the replacement with the newer content.",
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
      "Replace a literal string in a cloud note. Multiple occurrences require replaceAll.",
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
    description: "Restore one note from HEAD.",
    method: "POST",
    path: "/api/version/revert",
    inputSchema: schema({ path: string("Absolute .md path") }, ["path"])
  },
  {
    name: "share_update",
    description: "Update an existing share to its latest committed snapshot.",
    method: "POST",
    path: "/api/shares",
    inputSchema: schema({ shareId: string("Owned share ID") }, ["shareId"])
  },
  {
    name: "note_edit",
    description:
      "Replace an inclusive line range, insert after a line, append, or batch edits against one reviewed fileVersion. On EDIT_CONFLICT, read again and locate the intended lines in the newer version.",
    method: "PATCH",
    path: "/api/notes",
    inputSchema: {
      ...schema(
        {
          path: string("Absolute .md path"),
          ifMatch: string("Reviewed fileVersion"),
          returnContent: { type: "boolean" },
          ...editFields,
          edits: {
            type: "array",
            minItems: 1,
            items: {
              ...schema(editFields, ["content"]),
              oneOf: singleEditForms
            }
          }
        },
        ["path", "ifMatch"]
      ),
      oneOf: [
        ...singleEditForms.map((form) => ({
          ...form,
          properties: { ...form.properties, edits: false }
        })),
        {
          required: ["edits"],
          properties: {
            content: false,
            fromLine: false,
            toLine: false,
            insertAfter: false,
            append: false
          }
        }
      ]
    }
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
      "Delete one Markdown note from the workspace. Uncommitted content cannot be recovered from version history.",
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
      "Find paths matching a glob, newest modifications first. Globs match from the workspace root with optional leading /. A single * stays within a directory, ** crosses directories.",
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
      "Search Markdown contents by literal text or regex. Use search_read for a longer passage around a match.",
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
    description: "Export a note, folder or workspace.",
    method: "POST",
    path: "/api/export",
    inputSchema: schema({ path: string("Absolute note or folder path") })
  },
  {
    name: "import_dry_run",
    description: "Inspect an uploaded ZIP using its uploadId.",
    method: "POST",
    path: "/api/import/dry-run",
    inputSchema: schema({ uploadId: string("Handle from notes import --upload") }, ["uploadId"])
  },
  {
    name: "import",
    description: "Apply a previously inspected import plan.",
    method: "POST",
    path: "/api/import",
    inputSchema: schema({ planId: string("Handle returned by import_dry_run") }, ["planId"])
  }
];

const returnDescriptions: Record<string, string> = {
  image_prepare_upload: "uploadUrl and expiresAt (5 minutes)",
  image_upload: "url and markdown",
  tree: "a directory tree bounded by path and depth",
  folder_list: "immediate children with sizes, timestamps and commit state",
  folder_create: "the created folder",
  folder_move: "the destination folder",
  folder_delete: "the target path, affected paths, dryRun and a recovery warning",
  note_read: "content, totalLines, nextOffset and fileVersion",
  note_create: "path, fileVersion, line counts and commit state",
  note_replace: "path, fileVersion, line counts and commit state",
  note_edit: "a compact receipt and range mappings for batch edits",
  note_replace_text: "replacementCount, ranges and version",
  note_delete: "the deleted path, affected paths, dryRun and a recovery warning",
  note_move: "the destination note",
  note_revert: "the restored path and commit",
  search_glob: "bounded paths, modification times and truncated",
  search_grep:
    "file groups with fileVersion and line numbers, the effective glob, filesScanned, totalMatches and truncated",
  search_read: "one page of content, totalLines, nextOffset and fileVersion",
  version_status: "changes for the selected paths",
  version_diff: "file statuses and byte-limited differences",
  version_commit: "commit SHA, files and remainingChanges",
  version_history: "one page of commits, their files and nextCursor",
  version_show: "commit details and byte-limited differences",
  version_discard: "the affected paths and dryRun",
  version_restore: "the restored path or a dry-run inventory",
  share_publish: "the snapshot URL and commit",
  share_update: "the existing URL and its updated commit",
  share_list: "active share metadata",
  share_unpublish: "the disabled share",
  export: "an authenticated download link valid for 15 minutes",
  import_dry_run: "an import plan, conflicts and planId",
  import: "imported paths"
};
const publishedTools = tools.map(({ name, description, inputSchema, method }) => ({
  name,
  description: description + " Returns: " + returnDescriptions[name] + ".",
  inputSchema,
  ...(name === "image_upload" ? { _meta: { "openai/fileParams": ["file"] } } : {}),
  annotations: {
    ...(name === "image_upload" ? { openWorldHint: true, idempotentHint: false } : {}),
    readOnlyHint: method === "GET" || name.startsWith("search_") || name === "import_dry_run",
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
}));

const catalogRevision = createHash("sha256").update(JSON.stringify(publishedTools)).digest("hex");
const listChangedEvent =
  'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n';

function acceptsEvents(accept = ""): boolean {
  return accept.split(",").some((range) => {
    const [type, ...parameters] = range.toLowerCase().trim().split(";");
    return (
      type.trim() === "text/event-stream" &&
      !parameters.some((p) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(p))
    );
  });
}

export function registerMcpRoutes(app: FastifyInstance, config: AppConfig, db: Database): void {
  const authenticate = makeAuthenticate(config, db);
  const streams = new Set<PassThrough>();
  app.addHook("preClose", async () => {
    for (const stream of streams) stream.end();
  });
  app.get("/mcp", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!acceptsEvents(request.headers.accept)) return reply.code(406).send();
    if (request.headers.origin && request.headers.origin !== new URL(config.publicBaseUrl).origin)
      return reply.code(403).send();
    await mcpToolCall.run({}, () => authenticate(request, reply));
    if (reply.sent) return;

    // Tool definitions are immutable within a process. A deployment closes the stream;
    // a reconnecting client can carry its previous catalog revision in Last-Event-ID.
    const stream = new PassThrough();
    streams.add(stream);
    const previous = request.headers["last-event-id"];
    if (typeof previous === "string" && previous.endsWith("." + catalogRevision)) {
      stream.write(": current\n\n");
    } else {
      stream.write("id: " + randomUUID() + "." + catalogRevision + "\n" + listChangedEvent);
    }
    const heartbeat = setInterval(() => {
      if (!stream.writableNeedDrain) stream.write(": keepalive\n\n");
    }, 20_000);
    reply.raw.once("close", () => {
      clearInterval(heartbeat);
      streams.delete(stream);
      stream.destroy();
    });
    return reply.type("text/event-stream").header("X-Accel-Buffering", "no").send(stream);
  });
  app.post(
    "/mcp",
    {
      preHandler: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        if (hasMcpLink(request)) {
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
      if (body.method === "initialize") {
        const requested = body.params?.protocolVersion ?? "2025-03-26";
        const supported = ["2025-03-26", "2025-06-18", "2025-11-25"];
        return result({
          protocolVersion: supported.includes(requested) ? requested : "2025-11-25",
          capabilities: { tools: { listChanged: true } },
          instructions:
            "Cloud Markdown Notes uses absolute workspace paths. Notes end in .md. Globs match from the root. Use search_read for a small range, and use its fileVersion when editing. Writes save drafts immediately. Commit to record recoverable history. At task completion inspect version_status, then commit the task paths. Use all only for the whole workspace. Preview discard with dryRun. Untracked drafts cannot be restored after deletion.",
          serverInfo: { name: "cloud-markdown-notes", version: "0.5.0" }
        });
      }
      if (body.method === "notifications/initialized") return reply.status(202).send();
      if (body.method === "tools/list") return result({ tools: publishedTools });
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
        if (name === "version_commit" || name === "version_discard") {
          const message = scopeArgumentError(args);
          if (message) return reply.send({ jsonrpc: "2.0", id, error: { code: -32602, message } });
        }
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
