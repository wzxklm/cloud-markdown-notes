import assert from "node:assert/strict";

const apiBase = process.env.API_BASE_URL ?? "http://app:3000/api";
const mcpUrl = new URL("mcp", apiBase.replace(/api\/?$/, "")).toString();
const adminUsername = process.env.ADMIN_USERNAME ?? "admin";
const adminPassword = process.env.ADMIN_PASSWORD ?? "admin-password";
let requestId = 0;

type RpcResult = {
  serverInfo?: { name: string };
  instructions?: string;
  capabilities?: { tools: { listChanged: boolean } };
  tools?: {
    name: string;
    description: string;
    inputSchema: { properties: Record<string, { type: string }> };
  }[];
  content?: { text: string }[];
  isError?: boolean;
};
type RpcResponse = { result?: RpcResult; error?: { code: number; message: string } };

async function rpc(
  method: string,
  params: unknown = {},
  auth?: string | Record<string, string>
): Promise<RpcResponse> {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(typeof auth === "string" ? { authorization: `Bearer ${auth}` } : auth)
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params })
  });
  assert.equal(response.status, 200, `${method} returned HTTP ${response.status}`);
  return (await response.json()) as RpcResponse;
}

async function tool(
  name: string,
  args: Record<string, unknown>,
  auth?: string | Record<string, string>
): Promise<RpcResult> {
  const response = await rpc("tools/call", { name, arguments: args }, auth);
  assert.ok(response.result, `Missing result for ${name}`);
  return response.result;
}

function text(result: RpcResult): string {
  return result.content?.[0]?.text ?? "";
}

