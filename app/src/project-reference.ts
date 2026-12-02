const scheme = /^[a-z][a-z\d+.-]*:/i;
const sandbox = /^sandbox:/i;
const lineFragment = /^L[1-9]\d*(?:-L?[1-9]\d*)?$/;
const lineSuffix = /:[1-9]\d*(?::[1-9]\d*)?$/;
const unsupportedCharacters = /[\\\p{Cc}]/u;

function validSegments(relativePath: string): boolean {
  return relativePath.split("/").every((part) => part && part !== "." && part !== "..");
}

/** Resolve a chat reference for the project viewer's scoped file IPC. */
export function projectFileReference(url: string, roots: readonly string[]): string | undefined {
  if (!url || url !== url.trim() || unsupportedCharacters.test(url) || url.includes("?")) return undefined;

  const availableRoots = roots.map((root) => root.replace(/\/+$/, "") || (root === "/" ? root : ""))
    .filter((root) => root.startsWith("/") && !unsupportedCharacters.test(root) &&
      (root === "/" || validSegments(root.slice(1))));
  if (!availableRoots.length) return undefined;

  const fragmentIndex = url.indexOf("#");
  if (fragmentIndex >= 0 && !lineFragment.test(url.slice(fragmentIndex + 1))) return undefined;
  const reference = fragmentIndex >= 0 ? url.slice(0, fragmentIndex) : url;
  const sandboxPath = sandbox.test(reference);
  const withLine = sandboxPath ? reference.slice("sandbox:".length) : reference;
  const path = withLine.replace(lineSuffix, "");
  if (scheme.test(withLine) && (path === withLine || !/^[-\w.]+\.[a-z\d]+$/i.test(path))) return undefined;

  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return undefined;
  }
  if (decoded !== decoded.trim() || unsupportedCharacters.test(decoded) ||
      /%[\da-f]{2}/i.test(decoded) || scheme.test(decoded) || (sandboxPath && !decoded.startsWith("/"))) {
    return undefined;
  }

  let relativePath = decoded.replace(/^\.\//, "");
  if (decoded.startsWith("/")) {
    if (!validSegments(decoded.slice(1))) return undefined;
    let matchedRoot: string | undefined;
    for (const root of availableRoots) {
      const prefix = root === "/" ? root : `${root}/`;
      if ((decoded === root || decoded.startsWith(prefix)) && (!matchedRoot || root.length > matchedRoot.length)) {
        matchedRoot = root;
      }
    }
    if (!matchedRoot) return undefined;
    relativePath = decoded.slice(matchedRoot.length + (matchedRoot === "/" ? 0 : 1));
  }
  return relativePath.length <= 2048 && validSegments(relativePath) ? relativePath : undefined;
}
