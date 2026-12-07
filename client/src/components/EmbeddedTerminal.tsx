import { DragEvent, memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDownToLine, ArrowUpToLine, ChevronDown, ChevronUp, X } from "lucide-react";
import { desktop, type EmbeddedTerminalSession } from "../electron";
import {
  liveTerminalFor,
  peekLiveTerminal,
  type TerminalFindResults,
  type TerminalViewState,
} from "./live-terminal";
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
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const [findResults, setFindResults] = useState<TerminalFindResults | null>(null);
  const [view, setView] = useState<TerminalViewState>({ scrollable: false, atTop: true, atBottom: true });
  const findInputRef = useRef<HTMLInputElement | null>(null);
  // Each request to find puts the caret in the box with its text selected, ready to be replaced. Done as the
  // box is drawn, so not a key typed after the shortcut is lost.
  const [findFocus, setFindFocus] = useState(0);
  useLayoutEffect(() => {
    if (!findOpen) return;
    findInputRef.current?.focus();
    findInputRef.current?.select();
  }, [findOpen, findFocus]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const live = liveTerminalFor(session.id, session.workspace);
    live.attach(container, activeRef.current);
    setView(live.viewState());
    const unsubscribe = live.subscribe({
      findRequested: () => {
        setFindOpen(true);
        setFindFocus((count) => count + 1);
      },
      findResults: setFindResults,
      viewChanged: setView,
    });
    return () => {
      unsubscribe();
      live.detach(container);
    };
  }, [session.id]);

  function find(direction: "next" | "previous" | "typing", text = findText) {
    if (!text) setFindResults(null);
    peekLiveTerminal(session.id)?.find(text, direction);
  }

  function closeFind() {
    setFindOpen(false);
    setFindResults(null);
    const live = peekLiveTerminal(session.id);
    live?.clearFind();
    live?.focus();
  }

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

  const findCount = !findText
    ? ""
    : !findResults || findResults.count === 0
      ? "No results"
      : findResults.index >= 0 ? `${findResults.index + 1} of ${findResults.count}` : `${findResults.count} found`;
  const nothingFound = !findText || !findResults || findResults.count === 0;

  return (
    <div
      className={imageDropActive ? "embeddedTerminalMount imageDropActive" : "embeddedTerminalMount"}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* The pane's terminal is moved in and out of this element (live-terminal.ts). */}
      <div className="embeddedTerminalSlot" ref={containerRef} />
      {findOpen && (
        <form
          className="terminalFind"
          role="search"
          aria-label="Find in terminal"
          onSubmit={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeFind();
            } else if (event.key.toLowerCase() === "f" && (event.ctrlKey || event.metaKey) && !event.altKey) {
              // The shortcut again, from inside the box.
              event.preventDefault();
              setFindFocus((count) => count + 1);
            } else if (event.key === "Enter") {
              event.preventDefault();
              find(event.shiftKey ? "previous" : "next");
            }
          }}
        >
          <input
            ref={findInputRef}
            type="search"
            value={findText}
            placeholder="Find"
            aria-label="Find in this pane"
            spellCheck={false}
            onChange={(event) => {
              setFindText(event.target.value);
              find("typing", event.target.value);
            }}
          />
          <span className="terminalFindCount" aria-live="polite">{findCount}</span>
          <button type="button" disabled={nothingFound} onClick={() => find("previous")} title="Previous match (Shift+Enter)" aria-label="Previous match">
            <ChevronUp size={14} />
          </button>
          <button type="button" disabled={nothingFound} onClick={() => find("next")} title="Next match (Enter)" aria-label="Next match">
            <ChevronDown size={14} />
          </button>
          <button type="button" onClick={closeFind} title="Close (Esc)" aria-label="Close find">
            <X size={14} />
          </button>
        </form>
      )}
      {view.scrollable && (!view.atTop || !view.atBottom) && (
        <div className="terminalJumps">
          {!view.atTop && (
            <button
              type="button"
              className="terminalJump"
              onClick={() => peekLiveTerminal(session.id)?.scrollToTop()}
              title="Scroll to top (Ctrl+Home)"
              aria-label="Scroll to top"
            >
              <ArrowUpToLine size={14} />
            </button>
          )}
          {!view.atBottom && (
            <button
              type="button"
              className="terminalJump"
              onClick={() => peekLiveTerminal(session.id)?.scrollToBottom()}
              title="Scroll to bottom (Ctrl+End)"
              aria-label="Scroll to bottom"
            >
              <ArrowDownToLine size={14} />
            </button>
          )}
        </div>
      )}
    </div>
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
