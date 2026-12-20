import { requestUrl } from 'obsidian';

export interface LinkPreviewData {
	url: string;
	domain: string;
	title?: string;
	description?: string;
	image?: string;
	siteName?: string;
	favicon?: string;
	fetchedAt: number;
	failed?: boolean;
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const WIKILINK_EMBED_RE = /!\[\[[^\]]*\]\]/g;
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;
const MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|mp4|webm|pdf)$/i;

const CACHE_STORAGE_KEY = 'mm-og-preview-cache-v1';
const SUCCESS_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const FAILED_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CACHE_ENTRIES = 200;
const MAX_HEAD_SCAN_BYTES = 65536;

const NAMED_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
};

const memoryCache = new Map<string, LinkPreviewData>();
const inFlight = new Map<string, Promise<LinkPreviewData>>();
let cacheHydrated = false;

export function findPreviewUrlInText(text: string): string | null {
	if (!text) return null;
	const stripped = text.replace(WIKILINK_EMBED_RE, ' ').replace(MARKDOWN_IMAGE_RE, ' ');
	URL_IN_TEXT_RE.lastIndex = 0;
	const match = URL_IN_TEXT_RE.exec(stripped);
	if (!match) return null;

	const cleaned = match[0].trim().replace(/[.,!?;:)>]+$/, '');
	let parsed: URL;
	try {
		parsed = new URL(cleaned);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
	if (MEDIA_EXT_RE.test(parsed.pathname)) return null;

	return cleaned;
}

function decodeHtmlEntities(str: string): string {
	return str.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (match, hex, dec, named) => {
		if (hex) {
			const cp = parseInt(hex, 16);
			return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
		}
		if (dec) {
			const cp = parseInt(dec, 10);
			return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
		}
		if (named) {
			const key = named.toLowerCase();
			if (key in NAMED_ENTITIES) return NAMED_ENTITIES[key];
		}
		return match;
	});
}

function cleanText(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, ' ').trim();
	return cleaned || undefined;
}

function resolveHttpUrl(raw: string | undefined, baseUrl: string): string | undefined {
	if (!raw) return undefined;
	const decoded = decodeHtmlEntities(raw).trim();
	if (!decoded) return undefined;
	try {
		const resolved = new URL(decoded, baseUrl);
		if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
		return resolved.toString();
	} catch {
		return undefined;
	}
}

function parseTagAttributes(tag: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
	let m: RegExpExecArray | null;
	while ((m = attrRe.exec(tag)) !== null) {
		const key = m[1].toLowerCase();
		const val = m[2] ?? m[3] ?? m[4] ?? '';
		attrs[key] = val;
	}
	return attrs;
}

function getDomainAndOrigin(url: string): { domain: string; origin: string } {
	try {
		const parsed = new URL(url);
		return {
			domain: parsed.hostname.replace(/^www\./i, ''),
			origin: parsed.origin,
		};
	} catch {
		return { domain: '', origin: '' };
	}
}

export function parseOpenGraphHtml(html: string, pageUrl: string): Omit<LinkPreviewData, 'fetchedAt'> {
	const { domain, origin } = getDomainAndOrigin(pageUrl);
	const headWindow = html.slice(0, MAX_HEAD_SCAN_BYTES * 2);
	const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(headWindow);
	const snippet = headMatch ? headMatch[1] : html.slice(0, MAX_HEAD_SCAN_BYTES);

	const metaMap = new Map<string, string>();
	const metaTagRe = /<meta\b[^>]*>/gi;
	let metaMatch: RegExpExecArray | null;
	while ((metaMatch = metaTagRe.exec(snippet)) !== null) {
		const attrs = parseTagAttributes(metaMatch[0]);
		const key = (attrs.property || attrs.name || '').trim().toLowerCase();
		const content = attrs.content;
		if (key && content && !metaMap.has(key)) {
			metaMap.set(key, content);
		}
	}

	let titleTagText: string | undefined;
	const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(snippet);
	if (titleMatch) {
		titleTagText = titleMatch[1];
	}

	const title = cleanText(metaMap.get('og:title') ?? metaMap.get('twitter:title') ?? titleTagText);
	const description = cleanText(
		metaMap.get('og:description') ?? metaMap.get('twitter:description') ?? metaMap.get('description'),
	);
	const siteName = cleanText(metaMap.get('og:site_name'));

	const imageCandidates = [
		metaMap.get('og:image'),
		metaMap.get('og:image:secure_url'),
		metaMap.get('twitter:image'),
		metaMap.get('twitter:image:src'),
	];
	let image: string | undefined;
	for (const candidate of imageCandidates) {
		const resolved = resolveHttpUrl(candidate, pageUrl);
		if (resolved) {
			image = resolved;
			break;
		}
	}

	let favicon: string | undefined;
	const linkTagRe = /<link\b[^>]*>/gi;
	let linkMatch: RegExpExecArray | null;
	while ((linkMatch = linkTagRe.exec(snippet)) !== null) {
		const attrs = parseTagAttributes(linkMatch[0]);
		const rel = (attrs.rel || '').toLowerCase();
		if (rel.includes('icon') && attrs.href) {
			const resolved = resolveHttpUrl(attrs.href, pageUrl);
			if (resolved) {
				favicon = resolved;
				// Prefer standard icon / shortcut icon over apple-touch-icon etc.
				if (/\b(?:shortcut\s+)?icon\b/.test(rel) && !rel.includes('apple-touch')) {
					break;
				}
			}
		}
	}
	if (!favicon && origin) {
		favicon = `${origin}/favicon.ico`;
	}

	const result: Omit<LinkPreviewData, 'fetchedAt'> = {
		url: pageUrl,
		domain,
	};
	if (title) result.title = title;
	if (description) result.description = description;
	if (image) result.image = image;
	if (siteName) result.siteName = siteName;
	if (favicon) result.favicon = favicon;
	return result;
}