async function main(): Promise<void> {
  const initialized = await rpc("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(initialized.result?.serverInfo?.name, "cloud-markdown-notes");

  assert.equal(initialized.result?.capabilities?.tools.listChanged, true);
  assert.match(initialized.result?.instructions ?? "", /absolute workspace paths/);
  const listed = await rpc("tools/list");
  for (const entry of listed.result?.tools ?? [])
    assert.equal(entry.description.match(/\bReturns\b/gi)?.length, 1, entry.name);
  const names = new Set((listed.result?.tools ?? []).map((entry: { name: string }) => entry.name));
  for (const name of ["tree", "note_create", "note_read", "search_glob", "version_commit"]) {
    assert.ok(names.has(name), `MCP tool ${name} is missing`);
  }

  for (const name of ["version_commit", "version_discard"]) {
    const properties = listed.result?.tools?.find((entry) => entry.name === name)?.inputSchema
      .properties;
    assert.equal(properties?.paths?.type, "array");
    assert.equal(properties?.all?.type, "boolean");
  }

  const unauthorized = await tool("tree", {});
  assert.equal(unauthorized.isError, true, "Unauthenticated tool call should fail");

  const loginResponse = await fetch(
    new URL("auth/login", apiBase.endsWith("/") ? apiBase : `${apiBase}/`),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: adminUsername, password: adminPassword })
    }
  );
  assert.equal(loginResponse.status, 200);
  const login = (await loginResponse.json()) as { data: { token: string } };
  const token = login.data.token;

  const username = "mcp-user-" + Date.now();
  const password = "test:password";
  async function api(path: string, method: string, bearer?: string, body?: unknown) {
    return fetch(apiBase + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(bearer ? { authorization: "Bearer " + bearer } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }
  const account = { username, password };
  const register = await api("/auth/register", "POST", undefined, account);
  assert.equal(register.status, 201);
  const pending = (await register.json()).data;
  assert.equal((await api("/mcp-keys", "POST", pending.token, { name: "too early" })).status, 401);
  assert.equal(
    (await api("/admin/users/" + pending.user.id + "/activate", "POST", token, {})).status,
    200
  );
  const session = (await (await api("/auth/login", "POST", undefined, account)).json()).data.token;

  async function issue(name: string) {
    const res = await api("/mcp-keys", "POST", session, { name });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("cache-control"), "no-store");
    return (await res.json()).data as { key: { id: string }; secret: string; linkPath: string };
  }
  const laptop = await issue("Laptop");
  const desktop = await issue("Desktop");
  async function linked(path: string, method: string, params = {}, bearer?: string) {
    return fetch(new URL(path, process.env.WEB_BASE_URL ?? mcpUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(bearer ? { authorization: "Bearer " + bearer } : {})
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params })
    });
  }
  for (const method of ["initialize", "tools/list"]) {
    const response = await linked(laptop.linkPath, method);
    assert.equal(response.status, 200);
    assert.ok((await response.json()).result);
  }
  for (const path of [
    "/mcp?link=",
    "/mcp?link=invalid",
    "/mcp?link=" + laptop.secret,
    "/mcp?link=" + session
  ]) {
    assert.equal((await linked(path, "initialize")).status, 401);
  }
  assert.equal((await linked(laptop.linkPath, "initialize", {}, token)).status, 401);
  const webUrl = new URL(laptop.linkPath, process.env.WEB_BASE_URL ?? mcpUrl);
  const eventHeaders = { accept: "text/event-stream" };
  async function firstFrame(url: URL, headers: Record<string, string>) {
    const controller = new AbortController();
    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)])
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let frame = "";
      while (!frame.includes("\n\n")) {
        const { done, value } = await reader.read();
        assert.ok(!done, "MCP notification stream closed before the first frame");
        frame += value;
      }
      return frame.split("\n\n")[0];
    } finally {
      controller.abort();
    }
  }
  const initialFrame = await firstFrame(webUrl, eventHeaders);
  const cursor = /^id: (.+)$/m.exec(initialFrame)![1];
  const change = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
  assert.deepEqual(JSON.parse(/^data: (.+)$/m.exec(initialFrame)![1]), change);
  assert.equal(await firstFrame(webUrl, { ...eventHeaders, "last-event-id": cursor }), ": current");
  const oldCursor = cursor.split(".")[0] + "." + "0".repeat(64);
  const renewed = await firstFrame(webUrl, { ...eventHeaders, "last-event-id": oldCursor });
  assert.deepEqual(JSON.parse(/^data: (.+)$/m.exec(renewed)![1]), change);
  assert.ok(/^id: (.+)$/m.exec(renewed)![1].endsWith(cursor.slice(cursor.indexOf("."))));
  assert.match(
    await firstFrame(new URL(mcpUrl), {
      ...eventHeaders,
      authorization: "Bearer " + laptop.secret
    }),
    /notifications\/tools\/list_changed/
  );
  assert.equal((await fetch(mcpUrl, { headers: eventHeaders })).status, 401);
  assert.equal(
    (await fetch(webUrl, { headers: { ...eventHeaders, origin: "https://other.invalid" } })).status,
    403
  );
  assert.equal((await fetch(webUrl, { headers: { accept: "application/json" } })).status, 406);

  const linkToken = new URL(laptop.linkPath, mcpUrl).searchParams.get("link")!;
  assert.equal((await api("/auth/me", "GET", linkToken)).status, 401);
  assert.equal((await tool("tree", {}, linkToken)).isError, true);
  const list = (await (await api("/mcp-keys", "GET", session)).json()).data.keys;
  assert.equal(list.length, 2);
  assert.deepEqual(Object.keys(list[0]).sort(), ["createdAt", "id", "name"]);
  assert.equal((await api("/mcp-keys", "POST", laptop.secret, { name: "denied" })).status, 401);
  assert.equal((await api("/auth/me", "GET", laptop.secret)).status, 401);
  assert.equal(
    (await tool("tree", {}, { "X-Notes-Username": username, "X-Notes-Password": password }))
      .isError,
    true
  );
  assert.equal(
    (
      await tool(
        "tree",
        {},
        { authorization: "Basic " + Buffer.from(username + ":" + password).toString("base64") }
      )
    ).isError,
    true
  );
  const privateNote = await tool(
    "note_create",
    { path: "/private.md", content: "user only" },
    laptop.secret
  );
  assert.equal(privateNote.isError, false, text(privateNote));
  assert.equal((await tool("note_read", { path: "/private.md" }, token)).isError, true);
  const readParams = { name: "note_read", arguments: { path: "/private.md" } };
  const own = await linked(laptop.linkPath, "tools/call", readParams);
  assert.match(text((await own.json()).result), /user only/);
  const changed = await linked(laptop.linkPath, "tools/call", {
    name: "note_create",
    arguments: { path: "/link.md", content: "written via link" }
  });
  assert.equal((await changed.json()).result.isError, false);
  assert.equal((await tool("note_read", { path: "/link.md" }, token)).isError, true);
  await api("/mcp-keys/" + laptop.key.id, "DELETE", token);
  assert.match(text(await tool("note_read", { path: "/private.md" }, laptop.secret)), /user only/);
  assert.equal((await api("/mcp-keys/" + laptop.key.id, "DELETE", session)).status, 200);
  assert.equal((await tool("tree", {}, laptop.secret)).isError, true);
  assert.equal((await linked(laptop.linkPath, "tools/call", readParams)).status, 401);
  assert.equal((await fetch(webUrl, { headers: eventHeaders })).status, 401);
  assert.equal((await linked(desktop.linkPath, "tools/call", readParams)).status, 200);
  assert.equal((await api("/auth/logout", "POST", session, {})).status, 200);
  assert.match(text(await tool("note_read", { path: "/private.md" }, desktop.secret)), /user only/);

  const path = `/mcp-${Date.now()}.md`;
  const created = await tool("note_create", { path, content: "# MCP test\n" }, token);
  assert.doesNotMatch(text(created), /MCP test/);
  assert.match(text(created), /fileVersion/);
  const read = await tool("note_read", { path }, token);
  assert.match(text(read), /MCP test/);
  const search = await tool("search_grep", { pattern: "MCP test" }, token);
  assert.match(text(search), /MCP test/);
  assert.equal(JSON.parse(text(search)).data.glob, "/**/*.md");
  const excluded = await tool("search_grep", { pattern: "MCP test", glob: "/missing/*.md" }, token);
  assert.equal(JSON.parse(text(excluded)).data.filesScanned, 0);
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const response = await tool(name, args, token);
    assert.equal(response.isError, false, text(response));
    return JSON.parse(text(response)).data;
  };
  const draft = path.replace(".md", "-draft.md");
  await invoke("note_create", { path: draft, content: "MCP test" });
  for (const glob of [path, path.slice(1)]) {
    const filtered = await invoke("search_grep", { pattern: "MCP test", glob });
    assert.deepEqual(
      filtered.files.map((f: { path: string }) => f.path),
      [path]
    );
    assert.equal(filtered.filesScanned, 1);
    assert.equal(filtered.glob, path);
  }
  const version = JSON.parse(text(created)).data.note.fileVersion;
  const edited = await invoke("note_replace_text", {
    path,
    oldText: "MCP",
    newText: "agent",
    ifMatch: version
  });
  assert.equal(edited.note.replacementCount, 1);
  const stale = await tool(
    "note_edit",
    { path, content: "old", fromLine: 1, toLine: 1, ifMatch: version },
    token
  );
  assert.equal(JSON.parse(text(stale)).error.currentFileVersion, edited.note.fileVersion);
  const conflict = await tool("note_delete", { path, ifMatch: version }, token);
  const deleteError = JSON.parse(text(conflict)).error;
  assert.equal(deleteError.code, "EDIT_CONFLICT");
  assert.match(deleteError.message, /before retrying deletion/);
  assert.equal(deleteError.currentFileVersion, edited.note.fileVersion);
  for (const invalid of [
    { edits: [{}] },
    { edits: [] },
    { edits: [{ append: true }] },
    { edits: [{ content: "x" }] },
    { edits: [{ append: true, insertAfter: 0, content: "x" }] },
    { edits: [{ insertAfter: -1, content: "x" }] },
    { insertAfter: -1, content: "x" },
    { append: true, fromLine: 1, content: "x" },
    { edits: [{ append: true, content: "x" }], content: "x" }
  ]) {
    const response = await rpc(
      "tools/call",
      { name: "note_edit", arguments: { path, ifMatch: edited.note.fileVersion, ...invalid } },
      token
    );
    assert.equal(response.error?.code, -32602);
  }
  const batch = await invoke("note_edit", {
    path,
    ifMatch: edited.note.fileVersion,
    edits: [
      { insertAfter: 0, content: "intro" },
      { append: true, content: "end" }
    ],
    returnContent: true
  });
  assert.equal(batch.note.content, "intro\n# agent test\nend\n");
  assert.equal((await tool("version_discard", {}, token)).isError, true);
  assert.equal((await tool("version_commit", { message: "missing scope" }, token)).isError, true);
  const beforeStatus = await invoke("version_status", {});
  const beforeHistory = await invoke("version_history", { limit: 1 });
  for (const name of ["version_commit", "version_discard"]) {
    const required = name === "version_commit" ? { message: "Invalid scope" } : {};
    const invalid: [Record<string, unknown>, RegExp][] = [
      [{ paths: JSON.stringify([path]) }, /paths must be a JSON array/],
      [{ paths: path }, /paths must be a JSON array/],
      [{ paths: [[path]] }, /paths\[0\]/],
      [{ paths: [{ path: [path], fileVersion: batch.note.fileVersion }] }, /paths\[0\]/],
      [{ all: "true" }, /all must be a JSON boolean/],
      [{ paths: [path], all: "false" }, /all must be a JSON boolean/]
    ];
    if (name === "version_discard")
      invalid.push([{ paths: [draft], dryRun: "false" }, /dryRun must be a JSON boolean/]);
    for (const [scope, expected] of invalid) {
      const bad = await rpc("tools/call", { name, arguments: { ...required, ...scope } }, token);
      assert.equal(bad.error?.code, -32602);
      assert.match(bad.error.message, expected);
    }
    const relative = await tool(name, { ...required, paths: [path.slice(1)] }, token);
    assert.equal(JSON.parse(text(relative)).error.code, "PATH_INVALID");
  }
  assert.deepEqual(await invoke("version_status", {}), beforeStatus);
  assert.deepEqual(await invoke("version_history", { limit: 1 }), beforeHistory);
  assert.ok((await invoke("version_discard", { all: true, dryRun: true })).paths.includes(draft));

  const committed = await invoke("version_commit", {
    message: "Scoped commit",
    paths: [{ path, fileVersion: batch.note.fileVersion }]
  });
  assert.deepEqual(committed.files, [path]);
  const discardPreview = await invoke("version_discard", { paths: [draft], dryRun: true });
  assert.deepEqual(discardPreview, { paths: [draft], ok: true, dryRun: true });
  assert.equal((await invoke("note_read", { path: draft })).note.content, "MCP test");
  assert.deepEqual(await invoke("version_discard", { paths: [draft] }), {
    ...discardPreview,
    dryRun: false
  });
  assert.equal((await tool("note_read", { path: draft }, token)).isError, true);

  const literal = await invoke("note_replace", {
    path,
    content: "same\nsame\n",
    ifMatch: batch.note.fileVersion
  });
  for (const format of ["names", "stat", "patch"]) {
    const diff = await invoke("version_diff", { paths: [path], format });
    const { show } = await invoke("version_show", {
      paths: [path],
      commit: committed.commit.sha,
      format
    });
    for (const result of [diff, show]) {
      if (format === "patch") assert.ok(result.diff.includes("+++ " + path));
      else if (format === "stat") assert.ok(result.diff.startsWith(path + " | "));
      else assert.equal(result.diff, path);
    }
    const short = await invoke("version_diff", { paths: [path], format, maxBytes: 3 });
    assert.equal(short.diff, diff.diff.slice(0, 3));
    assert.equal(short.truncated, true);
  }
  const base = { path, ifMatch: literal.note.fileVersion, newText: "edited" };
  for (const oldText of ["", "absent", "same"])
    assert.equal((await tool("note_replace_text", { ...base, oldText }, token)).isError, true);
  const multi = await invoke("note_replace_text", { ...base, oldText: "same", replaceAll: true });
  assert.equal(multi.note.replacementCount, 2);
  const overlapping = await tool(
    "note_edit",
    {
      path,
      ifMatch: multi.note.fileVersion,
      edits: [
        { fromLine: 1, toLine: 2, content: "x" },
        { fromLine: 2, toLine: 2, content: "y" }
      ]
    },
    token
  );
  assert.equal(overlapping.isError, true);
  const passage = await invoke("note_replace_text", {
    path,
    ifMatch: multi.note.fileVersion,
    oldText: "edited\nedited",
    newText: "hello"
  });
  const share = await invoke("share_publish", { path, commit: { message: "Publish one note" } });
  await invoke("note_edit", {
    path,
    ifMatch: passage.note.fileVersion,
    append: true,
    content: "world"
  });
  const next = await invoke("version_commit", { paths: [path], message: "Next snapshot" });
  const update = await invoke("share_update", { shareId: share.share.id });
  assert.equal(update.share.url, share.share.url);
  assert.equal(update.share.commitSha, next.commit.sha);
  const page = await invoke("version_history", { path, limit: 1 });
  assert.equal(page.commits.length, 1);
  assert.ok(page.nextCursor);
  assert.ok(
    (
      await invoke("version_show", {
        commit: next.commit.sha,
        paths: [path],
        format: "patch",
        maxBytes: 7
      })
    ).show.truncated
  );
  const exported = await invoke("export", { path });
  const download = await fetch(
    exported.url.replace(new URL(exported.url).origin, new URL(apiBase).origin),
    { headers: { authorization: "Bearer " + token } }
  );
  assert.equal(download.status, 200);
  const uploaded = await fetch(apiBase + "/import/upload", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/zip" },
    body: await download.arrayBuffer()
  });
  assert.equal(uploaded.status, 200);
  const { uploadId } = (await uploaded.json()).data;
  const planned = await invoke("import_dry_run", { uploadId });
  assert.ok(planned.plan.conflicts.length);
  assert.equal((await tool("import", { planId: planned.planId }, desktop.secret)).isError, true);
  assert.equal((await tool("import", { planId: planned.planId }, token)).isError, true);
  const fresh = await invoke("note_read", { path });
  const parallel = await Promise.all(
    ["a", "b"].map((content) =>
      tool("note_edit", { path, append: true, content, ifMatch: fresh.note.fileVersion }, token)
    )
  );
  assert.equal(parallel.filter((r) => !r.isError).length, 1);
  assert.match(text(parallel.find((r) => r.isError)!), /EDIT_CONFLICT/);
  const long = Array.from({ length: 205 }, (_, index) => String(index + 1)).join("\n");
  const longPath = path.replace(".md", "-long.md");
  await invoke("note_create", { path: longPath, content: long });
  const first = await invoke("note_read", { path: longPath });
  assert.equal(first.note.nextOffset, 201);
  assert.equal(
    (await invoke("search_read", { path: longPath, offset: 201 })).note.content,
    "201\n202\n203\n204\n205"
  );
  for (const name of ["note_read", "search_read"]) {
    const response = await tool(name, { path: longPath, offset: 206 }, token);
    assert.equal(response.isError, true);
    assert.equal(JSON.parse(text(response)).error.totalLines, 205);
  }
  assert.equal(
    (await invoke("version_status", { paths: [longPath] })).changes[0].firstUncommittedAt !== null,
    true
  );
  const snapshot = await invoke("version_commit", { paths: [longPath], message: "Long fixture" });
  const archived = await invoke("export", { path: longPath });
  const bytes = await fetch(
    archived.url.replace(new URL(archived.url).origin, new URL(apiBase).origin),
    { headers: { authorization: "Bearer " + token } }
  );
  const up = await fetch(apiBase + "/import/upload", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/zip" },
    body: await bytes.arrayBuffer()
  });
  const handle = (await up.json()).data.uploadId;
  const deleted = await invoke("note_delete", { path: longPath, ifMatch: first.note.fileVersion });
  assert.equal(deleted.path, longPath);
  assert.deepEqual(deleted.paths, [longPath]);
  assert.match(deleted.warning, /uncommitted content cannot be recovered/);
  const folder = path + "-dir";
  await invoke("folder_create", { path: folder });
  await invoke("note_create", { path: folder + "/新 note.md", content: "draft" });
  const folderPreview = await invoke("folder_delete", { path: folder, dryRun: true });
  assert.equal(folderPreview.dryRun, true);
  assert.deepEqual(folderPreview.paths, [folder, folder + "/新 note.md"]);
  assert.match(folderPreview.warning, /uncommitted content cannot be recovered/);
  assert.equal((await invoke("note_read", { path: folder + "/新 note.md" })).note.content, "draft");
  assert.deepEqual(await invoke("folder_delete", { path: folder }), {
    ...folderPreview,
    dryRun: false
  });
  assert.equal((await tool("note_read", { path: folder + "/新 note.md" }, token)).isError, true);
  const plan = await invoke("import_dry_run", { uploadId: handle });
  assert.equal(plan.plan.conflicts.length, 0);
  await invoke("note_create", { path: longPath, content: "later" });
  assert.match(text(await tool("import", { planId: plan.planId }, token)), /IMPORT_CONFLICT/);
  await invoke("note_delete", { path: longPath });
  assert.deepEqual((await invoke("import", { planId: plan.planId })).imported.files, [longPath]);
  const preview = await invoke("version_restore", {
    path: longPath,
    type: "note",
    commit: snapshot.commit.sha,
    dryRun: true
  });
  assert.deepEqual(preview.paths, [longPath]);
  const movedPath = path.replace(".md", " moved 中文.md");
  await invoke("note_move", { fromPath: longPath, toPath: movedPath });
  const moved = await invoke("version_commit", {
    paths: [longPath, movedPath],
    message: "Move note"
  });
  const movedStat = await invoke("version_show", { commit: moved.commit.sha, format: "stat" });
  assert.ok(movedStat.show.diff.includes(longPath + " => " + movedPath));
  const movedPatch = await invoke("version_show", { commit: moved.commit.sha, format: "patch" });
  assert.ok(movedPatch.show.diff.includes("rename from " + longPath));
  assert.ok(movedPatch.show.diff.includes("rename to " + movedPath));
  const unknown = await rpc("tools/call", { name: "missing_tool", arguments: {} }, token);
  assert.equal(unknown.error?.code, -32602);
  console.log("[mcp-test] passed");
}

await main();
