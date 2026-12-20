import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import "./action-menu.css";

export type MenuPoint = { x: number; y: number; trigger: HTMLElement };
export type MenuAction = {
  label: string;
  icon: LucideIcon;
  run: () => void;
  shortcut?: string;
  disabled?: boolean;
  separate?: boolean;
  danger?: boolean;
};

type Props = { at: MenuPoint; title: string; actions: MenuAction[]; close: () => void };

// Portal out of the scrollable list, including in a narrow split pane.
export function ActionMenu({ at, title, actions, close }: Props) {
  const menu = useRef<HTMLDivElement>(null);
  const buttons = () => Array.from(menu.current!.querySelectorAll<HTMLButtonElement>("button:enabled"));
  function dismiss() {
    close();
    at.trigger.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    const node = menu.current!;
    const { width, height } = node.getBoundingClientRect();
    const fit = (pos: number, size: number, limit: number) => Math.max(6, pos + size + 6 > limit ? pos - size : pos);
    node.style.left = fit(at.x, width, window.innerWidth) + "px";
    node.style.top = fit(at.y, height, window.innerHeight) + "px";
    (buttons()[0] ?? node).focus({ preventScroll: true });

    const outside = (event: Event) => {
      if (!node.contains(event.target as Node)) close();
    };
    // A queued scroll from bringing the clicked row into view may arrive
    // after contextmenu. Close only if the anchor actually moved.
    const origin = at.trigger.getBoundingClientRect();
    const moved = () => {
      const now = at.trigger.getBoundingClientRect();
      if (now.x !== origin.x || now.y !== origin.y || !at.trigger.isConnected) close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("scroll", moved, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("scroll", moved, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [at]);
  return createPortal(
    <div
      ref={menu}
      className="action-menu"
      role="menu"
      aria-label={title}
      tabIndex={-1}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape" || e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          dismiss();
          return;
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        const choices = buttons();
        const i = choices.findIndex((b) => b === document.activeElement);
        const index =
          e.key === "Home" ? 0 : e.key === "End" ? choices.length - 1 : i + (e.key === "ArrowUp" ? -1 : 1);
        choices[(index + choices.length) % choices.length]?.focus();
      }}
    >
      <div className="action-caption" title={title}>
        {title}
      </div>
      {actions.map(({ label, icon: Icon, run, shortcut, disabled, separate, danger }) => (
        <div key={label} role="none">
          {separate && <div role="separator" />}
          <button
            tabIndex={-1}
            role="menuitem"
            aria-label={label}
            disabled={disabled}
            className={danger ? "danger" : undefined}
            onClick={() => {
              dismiss();
              run();
            }}
          >
            <Icon aria-hidden />
            <span>{label}</span>
            {shortcut && <kbd>{shortcut}</kbd>}
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
