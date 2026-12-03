import type { PrismaService } from '../prisma/prisma.service';

/**
 * ZTTeam: Chọn bài thông minh. Khi một page có bài được Facebook đề xuất (view vượt hẳn mức thường của page),
 * ưu tiên bài cùng chủ đề. So khớp bằng TF-IDF cosine nên không tốn phí AI.
 */
export interface ZTTeamSmartPost {
  page_id: string | null;
  wp_post_title: string;
  ai_caption: string | null;
  current_views: number;
}

export type ZTTeamVector = Map<string, number>;

export interface ZTTeamSmartProfile {
  idf: Map<string, number>;
  defaultIdf: number;
  winners: Map<string, ZTTeamVector[]>;
}

export const ZTTEAM_WINNER_MIN_VIEWS = 500;
export const ZTTEAM_WINNER_MEDIAN_RATIO = 3;
export const ZTTEAM_SIMILAR_MIN_SCORE = 0.14;
export const ZTTEAM_WINNER_DAYS = 7;
const CACHE_MS = 10 * 60 * 1000;

const STOP_WORDS = new Set((
  'the and for that with was were his her hers him she they them their this from have has had not but are you your our who what when '
  + 'where why how which will would could should can did does been being than then there here into out over after before about just '
  + 'all one two more most other some such only own same very now get got its it\'s said says say told new old day days year years '
  + 'time back still never ever every while through during against between under again once because until also even many much made make '
  + 'story full read news comments comment viral usnews breakingnews reelsfb trending truestory truecrime justice crimestories '
  + 'inspiring heartwarming worldnews politics uspolitics breaking'
).split(/\s+/));

export function ztteam_tokenize(text: string): string[] {
  return (text || '').toLowerCase()
    .replace(/https?:\/\/\S+|#\w+/g, ' ').replace(/[’']s\b/g, '')
    .split(/[^\p{L}]+/u)
    .filter(word => word.length > 2 && !STOP_WORDS.has(word))
    .map(word => (word.length > 4 ? word.replace(/(?:ies)$/, 'y').replace(/(?<!s)s$/, '') : word));
}

/** Tiêu đề quan trọng hơn mô tả nên được tính 2 lần. */
function postTokens(title: string, body: string | null): string[] {
  const titleTokens = ztteam_tokenize(title);
  return [...titleTokens, ...titleTokens, ...ztteam_tokenize((body || '').slice(0, 1200))];
}

export function ztteam_vectorize(
  title: string, body: string | null, profile: Pick<ZTTeamSmartProfile, 'idf' | 'defaultIdf'>,
): ZTTeamVector {
  const counts = new Map<string, number>();
  for (const token of postTokens(title, body)) counts.set(token, (counts.get(token) || 0) + 1);
  let norm = 0;
  for (const [token, count] of counts) {
    const weight = (1 + Math.log(count)) * (profile.idf.get(token) ?? profile.defaultIdf);
    counts.set(token, weight);
    norm += weight * weight;
  }
  norm = Math.sqrt(norm) || 1;
  for (const [token, weight] of counts) counts.set(token, weight / norm);
  return counts;
}

export function ztteam_cosine(a: ZTTeamVector, b: ZTTeamVector): number {
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  let sum = 0;
  for (const [token, weight] of small) sum += weight * (large.get(token) || 0);
  return sum;
}

export function ztteam_buildSmartProfile(posts: readonly ZTTeamSmartPost[]): ZTTeamSmartProfile {
  const documentCounts = new Map<string, number>();
  const byPage = new Map<string, ZTTeamSmartPost[]>();
  for (const post of posts) {
    for (const token of new Set(postTokens(post.wp_post_title, post.ai_caption))) {
      documentCounts.set(token, (documentCounts.get(token) || 0) + 1);
    }
    if (post.page_id) byPage.set(post.page_id, [...(byPage.get(post.page_id) || []), post]);
  }
  const idf = new Map<string, number>();
  for (const [token, count] of documentCounts) idf.set(token, Math.log((posts.length + 1) / (count + 1)) + 0.1);
  const defaultIdf = Math.log(posts.length + 1) + 0.1;

  const winners = new Map<string, ZTTeamVector[]>();
  for (const [pageId, pagePosts] of byPage) {
    const views = pagePosts.map(post => post.current_views).sort((a, b) => a - b);
    const median = views[Math.floor((views.length - 1) / 2)];
    const threshold = Math.max(ZTTEAM_WINNER_MIN_VIEWS, median * ZTTEAM_WINNER_MEDIAN_RATIO);
    const top = pagePosts.filter(post => post.current_views >= threshold)
      .sort((a, b) => b.current_views - a.current_views).slice(0, 3);
    if (top.length > 0) {
      winners.set(pageId, top.map(post => ztteam_vectorize(post.wp_post_title, post.ai_caption, { idf, defaultIdf })));
    }
  }
  return { idf, defaultIdf, winners };
}

/** Độ giống cao nhất với các bài đang được đề xuất của page; 0 nếu page không có bài nào hoặc chưa đủ giống. */
export function ztteam_scoreForPage(
  profile: ZTTeamSmartProfile, pageId: string, title: string, body: string | null,
): number {
  const winners = profile.winners.get(pageId);
  if (!winners) return 0;
  const vector = ztteam_vectorize(title, body, profile);
  const score = Math.max(...winners.map(winner => ztteam_cosine(winner, vector)));
  return score >= ZTTEAM_SIMILAR_MIN_SCORE ? score : 0;
}

/** Đưa các bài giống bài đang được đề xuất lên đầu, giữ nguyên thứ tự cũ cho phần còn lại. */
export function ztteam_rankBySimilarity<T extends { data: any }>(
  items: readonly T[], profile: ZTTeamSmartProfile | null, pageId: string,
): { items: T[]; topScore: number } {
  if (!profile?.winners.has(pageId)) return { items: [...items], topScore: 0 };
  const scored = items.map(item => ({
    item, score: ztteam_scoreForPage(profile, pageId, item.data.wp_post_title, item.data.ai_caption),
  })).sort((a, b) => b.score - a.score);
  return { items: scored.map(entry => entry.item), topScore: scored[0]?.score || 0 };
}

/** Đăng sớm ngoài khung cố định: cách bài trước ít nhất 3h và trong 7h-23h giờ New York. */
export function ztteam_canBoostNow(now: Date, minutesSinceLastPost: number): boolean {
  const hour = Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23',
  }).format(now));
  return minutesSinceLastPost >= 180 && hour >= 7 && hour < 23;
}

let cached: { at: number; profile: ZTTeamSmartProfile } | null = null;

export async function ztteam_loadSmartProfile(prisma: PrismaService): Promise<ZTTeamSmartProfile> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.profile;
  const posts = await prisma.ztteam_images.findMany({
    where: {
      is_posted: true,
      posted_at: { gte: new Date(Date.now() - ZTTEAM_WINNER_DAYS * 24 * 60 * 60 * 1000) },
    },
    select: { page_id: true, wp_post_title: true, ai_caption: true, current_views: true },
  });
  cached = { at: Date.now(), profile: ztteam_buildSmartProfile(posts) };
  return cached.profile;
}
