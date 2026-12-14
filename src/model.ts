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
 * The first H1 is the central topic, the nested bullet list is the tree.
 * Anything else in the note is preserved and written back after the list.
 *
 * Optional cross-links between topics are stored at the end of the note as a
 * single HTML comment (invisible when rendered), and only the topics a link
 * points at carry an id comment:
 *
 *   - Branch <!-- mm:id=n1 -->
 *   - Other <!-- mm:id=n2 -->
 *
 *   <!-- mm:links
 *   n1 -> n2 : "label" @bend=120,-40
 *   -->
 */

export const FRONTMATTER_KEY = 'mindmap-plugin';

export interface MindNode {
	id: string;
	text: string;
	children: MindNode[];
	collapsed: boolean;
	/** Id written as `<!-- mm:id=... -->`, only while a cross-link points at this topic. */
	stableId?: string;
}

export interface MindLink {
	/** Runtime id, not persisted. */
	id: string;
	/** `stableId` of the topic the arrow starts at. */
	from: string;
	/** `stableId` of the topic the arrow points to. */
	to: string;
	label?: string;
	/** Offset of the curve's control point from the midpoint between both topics, in map units. */
	bend?: { dx: number; dy: number };
}

export interface MindDoc {
	frontmatter: string;
	root: MindNode;
	links: MindLink[];
	extra: string;
}

let seq = 0;
export function uid(): string {
	seq = (seq + 1) % 1e9;
	return `n${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function createNode(text = '', stableId?: string): MindNode {
	return { id: uid(), text, children: [], collapsed: false, ...(stableId ? { stableId } : {}) };
}

/** A short id for a topic that is about to be linked. */
export function newStableId(): string {
	seq = (seq + 1) % 1e9;
	return `n${Date.now().toString(36).slice(-4)}${seq.toString(36)}${Math.random().toString(36).slice(2, 4)}`;
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const LIST_RE = /^([ \t]*)(?:[-*+]|\d+[.)])(?:[ \t]+(.*))?$/;
const H1_RE = /^#[ \t]+(.+?)[ \t]*$/;
const ID_COMMENT_RE = /\s*<!--\s*mm:id=([A-Za-z0-9_-]+)\s*-->\s*$/;
const LINKS_BLOCK_RE = /^<!--[ \t]*mm:links[ \t]*\r?\n([\s\S]*?)^-->[ \t]*$/gm;
const LINK_LINE_RE =
	/^([A-Za-z0-9_-]+)\s*->\s*([A-Za-z0-9_-]+)(?:\s*:\s*"((?:[^"\\]|\\.)*)")?(?:\s+@bend=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?))?\s*$/;

function indentWidth(ws: string): number {
	let w = 0;
	for (const ch of ws) w += ch === '\t' ? 4 : 1;
	return w;
}

/** Split a trailing `<!-- mm:id=... -->` off a topic's text. */
function extractId(raw: string): { text: string; stableId?: string } {
	const m = ID_COMMENT_RE.exec(raw);
	return m ? { text: raw.slice(0, m.index).trim(), stableId: m[1] } : { text: raw.trim() };
}

/** `-->` would end the surrounding HTML comment early, so it is written as `--\>`. */
const escapeLabel = (label: string) => label.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/-->/g, '--\\>');
const unescapeLabel = (raw: string) => raw.replace(/\\(["\\>])/g, '$1');

function parseLinks(body: string, links: MindLink[]): string {
	return body.replace(LINKS_BLOCK_RE, (_, content: string) => {
		for (const line of content.split(/\r?\n/)) {
			const m = LINK_LINE_RE.exec(line.trim());
			if (!m) continue;
			links.push({
				id: uid(),
				from: m[1],
				to: m[2],
				...(m[3] !== undefined ? { label: unescapeLabel(m[3]) } : {}),
				...(m[4] !== undefined ? { bend: { dx: Number(m[4]), dy: Number(m[5]) } } : {}),
			});
		}
		return '';
	});
}

class ListBuilder {
	private stack: { indent: number; node: MindNode }[] = [];
	constructor(private root: MindNode) {}

	add(indent: number, text: string): MindNode {
		while (this.stack.length && this.stack[this.stack.length - 1].indent >= indent) this.stack.pop();
		const parent = this.stack.length ? this.stack[this.stack.length - 1].node : this.root;
		const { text: clean, stableId } = extractId(text);
		const node = createNode(clean, stableId);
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

	const links: MindLink[] = [];
	body = parseLinks(body, links);

	const root = createNode(fallbackTitle);
	const list = new ListBuilder(root);
	const extra: string[] = [];
	let titleFound = false;
	let last: MindNode | null = null;

	for (const line of body.split(/\r?\n/)) {
		const m = LIST_RE.exec(line);
		if (m) {
			last = list.add(indentWidth(m[1]), (m[2] ?? '').trim());
			continue;
		}
		if (!titleFound && root.children.length === 0 && extra.length === 0) {
			const h = H1_RE.exec(line);
			if (h) {
				const { text, stableId } = extractId(h[1]);
				root.text = text;
				if (stableId) root.stableId = stableId;
				titleFound = true;
				continue;
			}
		}
		// Indented continuation of a list item.
		if (last && /^[ \t]+\S/.test(line)) {
			const { text, stableId } = extractId(line.trim());
			last.text = `${last.text} ${text}`.trim();
			if (stableId) last.stableId = stableId;
			continue;
		}
		if (line.trim() === '') {
			if (extra.length) extra.push('');
			continue;
		}
		extra.push(line);
		last = null;
	}

	return { frontmatter, root, links, extra: extra.join('\n').trim() };
}

/** `linked` lists the ids to write out; without it (copy to clipboard) no id comments are written. */
function idComment(n: MindNode, linked?: Set<string>): string {
	return n.stableId && linked?.has(n.stableId) ? ` <!-- mm:id=${n.stableId} -->` : '';
}

export function toMarkdownList(nodes: MindNode[], depth = 0, linked?: Set<string>): string {
	const lines: string[] = [];
	const walk = (n: MindNode, d: number) => {
		lines.push(`${'\t'.repeat(d)}- ${n.text}${idComment(n, linked)}`.trimEnd());
		n.children.forEach((c) => walk(c, d + 1));
	};
	nodes.forEach((n) => walk(n, depth));
	return lines.join('\n');
}

export function serializeDoc(doc: MindDoc): string {
	const parts: string[] = [];
	if (doc.frontmatter) parts.push(doc.frontmatter, '');
	// Ids are only written for topics a link points at, so notes without links stay free of comments.
	const linked = new Set(doc.links.flatMap((l) => [l.from, l.to]));
	parts.push(`# ${doc.root.text.trim() || 'Untitled'}${idComment(doc.root, linked)}`);
	const list = toMarkdownList(doc.root.children, 0, linked);
	if (list) parts.push('', list);
	if (doc.extra) parts.push('', doc.extra);
	if (doc.links.length) {
		const lines = doc.links.map((l) => {
			const b = l.bend && { dx: Math.round(l.bend.dx), dy: Math.round(l.bend.dy) };
			return (
				`${l.from} -> ${l.to}` +
				(l.label ? ` : "${escapeLabel(l.label)}"` : '') +
				(b && (b.dx || b.dy) ? ` @bend=${b.dx},${b.dy}` : '')
			);
		});
		parts.push('', `<!-- mm:links\n${lines.join('\n')}\n-->`);
	}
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
	// Pasted topics are copies: they must not reuse the ids of the topics they were copied from.
	const strip = (n: MindNode) => {
		delete n.stableId;
		n.children.forEach(strip);
	};
	root.children.forEach(strip);
	return root.children;
}

