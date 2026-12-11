## Create a key

Sign in to the Notes workspace, open **MCP keys**, enter a name for this client, and choose **Create MCP key**. Use a separate key for each client. The key and its private ChatGPT connection URL are shown only at creation.

## ChatGPT on the web

Choose **Copy ChatGPT link**. In ChatGPT, add a custom MCP connector, paste the entire link into **MCP server URL**, and select **No authentication**. Anyone with the link can read and edit your notes. If you no longer have the link or your key predates this feature, create a new key.

## Clients with a Bearer token field

Choose **Streamable HTTP** and enter `https://notes.example.com/mcp` as the server URL. In a **Bearer token** field, paste just the key. If your client takes HTTP headers, set `Authorization` to `Bearer ` followed by the key. This connection works independently of the Notes CLI.

For Codex, add the following entry to `~/.codex/config.toml` (on Windows, `%USERPROFILE%\.codex\config.toml`). If an entry named `cloud-notes` already exists, edit that entry. Replace the placeholder locally.

```toml
[mcp_servers.cloud-notes]
url = "https://notes.example.com/mcp"
http_headers = { Authorization = "Bearer YOUR_MCP_KEY" }
```

Keep the configuration file private and reload your client after saving.

## Verify and revoke

Ask your assistant to use the cloud-notes `folder_list` tool to list `/`. An empty list is a successful response for an empty workspace. The key grants access to your own notes while your account has workspace access.

Notes sends workspace instructions in the MCP `initialize` response, as soon as the client connects.

Notes advertises `tools.listChanged` during initialization. A client can open an authenticated `GET /mcp` with `Accept: text/event-stream`. On first connection it receives `notifications/tools/list_changed` and should fetch `tools/list`. After a deployment, reconnect with the last SSE event ID. Notes sends another notification when the published tool definitions have changed. A reconnect with the same revision receives only keepalives.

ChatGPT controls when its connector refreshes the tool list available to a conversation. If a mobile chat still shows old fields, open the Notes connection in ChatGPT on the web, choose **Refresh**, then test in a new chat. See [OpenAI’s refresh instructions](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata).

To disconnect a device, open **MCP keys** in Notes and choose **Revoke** for its key. This disables both the key and its connection link. In Codex, you can also remove the local entry with `codex mcp remove cloud-notes`.

## Images from ChatGPT

Attach a PNG, JPEG, GIF or WebP (up to 100 MiB) and ask ChatGPT to insert it in a note. The **image_upload** tool takes the selected file and an optional description. Notes streams the attachment to NodeImage and returns a public image URL and Markdown. Anyone with that URL can view the image, including images from private notes. ChatGPT can insert the Markdown with **note_create** or **note_edit**. Uploading alone leaves the note untouched.

Self-hosters can enable this tool by setting `NODEIMAGE_API_KEY` in the server's private environment file and recreating the app. The attachment must have a downloadable file reference from ChatGPT. A local file path alone cannot be uploaded through this tool.

## Local images with Codex

Keep using the existing Notes MCP key or private connection URL. For a file in its workspace, Codex calls `image_prepare_upload` with an optional `alt`. Notes returns `uploadUrl` and `expiresAt`. Within five minutes, POST one file from the local machine with `curl --fail-with-body --silent --show-error -F "image=@chart.png" "$upload_url"`. Read `data.markdown` from the response and insert it with `note_edit` or `note_create`. Each URL allows one attempt. Request another after failure or expiry. Keep this temporary URL private.

## Web, CLI and HTTP uploads

In the web editor, select **Insert image**, choose a file, and **Save** when the draft is ready. The image replaces the selected text or appears at the cursor. In the CLI, `notes image upload ./chart.png --alt "Monthly sales"` prints Markdown. Add `--json` to get both `data.url` and `data.markdown`.

For an HTTP client with a Notes workspace session token, upload a single multipart field named `image`. An optional `alt` query parameter supplies the text description. PNG, JPEG, GIF and WebP files up to 100 MiB use the same NodeImage service across all interfaces.

```bash
curl --fail-with-body -H "Authorization: Bearer $NOTES_TOKEN" \
  -F "image=@chart.png" "https://notes.example.com/api/images/file?alt=Monthly%20sales"
```

## Editing, versions and archives

Use a fileVersion from a paged read, grep file group or previous write. Use note_replace_text for literal corrections, note_edit for original-version line ranges or insertions, and note_replace for a complete rewrite. At the end of a task, inspect version_status and commit the relevant paths. Destructive operations support the previews and version checks shown in the tool schemas.

For example, call `version_commit` with `{"message":"Update a.md","paths":["/a.md"]}`. Use `"all":true` only when you intend to commit every pending change.

Upload a ZIP with `notes import archive.zip --upload --json` using the same account, pass its uploadId to import_dry_run, then apply the returned planId. Handles are account-bound and expire after 15 minutes or service restart. ZIP paths are relative to the workspace root. Existing note paths, invalid paths and file/folder collisions appear as conflicts. The upload limit is 1 MiB and the expanded limit is 32 MiB. The export tool returns a temporary URL requiring a workspace session.
