import { createContext, memo, useContext, type ReactNode } from "react";
import { FileText } from "lucide-react";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { PhrasingContent, RootContent } from "mdast";
import { projectFileReference } from "./project-reference";

type Source = { label: string; url: string };
export const ChatReferences = createContext<{
  roots: readonly string[];
  openPath: (path: string) => void;
} | null>(null);

function labelText(node: PhrasingContent): string {
  if ("value" in node) return node.value;
  if ("children" in node) return node.children.map(labelText).join("");
  return "alt" in node ? node.alt ?? "" : "";
}

export const AssistantMessage = memo(function AssistantMessage({ text }: { text: string }) {
  const project = useContext(ChatReferences);
  const { children } = fromMarkdown(text);
  const definitions = new Map<string, string>();
  for (const node of children) {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
  }

  function sourceFor(node: PhrasingContent): Source | undefined {
    const url = node.type === "link" ? node.url
      : node.type === "linkReference" ? definitions.get(node.identifier) : undefined;
    if (!url) return;
    return { label: labelText(node).trim() || "Source", url };
  }

  function sourceChip(source: Source, key: number) {
    const path = project && projectFileReference(source.url, project.roots);
    const label = source.label === source.url
      ? path ? path.split("/").at(-1)! : source.label.replace(/^sandbox:/, "").split("/").filter(Boolean).at(-1) || "Source"
      : source.label;
    if (path && project) {
      return (
        <button className="paper-assistant-reference" type="button" title={path} key={key}
          onClick={() => project.openPath(path)}>
          <FileText aria-hidden="true" />
          <span>{label}</span>
        </button>
      );
    }
    return <span className="paper-assistant-reference" key={key}><span>{label}</span></span>;
  }

  function renderInline(nodes: PhrasingContent[]): ReactNode[] {
    return nodes.map((node, index) => {
      switch (node.type) {
        case "text":
        case "html": return node.value;
        case "strong": return <strong key={index}>{renderInline(node.children)}</strong>;
        case "emphasis": return <em key={index}>{renderInline(node.children)}</em>;
        case "inlineCode": return <code key={index}>{node.value}</code>;
        case "break": return <br key={index} />;
        case "image":
        case "imageReference": return node.alt;
        case "link":
        case "linkReference": {
          const source = sourceFor(node);
          return source ? sourceChip(source, index) : labelText(node);
        }
      }
    });
  }

  function sourceTail(nodes: PhrasingContent[]) {
    const sources: Source[] = [];
    let index = nodes.length - 1;
    for (; index >= 0; index -= 1) {
      const node = nodes[index]!;
      const source = sourceFor(node);
      if (source) sources.push(source);
      else if (node.type !== "break" && (node.type !== "text" || !/^[\s·,;|]+$/u.test(node.value))) break;
    }
    const last = nodes[index];
    if (!sources.length ||
      (sources.length === 1 && last && (last.type !== "text" || !/(?:[.!?…]\s*|\n\s*)$/u.test(last.value)))) {
      return { body: nodes, sources: [] };
    }
    return { body: nodes.slice(0, index + 1), sources: sources.reverse() };
  }

  function renderBlocks(nodes: RootContent[]) {
    const items: ReactNode[] = [];
    let sources: Source[] = [];
    function flushSources() {
      if (!sources.length) return;
      items.push(
        <div className="paper-assistant-sources" role="group" aria-label="Sources" key={items.length}>
          {sources.map(sourceChip)}
        </div>,
      );
      sources = [];
    }

    for (const node of nodes) {
      if (node.type === "definition") continue;
      if (node.type === "paragraph") {
        const tail = sourceTail(node.children);
        if (tail.body.length) {
          flushSources();
          items.push(<p key={items.length}>{renderInline(tail.body)}</p>);
        }
        sources.push(...tail.sources);
        continue;
      }
      flushSources();
      const key = items.length;
      switch (node.type) {
        case "heading": {
          const Heading = node.depth < 3 ? "h3" : "h4";
          items.push(<Heading key={key}>{renderInline(node.children)}</Heading>);
          break;
        }
        case "blockquote":
          items.push(<blockquote key={key}>{renderBlocks(node.children)}</blockquote>);
          break;
        case "list": {
          const entries = node.children.map((item, index) => <li key={index}>{renderBlocks(item.children)}</li>);
          items.push(node.ordered ? <ol key={key} start={node.start ?? undefined}>{entries}</ol> : <ul key={key}>{entries}</ul>);
          break;
        }
        case "code":
          items.push(<pre key={key} tabIndex={0}><code>{node.value}</code></pre>);
          break;
        case "html":
          items.push(<p key={key}>{node.value}</p>);
          break;
        case "thematicBreak":
          items.push(<hr key={key} />);
          break;
      }
    }
    flushSources();
    return items;
  }

  return <div className="paper-assistant-message">{renderBlocks(children)}</div>;
});
