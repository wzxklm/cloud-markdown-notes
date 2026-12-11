import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../../src/server/app";
import { loadConfig } from "../../src/server/config";
import { closeDatabase } from "../../src/server/db";

assert.equal(process.env.APP_ENV, "test");
const config = { ...loadConfig(), nodeImageApiKey: "test-image-key" };
const app = buildApp(config);
const source = "https://files.oaiusercontent.com/attachment";
const direct = "https://cdn.nodeimage.com/i/test.png";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64"
);
const input = { file: { download_url: source, file_id: "file_test" }, alt: "Chart [1]" };
let uploadStatus = 200;
let sourceResponse = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(png.subarray(0, 3));
        controller.enqueue(png.subarray(3));
        controller.close();
      }
    })
  );
const realFetch = globalThis.fetch;
let downloads = 0;
let uploads = 0;
globalThis.fetch = async (target, options) => {
  const headers = new Headers(options?.headers);
  if (String(target) === source) {
    downloads++;
    assert.equal(headers.has("X-API-Key"), false);
    return sourceResponse();
  }
  assert.equal(String(target), "https://api.nodeimage.com/api/upload");
  assert.equal(headers.get("X-API-Key"), config.nodeImageApiKey);
  const fields = await new Response(options?.body, { headers }).formData();
  const file = fields.get("image");
  assert.ok(file instanceof File);
  assert.equal(file.type, "image/png");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  uploads++;
  return Response.json({ success: true, links: { direct } }, { status: uploadStatus });
};

async function rpc(url: string, method: string, params = {}) {
  const res = await app.inject({
    method: "POST",
    url,
    payload: { jsonrpc: "2.0", id: 1, method, params }
  });
  assert.equal(res.statusCode, 200);
  return res.json();
}
async function call(url: string, name: string, args: object) {
  const res = await rpc(url, "tools/call", { name, arguments: args });
  return JSON.parse(res.result.content[0].text);
}

try {
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: config.adminUsername, password: config.adminPassword }
  });
  const headers = { authorization: "Bearer " + login.json().data.token };
  const key = await app.inject({
    method: "POST",
    url: "/api/mcp-keys",
    headers,
    payload: { name: "image upload test" }
  });
  const {
    linkPath,
    key: { id }
  } = key.json().data;
  try {
    const list = await rpc(linkPath, "tools/list");
    const tool = list.result.tools.find((t: { name: string }) => t.name === "image_upload");
    assert.deepEqual(tool._meta["openai/fileParams"], ["file"]);
    assert.equal(tool.annotations.openWorldHint, true);
    assert.deepEqual(tool.inputSchema.properties.file.required, ["download_url", "file_id"]);
    assert.equal((await call("/mcp", "image_upload", input)).error.code, "UNAUTHENTICATED");
    assert.equal(
      (
        await rpc(linkPath, "tools/call", {
          name: "image_upload",
          arguments: { file: { file_id: "file_test" } }
        })
      ).error.code,
      -32602
    );
    assert.equal(downloads, 0);

    const receipt = (await call(linkPath, "image_upload", input)).data;
    assert.equal(receipt.url, direct);
    assert.equal(receipt.markdown, "![Chart \\[1\\]](" + direct + ")");
    const path = "/image-fixture-" + randomUUID() + ".md";
    const note = (await call(linkPath, "note_create", { path, content: receipt.markdown })).data
      .note;
    try {
      assert.equal(
        (await call(linkPath, "note_read", { path })).data.note.content,
        receipt.markdown
      );
    } finally {
      await call(linkPath, "note_delete", { path, ifMatch: note.fileVersion });
    }

    uploadStatus = 403;
    assert.equal((await call(linkPath, "image_upload", input)).error.code, "IMAGE_UPLOAD_FAILED");
    sourceResponse = () => new Response("html content");
    assert.equal((await call(linkPath, "image_upload", input)).error.code, "VALIDATION_ERROR");
    sourceResponse = () => new Response(null, { status: 403 });
    assert.equal((await call(linkPath, "image_upload", input)).error.code, "IMAGE_DOWNLOAD_FAILED");
    sourceResponse = () =>
      new Response(png, { headers: { "content-length": String(101 * 1024 * 1024) } });
    assert.equal((await call(linkPath, "image_upload", input)).error.code, "IMAGE_TOO_LARGE");
    sourceResponse = () => Response.redirect("http://127.0.0.1/image");
    assert.equal((await call(linkPath, "image_upload", input)).error.code, "VALIDATION_ERROR");
    assert.equal(uploads, 2);
    uploadStatus = 200;
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const upload = (pathname: string, auth = {}) => {
      const form = new FormData();
      form.set("image", new Blob([png]), "test.png");
      return realFetch(origin + pathname, { method: "POST", headers: auth, body: form });
    };
    assert.equal((await upload("/api/images/file")).status, 401);
    const api = await upload("/api/images/file", headers);
    assert.equal(api.status, 200);
    assert.equal((await api.json()).data.markdown, "![test.png](" + direct + ")");
    assert.equal((await call("/mcp", "image_prepare_upload", {})).error.code, "UNAUTHENTICATED");
    async function prepare() {
      const result = await call(linkPath, "image_prepare_upload", { alt: "Chart" });
      const url = new URL(result.data.uploadUrl);
      return url.pathname + url.search;
    }
    const ticket = await prepare();
    const attempts = await Promise.all([upload(ticket), upload(ticket)]);
    assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 401]);
    assert.equal(
      (await attempts.find((r) => r.ok)!.json()).data.markdown,
      "![Chart](" + direct + ")"
    );
    const wrong = new FormData();
    wrong.set("image", new Blob(["text"]), "fake.png");
    assert.equal(
      (await realFetch(origin + "/api/images/file", { method: "POST", headers, body: wrong }))
        .status,
      415
    );
    const dir = await mkdtemp(join(tmpdir(), "notes-image-cli-"));
    try {
      const image = join(dir, "本地 image.png");
      await writeFile(image, png);
      const opts = {
        env: {
          ...process.env,
          NOTES_API_URL: origin,
          NOTES_TOKEN: login.json().data.token,
          NOTES_CONFIG_PATH: join(dir, "config.json")
        }
      };
      const cli = (...args: string[]) =>
        promisify(execFile)(
          process.execPath,
          ["--import", "tsx", "src/cli/index.ts", "image", "upload", image, ...args],
          opts
        );
      assert.equal((await cli("--alt", "chart")).stdout.trim(), "![chart](" + direct + ")");
      assert.equal(
        JSON.parse((await cli("--json")).stdout).data.markdown,
        "![本地 image.png](" + direct + ")"
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const revoked = await prepare();
    await app.inject({ method: "DELETE", url: "/api/mcp-keys/" + id, headers });
    assert.equal((await upload(revoked)).status, 401);
  } finally {
    await app.inject({ method: "DELETE", url: "/api/mcp-keys/" + id, headers });
  }
} finally {
  globalThis.fetch = realFetch;
  await app.close();
  await closeDatabase();
}
console.log("MCP image upload tests passed");
