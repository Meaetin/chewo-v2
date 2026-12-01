import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const profile = path.join(root, ".dev-profile");
const electronPackage = path.join(root, "node_modules", "electron");
const electron = await readFile(path.join(electronPackage, "path.txt"), "utf8")
  .then(async (entry) => {
    const executable = path.join(electronPackage, "dist", entry.trim());
    await access(executable, constants.X_OK);
    return executable;
  })
  .catch(() => {
    throw new Error("Electron is missing. Set up the development dependencies in app/README.md first.");
  });

await import("./build.mjs");
await mkdir(profile, { recursive: true, mode: 0o700 });
console.log(`Development profile: ${profile}`);
const child = spawn(electron, [
  ".",
  "--workstation-dev",
  ...process.argv.slice(2),
  `--user-data-dir=${profile}`,
], { cwd: root, stdio: "inherit" });

// Node's watcher waits for this process to exit before launching the next build.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on("close", (code) => {
  process.exitCode = code ?? 1;
});
