import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { EmbeddedTerminalSession } from "../electron";
import type { WorkspaceAttention } from "../workspace-attention";
import { normalizeWorkspaceKey } from "../workspace-utils";

// Pieces shared by the workspace sidebar and the projects screen.

const contextMenuWidth = 210;
const viewportMargin = 8;

/** Running terminals by workspace key: one pass over the sessions instead of a filter per row. */
export function runningSessionsByWorkspace(sessions: EmbeddedTerminalSession[]): Map<string, EmbeddedTerminalSession[]> {
  const byWorkspace = new Map<string, EmbeddedTerminalSession[]>();
  for (const session of sessions) {
    if (session.status !== "running") continue;
    const key = normalizeWorkspaceKey(session.workspace);
    const list = byWorkspace.get(key);
    if (list) list.push(session);
    else byWorkspace.set(key, [session]);
  }
  return byWorkspace;
}

/** The running count, or the attention badge when an agent there needs the user or finished. */
export function WorkspaceActivity({
  running,
  attention,
  live = false,
  verbose = false,
}: {
  running: number;
  attention?: WorkspaceAttention;
  live?: boolean;
  verbose?: boolean;
}) {
  if (attention) {
    return (
      <em
        className={`workspaceAttentionBadge ${attention.kind}`}
        title={attention.kind === "action" ? "An agent here is waiting for you" : "An agent here finished"}
      >
        {attention.kind === "action" ? "Needs input" : "Done"}{attention.count > 1 ? ` ${attention.count}` : ""}
      </em>
    );
  }
  if (running <= 0) return null;
  return (
    <span className={live ? "workspaceRunCount live" : "workspaceRunCount"} aria-label={`${running} running`}>
      {verbose ? `${running} running` : running}
    </span>
  );
}

type WorkspaceMenuItem = {
  id: string;
  label: string;
  icon: ReactNode;
  danger?: boolean;
  separatorBefore?: boolean;
  run: () => void;
};

export type WorkspaceMenuAnchor = { x: number; y: number; returnFocus: HTMLElement | null };

/**
 * Where a context menu opens: at the pointer, or under the focused element when the
 * keyboard opened it (Shift+F10, the menu key) and there is no pointer position.
 */
export function workspaceMenuAnchor(event: ReactMouseEvent<HTMLElement>): WorkspaceMenuAnchor {
  const target = event.currentTarget;
  // Focus goes back there when the menu is dismissed: what had it, else the row's or card's main button.
  const focused = document.activeElement instanceof HTMLElement && target.contains(document.activeElement)
    ? document.activeElement
    : target.querySelector<HTMLElement>("button") ?? target;
  if (!event.clientX && !event.clientY) {
    const rect = focused.getBoundingClientRect();
    return { x: rect.left + 12, y: rect.bottom, returnFocus: focused };
  }
  return { x: event.clientX, y: event.clientY, returnFocus: focused };
}

/** A menu opened from a button: under the button, aligned to its right edge. */
export function workspaceMenuAnchorBelow(element: HTMLElement): WorkspaceMenuAnchor {
  const rect = element.getBoundingClientRect();
  return { x: rect.right - contextMenuWidth, y: rect.bottom + 4, returnFocus: element };
}

export function WorkspaceContextMenu({
  anchor,
  label,
  items,
  onClose,
}: {
  anchor: WorkspaceMenuAnchor;
  label: string;
  items: WorkspaceMenuItem[];
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({ left: anchor.x, top: anchor.y });

  // Keep the whole menu on screen, measured once it has rendered.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const height = menu.offsetHeight;
    setPosition({
      left: Math.max(viewportMargin, Math.min(anchor.x, window.innerWidth - contextMenuWidth - viewportMargin)),
      top: Math.max(viewportMargin, Math.min(anchor.y, window.innerHeight - height - viewportMargin)),
    });
  }, [anchor.x, anchor.y]);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, []);

  useEffect(() => {
    const close = () => onClose();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
      anchor.returnFocus?.focus();
    };
    window.addEventListener("click", close);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [anchor, onClose]);

  function moveFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    if (buttons.length === 0) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === "ArrowDown") next = (index + 1) % buttons.length;
    else if (event.key === "ArrowUp") next = (index - 1 + buttons.length) % buttons.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = buttons.length - 1;
    else if (event.key === "Tab") {
      // Tab leaves the menu, back where it was opened from (the menu is gone before Tab could move on from it).
      event.preventDefault();
      onClose();
      anchor.returnFocus?.focus();
      return;
    }
    if (next < 0) return;
    event.preventDefault();
    buttons[next].focus();
  }

  return (
    <div
      ref={menuRef}
      className="workspaceContextMenu"
      style={{ left: position.left, top: position.top, width: contextMenuWidth }}
      role="menu"
      aria-label={label}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={moveFocus}
    >
      {items.map((item) => (
        <div key={item.id} role="none">
          {item.separatorBefore && <div className="menuSeparator" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={item.danger ? "danger" : undefined}
            onClick={() => {
              onClose();
              item.run();
            }}
          >
            {item.icon} {item.label}
          </button>
        </div>
      ))}
    </div>
  );
}
