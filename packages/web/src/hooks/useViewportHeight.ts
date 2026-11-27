import { useEffect } from "react";

/**
 * Syncs `--app-height` with `visualViewport.height` while a mobile soft keyboard
 * is visible, so bottom-docked composers and prompt cards stay above the keyboard.
 * Falls back to `100dvh` at rest to avoid short-viewport quirks in iOS standalone PWAs.
 */
export function useViewportHeight() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;

    const root = document.documentElement;
    const sync = () => {
      const keyboardLikelyOpen = window.innerHeight - vv.height > 120;
      if (keyboardLikelyOpen) {
        root.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
        root.dataset.keyboard = "open";
      } else {
        root.style.removeProperty("--app-height");
        delete root.dataset.keyboard;
      }
    };

    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      root.style.removeProperty("--app-height");
      delete root.dataset.keyboard;
    };
  }, []);
}
