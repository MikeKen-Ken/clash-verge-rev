import { useEffect } from "react";

interface UseGlobalShortcutsOptions {
  menuOrder: string[];
  navigate: (path: string) => void;
}

const isInsideMonacoEditor = (target: EventTarget | null): boolean =>
  target instanceof Element && Boolean(target.closest(".monaco-editor"));

/**
 * Registers desktop-wide keyboard shortcuts:
 * - Ctrl/Cmd + 1..9: switch sidebar tabs in current menu order
 * - Ctrl/Cmd + F: focus the active page search input
 */
export const useGlobalShortcuts = ({
  menuOrder,
  navigate,
}: UseGlobalShortcutsOptions) => {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
        return;
      }
      if (isInsideMonacoEditor(event.target)) {
        return;
      }

      if (event.key >= "1" && event.key <= "9") {
        const targetPath = menuOrder[Number(event.key) - 1];
        if (targetPath) {
          event.preventDefault();
          navigate(targetPath);
        }
        return;
      }

      if (event.key.toLowerCase() === "f") {
        const searchInput = document.querySelector<HTMLInputElement>(
          '[data-shortcut-search="true"] input',
        );
        if (searchInput) {
          event.preventDefault();
          searchInput.focus();
          searchInput.select();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [menuOrder, navigate]);
};
