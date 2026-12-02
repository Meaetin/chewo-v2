import { fromMarkdown } from "mdast-util-from-markdown";

type ProsePart = { text: string; bold: boolean };
type MarkdownNode = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
};

export function assistantProse(text: string): ProsePart[] {
  if (!text.includes("**") && !text.includes("__") && !text.includes("\\*")) {
    return [{ text, bold: false }];
  }

  const parts: ProsePart[] = [];
  let cursor = 0;
  let depth = 0;
  function append(value: string) {
    if (!value) return;
    const bold = depth > 0;
    const previous = parts.at(-1);
    if (previous?.bold === bold) previous.text += value;
    else parts.push({ text: value, bold });
  }

  // Use the parser's offsets to keep the original layout and code while removing strong delimiters.
  function visit(node: MarkdownNode) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    if (node.type === "text") {
      const original = text.slice(start, end);
      const value = original.replace(/\\([*\\])/g, "$1");
      if (value !== original) {
        append(text.slice(cursor, start));
        append(value);
        cursor = end;
      }
      return;
    }
    if (node.type === "strong") {
      append(text.slice(cursor, start));
      cursor = start + 2;
      depth += 1;
    }
    node.children?.forEach(visit);
    if (node.type === "strong") {
      append(text.slice(cursor, end - 2));
      cursor = end;
      depth -= 1;
    }
  }

  visit(fromMarkdown(text));
  append(text.slice(cursor));
  return parts;
}
