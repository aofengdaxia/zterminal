import { localTerminalSupported, macShortcuts } from "./owner";

// Keep Ctrl+K available to the shell's line editor in every live session.
export const newTabShortcut = macShortcuts() ? {
  label: "⌘ K",
  aria: "Meta+k",
  matches: (e: KeyboardEvent) => e.metaKey && !e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "k",
} : localTerminalSupported() ? {
  label: "Ctrl Shift T",
  aria: "Control+Shift+t",
  matches: (e: KeyboardEvent) => e.ctrlKey && e.shiftKey && !e.metaKey && e.key.toLowerCase() === "t",
} : {
  label: "Ctrl / ⌘ K",
  aria: "Control+k Meta+k",
  matches: (e: KeyboardEvent) => (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "k",
};

export const findShortcut = macShortcuts() ? {
  label: "⌘ F",
  matches: (e: KeyboardEvent) => e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f",
} : {
  label: "Ctrl Shift F",
  matches: (e: KeyboardEvent) => e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "f",
};

export const assistantModifier = macShortcuts() ? "⌘" : "Ctrl Shift";
export const assistantShortcut = (e: Pick<KeyboardEvent, "ctrlKey" | "shiftKey" | "altKey" | "metaKey">) =>
  !e.altKey && (macShortcuts()
    ? e.metaKey && !e.ctrlKey && !e.shiftKey
    : e.ctrlKey && e.shiftKey && !e.metaKey);
