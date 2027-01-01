import { storeItem } from "../../../shared/lib/storedChange";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { escapeCurrencyDollars } from "../../files/model/markdownMath";
import { countTasks } from "../../files/model/markdownTasks";
import { splitMarkdownFrontmatter } from "../../../shared/lib/markdownFrontmatter";
import { ChevronDown, ChevronRight, PanelLeft } from "../../../shared/ui/icons";
import type { OpenFileFn } from "../../search/model/search";
import { MarkdownPreview } from "./AgentMarkdown";

export const MarkdownDocumentPreview = memo(function MarkdownDocumentPreview({
  text,
  metadataLabel,
  cwd,
  onOpenFile,
  documentPath,
  onToggleTask,
}: {
  text: string;
  metadataLabel: string;
  cwd?: string;
  onOpenFile?: OpenFileFn;
  /** The Markdown file shown, whose images load from the project, `cwd`. */
  documentPath?: string;
  /**
   * Flip the `index`th task checkbox (counted in the whole file). Unset keeps
   * checkboxes read-only.
   */
  onToggleTask?: (index: number) => void;
}) {
  const document = useMemo(() => splitMarkdownFrontmatter(text), [text]);
  const body = useMemo(
    () => escapeCurrencyDollars(document.body),
    [document.body],
  );
  const root = useRef<HTMLDivElement>(null);
  const [outlineOpen, setOutlineOpen] = useOutlinePreference();
  const headings = useRenderedHeadings(root, outlineOpen, body);

  const toggleTask = useMemo(() => {
    if (!onToggleTask) return undefined;
    return (input: HTMLInputElement) => {
      const boxes = Array.from(
        root.current?.querySelectorAll<HTMLInputElement>(
          'input[type="checkbox"]',
        ) ?? [],
      );
      const index = boxes.indexOf(input);
      // A rendered list that disagrees with the source scan (raw HTML, an
      // indented code block) could flip the wrong line, so write nothing.
      if (index < 0 || boxes.length !== countTasks(text)) return;
      onToggleTask(index);
    };
  }, [onToggleTask, text]);

  const jump = useCallback((index: number) => {
    const nodes = root.current?.querySelectorAll<HTMLElement>(HEADING_SELECTOR);
    nodes?.[index]?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, []);

  return (
    <div className="relative flex h-full min-h-0 min-w-0">
      <button
        type="button"
        aria-label="Outline"
        aria-pressed={outlineOpen}
        title="Outline"
        onClick={() => setOutlineOpen(!outlineOpen)}
        className={`absolute left-2 top-2 z-10 grid size-6 place-items-center rounded-md hover:bg-content/10 ${
          outlineOpen ? "text-content" : "text-content/45 hover:text-content"
        }`}
      >
        <PanelLeft aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
      </button>
      {outlineOpen ? (
        <nav
          aria-label="Outline"
          className="w-56 shrink-0 overflow-y-auto border-r border-stroke py-10 pl-3 pr-2 font-sans text-[12px] leading-5"
        >
          {headings.length === 0 ? (
            <p className="px-2 text-content/40">No headings</p>
          ) : (
            <ul>
              {headings.map((heading, index) => (
                <li key={index}>
                  <button
                    type="button"
                    onClick={() => jump(index)}
                    style={{ paddingLeft: 8 + (heading.level - 1) * 10 }}
                    className="block w-full truncate rounded py-0.5 pr-2 text-left text-content/60 hover:bg-content/8 hover:text-content"
                  >
                    {heading.text}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </nav>
      ) : null}
      <div ref={root} className="min-w-0 flex-1">
        <MarkdownPreview
          text={body}
          cwd={cwd}
          onOpenFile={onOpenFile}
          documentPath={documentPath}
          onToggleTask={toggleTask}
          hardBreaks
          header={
            document.metadata !== null ? (
              <details className="group/metadata mb-6 rounded-lg border border-content/10 bg-content/[0.03]">
                <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-3 py-2 text-[12px] text-content/60 hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
                  <ChevronRight
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-content/50 group-open/metadata:hidden"
                    strokeWidth={1.75}
                  />
                  <ChevronDown
                    aria-hidden="true"
                    className="hidden size-3.5 shrink-0 text-content/50 group-open/metadata:block"
                    strokeWidth={1.75}
                  />
                  {metadataLabel}
                </summary>
                <pre className="whitespace-pre-wrap break-words border-t border-stroke px-3 py-2 font-mono text-[12px] leading-5 text-content/70">
                  {document.metadata}
                </pre>
              </details>
            ) : null
          }
        />
      </div>
    </div>
  );
});

const HEADING_SELECTOR = "h1, h2, h3, h4, h5, h6";
const OUTLINE_KEY = "ante.markdownOutline";

type RenderedHeading = { level: number; text: string };

function useOutlinePreference(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(OUTLINE_KEY) === "open";
    } catch {
      return false;
    }
  });
  return [
    open,
    (next) => {
      setOpen(next);
      try {
        storeItem(OUTLINE_KEY, next ? "open" : "closed");
      } catch {
        // Storage is a convenience; the toggle still works for this run.
      }
    },
  ];
}

/** The headings the preview actually rendered, so the outline never drifts. */
function useRenderedHeadings(
  root: RefObject<HTMLElement | null>,
  enabled: boolean,
  body: string,
): RenderedHeading[] {
  const [headings, setHeadings] = useState<RenderedHeading[]>([]);
  useEffect(() => {
    const element = root.current;
    if (!enabled || !element) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const next = Array.from(
        element.querySelectorAll<HTMLElement>(HEADING_SELECTOR),
      ).map((node) => ({
        level: Number(node.tagName[1]),
        text: (node.textContent ?? "").trim(),
      }));
      setHeadings((current) =>
        current.length === next.length &&
        current.every(
          (h, i) => h.level === next[i].level && h.text === next[i].text,
        )
          ? current
          : next,
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    read();
    const observer = new MutationObserver(schedule);
    observer.observe(element, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [root, enabled, body]);
  return headings;
}