export function cloneTree(node: MindNode): MindNode {
	return {
		id: node.id,
		text: node.text,
		collapsed: node.collapsed,
		...(node.stableId ? { stableId: node.stableId } : {}),
		children: node.children.map(cloneTree),
	};
}

export function cloneLinks(list: MindLink[]): MindLink[] {
	return list.map((l) => ({ ...l, ...(l.bend ? { bend: { ...l.bend } } : {}) }));
}

/** Keep ids (and fold state) stable across re-parses so the view can animate the diff. */
export function reuseIds(prev: MindNode, next: MindNode): void {
	next.id = prev.id;
	next.collapsed = prev.collapsed;
	const n = Math.min(prev.children.length, next.children.length);
	for (let i = 0; i < n; i++) reuseIds(prev.children[i], next.children[i]);
}

export function countDescendants(node: MindNode): number {
	let n = 0;
	for (const c of node.children) n += 1 + countDescendants(c);
	return n;
}

/** Keep link ids stable across re-parses so a selected link stays selected. */
export function reuseLinkIds(prev: MindLink[], next: MindLink[]): void {
	// Several links may share both ends; each previous id can be handed on only once.
	const byEnds = new Map<string, string[]>();
	for (const l of prev) byEnds.set(`${l.from}->${l.to}`, [...(byEnds.get(`${l.from}->${l.to}`) ?? []), l.id]);
	for (const l of next) l.id = byEnds.get(`${l.from}->${l.to}`)?.shift() ?? l.id;
}
