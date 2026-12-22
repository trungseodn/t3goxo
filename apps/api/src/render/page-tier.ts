import type { PrismaService } from '../prisma/prisma.service';

/**
 * ZTTeam: Chia page theo hiệu quả để dồn bài cho page đang được Facebook đề xuất.
 * Dữ liệu 3-8/12/2026: 15/165 page tạo 73% tổng view, 124 page chưa có bài nào quá 1.000 view.
 * - A: có bài >= 1.000 view trong 7 ngày -> 2 bài/ngày (+ đăng sớm khi có bài nóng)
 * - C: >= 5 bài trong 14 ngày mà không bài nào quá 300 view -> 1 bài mỗi 2 ngày
 * - B: còn lại (kể cả page mới, chưa đủ dữ liệu) -> 1 bài/ngày
 */
export type ZTTeamPageTier = 'A' | 'B' | 'C';

export const ZTTEAM_TIER_A_MIN_VIEWS = 1000;
export const ZTTEAM_TIER_A_DAYS = 7;
export const ZTTEAM_TIER_C_MAX_VIEWS = 300;
export const ZTTEAM_TIER_C_MIN_POSTS = 5;
export const ZTTEAM_TIER_C_DAYS = 14;
/** View cần thời gian để lên; bài mới hơn mốc này chưa được dùng để hạ page xuống nhóm C. */
const MATURE_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ZTTeamTierPost {
  page_id: string | null;
  posted_at: Date | null;
  current_views: number;
}

export interface ZTTeamTierQuota {
  /** Số bài tối đa trong cửa sổ */
  maxPosts: number;
  /** Cửa sổ đếm bài (giờ). 20h thay vì 24h để giờ đăng không trễ dần mỗi ngày. */
  windowHours: number;
  /** Số bài chờ mục tiêu trên mỗi ngày, dùng để chia bài mới */
  dailyShare: number;
}

/**
 * ZTTeam: Thử nghiệm A/B từ 12/12/2026. Một nửa page nhóm A (chia cố định theo id) đăng 3 bài/ngày, nửa kia giữ 2.
 * Dữ liệu 11/2026 từng cho thấy 3-4 bài/ngày làm view giảm, nên chỉ thử trên nửa nhóm A để so sánh.
 * Tắt bằng env ZTTEAM_TIER_A3_EXPERIMENT=off.
 */
export const ZTTEAM_TIER_A3_MAX_POSTS = 3;

export function ztteam_isTierA3Page(pageId: string | null | undefined): boolean {
  if (!pageId || process.env.ZTTEAM_TIER_A3_EXPERIMENT === 'off') return false;
  let hash = 0;
  for (const char of pageId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 2 === 0;
}

export function ztteam_tierQuota(tier: ZTTeamPageTier, maxPerDay: number, pageId?: string | null): ZTTeamTierQuota {
  if (tier === 'A' && ztteam_isTierA3Page(pageId)) {
    const maxPosts = Math.max(maxPerDay, ZTTEAM_TIER_A3_MAX_POSTS);
    return { maxPosts, windowHours: 20, dailyShare: maxPosts };
  }
  if (tier === 'A') return { maxPosts: maxPerDay, windowHours: 20, dailyShare: maxPerDay };
  if (tier === 'C') return { maxPosts: 1, windowHours: 44, dailyShare: 0.5 };
  return { maxPosts: 1, windowHours: 20, dailyShare: 1 };
}

export function ztteam_computePageTiers(posts: readonly ZTTeamTierPost[], now: Date): Map<string, ZTTeamPageTier> {
  const stats = new Map<string, { maxA: number; maxC: number; matureC: number }>();
  const nowMs = now.getTime();
  for (const post of posts) {
    if (!post.page_id || !post.posted_at) continue;
    const ageMs = nowMs - post.posted_at.getTime();
    if (ageMs < 0 || ageMs > ZTTEAM_TIER_C_DAYS * DAY_MS) continue;
    const stat = stats.get(post.page_id) || { maxA: 0, maxC: 0, matureC: 0 };
    if (ageMs <= ZTTEAM_TIER_A_DAYS * DAY_MS) stat.maxA = Math.max(stat.maxA, post.current_views);
    stat.maxC = Math.max(stat.maxC, post.current_views);
    if (ageMs >= MATURE_MS) stat.matureC++;
    stats.set(post.page_id, stat);
  }
  const tiers = new Map<string, ZTTeamPageTier>();
  for (const [pageId, stat] of stats) {
    if (stat.maxA >= ZTTEAM_TIER_A_MIN_VIEWS) tiers.set(pageId, 'A');
    else if (stat.matureC >= ZTTEAM_TIER_C_MIN_POSTS && stat.maxC < ZTTEAM_TIER_C_MAX_VIEWS) tiers.set(pageId, 'C');
    else tiers.set(pageId, 'B');
  }
  return tiers;
}

/** Page chỉ đăng 1 bài/ngày dùng khung muộn nhất trong ngày (tối New York), nơi bài lớn xuất hiện nhiều nhất. */
export function ztteam_slotsForTier(tier: ZTTeamPageTier, scheduleTimes: readonly string[], pageId?: string | null): string[] {
  const minutes = (time: string) => {
    const [hour, minute] = time.split(':').map(Number);
    return hour * 60 + minute;
  };
  const valid = scheduleTimes.filter(time => /^\d{1,2}:\d{1,2}$/.test(time.trim()));
  if (tier === 'A' && ztteam_isTierA3Page(pageId) && valid.length === 2) {
    /** Thêm khung sáng New York (~20:00 VN): sớm hơn khung trưa (00:30 VN + độ lệch của page) 4h30 */
    const noon = valid.reduce((earliest, time) => (minutes(time) < minutes(earliest) ? time : earliest));
    const morning = (minutes(noon) - 270 + 1440) % 1440;
    const extra = `${String(Math.floor(morning / 60)).padStart(2, '0')}:${String(morning % 60).padStart(2, '0')}`;
    return [...scheduleTimes, extra];
  }
  if (tier === 'A' || scheduleTimes.length <= 1) return [...scheduleTimes];
  if (valid.length === 0) return [...scheduleTimes];
  return [valid.reduce((latest, time) => (minutes(time) > minutes(latest) ? time : latest))];
}

const CACHE_MS = 10 * 60 * 1000;
let cached: { at: number; tiers: Map<string, ZTTeamPageTier> } | null = null;

export async function ztteam_loadPageTiers(prisma: PrismaService): Promise<Map<string, ZTTeamPageTier>> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.tiers;
  const posts = await prisma.ztteam_images.findMany({
    where: { is_posted: true, posted_at: { gte: new Date(Date.now() - ZTTEAM_TIER_C_DAYS * DAY_MS) } },
    select: { page_id: true, posted_at: true, current_views: true },
  });
  cached = { at: Date.now(), tiers: ztteam_computePageTiers(posts, new Date()) };
  return cached.tiers;
}

export function ztteam_tierOf(tiers: Map<string, ZTTeamPageTier> | null, pageId: string): ZTTeamPageTier {
  return tiers?.get(pageId) || 'B';
}
