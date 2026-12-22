import type { CheerioAPI } from 'cheerio';

/**
 * ZTTeam: Fox News chèn vào giữa thân bài các dòng không phải nội dung:
 * - "NEW You can now listen to Fox News articles!"
 * - link bài liên quan và lời kêu gọi viết IN HOA ("CLICK HERE TO DOWNLOAD THE FOX NEWS APP", "SEND US A TIP"...)
 * - tiểu sử phóng viên ở cuối bài ("X is a reporter for Fox News Digital...")
 */
export function ztteam_isFoxNewsUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'foxnews.com' || host.endsWith('.foxnews.com');
  } catch {
    return false;
  }
}

const LISTEN = /^\s*(?:NEW\s*)?You can now listen to Fox News articles!?\s*$/i;
const BIO = /\b(?:is|are) an? .{0,60}\b(?:reporter|writer|editor|correspondent|producer|anchor|host)\b.{0,40}\bFox News\b/i;

/** Dòng không có chữ thường và ngắn: tiêu đề bài liên quan hoặc lời kêu gọi, không phải đoạn văn */
function isShoutLine(text: string): boolean {
  const words = text.split(/\s+/).filter(Boolean);
  return /[A-Z]/.test(text) && !/[a-z]/.test(text) && words.length >= 2 && words.length <= 25;
}

export function ztteam_isFoxBoilerplate(text: string): boolean {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return false;
  return LISTEN.test(t) || isShoutLine(t) || BIO.test(t);
}

/** Bỏ các khối rác khỏi HTML bài Fox News (đã nạp bằng cheerio) */
export function ztteam_stripFoxBoilerplateHtml($: CheerioAPI): void {
  $('p, h2, h3, h4, h5, h6, li').each((_, el) => {
    const node = $(el);
    if (node.find('img, video, picture').length) return;
    if (ztteam_isFoxBoilerplate(node.text())) node.remove();
  });
}

/** Bỏ các dòng rác khỏi nội dung dạng chữ thường (dùng cho AI viết caption) */
export function ztteam_stripFoxBoilerplateText(content: string): string {
  return content
    .replace(/(?:NEW\s*)?You can now listen to Fox News articles!?/gi, '')
    .split(/\n/)
    .filter(line => !ztteam_isFoxBoilerplate(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
