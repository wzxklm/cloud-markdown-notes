declare module "markdown-it-footnote" {
  export default function footnote(md: import("markdown-it").MarkdownIt): void;
}

declare module "markdown-it-task-lists" {
  export default function taskLists(md: import("markdown-it").MarkdownIt): void;
}
