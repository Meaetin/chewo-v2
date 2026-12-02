import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AssistantMessage, ChatReferences } from "../src/AssistantMessage";

test("agent replies render headings, lists, quotes, code, and grouped source labels", () => {
  const text = [
    "## Verified",
    "- Check `save()`.",
    "- Keep the **existing behavior**.",
    "> The button label is unchanged.",
    "```js\nconst label = 'Save';\n```",
    "[WorkspaceApp.tsx](sandbox:/fixture/app/src/WorkspaceApp.tsx:26)",
    "[paper-chat.css](sandbox:/fixture/app/src/styles/paper-chat.css#L114-L118)",
  ].join("\n\n");
  const html = renderToStaticMarkup(createElement(AssistantMessage, { text }));
  assert.match(html, /<h3>Verified<\/h3>/);
  assert.match(html, /<ul[> ]/);
  assert.match(html, /<code>save\(\)<\/code>/);
  assert.match(html, /<strong>existing behavior<\/strong>/);
  assert.match(html, /<blockquote><p>The button label is unchanged\.<\/p><\/blockquote>/);
  assert.match(html, /<pre[^>]*><code>const label = &#x27;Save&#x27;;<\/code><\/pre>/);
  assert.equal((html.match(/aria-label="Sources"/g) ?? []).length, 1);
  assert.match(html, /WorkspaceApp\.tsx/);
  assert.match(html, /paper-chat\.css/);
  assert.doesNotMatch(html, /sandbox:\/fixture/);
});

test("agent markup cannot create HTML, remote image requests, or active arbitrary links", () => {
  const text = '<script>alert(1)</script>\n\n![diagram](https://example.com/pixel.png)\n\n[Run](javascript:alert%281%29)';
  const html = renderToStaticMarkup(createElement(AssistantMessage, { text }));
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /diagram/);
  assert.match(html, /Run/);
  assert.doesNotMatch(html, /<script|<img|href=|src=/);
});

test("only references inside the active project become file actions", () => {
  const text = "The composer is ready. [composer.css](sandbox:/fixture/styles/composer.css) · [outside.txt](sandbox:/other/outside.txt)";
  const html = renderToStaticMarkup(createElement(ChatReferences.Provider, {
    value: { roots: ["/fixture"], openPath: () => {} },
  }, createElement(AssistantMessage, { text })));
  assert.match(html, /<div class="paper-assistant-sources" role="group" aria-label="Sources"><button/);
  assert.equal((html.match(/<button/g) ?? []).length, 1);
  assert.match(html, /title="styles\/composer\.css"/);
  assert.match(html, /<span>outside\.txt<\/span>/);
});
