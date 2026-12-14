/**
 * Toggle a Markdown wrapper around text: strip it when the text is already
 * wrapped, add it otherwise. Whitespace-only text is returned unchanged.
 */
export function toggleMarkdownWrap(text: string, prefix: string, suffix = prefix): string {
	const trimmed = text.trim();
	if (!trimmed) return text;
	const wrapped =
		trimmed.length >= prefix.length + suffix.length && trimmed.startsWith(prefix) && trimmed.endsWith(suffix);
	// `**bold**` also starts and ends with `*`; italic must wrap it, not strip half of the bold markers.
	const isBoldOnly = prefix === '*' && trimmed.startsWith('**') && trimmed.endsWith('**') && !trimmed.startsWith('***');
	if (wrapped && !isBoldOnly) return trimmed.slice(prefix.length, trimmed.length - suffix.length);
	return `${prefix}${trimmed}${suffix}`;
}
