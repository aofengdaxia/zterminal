import { createElement, useDeferredValue, useMemo, type ReactNode } from "react";
import { marked } from "marked";
import { parse, type DefaultTreeAdapterMap } from "parse5";

// Parse without a DOM or browsing context. Construct only presentation
// elements, with no URLs, styles, IDs, event handlers or external resources.
const blocks = new Set(
  "h1 h2 h3 h4 h5 h6 p div br hr strong b em i u s del ins code pre kbd small sub sup span mark ul ol li blockquote table thead tbody tfoot tr th td caption dl dt dd article section main header footer figure figcaption".split(
    " ",
  ),
);
const hidden = new Set(
  "head script style template noscript iframe object embed svg math audio video canvas textarea select button".split(
    " ",
  ),
);
type Node = DefaultTreeAdapterMap["node"];

function render(source: string, markdown: boolean) {
  if (source.length > 128 * 1024) return "预览最多支持 128 Ki 个字符，仍可在左侧编辑。";
  try {
    const markup = markdown ? marked.parse(source, { async: false, gfm: true }) : source;
    const tree = parse(markup);
    let count = 0;
    function visit(node: Node, depth: number): ReactNode {
      if (++count > 6000 || depth > 70) throw new Error();
      if (node.nodeName === "#text" && "value" in node) return node.value;
      if (!("childNodes" in node)) return null;
      const tag = "tagName" in node ? node.tagName : "";
      if (hidden.has(tag)) return null;
      const key = count;
      if (tag === "img" && "attrs" in node)
        return <em key={key}>〔图片 · {node.attrs.find((a) => a.name === "alt")?.value || "未加载"}〕</em>;
      const children = node.childNodes.map((n) => visit(n, depth + 1));
      if (tag === "a")
        return (
          <span key={key} className="doc-link">
            {children}
          </span>
        );
      if (!blocks.has(tag)) return children;
      return createElement(tag, { key }, ["hr", "br"].includes(tag) ? undefined : children);
    }
    return visit(tree, 0);
  } catch {
    return "文档结构过于复杂，请在源码中查看。";
  }
}

export function Preview({ text, markdown }: { text: string; markdown: boolean }) {
  const source = useDeferredValue(text);
  const content = useMemo(() => render(source, markdown), [source, markdown]);
  return (
    <section className="doc-preview" aria-label="安全预览">
      <header>
        排版预览 <small>已停用脚本、外部资源和样式</small>
      </header>
      <article>{content}</article>
    </section>
  );
}
