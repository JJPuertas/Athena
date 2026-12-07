import { DragEvent, memo, useEffect, useRef, useState } from "react";
import { desktop, type EmbeddedTerminalSession } from "../electron";
import { liveTerminalFor, peekLiveTerminal } from "./live-terminal";
import "@xterm/xterm/css/xterm.css";

type Props = {
  session: EmbeddedTerminalSession;
  active?: boolean;
};

// Only the session id and active flag drive this component; skip re-rendering
// every pane when the parent grid re-renders for unrelated state.
export const EmbeddedTerminal = memo(
  EmbeddedTerminalView,
  (previous, next) => previous.session.id === next.session.id && previous.active === next.active,
);

// The view of a pane's terminal. The terminal itself outlives it (live-terminal.ts): mounting shows it here and
// unmounting takes it out, with its conversation intact.
function EmbeddedTerminalView({ session, active = true }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef(active);
  const dragDepthRef = useRef(0);
  const [imageDropActive, setImageDropActive] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const live = liveTerminalFor(session.id);
    live.attach(container, activeRef.current);
    return () => live.detach(container);
  }, [session.id]);

  useEffect(() => {
    activeRef.current = active;
    peekLiveTerminal(session.id)?.setActive(active);
  }, [active, session.id]);

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (!hasImageFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setImageDropActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (!hasImageFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setImageDropActive(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!hasImageFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setImageDropActive(false);
  }

  async function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (!hasImageFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setImageDropActive(false);

    const images = Array.from(event.dataTransfer.files).filter(isImageFile);
    if (images.length === 0) return;
    const paths = await desktop.getDroppedFilePaths(images).catch(() => []);
    const pasted = paths.filter(Boolean).map(quoteTerminalPath).join(" ");
    if (!pasted) return;
    peekLiveTerminal(session.id)?.focus();
    void desktop.writeEmbeddedTerminal(session.id, `${pasted} `).catch(() => undefined);
  }

  return (
    <div
      className={imageDropActive ? "embeddedTerminalMount imageDropActive" : "embeddedTerminalMount"}
      ref={containerRef}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    />
  );
}

function hasImageFiles(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.items).some((item) => item.kind === "file" && item.type.startsWith("image/"))
    || Array.from(dataTransfer.files).some(isImageFile);
}

function isImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  return /\.(avif|bmp|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i.test(file.name);
}

function quoteTerminalPath(path: string): string {
  return `"${path.replace(/(["\\$`])/g, "\\$1")}"`;
}
