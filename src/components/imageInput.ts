import { MAX_VISION_IMAGES_PER_REQUEST } from "../../shared/modelInput";
import { isDesktopRuntime, previewWorkspaceFile, savePastedImage } from "../services/desktopBridge";
import type { AttachmentRef } from "../types/agent";
import {
  cacheImageThumbUrl,
  guessImageMimeFromPath,
  isImageFilePath,
  readBlobAsDataUrl,
} from "./AttachmentThumbnail";

export const MAX_IMAGES = MAX_VISION_IMAGES_PER_REQUEST;
export const MAX_BYTES = 10 * 1024 * 1024;
const supported = /^image\/(png|jpe?g|gif|webp)$/i;
const isImage = (file: File) => file.type.startsWith("image/") || isImageFilePath(file.name);

export function isImageAttachment(attachment: AttachmentRef) {
  return attachment.kind === "image" || (attachment.kind !== "folder" && isImageFilePath(attachment.path));
}

export function imageSizeError(zh: boolean) {
  return zh ? "单张图片最多 10 MB，请压缩后重试。" : "Each image must be 10 MB or smaller.";
}

export function imageCountError(zh: boolean) {
  return zh ? "每条消息最多添加 8 张图片，请分批发送。" : "Attach up to 8 images per message.";
}

function dataImage(source: string, zh: boolean) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(source);
  if (!match) return;
  const encoded = source.slice(match[0].length).replace(/\s/g, "");
  if (encoded.length > Math.ceil(MAX_BYTES / 3) * 4) throw new Error(imageSizeError(zh));
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  } catch {
    throw new Error(zh ? "图片数据无效，请重新复制后粘贴。" : "Invalid image data. Copy the image again.");
  }
  return new File([bytes], "image." + match[1].slice(6).split("+")[0], { type: match[1] });
}

// File and HTML representations of the same clipboard entry must not be
// attached twice. Only embedded bytes are accepted, never remote URLs or paths.
export function readImagePaste(data: DataTransfer, zh: boolean) {
  const files = Array.from(data.files ?? []).filter(isImage);
  if (!files.length) {
    for (const item of Array.from(data.items ?? [])) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file && (isImage(file) || item.type.startsWith("image/"))) files.push(file);
    }
  }
  const text = data.getData("text/plain") || "";
  const plain = text.trim();
  if (!files.length) {
    const html = data.getData("text/html");
    if (html && /data:image\//i.test(html)) {
      const template = document.createElement("template");
      template.innerHTML = html;
      for (const image of template.content.querySelectorAll("img[src]")) {
        const file = dataImage(image.getAttribute("src")!.trim(), zh);
        if (file) files.push(file);
        if (files.length > MAX_IMAGES) throw new Error(imageCountError(zh));
      }
    }
    if (!files.length && /^data:image\//i.test(plain)) {
      const file = dataImage(plain, zh);
      if (file) files.push(file);
    }
  }
  const justNames = plain.split(/\r?\n/).every((line) => files.some((file) => file.name === line.trim()));
  return { files, text: !plain || justNames || /^data:image\/[^,]+;base64,/i.test(plain) ? "" : text };
}

function raster(image: HTMLImageElement, edge: number) {
  const ratio = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
  canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function decodeImage(src: string, zh: boolean) {
  const image = new Image();
  image.src = src;
  try {
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error();
  } catch {
    throw new Error(
      zh
        ? "图片损坏或格式不支持，请使用 PNG、JPEG、GIF 或 WebP。"
        : "Cannot decode this image. Use PNG, JPEG, GIF or WebP."
    );
  }
  return image;
}

// File mentions, the paperclip and the file tree provide paths, unlike a
// pasted File. Re-read the selected source so a deleted file or stale cached
// thumbnail cannot silently submit an incomplete turn. Preserve the original
// path for native vision formats and apply the same conversion as a paste
// for browser-decodable formats such as SVG and AVIF.
export async function prepareSelectedImage(attachment: AttachmentRef, root: string, zh: boolean) {
  const file = await previewWorkspaceFile(root, attachment.path).catch(() => null);
  if (file && file.size > MAX_BYTES) throw new Error(imageSizeError(zh));
  if (!file?.base64 || (file.kind !== "image" && file.kind !== "svg")) {
    throw new Error(zh
      ? "图片不存在或无法读取，请重新选择。"
      : "Image missing or unreadable. Select it again.");
  }
  const src = "data:" + file.mimeType + ";base64," + file.base64;
  if (supported.test(file.mimeType)) {
    await decodeImage(src, zh);
    return attachment;
  }
  const data = dataImage(src, zh);
  if (!data) throw new Error(zh ? "图片格式不支持。" : "Unsupported image format.");
  const source = new File([data], attachment.name, { type: file.mimeType });
  return prepareImage(source, src, root, "img-" + crypto.randomUUID(), zh);
}

export async function prepareImage(
  file: File,
  src: string,
  root: string,
  id: string,
  zh: boolean
): Promise<AttachmentRef> {
  const image = await decodeImage(src, zh);
  let mimeType = file.type.startsWith("image/") ? file.type : guessImageMimeFromPath(file.name);
  // Preserve native bytes for vision models. Rasterize other formats that
  // Chromium decodes (e.g. SVG, BMP or AVIF) before the request is built.
  let dataBase64: string;
  if (mimeType && !supported.test(mimeType)) {
    mimeType = "image/png";
    const converted = raster(image, 4096);
    const png = await new Promise<Blob | null>((resolve) => converted.toBlob(resolve, "image/png"));
    if (!png || png.size > MAX_BYTES) throw new Error(imageSizeError(zh));
    dataBase64 = await readBlobAsDataUrl(png);
  } else {
    dataBase64 = await readBlobAsDataUrl(file);
  }
  const name = file.name || "image.png";
  if (!isDesktopRuntime()) {
    return {
      id,
      name,
      kind: "image",
      path: "pasted/" + id + "-" + name,
      mimeType,
      previewDataUrl: dataBase64,
    };
  }
  const saved = await savePastedImage({ dataBase64, mimeType, suggestedName: name });
  if (!saved)
    throw new Error(zh ? "图片保存失败，请重新粘贴。" : "Unable to save this image. Paste it again.");
  // Never keep a full multi-megabyte upload in every saved chat message.
  const thumb =
    dataBase64.length <= 256 * 1024 && dataBase64.startsWith("data:image/")
      ? dataBase64
      : raster(image, 560).toDataURL("image/webp", 0.9);
  cacheImageThumbUrl(root, saved.path, thumb);
  return { id, path: saved.path, name, kind: "image", mimeType: saved.mimeType };
}
