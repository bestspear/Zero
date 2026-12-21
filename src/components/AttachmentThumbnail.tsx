import React, { useEffect, useState } from "react";
import { Image as ImageIcon, X } from "lucide-react";
import { previewWorkspaceFile } from "../services/desktopBridge";
import type { AttachmentRef } from "../types/agent";

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif|svg|ico)$/i;

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXT_RE.test((filePath || "").trim());
}

export function guessImageMimeFromPath(filePath: string): string | undefined {
  const m = (filePath || "").trim().toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? EXT_TO_MIME[m[1]] : undefined;
}

export function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Failed to read image data"));
    };
    reader.onerror = () => reject(reader.error || new Error("Failed to read image"));
    reader.readAsDataURL(blob);
  });
}

// Lightweight LRU cache so switching sessions or scrolling doesn't re-read thumbnails over IPC
const MAX_THUMB_CACHE = 64;
const thumbDataUrlCache = new Map<string, string>();

function setThumbCache(key: string, dataUrl: string) {
  if (dataUrl.startsWith("blob:") || dataUrl.length > 512 * 1024) return;
  if (thumbDataUrlCache.has(key)) {
    thumbDataUrlCache.delete(key);
  } else if (thumbDataUrlCache.size >= MAX_THUMB_CACHE) {
    const oldest = thumbDataUrlCache.keys().next().value;
    if (oldest !== undefined) thumbDataUrlCache.delete(oldest);
  }
  thumbDataUrlCache.set(key, dataUrl);
}

export function cacheImageThumbUrl(workspacePath: string, filePath: string, dataUrl: string) {
  if (!filePath || !dataUrl) return;
  setThumbCache(`${workspacePath}\0${filePath}`, dataUrl);
}

interface AttachmentImageThumbProps {
  attachment: AttachmentRef;
  workspacePath: string;
  variant: "composer" | "bubble";
  singleInBubble?: boolean;
  onPreview: () => void;
  onRemove?: () => void;
  removeLabel?: string;
}

export const AttachmentImageThumb: React.FC<AttachmentImageThumbProps> = React.memo(
  ({
    attachment,
    workspacePath,
    variant,
    singleInBubble = false,
    onPreview,
    onRemove,
    removeLabel = "Remove",
  }) => {
    const cacheKey = `${workspacePath}\0${attachment.path}`;
    const immediateSrc = attachment.previewDataUrl || thumbDataUrlCache.get(cacheKey) || null;
    const [src, setSrc] = useState<string | null>(immediateSrc);
    const [loadFailed, setLoadFailed] = useState(false);

    useEffect(() => {
      if (attachment.previewDataUrl) {
        setThumbCache(cacheKey, attachment.previewDataUrl);
        setSrc(attachment.previewDataUrl);
        setLoadFailed(false);
        return;
      }
      const cached = thumbDataUrlCache.get(cacheKey);
      if (cached) {
        setSrc(cached);
        setLoadFailed(false);
        return;
      }
      let cancelled = false;
      setSrc(null);
      setLoadFailed(false);
      void previewWorkspaceFile(workspacePath, attachment.path)
        .then((res) => {
          if (cancelled) return;
          let resolvedUrl: string | null = null;
          if (res?.kind === "image" && res.base64) {
            resolvedUrl = `data:${res.mimeType || "image/png"};base64,${res.base64}`;
          } else if (res?.kind === "svg") {
            if (res.base64) {
              resolvedUrl = `data:image/svg+xml;base64,${res.base64}`;
            } else if (res.text) {
              resolvedUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(res.text)}`;
            }
          }
          if (resolvedUrl) {
            setThumbCache(cacheKey, resolvedUrl);
            setSrc(resolvedUrl);
          } else {
            setLoadFailed(true);
          }
        })
        .catch(() => {
          if (!cancelled) setLoadFailed(true);
        });
      return () => {
        cancelled = true;
      };
    }, [attachment.path, attachment.previewDataUrl, cacheKey, workspacePath]);

    if (variant === "composer") {
      return (
        <div className="group/thumb relative shrink-0">
          <button
            type="button"
            onClick={onPreview}
            title={attachment.name || attachment.path}
            className="relative flex h-[clamp(56px,9vh,86px)] w-[clamp(86px,13vh,124px)] items-center justify-center overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] transition hover:border-[var(--border-strong)] focus:outline-none"
          >
            {src && !loadFailed ? (
              <img
                src={src}
                alt={attachment.name}
                draggable={false}
                onError={() => setLoadFailed(true)}
                className="h-full w-full object-contain"
              />
            ) : (
              <div className="flex flex-col items-center justify-center gap-0.5 px-1 text-[var(--text-muted)]">
                <ImageIcon className="h-4 w-4 opacity-70" />
                <span className="max-w-[54px] truncate text-[9.5px] leading-tight">
                  {attachment.name}
                </span>
              </div>
            )}
          </button>
          {onRemove && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRemove();
              }}
              title={removeLabel}
              aria-label={removeLabel}
              className="absolute -top-1.5 -right-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] shadow-sm transition hover:border-rose-500 hover:bg-rose-500 hover:text-white"
            >
              <X className="h-2.5 w-2.5" />
            </button>
          )}
        </div>
      );
    }

    return (
      <button
        type="button"
        onClick={onPreview}
        title={attachment.name || attachment.path}
        className={`group/bthumb relative block overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] transition hover:border-[var(--border-strong)] focus:outline-none ${
          singleInBubble
            ? "max-h-56 max-w-[280px] min-h-[72px] min-w-[72px]"
            : "h-28 w-28"
        }`}
      >
        {src && !loadFailed ? (
          <img
            src={src}
            alt={attachment.name}
            draggable={false}
            onError={() => setLoadFailed(true)}
            className={
              singleInBubble
                ? "block max-h-56 max-w-[280px] object-contain"
                : "h-full w-full object-contain"
            }
          />
        ) : (
          <div className="flex h-20 min-w-[110px] flex-col items-center justify-center gap-1 px-2.5 text-[var(--text-muted)]">
            <ImageIcon className="h-4 w-4 opacity-75" />
            <span className="max-w-[140px] truncate font-mono text-[10.5px]">
              {attachment.name}
            </span>
          </div>
        )}
      </button>
    );
  }
);
