import { useEffect, useRef, useState } from "react";
import { ApiError } from "@/api/client";
import { isSessionEnded, session } from "./session";

function downloadError(reason: unknown, canEditNote: boolean): string {
  if (!(reason instanceof ApiError) || reason.status !== 422 || reason.reasonCode !== "unsupported_pdf_characters") {
    return "Could not download the saved report. Please try again.";
  }
  const detail = (reason.body as { detail?: { section?: unknown; can_edit_section?: unknown } } | null)?.detail;
  if (detail?.section === "conclusion") {
    const next = canEditNote && detail.can_edit_section === true
      ? "Replace symbols with words if the meaning stays the same, then save and download again."
      : "Review the conclusion on screen.";
    return "The PDF font cannot display some characters in the saved conclusion. " + next;
  }
  if (detail?.section === "assessment") {
    return "The PDF font cannot display some characters in the saved assessment. Review the original record on screen.";
  }
  return "PDF export stopped because the font cannot display some characters. Review the saved text on screen.";
}

export function usePdfDownload({ canEditNote = false } = {}) {
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const [pending, setPending] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      request.current?.abort();
      request.current = null;
    };
  }, []);

  const cancel = () => {
    const active = request.current;
    if (!active) return;
    request.current = null;
    active.abort();
    setPending(false);
    setCancelled(true);
  };

  const download = async (load: (signal: AbortSignal) => Promise<Blob>, filename: string) => {
    if (!mounted.current || request.current) return;
    const controller = new AbortController();
    const epoch = session.epoch();
    const isCurrent = () => mounted.current && session.isCurrent(epoch) && !controller.signal.aborted;
    request.current = controller;
    setPending(true);
    setCancelled(false);
    setError("");

    // Export can take longer than a JSON read. Release the control even if
    // the transport ignores cancellation or stalls while reading the body.
    const timer = setTimeout(() => {
      if (request.current !== controller || !isCurrent()) return;
      request.current = null;
      controller.abort();
      setPending(false);
      setError("PDF download timed out. Try downloading again.");
    }, 60_000);
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });

    try {
      const blob = await load(controller.signal);
      if (!isCurrent()) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      try {
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        URL.revokeObjectURL(url);
      }
    } catch (reason) {
      if (isCurrent() && !isSessionEnded(reason)) {
        setError(downloadError(reason, canEditNote));
      }
    } finally {
      clearTimeout(timer);
      if (request.current === controller) request.current = null;
      if (isCurrent()) setPending(false);
    }
  };

  return { download, pending, cancel, cancelled, error, clearError: () => {
    setError("");
    setCancelled(false);
  } };
}
