import { PHRASE_WORDS } from "./phraseWords";

/**
 * The fingerprint phrase: 4 words the phone and the desktop both show for the
 * desktop's certificate, so the owner can see they match before approving.
 *
 * Algorithm (the desktop must implement exactly this in M-3):
 *   1. Input is the certificate fingerprint as 64 hex characters, the SHA-256
 *      of the certificate (the `fingerprint` field of the invitation).
 *      Case does not matter.
 *   2. Decode it to 32 bytes.
 *   3. Take the FIRST 4 bytes, b0 b1 b2 b3, in order.
 *   4. Word i is PHRASE_WORDS[b_i] (the list in phraseWords.ts, 256 words).
 *   5. Join with a single space, lower-case.
 * Example: fingerprint "00010203..." -> PHRASE_WORDS[0..3] joined by spaces.
 * That is 32 bits, enough to stop a casual swap but not a determined
 * attacker; the pinned full fingerprint stays the real check.
 */
export function fingerprintPhrase(fingerprint: string): string {
  if (!/^[0-9a-fA-F]{64}$/.test(fingerprint))
    throw new Error("Invalid fingerprint");
  const words: string[] = [];
  for (let i = 0; i < 4; i++)
    words.push(PHRASE_WORDS[parseInt(fingerprint.slice(i * 2, i * 2 + 2), 16)]);
  return words.join(" ");
}
