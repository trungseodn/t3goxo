import { ztteam_computePageTiers, ztteam_slotsForTier, ztteam_tierQuota } from './page-tier';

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
});
