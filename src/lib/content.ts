// Build-time helpers over the generated content. Imported by Astro pages.
import data from '../data/sections.json';
import aliases from '../data/aliases.json';

/** When Mark last touched this section upstream (see scripts/blame-upstream.mjs). */
export interface Blame {
  last: string;      // YYYY-MM-DD of the newest commit in the section's body
  first: string;     // …and the oldest surviving line
  sha: string;       // the newest commit, short
  subject: string;   // its message
  commits: number;   // distinct upstream commits still visible in this section
}

export interface Section {
  key: string;
  title: string;
  depth: number;
  kind: string;
  file: string;
  wordcount: number;
  aliases: string[];
  html: string;
  md?: string;
  blame?: Blame | null;
  order: number;
  prev: string | null;
  next: string | null;
  parent: string | null;
  hideSubToc?: boolean;
}

export const sections: Section[] = data.sections as Section[];
export const byKey = new Map(sections.map((s) => [s.key, s]));
export const aliasToCanonical: Record<string, string> = aliases.aliasToCanonical;
export const aliasMap: Record<string, string[]> = aliases.aliasMap;

/** Link to one of Mark's commits upstream, or null if we don't know the repo. */
export function upstreamCommitHref(sha: string): string | null {
  const repo = (data as { upstream?: string | null }).upstream;
  return repo ? `${repo.replace(/\.git$/, '')}/commit/${sha}` : null;
}

/** Direct children of a section, in reading order. */
export function childrenOf(key: string): Section[] {
  return sections.filter((s) => s.parent === key);
}

/** Resolve @@BASE@@ placeholders (in rewritten in-text links) to the real base. */
export function resolveBase(html: string, base: string): string {
  return html.replaceAll('@@BASE@@', base.endsWith('/') ? base : base + '/');
}

/** href to a section page, base-aware. */
export function sectionHref(base: string, key: string): string {
  const b = base.endsWith('/') ? base : base + '/';
  return `${b}s/${key}`;
}
