import path from "node:path";
import { git } from "./git";
import { validateRelativePath } from "./project-files";

const types: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".txt": "text/plain",
};

export async function previewResponse(
  root: string,
  commit: string,
  request: Request,
  read?: (filename: string) => Promise<string>,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.host !== "revision" || request.method !== "GET") {
      return new Response("Unavailable", { status: 403 });
    }
    const filename = validateRelativePath(
      decodeURIComponent(url.pathname.slice(1)),
    ).join("/");
    const type = types[path.extname(filename)];
    if (!type) return new Response("Unsupported file", { status: 415 });
    let content: string;
    if (read) {
      content = await read(filename);
    } else {
      const object = `${commit}:${filename}`;
      const size = Number(await git(root, "cat-file", "-s", object));
      if (!Number.isFinite(size) || size > 512 * 1024) {
        return new Response("Preview file is too large", { status: 413 });
      }
      content = await git(root, "cat-file", "blob", object);
    }
    return new Response(content, {
      headers: {
        "Content-Type": `${type}; charset=utf-8`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'",
      },
    });
  } catch {
    return new Response("File unavailable in this revision.", {
      status: 404,
    });
  }
}
