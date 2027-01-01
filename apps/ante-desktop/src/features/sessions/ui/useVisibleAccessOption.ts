import { useEffect, useRef } from "react";

/** Reveal the keyboard selection after opening, moving or resizing either access menu. */
export function useVisibleAccessOption(active: number, open = true) {
  const option = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const list = option.current?.parentElement;
    if (!open || !list) return;
    const reveal = () => option.current?.scrollIntoView({ block: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [active, open]);
  return option;
}
