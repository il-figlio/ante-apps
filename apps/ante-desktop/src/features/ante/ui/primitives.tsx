import type { ButtonHTMLAttributes, ReactNode } from "react";

/** Uppercase micro-label, as in the Ante panels. */
export function MicroLabel({ children }: { children: ReactNode }) {
  return (
    <span className="text-[10px] font-medium uppercase tracking-wide text-content/65">
      {children}
    </span>
  );
}

/** Same shape as the Settings "Default" pill. */
export function Pill({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-full bg-content/10 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-content/65">
      {children}
    </span>
  );
}

export function SmallButton({
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={`rounded-md bg-content/10 px-2.5 py-1 text-[12px] text-content transition-transform duration-150 hover:bg-content/15 active:scale-[0.96] disabled:opacity-40 ${className}`}
    />
  );
}

export const inputClass =
  "w-full rounded-md border border-content/10 bg-content/5 px-2.5 py-1.5 text-[12px] text-content outline-none placeholder:text-content/70 focus-visible:ring-2 focus-visible:ring-content/75";