function isExpired(entry: LinkPreviewData, now = Date.now()): boolean {
	const ttl = entry.failed ? FAILED_TTL_MS : SUCCESS_TTL_MS;
	return now - entry.fetchedAt > ttl;
}

function hydrateCache(): void {
	if (cacheHydrated) return;
	cacheHydrated = true;
	try {
		if (typeof localStorage === 'undefined') return;
		const raw = localStorage.getItem(CACHE_STORAGE_KEY);
		if (!raw) return;
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return;
		const now = Date.now();
		for (const item of parsed) {
			if (
				item &&
				typeof item === 'object' &&
				typeof item.url === 'string' &&
				typeof item.domain === 'string' &&
				typeof item.fetchedAt === 'number' &&
				!isExpired(item as LinkPreviewData, now)
			) {
				memoryCache.set(item.url, item as LinkPreviewData);
			}
		}
		while (memoryCache.size > MAX_CACHE_ENTRIES) {
			const oldestKey = memoryCache.keys().next().value;
			if (oldestKey === undefined) break;
			memoryCache.delete(oldestKey);
		}
	} catch {
		// Ignore storage / parse errors in restricted environments.
	}
}

function persistCache(): void {
	try {
		if (typeof localStorage === 'undefined') return;
		localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(Array.from(memoryCache.values())));
	} catch {
		// Ignore quota or unavailable localStorage errors.
	}
}

function setCachedEntry(entry: LinkPreviewData): void {
	hydrateCache();
	memoryCache.delete(entry.url);
	memoryCache.set(entry.url, entry);
	while (memoryCache.size > MAX_CACHE_ENTRIES) {
		const oldestKey = memoryCache.keys().next().value;
		if (oldestKey === undefined) break;
		memoryCache.delete(oldestKey);
	}
	persistCache();
}

export function getCachedLinkPreview(url: string): LinkPreviewData | null {
	hydrateCache();
	const entry = memoryCache.get(url);
	if (!entry) return null;
	if (isExpired(entry)) {
		memoryCache.delete(url);
		persistCache();
		return null;
	}
	// Refresh LRU recency.
	memoryCache.delete(url);
	memoryCache.set(url, entry);
	return entry;
}

export function clearLinkPreviewCache(): void {
	memoryCache.clear();
	inFlight.clear();
	cacheHydrated = true;
	try {
		if (typeof localStorage !== 'undefined') {
			localStorage.removeItem(CACHE_STORAGE_KEY);
		}
	} catch {
		// Ignore storage errors.
	}
}

function getHeaderCaseInsensitive(headers: Record<string, string> | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	const lower = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === lower) return v;
	}
	return undefined;
}

function buildFallbackEntry(url: string): LinkPreviewData {
	const { domain, origin } = getDomainAndOrigin(url);
	const entry: LinkPreviewData = {
		url,
		domain,
		title: domain,
		fetchedAt: Date.now(),
		failed: true,
	};
	if (origin) {
		entry.favicon = `${origin}/favicon.ico`;
	}
	return entry;
}

export async function fetchLinkPreview(url: string): Promise<LinkPreviewData> {
	const cached = getCachedLinkPreview(url);
	if (cached) return cached;

	const existing = inFlight.get(url);
	if (existing) return existing;

	const promise = (async (): Promise<LinkPreviewData> => {
		try {
			const res = await requestUrl({
				url,
				method: 'GET',
				headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' },
				throw: false,
			});
			const contentType = getHeaderCaseInsensitive(res.headers, 'content-type');
			const isHtml = !contentType || /text\/html|application\/xhtml\+xml/i.test(contentType);
			if (res.status >= 200 && res.status < 300 && isHtml && typeof res.text === 'string' && res.text.trim()) {
				const parsed = parseOpenGraphHtml(res.text, url);
				const entry: LinkPreviewData = {
					...parsed,
					fetchedAt: Date.now(),
				};
				setCachedEntry(entry);
				return entry;
			}
		} catch {
			// Fall through to cached fallback.
		}
		const fallback = buildFallbackEntry(url);
		setCachedEntry(fallback);
		return fallback;
	})();

	inFlight.set(url, promise);
	try {
		return await promise;
	} finally {
		inFlight.delete(url);
	}
}
