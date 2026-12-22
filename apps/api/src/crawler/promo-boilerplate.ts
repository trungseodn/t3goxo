import type { CheerioAPI } from 'cheerio';

/**
 * ZTTeam: Khối quảng bá của báo nguồn ở cuối bài, không phải nội dung (17/12/2026, NY Post bản California):
 *   "Download The California Post App, follow us on social, and subscribe to our newsletters"
 *   "California Post News: Facebook, Instagram, TikTok, X, YouTube, WhatsApp, LinkedIn"
 *   "California Post Newsletters: Sign up here!" / "Home delivery: Sign up here!" ...
 * Chỉ xoá dòng mà toàn bộ là lời kêu gọi, không đụng câu văn có nhắc tên mạng xã hội.
 */
const SOCIAL = '(?:Facebook|Instagram|TikTok|X|YouTube|WhatsApp|LinkedIn|Threads|Snapchat|Bluesky)';
const PROMO_HEADING = /\b(?:follow us on social|subscribe to our newsletters?)\b/i;
const PROMO_LINES: RegExp[] = [
  PROMO_HEADING,
  /^(?:[\w .'’&-]{0,60}:\s*)?(?:Sign up|Download|Subscribe) here!?\s*$/i,
  new RegExp(`^(?:[\\w .'’&-]{0,60}:?\\s*)?${SOCIAL}(?:\\s*,\\s*${SOCIAL}){2,}\\s*$`, 'i'),
  /^(?:The\s+)?California Post(?:\s+(?:News|Sports|Opinion|Newsletters|App))?\s*:?\s*(?:Opinion)?\s*$/i,
];

export function ztteam_isPromoLine(line: string): boolean {
  const t = line.replace(/\s+/g, ' ').trim();
  if (!t || t.length > 250) return false;
  /** "Home delivery: Sign up here!Page Six Hollywood: Sign up here!" -> tách từng lời kêu gọi */
  const parts = t.split(/(?<=here!)/i).map(p => p.trim()).filter(Boolean);
  return parts.every(part => PROMO_LINES.some(re => re.test(part)));
}

/** Dòng chữ của 1 khối HTML, tách theo <br> */
function blockLines($: CheerioAPI, el: any): string[] {
  const html = ($(el).html() || '').replace(/<br\s*\/?>/gi, '\n');
  return $(`<div>${html}</div>`).text().split('\n').map(l => l.trim()).filter(Boolean);
}

/** Bỏ khối quảng bá khỏi HTML bài (đã nạp bằng cheerio) */
export function ztteam_stripPromoBoilerplateHtml($: CheerioAPI): void {
  $('h2, h3, h4, h5, h6, p, div.wp-block-group').each((_, el) => {
    const node = $(el);
    if (!node.parent().length) return;
    if (node.find('img, video, picture, iframe').length) return;
    const lines = blockLines($, el);
    if (!lines.length || !lines.every(ztteam_isPromoLine)) return;
    /** Đường kẻ ngăn cách ngay trước khối quảng bá */
    const prev = node.prev();
    if (prev.is('hr')) prev.remove();
    node.remove();
  });
}

/** Bỏ dòng quảng bá khỏi nội dung dạng chữ (dùng cho AI viết caption) */
export function ztteam_stripPromoBoilerplateText(content: string): string {
  return content
    .split(/\n/)
    .filter(line => !ztteam_isPromoLine(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
