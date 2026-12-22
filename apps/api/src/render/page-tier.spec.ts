import { ztteam_computePageTiers, ztteam_isTierA3Page, ztteam_slotsForTier, ztteam_tierQuota } from './page-tier';

const now = new Date('2026-12-09T12:00:00Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
const post = (page_id: string, days: number, current_views: number) => ({ page_id, posted_at: daysAgo(days), current_views });

describe('page tiers', () => {
  it('classifies pages from recent views', () => {
    const tiers = ztteam_computePageTiers([
      post('a', 3, 1500), post('a', 1, 20),
      post('old-hit', 10, 5000), post('old-hit', 2, 200),
      ...[1, 2, 3, 4, 5].map(d => post('c', d, 120)),
      ...[0.1, 0.2, 0.3, 0.4, 0.5].map(d => post('fresh', d, 10)),
      post('b', 2, 400),
    ], now);
    expect(tiers.get('a')).toBe('A');
    expect(tiers.get('old-hit')).toBe('B');
    expect(tiers.get('c')).toBe('C');
    expect(tiers.get('fresh')).toBe('B');
    expect(tiers.get('b')).toBe('B');
  });

  it('gives quotas and evening-only slots below tier A', () => {
    expect(ztteam_tierQuota('A', 2)).toMatchObject({ maxPosts: 2, windowHours: 20 });
    expect(ztteam_tierQuota('B', 2)).toMatchObject({ maxPosts: 1, windowHours: 20 });
    expect(ztteam_tierQuota('C', 2)).toMatchObject({ maxPosts: 1, windowHours: 44 });
    expect(ztteam_slotsForTier('A', ['00:30', '08:00'])).toEqual(['00:30', '08:00']);
    expect(ztteam_slotsForTier('B', ['00:30', '08:00'])).toEqual(['08:00']);
    expect(ztteam_slotsForTier('C', ['08:26', '00:56'])).toEqual(['08:26']);
  });

  it('splits tier A into a stable half that tries 3 posts a day with a New York morning slot', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `page-${i}`);
    const a3 = ids.filter(id => ztteam_isTierA3Page(id));
    expect(a3.length).toBeGreaterThan(70);
    expect(a3.length).toBeLessThan(130);
    const [on] = a3;
    const off = ids.find(id => !ztteam_isTierA3Page(id))!;
    expect(ztteam_tierQuota('A', 2, on)).toMatchObject({ maxPosts: 3, dailyShare: 3 });
    expect(ztteam_tierQuota('A', 2, off)).toMatchObject({ maxPosts: 2, dailyShare: 2 });
    expect(ztteam_tierQuota('B', 2, on)).toMatchObject({ maxPosts: 1 });
    expect(ztteam_slotsForTier('A', ['01:58', '09:28'], on)).toEqual(['01:58', '09:28', '21:28']);
    expect(ztteam_slotsForTier('A', ['00:30', '08:00'], on)).toEqual(['00:30', '08:00', '20:00']);
    expect(ztteam_slotsForTier('A', ['01:58', '09:28'], off)).toEqual(['01:58', '09:28']);
    expect(ztteam_slotsForTier('B', ['01:58', '09:28'], on)).toEqual(['09:28']);
  });

  it('can switch the 3-post experiment off', () => {
    const on = Array.from({ length: 20 }, (_, i) => `p${i}`).find(id => ztteam_isTierA3Page(id))!;
    process.env.ZTTEAM_TIER_A3_EXPERIMENT = 'off';
    try {
      expect(ztteam_tierQuota('A', 2, on).maxPosts).toBe(2);
    } finally {
      delete process.env.ZTTEAM_TIER_A3_EXPERIMENT;
    }
  });
});
