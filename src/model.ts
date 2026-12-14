/**
 * Data model: a mindmap is a plain Markdown note.
 *
 *   ---
 *   mindmap-plugin: basic
 *   ---
 *
 *   # Central topic
 *
 *   - Branch
 *   	- Sub topic
 *
 *   # Second central topic <!-- mm:pos=620,-180 -->
 *
 *   - Another branch
 *
 *   ## Floating
 *
 *   - ![[diagram.png]] <!-- mm:id=f1 pos=620,-180 size=l -->
 *
 * Each H1 is a central topic and the nested bullet list under it is its tree.
 * An optional `<!-- mm:pos=x,y -->` on the heading stores a dragged position.
 * An optional `## Floating` section holds standalone cards, each with an
 * `<!-- mm:id=... pos=x,y -->` comment.
 * Any heading or list item may carry `size=s` or `size=l` in its comment to
 * shrink or enlarge the media it shows; medium is the default and is never written.
 * Anything else in the note is preserved and written back after the trees.
 */

export const FRONTMATTER_KEY = 'mindmap-plugin';

/** Size preset of the media a topic shows; medium is the default and is not saved. */
export type CardSize = 's' | 'm' | 'l';

export interface MindNode {
	id: string;
	text: string;
	children: MindNode[];
	collapsed: boolean;
	/** Manual position of a central topic's center, in world coordinates; unset means auto-placed. */
	pos?: { x: number; y: number };
	/** Small or large media preset; unset means medium. */
	size?: Exclude<CardSize, 'm'>;
}

/** A standalone card that is not part of any tree. */
export interface FloatingNode {
	id: string;
	/** Id written to the note as `mm:id`; unlike `id` it survives re-parsing. */
	stableId: string;
	text: string;
	x: number;
	y: number;
	/** Small or large media preset; unset means medium. */
	size?: Exclude<CardSize, 'm'>;
}

export interface MindDoc {
	frontmatter: string;
	roots: MindNode[];
	floating: FloatingNode[];
	extra: string;
}

