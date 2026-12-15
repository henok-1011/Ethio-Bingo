const META_TAG_RE = /<meta\b[^>]*>/gi;
const IMAGE_META_NAMES = new Set([
  'og:image',
  'og:image:url',
  'og:image:secure_url',
  'twitter:image',
  'twitter:image:src',
]);

function metaAttr(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return match ? (match[1] ?? match[2] ?? '') : '';
}

function absoluteImageUrl(content, pageUrl) {
  const value = content.replace(/&amp;/g, '&').trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return `https:${value}`;
  try {
    return new URL(value, pageUrl).href;
  } catch {
    return null;
  }
}

/**
 * Turn an image page link (for example an ImgBB share link) into the direct
 * image URL Telegram can load. Direct image links and links that cannot be
 * checked are returned unchanged.
 */
export async function resolveImageUrl(rawUrl, fetchImpl = globalThis.fetch) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return url;

  try {
    const res = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; TelegramBot)',
        accept: 'text/html,image/*;q=0.9,*/*;q=0.8',
      },
    });
    const type = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (type.startsWith('image/')) return res.url || url;

    if (!type || type.includes('html')) {
      const html = (await res.text()).slice(0, 200000);
      for (const tag of html.match(META_TAG_RE) || []) {
        const key = (metaAttr(tag, 'property') || metaAttr(tag, 'name')).toLowerCase();
        if (!IMAGE_META_NAMES.has(key)) continue;
        const direct = absoluteImageUrl(metaAttr(tag, 'content'), res.url || url);
        if (direct) return direct;
      }
    }
  } catch {
    // Unreachable link or timeout: keep the original link.
  }
  return url;
}
