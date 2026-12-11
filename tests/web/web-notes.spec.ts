import { expect, test } from "@playwright/test";
import { commitInUi, createActiveUser, createNoteInUi, loginViaUi } from "./helpers";

test("keeps desktop workspace columns within the viewport with independent scrolling", async ({
  page,
  request
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  const { username, password } = await createActiveUser(request, "web-layout");
  await loginViaUi(page, username, password);

  const layout = await page.evaluate(() => {
    const workspace = document.querySelector<HTMLElement>(".workspace")!;
    const tree = document.querySelector<HTMLElement>(".tree")!;
    const editor = document.querySelector<HTMLElement>("[aria-label='Markdown editor']")!;
    const preview = document.querySelector<HTMLElement>(".markdown-preview")!;
    const tools = document.querySelector<HTMLElement>(".tool-panel")!;
    return {
      documentHeight: document.documentElement.scrollHeight,
      viewportHeight: window.innerHeight,
      workspaceHeight: workspace.getBoundingClientRect().height,
      overflow: [tree, editor, preview, tools].map((element) => getComputedStyle(element).overflowY)
    };
  });

  expect(layout.documentHeight).toBe(layout.viewportHeight);
  expect(layout.workspaceHeight).toBe(layout.viewportHeight);
  expect(layout.overflow).toEqual(["auto", "auto", "auto", "auto"]);
});

test("creates, edits, versions, moves, restores, discards, and deletes notes", async ({
  page,
  request
}) => {
  const { username, password } = await createActiveUser(request, "web-notes");
  await loginViaUi(page, username, password);

  await page.getByLabel("New folder").fill("/docs");
  await page.getByRole("button", { name: "Mkdir" }).click();
  await expect(page.getByText("Folder created")).toBeVisible();
  await expect(page.getByRole("button", { name: "docs" })).toBeVisible();
  await page.getByLabel("New folder").fill("/docs/empty");
  await page.getByRole("button", { name: "Mkdir" }).click();
  await expect(page.getByText("Folder created")).toBeVisible();
  await expect(page.getByRole("button", { name: "empty" })).toBeVisible();

  await createNoteInUi(page, "/docs/开发习惯.md", "# Alpha\n\nAction Item\n");
  await expect(page.getByRole("heading", { name: "Alpha" })).toBeVisible();
  await expect(page.locator(".markdown-preview")).toContainText("Action Item");
  await expect(page.getByText("untracked /docs/开发习惯.md")).toBeVisible();

  await createNoteInUi(
    page,
    "/docs/fenced.md",
    [
      "# Fenced copy block",
      "",
      "`````text",
      "Copy this whole block.",
      "",
      "```bash",
      "notes health --json",
      "```",
      "`````",
      ""
    ].join("\n")
  );
  await expect(page.getByRole("heading", { name: "Fenced copy block" })).toBeVisible();
  const previewCodeBlocks = page.locator(".markdown-preview pre");
  await expect(previewCodeBlocks).toHaveCount(1);
  await expect(previewCodeBlocks.first()).toContainText("```bash");
  await expect(previewCodeBlocks.first()).toContainText("notes health --json");

  await page
    .getByLabel("Markdown editor")
    .fill(
      ["# Long code line", "", "```text", "long-code-line-" + "x".repeat(240), "```", ""].join("\n")
    );
  const longCodeBlock = page.locator(".markdown-preview pre").first();
  await expect(longCodeBlock).toContainText("long-code-line-");
  const codeBlockLayout = await longCodeBlock.evaluate((el) => ({
    clientWidth: el.clientWidth,
    scrollWidth: el.scrollWidth,
    whiteSpace: getComputedStyle(el).whiteSpace
  }));
  expect(codeBlockLayout.whiteSpace).toBe("pre");
  expect(codeBlockLayout.scrollWidth).toBeGreaterThan(codeBlockLayout.clientWidth);

  await page.getByRole("button", { name: "开发习惯.md" }).click();
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByRole("heading", { name: "Alpha" })).toBeVisible();

  await page.getByRole("button", { name: "Diff" }).click();
  await expect(page.locator(".diff-box")).toContainText("+# Alpha");
  await expect(page.locator(".diff-box")).toContainText("docs/开发习惯.md");

  await commitInUi(page, "web notes initial");
  await expect(page.getByText("web notes initial")).toBeVisible();
  await page.getByRole("button", { name: "Show" }).first().click();
  await expect(page.getByRole("heading", { name: "Commit" })).toBeVisible();
  await expect(page.locator(".commit-summary")).toContainText("web notes initial");
  await expect(page.locator(".commit-diff")).toContainText("+# Alpha");
  await expect(page.locator(".commit-diff")).toContainText("docs/开发习惯.md");

  await page.getByLabel("Markdown editor").fill("# Beta\n\nAction Item\n");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".notice")).toHaveText("Saved");
  await expect(page.getByText("modified /docs/开发习惯.md")).toBeVisible();

  await page.getByRole("button", { name: "Diff" }).click();
  await expect(page.locator(".diff-box")).toContainText("-# Alpha");
  await expect(page.locator(".diff-box")).toContainText("+# Beta");

  await page
    .getByRole("button", { name: /[0-9a-f]{10}/ })
    .first()
    .click();
  const firstCommit = await page.getByLabel("Restore commit").inputValue();
  await page.getByLabel("Restore path").fill("/docs/开发习惯.md");
  await page.getByLabel("Restore type").selectOption("file");
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("Path restored")).toBeVisible();
  await page.getByRole("button", { name: "开发习惯.md" }).click();
  await expect(page.getByRole("heading", { name: "Alpha" })).toBeVisible();

  await page.getByLabel("Move from").fill("/docs/开发习惯.md");
  await page.getByLabel("Move to").fill("/docs/b.md");
  await page.getByRole("button", { name: "Move" }).click();
  await expect(page.getByText("Path moved")).toBeVisible();
  await expect(page.locator(".toolbar strong")).toHaveText("/docs/b.md");

  await page.getByLabel("Move from").fill("/docs/empty");
  await page.getByLabel("Move to").fill("/docs/empty-moved");
  await page.getByRole("button", { name: "Move" }).click();
  await expect(page.getByText("Path moved")).toBeVisible();
  await expect(page.getByRole("button", { name: "empty-moved" })).toBeVisible();

  await page.getByRole("button", { name: "empty-moved" }).click();
  await expect(page.locator(".toolbar strong")).toHaveText("/docs/empty-moved");
  await page.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("No note selected")).toBeVisible();
  await expect(page.getByRole("button", { name: "empty-moved" })).toHaveCount(0);
  await page.getByRole("button", { name: "b.md" }).click();
  await expect(page.locator(".toolbar strong")).toHaveText("/docs/b.md");

  await page.getByLabel("Markdown editor").fill("# Draft before discard\n");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".notice")).toHaveText("Saved");
  await page.getByRole("button", { name: "Discard" }).click();
  await expect(page.getByText("Changes discarded")).toBeVisible();
  await expect(page.getByText("No note selected")).toBeVisible();

  await page.getByLabel("Restore commit").fill(firstCommit);
  await page.getByLabel("Restore path").fill("/docs/empty");
  await page.getByLabel("Restore type").selectOption("folder");
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("Path restored")).toBeVisible();
  await expect(page.getByRole("button", { name: "empty" })).toBeVisible();

  await page.getByRole("button", { name: "开发习惯.md" }).click();
  await page.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("No note selected")).toBeVisible();

  await page.getByLabel("Restore path").fill("/docs/开发习惯.md");
  await page.getByLabel("Restore type").selectOption("folder");
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("The path is invalid.")).toBeVisible();

  await page.getByLabel("New note").fill("invalid.md");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByText("The path is invalid.")).toBeVisible();
});

