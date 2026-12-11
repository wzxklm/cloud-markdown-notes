---
name: cloud-notes-cli
description: Operate Cloud Markdown Notes through the notes CLI to inspect or edit notes, manage versions, import/export, or share content. Use for this CLI, not generic Markdown editing or VPS administration.
---

# Cloud Notes CLI

Use the existing `notes` client and run `notes help` for exact syntax. Install or upgrade only when needed for the user's task; do not automatically update to latest. Respect local development-container requirements when installing tools on a managed VPS.

If `notes` is missing, install Node.js 18+ with npm, run `npm install -g cloud-markdown-notes`, then verify with `notes help`.

## Target and authentication

On first use, set the server URL. For the official Notes service, run:

```bash
notes config set-api-url https://notes.bosschat.de
```

Use CLI configuration commands, flags or environment variables rather than editing config files directly. Keep separate config paths with `NOTES_CONFIG_PATH` when switching accounts or environments.

Prefer an existing authorized session. When login is needed, `notes auth login '<username>' '<password>'` stores the session. Do not expose passwords in tool transcripts. Avoid `--json` on login because its response contains the session token; also treat registration JSON as potentially credential-bearing. Do not print config-file contents or tokens. `config get` reports tokenConfigured without revealing the token.

A pending account is not permission to activate it or switch to administrator credentials. For an authorized administrator task, use `notes admin pending-users` to find the intended user ID, then `notes admin activate <user-id>`.

## Upload an image

`notes image upload ./chart.png --alt "Monthly sales"` uploads a local image to the instance's configured NodeImage account and prints ready-to-insert Markdown. Use `--json` for `data.url` and `data.markdown`. Anyone with the image URL can view it. Insert the returned Markdown with the usual note editing command.


## Read and modify

For a narrow task, inspect only the relevant state; do not force a full workflow. Before changing a note, read it and locate the exact lines. Use `--json` when parsing non-secret output; success is wrapped in data and failures in error with code/message.

```bash
notes tree /docs --depth 1 --json
notes search grep "target" --glob '/docs/**/*.md' --limit 20 --json
notes search read /docs/a.md --offset 1 --limit 40 --json
notes note read /docs/a.md --json
# Substitute the fileVersion from the read above.
notes note edit /docs/a.md --if-match '<reviewed-fileVersion>' --from-line 10 --to-line 12 --json <<'MARKDOWN'
Replacement
MARKDOWN
# For a full replacement, supply the version of the content reviewed for that replacement.
notes note replace /docs/a.md --if-match '<reviewed-fileVersion>' --json < updated.md
```

Workspace paths begin with `/`; notes end with `.md`. Quote paths/globs/regexes containing shell metacharacters. Create/replace/edit take content only from stdin; use a quoted heredoc or file input. Empty stdin deletes the selected range for edit. Line ranges are 1-based and inclusive.

The CLI normally fetches the current fileVersion; `--if-match` explicitly supplies it. For EDIT_CONFLICT, re-read and reconcile the change before retrying. Verify the resulting read or diff; do not overwrite another change blindly.

Use a fileVersion from a grep file group, a paged read, or the previous write. For a literal correction, pipe the exact new text to `notes note replace-text /docs/a.md --old 'old text' --if-match "$version"`; add `--replace-all` for every occurrence. Shell heredocs usually add a trailing newline; use `printf %s 'new text'` when replacing an inline phrase. Write receipts include the new version and changed lines. Use `--return-content` for a complete write response. Long reads default to 200 lines. Follow nextOffset or request `--full`.

For multiple edits against one reviewed version, pass a JSON array on stdin to `note edit --batch`. Each item uses inclusive fromLine/toLine, insertAfter (0 means before line 1), or append:true, plus content. All coordinates refer to the original version. A final newline in a line replacement terminates its last line. Ordinary line editing preserves an existing final newline. For EDIT_CONFLICT, use currentFileVersion and changedRange to reread the affected region. For VERSION_INVALID, obtain a fresh version for that path.

Globs match from the workspace root with optional leading slash. A single star stays within a directory, a double star crosses directories. Inspect filesScanned, totalMatches and truncated. Check installed CLI help when working with an older client or server.

## Versions, imports and sharing

```bash
notes status --json
notes diff /docs/a.md --format patch
notes history --json
notes show '<sha>'
notes discard /docs/a.md --dry-run --json
notes import notes.zip --dry-run --json
notes import --plan-id 'reviewed-plan-id'
notes share list --json
```

- Edits are saved immediately. At task completion, review status and commit the intended paths together with `notes commit /docs/a.md -m "Describe the change"`. Use `--all` for an explicitly workspace-wide operation.
- Before rm, discard, restore or a writing import, verify the account, path and affected state. Use the existing user authorization; ask only when scope is unclear.
- Discard also removes untracked files and folders. A folder restore replaces its subtree, including removal of current descendants absent from the snapshot.
- Inspect import dry-run conflicts before the actual import. Do not delete conflicting data merely to make import succeed.
- Use `notes note revert /docs/a.md` to restore one committed note. Preview folder restore or removal with `--dry-run`. For folder removal and discard, inspect `paths` and `dryRun` in the JSON receipt to distinguish preview from execution. Untracked content has no committed snapshot.
- Publish only when requested. The target note must match its committed version. Use `share publish /docs/a.md -m "message"` to commit the target as part of publishing. Use `share update SHARE_ID` to point an existing link at HEAD. Other paths may have pending changes. The public link serves the selected snapshot after later edits.
- Exported ZIP files contain notes/folders, not a complete account/database/Git backup.

For UNAUTHENTICATED, use an authorized login; for USER_PENDING or FORBIDDEN, explain the access requirement without escalating privileges automatically. For PATH_NOT_FOUND/PATH_ALREADY_EXISTS, inspect and correct the intended path. For NO_CHANGES_TO_COMMIT, stop retrying unchanged state. Use `notes help` for unknown flags instead of guessing.
