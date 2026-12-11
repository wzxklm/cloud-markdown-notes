import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import multipartPlugin from "@fastify/multipart";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { apiSuccess } from "../shared/api";
import { imageUploadTicket, makeAuthenticate } from "./auth";
import type { AppConfig } from "./config";
import type { Database } from "./db";
import { WorkspaceError } from "./workspace";

type ImageUpload = {
  file: { download_url: string; file_id: string; file_name?: string; mime_type?: string };
  alt?: string;
};

export const imageUploadSchema = {
  type: "object",
  properties: {
    file: {
      type: "object",
      description: "The image attachment selected by the user.",
      properties: {
        download_url: { type: "string", minLength: 1 },
        file_id: { type: "string", minLength: 1 },
        file_name: { type: "string" },
        mime_type: { type: "string" }
      },
      required: ["download_url", "file_id"],
      additionalProperties: false
    },
    alt: {
      type: "string",
      maxLength: 500,
      description: "Short description for the Markdown image."
    }
  },
  required: ["file"],
  additionalProperties: false
};

const maxImageBytes = 100 * 1024 * 1024;
const invalidSource = () =>
  new WorkspaceError("VALIDATION_ERROR", "Expected an HTTPS ChatGPT attachment URL.");
const tooLarge = () =>
  new WorkspaceError("IMAGE_TOO_LARGE", "Image exceeds the 100 MiB limit.", 413);

async function downloadAttachment(raw: string, signal: AbortSignal) {
  let url = URL.parse(raw);
  for (let hop = 0; hop <= 3; hop++) {
    if (
      !url ||
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      !(
        url.hostname.endsWith(".oaiusercontent.com") ||
        url.hostname === "files.openai.com" ||
        (url.hostname === "chatgpt.com" && url.pathname === "/backend-api/estuary/content")
      )
    ) {
      throw invalidSource();
    }
    const response = await fetch(url, {
      signal,
      redirect: "manual",
      headers: { "accept-encoding": "identity" }
    });
    if (response.ok && response.body) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    url = URL.parse(location, url);
  }
  throw new WorkspaceError(
    "IMAGE_DOWNLOAD_FAILED",
    "Could not download the attachment. Select the image again.",
    502
  );
}

function imageFormat(head: Buffer) {
  if (head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpeg";
  if (["GIF87a", "GIF89a"].includes(head.toString("ascii", 0, 6))) return "gif";
  if (head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP")
    return "webp";
  throw new WorkspaceError("VALIDATION_ERROR", "Select a PNG, JPEG, GIF or WebP image.", 415);
}

function requireImageKey(key: string | undefined): string {
  if (!key)
    throw new WorkspaceError(
      "IMAGE_UPLOAD_DISABLED",
      "The Notes operator must configure NODEIMAGE_API_KEY to enable image uploads.",
      503
    );
  return key;
}

async function uploadImage(
  getSource: (signal: AbortSignal) => Promise<Response>,
  description: string,
  key: string
) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
  let stage: "download" | "upload" = "download";
  let streamError: unknown;
  try {
    const source = await getSource(signal);
    const length = source.headers.get("content-length");
    if (length && Number(length) > maxImageBytes) throw tooLarge();
    const reader = source.body!.getReader();
    let size = 0;
    async function readChunk() {
      const { value } = await reader.read();
      size += value?.length ?? 0;
      if (size > maxImageBytes) throw tooLarge();
      return value;
    }
    const prefix: Uint8Array[] = [];
    while (size < 12) {
      const chunk = await readChunk();
      if (!chunk) break;
      prefix.push(chunk);
    }
    const format = imageFormat(Buffer.concat(prefix, Math.min(12, size)));
    const boundary = "notes-" + randomUUID();
    const header = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="image.${format}"\r\nContent-Type: image/${format}\r\n\r\n`
    );
    const trailer = Buffer.from(`\r\n--${boundary}--\r\n`);
    async function* multipart() {
      yield header;
      yield* prefix;
      try {
        for (let chunk = await readChunk(); chunk; chunk = await readChunk()) yield chunk;
      } catch (error) {
        streamError = error;
        throw error;
      }
      yield trailer;
    }
    stage = "upload";
    const options = {
      method: "POST",
      headers: {
        "X-API-Key": key,
        "content-type": `multipart/form-data; boundary=${boundary}`,
        ...(length && !source.headers.has("content-encoding")
          ? { "content-length": String(Number(length) + header.length + trailer.length) }
          : {})
      },
      redirect: "error",
      signal,
      body: Readable.toWeb(
        Readable.from(multipart(), { objectMode: false })
      ) as ReadableStream<Uint8Array>,
      duplex: "half"
    } as const;
    const hosted = await fetch("https://api.nodeimage.com/api/upload", options);
    if (!hosted.ok) throw new Error("Upload rejected");
    const result = await hosted.json();
    const url = URL.parse(result.links?.direct ?? "");
    if (
      result.success !== true ||
      url?.origin !== "https://cdn.nodeimage.com" ||
      url.username ||
      url.password
    )
      throw new Error("Invalid image link");
    const alt = description
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[\\[\]*_~`<>!&$]/g, "\\$&");
    const direct = url.href.replace(/\(/g, "%28").replace(/\)/g, "%29");
    return { url: direct, markdown: `![${alt}](${direct})` };
  } catch (error) {
    if (streamError instanceof WorkspaceError) throw streamError;
    if (error instanceof WorkspaceError) throw error;
    if (stage === "download" || streamError)
      throw new WorkspaceError(
        "IMAGE_DOWNLOAD_FAILED",
        "Could not read the image attachment.",
        502
      );
    throw new WorkspaceError("IMAGE_UPLOAD_FAILED", "NodeImage did not complete the upload.", 502);
  } finally {
    controller.abort();
  }
}

