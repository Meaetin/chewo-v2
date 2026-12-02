export const attachmentCountLimit = 4;
export const attachmentByteLimit = 16 * 1024;
export const imageAttachmentByteLimit = 2 * 1024 * 1024;
export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp";
export type ChatImage = { mimeType: ImageMimeType; base64: string };

const imageExtensions: Readonly<Record<string, ImageMimeType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export function imageMimeType(name: string): ImageMimeType | undefined {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? imageExtensions[name.slice(dot).toLowerCase()] : undefined;
}

export function imageDataUrl({ mimeType, base64 }: ChatImage) {
  return `data:${mimeType};base64,${base64}`;
}

export const attachmentExtensions = [
  ".txt", ".md", ".csv", ".json", ".jsonl", ".yaml", ".yml", ".toml",
  ".html", ".css", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx",
  ".xml", ".sql", ".py", ".rs", ".go", ".swift",
];
export const attachmentAccept = [...attachmentExtensions, ...Object.keys(imageExtensions)].join(",");
