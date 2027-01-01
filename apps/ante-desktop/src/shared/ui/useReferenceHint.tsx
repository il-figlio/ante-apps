import { useEffect, useId, useRef, useState, type SyntheticEvent } from "react";
import { Popover } from "./Popover";

/**
 * A reference can explain its destination without opening it. All content is
 * already in the conversation: no network, disk read or embedded page on hover.
 */
export function useReferenceHint(heading?: string, detail?: string) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  const close = () => {
    cancel();
    setAnchor(null);
  };
  const show = (event: SyntheticEvent<HTMLElement>, delay: number) => {
    const target = event.currentTarget;
    cancel();
    if (!delay) setAnchor(target);
    else timer.current = window.setTimeout(() => setAnchor(target), delay);
  };
  const leave = () => {
    cancel();
    if (anchor) timer.current = window.setTimeout(close, 120);
  };
  useEffect(() => cancel, []);
  useEffect(() => {
    if (!anchor) return;
    const onScroll = () => close();
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, [anchor]);

  const trigger = heading ? {
    "aria-describedby": anchor ? id : undefined,
    onMouseEnter: (event: SyntheticEvent<HTMLElement>) => show(event, 340),
    onMouseLeave: leave,
    onFocus: (event: SyntheticEvent<HTMLElement>) => show(event, 0),
    onBlur: close,
  } : {};
  const hint = heading && anchor ? (
    <Popover
      id={id}
      role="tooltip"
      anchor={anchor}
      side="top"
      align="start"
      gap={6}
      rounded="rounded-lg"
      onDismiss={close}
      onMouseEnter={cancel}
      onMouseLeave={leave}
      className="w-max max-w-[min(18rem,calc(100vw-24px))] px-3 py-2 text-xs leading-4 text-content [overflow-wrap:anywhere]"
    >
      <div dir="auto" className="line-clamp-2 font-medium">{heading}</div>
      {detail && detail !== heading ? (
        <div dir="auto" className="mt-1 line-clamp-3 text-content/65">{detail}</div>
      ) : null}
    </Popover>
  ) : null;
  return { trigger, hint, close };
}
