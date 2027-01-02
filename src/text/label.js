/**
 * Normalize a note label into a canonical comparison key:
 * NFKC, trimmed, lowercased, whitespace/dashes collapsed to `_`,
 * non-letter/digit/underscore characters stripped, capped at 128 chars.
 *
 * Used by the host-side deliverable checks (`bin/final-guard-support.js`) to normalize
 * labels before comparing them — the matching semantics must stay stable.
 * issue #1338：当年它给 final guard 比对「声明的 findings vs 归档笔记标签」；findings 协议已删，
 * 现存读者是交付物判据里的标签归一化。
 */
export function normalizedLabel(label) {
  return String(label ?? "")
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase()
    .replaceAll(/[\s-]+/gu, "_")
    .replaceAll(/[^\p{L}\p{N}_]+/gu, "")
    .slice(0, 128);
}
