import { useEffect } from "react";
import { useAppStore } from "../store/useAppStore";
import { PreviewPage } from "./PreviewSidePane";

export function FilePreviewModal() {
  const target = useAppStore((s) => s.filePreviewTarget);
  const close = useAppStore((s) => s.closeFilePreview);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [close]);
  if (!target) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px] sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-label={target.path}
        aria-modal="true"
        className="h-[min(86vh,860px)] w-[min(1060px,94vw)] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-app)] shadow-2xl"
      >
        <PreviewPage target={target} expanded />
      </div>
    </div>
  );
}
