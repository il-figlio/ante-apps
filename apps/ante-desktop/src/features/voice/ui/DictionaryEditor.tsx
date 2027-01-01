import { useEffect, useState } from "react";
import { useKeptDraft } from "../../../shared/lib/keptDraft";
import { Plus, Trash2 } from "../../../shared/ui/icons";
import { errorCode, voiceApi, type DictionaryTerm, type VoiceApi, type VoiceDictionary } from "../model/voiceApi";
import { voiceReasonText } from "../model/voiceMachine";

export const MAX_TERMS = 128;
export const MAX_ALIASES = 16;
export const MAX_TEXT = 256;

const input =
  "h-7 min-w-0 rounded-md bg-content/8 px-2 text-[12px] text-content outline-none focus:ring-1 focus:ring-content/30";
const iconButton =
  "grid size-6 shrink-0 place-items-center rounded-md text-content/45 hover:bg-content/10 hover:text-content disabled:opacity-30";

const FORBIDDEN = new RegExp("[\\p{Cc}\\u2028\\u2029\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\ufeff]", "u");
const hasForbidden = (s: string) => FORBIDDEN.test(s) || new TextEncoder().encode(s).length > MAX_TEXT;

/** Pure: the first problem Rust would also reject, so the editor can say so before saving. */
export function dictionaryProblem(d: VoiceDictionary): string | null {
  if (d.terms.length > MAX_TERMS) return `At most ${MAX_TERMS} terms.`;
  const names = new Set<string>();
  const aliases = new Set<string>();
  for (const t of d.terms) {
    const c = t.canonical.trim();
    if (!c) return "A term has no spelling.";
    if (hasForbidden(t.canonical)) return `"${c.slice(0, 40)}" has a control character or is too long.`;
    if (names.has(c.toLowerCase())) return `"${c}" appears twice.`;
    names.add(c.toLowerCase());
    if (t.aliases.length > MAX_ALIASES) return `"${c}" has more than ${MAX_ALIASES} aliases.`;
    if (t.pronunciation && hasForbidden(t.pronunciation)) return `The pronunciation note for "${c}" is invalid.`;
    for (const a of t.aliases) {
      if (!a.trim() || hasForbidden(a)) return `An alias of "${c}" is empty, too long or has a control character.`;
      if (t.enabled) {
        if (aliases.has(a.toLowerCase())) return `The alias "${a}" is used by two enabled terms.`;
        aliases.add(a.toLowerCase());
      }
    }
  }
  return null;
}

/** Settings > Voice > Dictionary: terms, aliases, an optional pronunciation note, disable, remove. */
export function DictionaryEditor({ api = voiceApi }: { api?: VoiceApi }) {
  const [loaded, setLoaded] = useState<DictionaryTerm[] | null>(null);
  // Terms that were not saved are there again when Settings is opened again.
  const [edited, setTerms] = useKeptDraft<DictionaryTerm[] | null>("voice-dictionary", null);
  const terms = loaded && (edited ?? loaded);
  const [saved, setSaved] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api
      .dictionaryGet()
      .then((d) => {
        if (!live) return;
        setLoaded(d.terms);
        setSaved(JSON.stringify(d.terms));
      })
      .catch((e) => live && setError(voiceReasonText(errorCode(e))));
    return () => {
      live = false;
    };
  }, [api]);

  if (terms === null) {
    return <p className="px-4 py-3 text-[12px] text-content/45">{error ?? "Loading the dictionary…"}</p>;
  }
  const problem = dictionaryProblem({ terms });
  const dirty = JSON.stringify(terms) !== saved;
  const update = (i: number, patch: Partial<DictionaryTerm>) => setTerms(terms.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  const save = async () => {
    setError(null);
    try {
      await api.dictionaryPut({ terms });
      setSaved(JSON.stringify(terms));
      setLoaded(terms);
      setTerms((current) => (current === terms ? null : current));
    } catch (e) {
      setError(voiceReasonText(errorCode(e)));
    }
  };

  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <p className="text-[12px] leading-relaxed text-content/50">
        Canonical spellings nudge the speech model. Aliases are replaced after recognition: every matching whole word or phrase becomes the spelling, whatever was meant. Nothing is fuzzy, learned or uploaded. Terms are names of people and projects, so they stay in a private file on this Mac.
      </p>
      <ul className="flex flex-col gap-2">
        {terms.map((term, i) => (
          // The alias field keeps its own text, so removing a term must not hand it to the next one.
          <li key={`${terms.length}:${i}`} className="flex flex-wrap items-center gap-1.5 rounded-lg border border-content/8 p-2" data-voice-term>
            <input
              aria-label="Spelling"
              placeholder="Spelling"
              value={term.canonical}
              onChange={(e) => update(i, { canonical: e.target.value })}
              className={`${input} w-40`}
              spellCheck={false}
            />
            <input
              aria-label="Aliases, comma separated"
              placeholder="Aliases (comma separated)"
              defaultValue={term.aliases.join(", ")}
              onBlur={(e) =>
                update(i, { aliases: e.target.value.split(",").map((a) => a.trim()).filter(Boolean) })
              }
              className={`${input} min-w-40 flex-1`}
              spellCheck={false}
            />
            <input
              aria-label="Pronunciation note"
              placeholder="Pronunciation note"
              value={term.pronunciation ?? ""}
              onChange={(e) => update(i, { pronunciation: e.target.value || null })}
              className={`${input} w-36`}
              spellCheck={false}
            />
            <label className="flex items-center gap-1 text-[11px] text-content/55">
              <input type="checkbox" checked={term.enabled} onChange={(e) => update(i, { enabled: e.target.checked })} />
              On
            </label>
            <button type="button" aria-label={`Remove ${term.canonical || "term"}`} title="Remove" className={iconButton} onClick={() => setTerms(terms.filter((_, j) => j !== i))}>
              <Trash2 className="size-3.5" />
            </button>
          </li>
        ))}
      </ul>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={terms.length >= MAX_TERMS}
          onClick={() => setTerms([...terms, { canonical: "", aliases: [], pronunciation: null, enabled: true }])}
          className="flex h-7 items-center gap-1 rounded-md border border-content/15 px-2 text-[12px] text-content hover:bg-content/8 disabled:opacity-40"
        >
          <Plus className="size-3" /> Add term
        </button>
        <button
          type="button"
          disabled={!dirty || !!problem}
          onClick={() => void save()}
          className="h-7 rounded-md bg-accent px-3 text-[12px] font-medium text-white disabled:opacity-40"
        >
          Save dictionary
        </button>
        <span className="text-[11px] tabular-nums text-content/40">
          {terms.length} / {MAX_TERMS}
        </span>
        {problem ? (
          <span role="alert" className="min-w-0 truncate text-[11px] text-amber-400" title={problem}>
            {problem}
          </span>
        ) : error ? (
          <span role="alert" className="min-w-0 truncate text-[11px] text-red-400">
            {error}
          </span>
        ) : null}
      </div>
    </div>
  );
}
