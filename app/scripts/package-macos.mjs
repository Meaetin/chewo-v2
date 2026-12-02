import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { arch, platform } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (platform() !== "darwin") throw new Error("This build requires macOS.");
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const release = path.join(root, "release");
const { name, version, main } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const localDevelopment = process.argv.includes("--ad-hoc");
const run = (file, args) => execFileSync(file, args, { timeout: 60_000 });
const identities = run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]).toString();
const signer = localDevelopment ? "-" : (
  identities.match(/([0-9A-F]{40}) "Developer ID Application:/)?.[1] ??
  identities.match(/([0-9A-F]{40}) "Apple Development:/)?.[1]
);
if (!signer) throw new Error("No local signing identity found. Use --ad-hoc for a local development build.");

const architecture = arch() === "x64" ? "x64" : arch();
const stem = `Agent-Workstation-${version}-macos-${architecture}${localDevelopment ? "-local-development" : ""}`;
await mkdir(release, { recursive: true });
const output = await mkdtemp(path.join(release, `${stem}-`));
const bundle = path.join(output, "Agent Workstation.app");
try {
  const packages = path.join(root, "node_modules");
  run("/usr/bin/ditto", [path.join(packages, "electron/dist/Electron.app"), bundle]);
  const resources = path.join(bundle, "Contents/Resources");
  const application = path.join(resources, "app");
  await rm(path.join(resources, "default_app.asar"));
  await mkdir(path.join(application, "dist"), { recursive: true });
  await writeFile(path.join(application, "package.json"), JSON.stringify({ name, version, main }));
  for (const asset of ["main.cjs", "preload.cjs", "renderer.js", "renderer.css", "index.html", "roles", "fonts"]) {
    await cp(path.join(root, "dist", asset), path.join(application, "dist", asset), { recursive: true });
  }

  const pty = path.join(application, "node_modules/node-pty");
  await mkdir(path.join(pty, "build/Release"), { recursive: true });
  const ptyFiles = ["LICENSE", "package.json", "lib", "build/Release/pty.node", "build/Release/spawn-helper"];
  for (const asset of ptyFiles) {
    await cp(path.join(packages, "node-pty", asset), path.join(pty, asset), { recursive: true });
  }
  const plist = path.join(bundle, "Contents/Info.plist");
  const metadata = {
    CFBundleName: "Agent Workstation",
    CFBundleDisplayName: "Agent Workstation",
    CFBundleIdentifier: "local.agent-workstation.desktop",
    CFBundleVersion: version,
    CFBundleShortVersionString: version,
  };
  for (const [key, value] of Object.entries(metadata)) {
    run("/usr/bin/plutil", ["-replace", key, "-string", value, plist]);
  }

  const sign = (target) => run("/usr/bin/codesign", ["--force", "--timestamp=none", "--sign", signer, target]);
  sign(path.join(pty, "build/Release/pty.node"));
  sign(path.join(pty, "build/Release/spawn-helper"));
  const frameworks = path.join(bundle, "Contents/Frameworks");
  const electronVersion = path.join(frameworks, "Electron Framework.framework/Versions/Current");
  for (const library of await readdir(path.join(electronVersion, "Libraries"))) {
    if (library.endsWith(".dylib")) sign(path.join(electronVersion, "Libraries", library));
  }
  sign(path.join(electronVersion, "Helpers/chrome_crashpad_handler"));
  const squirrelVersion = path.join(frameworks, "Squirrel.framework/Versions/Current");
  sign(path.join(squirrelVersion, "Resources/ShipIt"));
  for (const framework of await readdir(frameworks)) {
    if (framework.endsWith(".framework")) sign(path.join(frameworks, framework));
  }
  for (const helper of await readdir(frameworks)) {
    if (helper.endsWith(".app")) sign(path.join(frameworks, helper));
  }
  sign(bundle);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);

  const archive = path.join(output, `${stem}.zip`);
  run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", bundle, archive]);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  await writeFile(`${archive}.sha256`, `${hash.digest("hex")}  ${path.basename(archive)}\n`);
  console.log(`Verified ${localDevelopment ? "ad hoc local development" : "signed local"} bundle: ${bundle}`);
  console.log(`Archive: ${archive}`);
} catch (error) {
  await rm(output, { recursive: true, force: true });
  throw error;
}
