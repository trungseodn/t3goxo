/**
 * ZTTeam: Utility tao binh luan chuan bao chi / tin tuc (News Publisher Standard)
 * Khong dung emoji spam, clickbait re tien de tranh thuat toan Facebook danh gia thap.
 */

export const ZTTEAM_NEWS_COMMENT_PREFIXES = [
  'Full story:',
  'Read more:',
  'Full report:',
  'Details:',
  'Read the full story:',
  'Read more here:'
];

export const ZTTEAM_NEWS_CAPTION_CTA = '';

/**
 * ZTTeam: Tao 3-4 hashtag theo chu de. Khong dung tag chung chung (#viral, #reelsfb, #breakingnews...)
 * vi khong giup Meta phan loai noi dung va de bi xem la spam hashtag.
 */
export function ztteam_getNewsHashtags(title: string = '', content: string = ''): string {
  const text = `${title} ${content}`.toLowerCase();
  const tags = new Set<string>(['#news']);

  if (
    text.includes('police') || text.includes('court') || text.includes('investigation') ||
    text.includes('arrest') || text.includes('crime') || text.includes('murder') ||
    text.includes('officer') || text.includes('suspect') || text.includes('sheriff') ||
    text.includes('jail') || text.includes('charged') || text.includes('trial')
  ) {
    tags.add('#truecrime');
    tags.add('#justice');
    tags.add('#crimestories');
  } else if (
    text.includes('baby') || text.includes('child') || text.includes('family') ||
    text.includes('dog') || text.includes('rescue') || text.includes('miracle') ||
    text.includes('hero') || text.includes('heart') || text.includes('save')
  ) {
    tags.add('#inspiring');
    tags.add('#heartwarming');
    tags.add('#truestory');
  } else if (
    text.includes('trump') || text.includes('biden') || text.includes('senate') ||
    text.includes('election') || text.includes('white house') || text.includes('congress') ||
    text.includes('president')
  ) {
    tags.add('#politics');
    tags.add('#uspolitics');
  } else {
    tags.add('#usnews');
  }

  return Array.from(tags).join(' ');
}

/**
 * Tao binh luan chuan tin tuc tu link bai viet WordPress
 */
export function ztteam_getNewsComment(wpPostUrl?: string | null, customComment?: string | null): string {
  if (customComment && customComment.trim() && !customComment.includes('yourwebsite.com') && !customComment.includes('👇👇👇')) {
    return customComment.trim();
  }
  if (!wpPostUrl || !wpPostUrl.trim()) {
    return '';
  }
  const cleanUrl = wpPostUrl.trim();
  const prefix = ZTTEAM_NEWS_COMMENT_PREFIXES[Math.floor(Math.random() * ZTTEAM_NEWS_COMMENT_PREFIXES.length)];
  return `${prefix} ${cleanUrl}`;
}

/**
 * ZTTeam: Rut gon doan mo ta caption con 1-3 cau dau (toi da maxChars ky tu).
 * Caption Reels dai ~1000 ky tu bi cat sau 2 dong tren mobile va khong giup phan phoi.
 */
export function ztteam_trimCaptionTeaser(text: string, maxChars: number = 280): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;

  const sentences = clean.match(/[^.!?]+[.!?]+["')\]]*\s*/g) || [];
  let out = '';
  for (const sentence of sentences) {
    if ((out + sentence).trim().length > maxChars) break;
    out += sentence;
  }
  out = out.trim();
  if (out.length >= 80) return out;

  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > 0 ? lastSpace : maxChars).replace(/[\s,;:—–-]+$/, '')}...`;
}
