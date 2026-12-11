import { expect, test } from "@playwright/test";
import { commitInUi, createActiveUser, createNoteInUi, loginViaUi } from "./helpers";

test("publishes committed notes and invalidates unpublished shares", async ({
  context,
  page,
  request
}) => {
  const { username, password } = await createActiveUser(request, "web-share");
  await loginViaUi(page, username, password);

  const source = [
    "# Public Web",
    "",
    "Inline $x^2$ and literal `$y$`.",
    "",
    "$$",
    "\\frac{1}{2}",
    "$$",
    "",
    "$$x^3 \\tag{1}$$",
    "",
    "\\[",
    "\\sqrt{2}",
    "\\]",
    "",
    "$$\\begin{aligned}",
    "a &= b",
    "\\end{aligned}$$",
    "",
    "$$a$$ and $$b$$ in prose",
    "",
    "正文 $ x $ 和 \\(y\\)。",
    "",
    "| A | B |",
    "| --- | --- |",
    "| one | two |",
    "",
    "- [x] Done",
    "",
    "~~old~~ https://example.com/note",
    "",
    "A footnote[^1] and literal <em>HTML</em>.",
    "",
    "[^1]: footnote detail",
    "",
    "```math",
    "z^5",
    "```",
    "",
    "```text",
    "$z$",
    "$$q$$",
    "\\[r\\]",
    "```"
  ].join("\n");
  await createNoteInUi(page, "/public.md", source);
  await expect(page.getByLabel("Markdown editor")).toHaveValue(source);
  const preview = page.locator(".markdown-preview");
  await expect(preview.locator("p .katex msup")).toHaveCount(1);
  await expect(preview.locator(".katex-display mfrac")).toHaveCount(1);
  await expect(preview.locator("p code")).toHaveText("$y$");
  await expect(preview.locator("pre code")).toContainText("$z$\n$$q$$\n\\[r\\]");
  await expect(preview.locator(".katex-display")).toHaveCount(5);
  await expect(preview.locator(".katex-error")).toHaveCount(0);
  await expect(preview.getByText("$$a$$ and $$b$$ in prose", { exact: true })).toBeVisible();
  await expect(preview.locator("p").filter({ hasText: "正文" }).locator(".katex")).toHaveCount(2);
  await expect(preview.getByRole("cell", { name: "two" })).toBeVisible();
  await expect(preview.getByRole("checkbox")).toBeChecked();
  await expect(preview.getByRole("checkbox")).toBeDisabled();
  await expect(preview.locator("s, del")).toHaveText("old");
  await expect(preview.getByRole("link", { name: "https://example.com/note" })).toBeVisible();
  await expect(preview.locator(".footnotes")).toContainText("footnote detail");
  await expect(preview).toContainText("literal <em>HTML</em>");

  await page.locator(".tabs").getByRole("button", { name: "shares" }).click();
  await page.getByRole("button", { name: "Publish" }).click();
  await expect(
    page.getByText("Only committed notes without draft changes can be shared.")
  ).toBeVisible();

  await page.locator(".tabs").getByRole("button", { name: "version" }).click();
  await commitInUi(page, "web share publishable");

  await page.locator(".tabs").getByRole("button", { name: "shares" }).click();
  await page.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("Share published")).toBeVisible();
  const shareLink = page.getByRole("link", { name: "/public.md" });
  await expect(shareLink).toBeVisible();
  const href = await shareLink.getAttribute("href");
  expect(href).toBeTruthy();

  const publicPage = await context.newPage();
  await publicPage.goto(href!);
  await expect(publicPage.getByRole("heading", { name: "/public.md" })).toBeVisible();
  await expect(publicPage.getByRole("heading", { name: "Public Web" })).toBeVisible();
  await expect(publicPage.locator("p .katex .katex-html").first()).toBeVisible();
  const displayMath = publicPage.locator(".katex-display");
  await expect(displayMath).toHaveCount(5);
  for (const formula of await displayMath.all()) {
    await expect(formula.locator(".katex-html")).toBeVisible();
    await expect(formula).toHaveCSS("display", "block");
  }
  const fontsLoaded = await publicPage.evaluate(async () => {
    await document.fonts.ready;
    return Array.from(document.fonts).some(
      (font) => font.family === "KaTeX_Main" && font.status === "loaded"
    );
  });
  expect(fontsLoaded).toBe(true);

  await page.getByRole("button", { name: "Unpublish" }).click();
  await expect(page.getByText("Share removed")).toBeVisible();
  await publicPage.reload();
  await expect(publicPage.getByText("Share not found.")).toBeVisible();
});

test("long public notes scroll with the page on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const paragraphs = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}.`);
  await page.route("**/api/shares/public/mobile-layout", (route) =>
    route.fulfill({
      json: {
        data: {
          share: {
            notePath: "/example.md",
            commitSha: "0123456789ab",
            content: paragraphs.join("\n\n")
          }
        }
      }
    })
  );
  await page.goto("/s/mobile-layout");

  const preview = page.locator(".public-note .markdown-preview");
  const last = preview.getByText("Paragraph 60.", { exact: true });
  await expect(last).toBeAttached();
  const dimensions = await preview.evaluate((el) => [el.clientHeight, el.scrollHeight]);
  expect(dimensions[0]).toBe(dimensions[1]);
  await expect(last).not.toBeInViewport();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(last).toBeInViewport();
});