export function registerImageUpload(app: FastifyInstance, config: AppConfig, db: Database) {
  app.post<{ Body: ImageUpload }>(
    "/api/images/upload",
    {
      preHandler: makeAuthenticate(config, db),
      schema: { body: imageUploadSchema },
      attachValidation: true
    },
    async (request, reply) => {
      if (request.validationError)
        return reply
          .status(400)
          .send({ error: { code: "VALIDATION_ERROR", message: "Invalid image attachment." } });
      const { file, alt } = request.body;
      return apiSuccess(
        await uploadImage(
          (signal) => downloadAttachment(file.download_url, signal),
          alt ?? file.file_name ?? "Image",
          requireImageKey(config.nodeImageApiKey)
        )
      );
    }
  );

  type Ticket = { userId: string; credentialHash: string; alt?: string; expires: number };
  const tickets = new Map<string, Ticket>();
  const ttl = 5 * 60_000;
  const sweep = setInterval(() => {
    for (const [token, ticket] of tickets) if (ticket.expires <= Date.now()) tickets.delete(token);
  }, ttl).unref();
  app.addHook("onClose", async () => {
    clearInterval(sweep);
    tickets.clear();
  });
  app.post<{ Body: { alt?: string } }>(
    "/api/images/prepare",
    {
      preHandler: makeAuthenticate(config, db),
      schema: {
        body: {
          type: "object",
          properties: { alt: imageUploadSchema.properties.alt },
          additionalProperties: false
        }
      },
      attachValidation: true
    },
    async (request, reply) => {
      if (request.validationError)
        throw new WorkspaceError("VALIDATION_ERROR", "Invalid image description.");
      requireImageKey(config.nodeImageApiKey);
      const token = randomUUID();
      const expires = Date.now() + ttl;
      const user = request.currentUser!;
      tickets.set(token, {
        userId: user.id,
        credentialHash: user.sessionTokenHash,
        alt: request.body?.alt,
        expires
      });
      const url = new URL("/api/images/file", config.publicBaseUrl);
      url.searchParams.set("ticket", token);
      reply.header("Cache-Control", "no-store");
      return apiSuccess({ uploadUrl: url.href, expiresAt: new Date(expires).toISOString() });
    }
  );
  const authenticate = makeAuthenticate(config, db);
  void app.register(async (files) => {
    await files.register(multipartPlugin, {
      limits: { fileSize: maxImageBytes + 1, parts: 2, fields: 1, files: 1 }
    });
    const ticketDescriptions = new WeakMap<FastifyRequest, string | undefined>();
    files.post<{ Querystring: { alt?: string } }>(
      "/api/images/file",
      {
        onRequest: async (request, reply) => {
          const token = imageUploadTicket.get(request.raw);
          if (token === undefined) return authenticate(request, reply);
          const ticket = tickets.get(token);
          tickets.delete(token);
          if (!ticket || ticket.expires <= Date.now() || request.headers.authorization)
            throw new WorkspaceError(
              "UNAUTHENTICATED",
              "This upload URL has expired or was already used.",
              401
            );
          const access = await db.query(
            `select 1 from users u where u.id=$1 and u.status='active' and (
            exists (select 1 from mcp_keys k where k.user_id=u.id and (k.token_hash=$2 or k.link_hash=$2)) or
            exists (select 1 from sessions s where s.user_id=u.id and s.token_hash=$2 and s.scope='workspace' and s.expires_at>now()))`,
            [ticket.userId, ticket.credentialHash]
          );
          if (!access.rowCount)
            throw new WorkspaceError("UNAUTHENTICATED", "Upload authorization has expired.", 401);
          ticketDescriptions.set(request, ticket.alt);
        }
      },
      async (request) => {
        const key = requireImageKey(config.nodeImageApiKey);
        const alt = ticketDescriptions.get(request) ?? request.query.alt;
        if (alt !== undefined && (typeof alt !== "string" || alt.length > 500))
          throw new WorkspaceError(
            "VALIDATION_ERROR",
            "Image descriptions must be at most 500 characters."
          );
        if (!request.isMultipart())
          throw new WorkspaceError(
            "VALIDATION_ERROR",
            "Expected multipart/form-data with an image file.",
            415
          );
        const parts = request.parts();
        const invalid = () =>
          new WorkspaceError(
            "VALIDATION_ERROR",
            "Supply one image file in the multipart field named image."
          );
        try {
          const { value: part } = await parts.next();
          if (!part || part.type !== "file" || part.fieldname !== "image") throw invalid();
          async function* bytes() {
            try {
              for await (const chunk of part.file) yield chunk;
              if (part.file.truncated) throw tooLarge();
              if (!(await parts.next()).done) throw invalid();
            } catch (error) {
              if (error instanceof WorkspaceError) throw error;
              throw invalid();
            }
          }
          const getSource = async (signal: AbortSignal) => {
            const stream = Readable.from(bytes(), { objectMode: false, signal });
            return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>);
          };
          return apiSuccess(await uploadImage(getSource, alt ?? part.filename ?? "Image", key));
        } catch (error) {
          if (error instanceof WorkspaceError) throw error;
          throw invalid();
        } finally {
          await parts.return?.(undefined);
        }
      }
    );
  });
}
