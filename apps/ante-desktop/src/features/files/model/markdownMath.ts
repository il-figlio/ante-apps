/**
 * Escape `$` signs in `text` that are money, not math, so a single-dollar
 * math parser leaves `costs $5 and $10` alone. Follows Pandoc: an opening `$`
 * must touch the text after it, a closing `$` must touch the text before it
 * and must not be followed by a digit. Code spans and fences are untouched.
 */
export function escapeCurrencyDollars(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (
        open &&
        open[1].startsWith(fence[0]) &&
        open[1].length >= fence.length
      )
        fence = null;
      out.push(line);
      continue;
    }
    if (open) {
      fence = open[1];
      out.push(line);
      continue;
    }
    out.push(line.includes("$") ? escapeLine(line) : line);
  }
  return out.join("\n");
}

function escapeLine(line: string): string {
  // Split out inline code so its dollars stay literal.
  return line
    .split(/(`+[^`]*`+)/)
    .map((part, index) => (index % 2 === 1 ? part : escapeSegment(part)))
    .join("");
}

function escapeSegment(segment: string): string {
  const chars = [...segment];
  const singles: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "\\") {
      i++;
      continue;
    }
    if (chars[i] !== "$") continue;
    if (chars[i + 1] === "$") {
      // `$$` delimits display math; skip the pair.
      i++;
      continue;
    }
    singles.push(i);
  }
  const literal = new Set<number>();
  for (let k = 0; k < singles.length; k++) {
    if (literal.has(singles[k])) continue;
    const start = singles[k];
    const next = chars[start + 1];
    if (next === undefined || /\s/.test(next)) {
      literal.add(start);
      continue;
    }
    const end = singles[k + 1];
    const closes =
      end !== undefined &&
      !/\s/.test(chars[end - 1]) &&
      !/\d/.test(chars[end + 1] ?? "");
    if (closes) {
      k++; // a real pair
    } else {
      literal.add(start);
    }
  }
  return chars.map((c, i) => (literal.has(i) ? "\\$" : c)).join("");
}
