/**
 * Small pure helpers for the text file preview.
 *
 * Split out from `text-preview-client.tsx` so the orchestrator only
 * holds component state + render glue. Syntax-highlighting primitives
 * (getLangFromName, highlightLine, escapeHtml, escapeRegex,
 * buildLineDiff) live in `./syntax-highlighter`; shared types live in
 * `./text-preview-types`. This module holds the remaining pure
 * utilities that belong to neither: match counting for the in-editor
 * find bar, the editor tab indent unit, and language label resolution.
 */

/** A single tab character, used by the editor's Tab indent/unindent logic. */
export const TAB_INDENT = "\t";

/** A textarea exposes LF even when the file has CRLF or bare CR. */
export function editorText(content: string): string {
	return content.replace(/\r\n?/g, "\n");
}

export function withFileLineEndings(draft: string, original: string): string {
	if (!original.includes("\r")) return draft;
	const breaks = original.match(/\r\n?|\n/g) ?? [];
	const first = breaks[0] ?? "\n";
	if (breaks.every(value => value === first)) return draft.replaceAll("\n", first);

	// Mixed endings: keep a moved suffix's own breaks after an insertion
	// or deletion. New lines inherit the first separator in the file.
	const previous = editorText(original).split("\n");
	const next = draft.split("\n");
	let oldEnd = previous.length;
	let newEnd = next.length;
	while (oldEnd > 0 && newEnd > 0 && previous[oldEnd - 1] === next[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}
	let line = 0;
	return draft.replaceAll("\n", () => {
		const index = line++;
		if (index >= newEnd) return breaks[index - newEnd + oldEnd] ?? first;
		return index < oldEnd ? breaks[index] ?? first : first;
	});
}

/** Count non-overlapping occurrences of `query` in `text` (case-sensitive). */
export function countMatches(text: string, query: string): number {
	if (!query) return 0;
	let count = 0;
	let idx = text.indexOf(query);
	while (idx !== -1) {
		count += 1;
		idx = text.indexOf(query, idx + query.length);
	}
	return count;
}

const LANG_LABELS: Record<string, string> = {
	javascript: "JavaScript", typescript: "TypeScript", python: "Python", json: "JSON",
	yaml: "YAML", toml: "TOML/INI", shell: "Shell", html: "HTML", xml: "XML",
	css: "CSS", sql: "SQL", go: "Go", rust: "Rust", ruby: "Ruby", php: "PHP",
	c: "C", cpp: "C++", java: "Java", kotlin: "Kotlin", lua: "Lua",
};

/**
 * Resolve a human-readable label for a detected language. Prefers the
 * i18n translation key (`textPreview.type.<lang>`); falls back to the
 * static `LANG_LABELS` map, then the raw language id.
 */
export function langLabel(t: (k: string, vars?: Record<string, string | number>) => string, lang: string): string {
	const translated = t(`textPreview.type.${lang}`);
	return translated === `textPreview.type.${lang}` ? (LANG_LABELS[lang] ?? lang) : translated;
}