test("inserts an uploaded image at the selection and saves its Markdown", async ({ page, request }) => {
  const account = await createActiveUser(request,"web-image");
  await loginViaUi(page,account.username,account.password);
  await createNoteInUi(page,"/image.md","Before placeholder after");
  const markdown = "![chart](https://cdn.nodeimage.com/i/test.png)";
  await page.route("https://cdn.nodeimage.com/**", route => route.fulfill({ contentType:"image/png", body:png }));
  await page.route("**/api/images/file?*",async route => {
    expect(route.request().headers()["content-type"]).toContain("multipart/form-data");
    expect(route.request().postDataBuffer()?.includes(png)).toBe(true);
    await route.fulfill({json:{data:{markdown,url:"https://cdn.nodeimage.com/i/test.png"}}});
  });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=","base64");
  const editor = page.getByLabel("Markdown editor");
  await editor.focus();
  await editor.evaluate((el:HTMLTextAreaElement) => el.setSelectionRange(7,18));
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button",{name:"Insert image"}).click();
  await (await chooser).setFiles({name:"chart.png",mimeType:"image/png",buffer:png});
  await expect(editor).toHaveValue("Before "+markdown+" after");
  await expect(page.locator(".markdown-preview img")).toHaveAttribute("alt","chart");
  await page.getByRole("button",{name:"Save",exact:true}).click();
  await expect(page.locator(".notice")).toHaveText("Saved");
  await page.goto("/app");
  await page.getByRole("button",{name:"image.md"}).click();
  await expect(editor).toHaveValue("Before "+markdown+" after");
});
