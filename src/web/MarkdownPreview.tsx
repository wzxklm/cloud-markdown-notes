import MarkdownIt from "markdown-it";
import { tex } from "@mdit/plugin-tex";
import footnote from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";
import katex from "katex";
import "katex/dist/katex.min.css";
import { useMemo } from "react";

const markdown = new MarkdownIt({ html: false, linkify: true })
  .use(taskLists)
  .use(footnote)
  .use(tex, {
    delimiters: "all",
    mathFence: true,
    allowInlineWithSpace: true,
    render: (content: string, displayMode: boolean) =>
      katex.renderToString(content, { displayMode, throwOnError: false, strict: "ignore" })
  });

export function MarkdownPreview({ content }: { content: string }) {
  const html = useMemo(() => markdown.render(content), [content]);
  if (!content.trim()) {
    return (
      <div className="markdown-preview">
        <p className="muted">No preview</p>
      </div>
    );
  }
  return <div className="markdown-preview" dangerouslySetInnerHTML={{ __html: html }} />;
}
