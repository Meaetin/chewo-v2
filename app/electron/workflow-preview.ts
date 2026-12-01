import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { app, BrowserWindow, session } from "electron";
import { rejectCredential } from "./codex";
import { previewResponse } from "./preview-response";
import { readProjectFile, validateRelativePath } from "./project-files";

export const previewScheme = "workstation-preview";
const scheme = previewScheme;
const origin = `${scheme}://revision`;

export async function openPreview(
  root: string,
  name: string,
  commit: string,
  parent: BrowserWindow,
  direct = false,
) {
  const file = validateRelativePath(name).map(encodeURIComponent).join("/");
  const served = new Map<string, string>();
  let servedBytes = 0;
  async function read(filename: string) {
    if (await realpath(root) !== root) throw new Error("The project folder moved.");
    const cached = served.get(filename);
    if (cached !== undefined) return cached;
    const { content, size } = await readProjectFile(root, filename);
    if (servedBytes + size > 2 * 1024 * 1024) throw new Error("Preview resource limit reached.");
    rejectCredential(content, "The preview file");
    served.set(filename, content);
    servedBytes += size;
    return content;
  }
  if (direct) await read(name);
  const isolation = session.fromPartition(`preview-${randomUUID()}`, {
    cache: false,
  });
  isolation.setPermissionRequestHandler((_contents, _permission, respond) =>
    respond(false)
  );
  isolation.setPermissionCheckHandler(() => false);
  isolation.on("will-download", (event) => event.preventDefault());
  isolation.webRequest.onBeforeRequest((details, done) => {
    done({ cancel: !details.url.startsWith(`${origin}/`) });
  });
  isolation.protocol.handle(
    scheme,
    (request) => previewResponse(root, commit, request, direct ? read : undefined),
  );
  const window = new BrowserWindow({
    parent,
    width: 880,
    height: 660,
    title: `Web preview · ${commit.slice(0, 8)}`,
    webPreferences: {
      session: isolation,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      devTools: !app.isPackaged,
    },
  });
  window.on("page-title-updated", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on(
    "will-frame-navigate",
    (event) => event.preventDefault(),
  );
  window.on("closed", () => {
    isolation.protocol.unhandle(scheme);
  });
  await window.loadURL(`${origin}/${file}`).catch((error) => {
    window.close();
    throw error;
  });
  return async () => {
    if (direct && await realpath(root) !== root) throw new Error("The project folder moved.");
    for (const [filename, previous] of served) {
      if ((await readProjectFile(root, filename)).content !== previous) {
        throw new Error("Preview files changed. Open and test the preview again.");
      }
    }
  };
}
