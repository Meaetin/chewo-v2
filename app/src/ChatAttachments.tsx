import type { ChatAttachment } from "./shared/contracts";
import {
  attachmentByteLimit,
  attachmentCountLimit,
  attachmentExtensions,
  imageAttachmentByteLimit,
  imageDataUrl,
  imageMimeType,
} from "./shared/chat-attachments";

function readImage(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result);
      const comma = data.indexOf(",");
      if (comma === -1) reject(new Error(`Could not read ${file.name} as an image.`));
      else resolve(data.slice(comma + 1));
    };
    reader.onerror = reader.onabort = () => reject(new Error(`Could not read ${file.name} as an image.`));
    reader.readAsDataURL(file);
  });
}

export async function readChatFiles(files: File[]): Promise<ChatAttachment[]> {
  if (files.length > attachmentCountLimit) throw new Error("Attach up to 4 files.");
  const imageBytes = files.reduce((total, file) => imageMimeType(file.name) ? total + file.size : total, 0);
  if (imageBytes > imageAttachmentByteLimit) throw new Error("Images can total up to 2 MB per message.");
  return Promise.all(files.map(async (file) => {
    const mimeType = imageMimeType(file.name);
    if (mimeType) {
      if (file.type && file.type !== mimeType) throw new Error(`${file.name} has a mismatched image file type.`);
      return { name: file.name, kind: "image", mimeType, base64: await readImage(file) };
    }
    const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
    if (!attachmentExtensions.includes(extension)) {
      throw new Error(`${file.name} must be a PNG, JPEG, WebP, or supported UTF-8 text file.`);
    }
    if (file.size > attachmentByteLimit) throw new Error(`${file.name} exceeds 16 KB.`);
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      return { name: file.name, text };
    } catch {
      throw new Error(`Could not read ${file.name} as a UTF-8 text file.`);
    }
  }));
}

export function MessageAttachments({ attachments }: { attachments?: ChatAttachment[] }) {
  if (!attachments?.length) return null;
  return (
    <ul className="message-attachments" aria-label="Attached files">
      {attachments.map((file, index) => (
        <li className={file.kind === "image" ? "message-image-attachment" : undefined} key={`${file.name}-${index}`}>
          {file.kind === "image" && <img src={imageDataUrl(file)} alt={file.name} loading="lazy" />}
          <span>{file.name}</span>
        </li>
      ))}
    </ul>
  );
}