let seq = 0;
export function uid(): string {
	seq = (seq + 1) % 1e9;
	return `n${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function shortId(prefix = 'f'): string {
	seq = (seq + 1) % 1e9;
	return `${prefix}${Date.now().toString(36).slice(-4)}${seq.toString(36)}${Math.random().toString(36).slice(2, 4)}`;
}

export function createNode(text = '', pos?: { x: number; y: number }, size?: CardSize): MindNode {
	return {
		id: uid(),
		text,
		children: [],
		collapsed: false,
		...(size && size !== 'm' ? { size } : {}),
		...(pos ? { pos: { x: Math.round(pos.x), y: Math.round(pos.y) } } : {}),
	};
}

export function createFloatingNode(text: string, x: number, y: number, stableId = shortId(), size?: CardSize): FloatingNode {
	return { id: uid(), stableId, text, x: Math.round(x), y: Math.round(y), ...(size && size !== 'm' ? { size } : {}) };
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const LIST_RE = /^([ \t]*)(?:[-*+]|\d+[.)])(?:[ \t]+(.*))?$/;
const H1_RE = /^#[ \t]+(.+?)[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FLOATING_HEADING_RE = /^##[ \t]+Floating[ \t]*$/i;
const META_COMMENT_RE = /\s*<!--\s*mm:([^>]+?)\s*-->\s*$/;

function indentWidth(ws: string): number {
	let w = 0;
	for (const ch of ws) w += ch === '\t' ? 4 : 1;
	return w;
}

interface ParsedMeta {
	text: string;
	stableId?: string;
	pos?: { x: number; y: number };
	size?: CardSize;
}

/** Splits a trailing `<!-- mm:... -->` comment off a heading or list item. */
function extractMeta(raw: string): ParsedMeta {
	const m = META_COMMENT_RE.exec(raw);
	if (!m) return { text: raw.trim() };
	const idMatch = /\bid=([A-Za-z0-9_-]+)/.exec(m[1]);
	const posMatch = /\bpos=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(m[1]);
	const sizeMatch = /\bsize=(s|m|l)\b/i.exec(m[1]);
	return {
		text: raw.slice(0, m.index).trim(),
		stableId: idMatch?.[1],
		pos: posMatch ? { x: Number(posMatch[1]), y: Number(posMatch[2]) } : undefined,
		size: sizeMatch ? (sizeMatch[1].toLowerCase() as CardSize) : undefined,
	};
}

function formatMeta(stableId?: string, pos?: { x: number; y: number }, size?: CardSize): string {
	const parts: string[] = [];
	if (stableId) parts.push(`id=${stableId}`);
	if (pos) parts.push(`pos=${Math.round(pos.x)},${Math.round(pos.y)}`);
	if (size && size !== 'm') parts.push(`size=${size}`);
	return parts.length ? ` <!-- mm:${parts.join(' ')} -->` : '';
}

class ListBuilder {
	private stack: { indent: number; node: MindNode }[] = [];
	constructor(private root: MindNode) {}

	add(indent: number, raw: string): MindNode {
		const { text, size } = extractMeta(raw);
		while (this.stack.length && this.stack[this.stack.length - 1].indent >= indent) this.stack.pop();
		const parent = this.stack.length ? this.stack[this.stack.length - 1].node : this.root;
		const node = createNode(text, undefined, size);
		parent.children.push(node);
		this.stack.push({ indent, node });
		return node;
	}
}

export function parseDoc(data: string, fallbackTitle: string): MindDoc {
	let body = data;
	let frontmatter = '';
	const fm = FRONTMATTER_RE.exec(data);
	if (fm) {
		frontmatter = fm[0].trimEnd();
		body = data.slice(fm[0].length);
	}

	const roots: MindNode[] = [];
	const floating: FloatingNode[] = [];
	const extra: string[] = [];
	let list: ListBuilder | null = null;
	let inFloating = false;
	let lastNode: MindNode | null = null;
	let lastFloating: FloatingNode | null = null;

	let fence: { ch: string; len: number } | null = null;
	const seenFloatingIds = new Set<string>();

	for (const line of body.split(/\r?\n/)) {
		// Inside a fenced code block `#` lines are code, not headings.
		const fm = FENCE_RE.exec(line);
		if (fm) {
			// A backtick fence's info string cannot contain backticks; otherwise it is inline code.
			if (!fence) {
				if (fm[1][0] !== '`' || !fm[2].includes('`')) fence = { ch: fm[1][0], len: fm[1].length };
			}
			else if (fm[1][0] === fence.ch && fm[1].length >= fence.len && !fm[2].trim()) fence = null;
		}
		const h1 = fence ? null : H1_RE.exec(line);
		if (h1) {
			const { text, pos, size } = extractMeta(h1[1]);
			const root = createNode(text, pos, size);
			roots.push(root);
			list = new ListBuilder(root);
			inFloating = false;
			lastNode = null;
			lastFloating = null;
			continue;
		}
		if (!fence && FLOATING_HEADING_RE.test(line)) {
			inFloating = true;
			lastNode = null;
			lastFloating = null;
			continue;
		}

		const m = LIST_RE.exec(line);
		if (m) {
			if (inFloating) {
				const { text, stableId, pos, size } = extractMeta((m[2] ?? '').trim());
				// A copied line repeats its mm:id; give the copy its own so the cards stay distinct.
				const id = stableId && !seenFloatingIds.has(stableId) ? stableId : undefined;
				lastFloating = createFloatingNode(text, pos?.x ?? 0, pos?.y ?? floating.length * 140, id, size);
				seenFloatingIds.add(lastFloating.stableId);
				floating.push(lastFloating);
				continue;
			}
			if (!list) {
				const root = createNode(fallbackTitle);
				roots.push(root);
				list = new ListBuilder(root);
			}
			lastNode = list.add(indentWidth(m[1]), (m[2] ?? '').trim());
			continue;
		}

		// Indented continuation of a list item.
		if (/^[ \t]+\S/.test(line)) {
			if (inFloating && lastFloating) {
				const { text, stableId, pos, size } = extractMeta(line.trim());
				if (size) lastFloating.size = size === 'm' ? undefined : size;
				lastFloating.text = `${lastFloating.text} ${text}`.trim();
				if (stableId) lastFloating.stableId = stableId;
				if (pos) {
					lastFloating.x = Math.round(pos.x);
					lastFloating.y = Math.round(pos.y);
				}
				continue;
			}
			if (!inFloating && lastNode) {
				const { text, size } = extractMeta(line.trim());
				if (size && size !== 'm') lastNode.size = size;
				lastNode.text = `${lastNode.text} ${text}`.trim();
				continue;
			}
		}
		if (line.trim() === '') {
			if (extra.length) extra.push('');
			continue;
		}
		extra.push(line);
		inFloating = false;
		lastNode = null;
		lastFloating = null;
	}

	if (roots.length === 0) roots.push(createNode(fallbackTitle));

	return { frontmatter, roots, floating, extra: extra.join('\n').trim() };
}

