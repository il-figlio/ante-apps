import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AgentMarkdown } from "../../sessions/ui/AgentMarkdown";
import { ChevronDown, ChevronRight } from "../../../shared/ui/icons";
import { formatReleaseDate } from "../../../app/model/releaseNotes";
import {
  ANTE_RELEASES_URL,
  bundledChangelog,
  runningRelease,
  useMarkWhatsNewSeen,
  useRunningVersion,
  type Changelog,
  type ChangelogRelease,
} from "../model/whatsNew";

type Tab = "ante-desktop" | "ante-cli";

const TABS: { id: Tab; label: string }[] = [
  { id: "ante-desktop", label: "Ante Desktop" },
  { id: "ante-cli", label: "Ante (CLI)" },
];

type Props = {
  /** Test seams: the built data and the running version. Default to the bundle and Tauri. */
  changelog?: Changelog;
  runningVersion?: string | null;
};

/** Settings > What's new. Opening it records the running version as seen, which clears the rail's badge. */
export function WhatsNewPage({ changelog, runningVersion }: Props) {
  const [tab, setTab] = useState<Tab>("ante-desktop");
  const tauriVersion = useRunningVersion();
  const running = runningVersion === undefined ? tauriVersion : runningVersion;
  useMarkWhatsNewSeen();

  return (
    <div id="setting-whats-new" data-setting-id="whats-new" className="flex flex-col gap-4">
      <div
        role="tablist"
        aria-label="What's new"
        className="flex w-fit items-center gap-px rounded-lg border border-content/10 bg-content/3 p-0.5"
      >
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-md px-3 py-1 text-[12px] font-medium ${
              tab === t.id
                ? "bg-selection text-content"
                : "text-content/50 hover:bg-content/5 hover:text-content"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === "ante-desktop" ? (
        <DesktopNotes changelog={changelog ?? bundledChangelog()} running={running} />
      ) : (
        <CliNotes />
      )}
    </div>
  );
}

export function DesktopNotes({
  changelog,
  running,
}: {
  changelog: Changelog;
  running: string | null;
}) {
  const own = changelog.releases.filter((r) => !r.upstream);
  const current = runningRelease(own, running);

  if (own.length === 0) {
    return (
      <p className="text-[13px] text-content/60">
        This build has no changelog. Run a build to generate it from CHANGELOG.md.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3" aria-label="Ante Desktop releases">
      <p className="text-[12px] text-content/45">
        {running ? `You are running Ante Desktop ${running}.` : "Ante Desktop release notes."}
      </p>
      {own.map((release, index) => (
        <ReleaseCard
          key={`${release.version}-own`}
          release={release}
          isRunning={release === current}
          defaultOpen={release === current || (current === null && index === 0)}
        />
      ))}
    </div>
  );
}

function ReleaseCard({
  release,
  isRunning,
  defaultOpen,
}: {
  release: ChangelogRelease;
  isRunning: boolean;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const date = release.date ? formatReleaseDate(release.date) : release.unreleased ? "Unreleased" : null;
  return (
    <article
      aria-label={`Ante Desktop ${release.version}`}
      data-running={isRunning ? "true" : undefined}
      className={`overflow-hidden rounded-xl border ${
        isRunning ? "border-accent/60 bg-accent/5" : "border-content/10 bg-content/3"
      }`}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-4 py-3 text-left"
      >
        {open ? <ChevronDown className="size-3.5 text-content/45" /> : <ChevronRight className="size-3.5 text-content/45" />}
        <span className="text-[13px] font-semibold text-content">{release.version}</span>
        {date ? <span className="text-[12px] text-content/45">{date}</span> : null}
        {isRunning ? (
          <span className="rounded-sm bg-accent/20 px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-accent">
            Running
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="border-t border-content/10 px-4 pb-4 pt-3">
          {release.intro ? <Markdown text={release.intro} /> : null}
          {release.sections.map((section) => (
            <div key={section.title} className="mt-3 first:mt-0">
              <h3 className="mb-1.5 text-[12px] font-semibold text-content/70">{section.title}</h3>
              <ul className="flex list-none flex-col gap-1.5 p-0">
                {section.items.map((item, i) => (
                  <li key={i} className="text-[13px]">
                    <Markdown text={item} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
    </article>
  );
}

function Markdown({ text }: { text: string }) {
  return <AgentMarkdown className="whats-new-md" text={text} streaming={false} />;
}

export function CliNotes() {
  return (
    <div className="flex flex-col gap-3" aria-label="Ante CLI release notes">
      <div className="rounded-xl border border-content/10 bg-content/3 px-4 py-3">
        <div className="text-[13px] font-medium text-content">ante</div>
        <p className="mt-1 text-[12px] leading-relaxed text-content/55">
          ante is installed from ante.run and updates on its own (<span className="font-mono">ante update</span>), so
          its release notes are published with its releases rather than in this app.
        </p>
      </div>
      <button
        type="button"
        className="w-fit text-[13px] text-content/70 underline underline-offset-2 hover:text-content"
        onClick={() => void openUrl(ANTE_RELEASES_URL).catch(() => undefined)}
      >
        Open ante release notes
      </button>
    </div>
  );
}
