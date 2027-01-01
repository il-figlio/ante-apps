import { File, Paths } from "expo-file-system";

/**
 * Splits the notices text into pieces a list can render one at a time: whole paragraphs, grouped up to about
 * `size` characters, so a 0.9 MB file never becomes one giant Text.
 */
export function chunkNotices(text: string, size = 6000): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const paragraph of text.split(/\n{2,}/)) {
    if (current && current.length + paragraph.length + 2 > size) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${paragraph}` : paragraph;
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * The open-source notices that ship in the app (`notices/NOTICES.txt` in the bundle, written by
 * scripts/collect-notices.mjs). Null when this build has none, as a development build does not.
 */
export async function readShippedNotices(): Promise<string | null> {
  try {
    const file = new File(Paths.bundle, "notices", "NOTICES.txt");
    return file.exists ? await file.text() : null;
  } catch {
    return null;
  }
}
