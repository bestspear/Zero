import { useEffect, useRef, useState } from "react";

// A second click or a change of document supersedes any previous clipboard result.
export function useCopyText(text?: string) {
  const [status, setStatus] = useState<"idle" | "done" | "failed">("idle");
  const sequence = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    setStatus("idle");
    return () => {
      sequence.current++;
      clearTimeout(timer.current);
    };
  }, [text]);
  const copy = async () => {
    if (!text) return;
    clearTimeout(timer.current);
    const current = ++sequence.current;
    let result: "done" | "failed";
    try {
      await navigator.clipboard.writeText(text);
      result = "done";
    } catch {
      result = "failed";
    }
    if (current !== sequence.current) return;
    setStatus(result);
    timer.current = setTimeout(() => setStatus("idle"), result === "done" ? 1500 : 3500);
  };
  return { copy, copied: status === "done", failed: status === "failed" };
}