export function toMarkdownList(nodes: MindNode[], depth = 0): string {
	const lines: string[] = [];
	const walk = (n: MindNode, d: number) => {
		lines.push(`${'\t'.repeat(d)}- ${n.text}${formatMeta(undefined, undefined, n.size)}`.trimEnd());
		n.children.forEach((c) => walk(c, d + 1));
	};
	nodes.forEach((n) => walk(n, depth));
	return lines.join('\n');
}

export function serializeDoc(doc: MindDoc): string {
	const parts: string[] = [];
	if (doc.frontmatter) parts.push(doc.frontmatter, '');
	const roots = doc.roots.length ? doc.roots : [createNode('Untitled')];
	roots.forEach((root, i) => {
		if (i > 0) parts.push('');
		parts.push(`# ${root.text.trim() || 'Untitled'}${formatMeta(undefined, root.pos, root.size)}`);
		const list = toMarkdownList(root.children);
		if (list) parts.push('', list);
	});
	if (doc.floating.length) {
		parts.push('', '## Floating', '');
		for (const f of doc.floating) parts.push(`- ${f.text}${formatMeta(f.stableId, { x: f.x, y: f.y }, f.size)}`.trimEnd());
	}
	if (doc.extra) parts.push('', doc.extra);
	return parts.join('\n') + '\n';
}

/** Parse pasted text (a Markdown list or plain lines) into new nodes. */
export function parseFragment(text: string): MindNode[] {
	const root = createNode();
	const list = new ListBuilder(root);
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const m = LIST_RE.exec(line);
		if (m) list.add(indentWidth(m[1]), (m[2] ?? '').trim());
		else list.add(indentWidth(/^[ \t]*/.exec(line)![0]), line.trim().replace(/^#+\s+/, ''));
	}
	return root.children;
}

export function cloneTree(node: MindNode): MindNode {
	return {
		id: node.id,
		text: node.text,
		collapsed: node.collapsed,
		...(node.pos ? { pos: { ...node.pos } } : {}),
		...(node.size ? { size: node.size } : {}),
		children: node.children.map(cloneTree),
	};
}

export function cloneFloating(list: FloatingNode[]): FloatingNode[] {
	return list.map((f) => ({ ...f }));
}

/** Keep ids (and fold state) stable across re-parses so the view can animate the diff. */
export function reuseIds(prev: MindNode, next: MindNode): void {
	next.id = prev.id;
	next.collapsed = prev.collapsed;
	const n = Math.min(prev.children.length, next.children.length);
	for (let i = 0; i < n; i++) reuseIds(prev.children[i], next.children[i]);
}

/** Keeps ids stable across re-parses of the whole document. Floating cards match by `mm:id`. */
export function reuseDocIds(prev: MindDoc, next: MindDoc): void {
	const n = Math.min(prev.roots.length, next.roots.length);
	for (let i = 0; i < n; i++) reuseIds(prev.roots[i], next.roots[i]);
	const byStable = new Map(prev.floating.map((f) => [f.stableId, f]));
	for (const f of next.floating) {
		const old = byStable.get(f.stableId);
		if (!old) continue;
		f.id = old.id;
		byStable.delete(f.stableId);
	}
}

export function countDescendants(node: MindNode): number {
	let n = 0;
	for (const c of node.children) n += 1 + countDescendants(c);
	return n;
}
