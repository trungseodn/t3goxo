const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const VIETNAM_UTC_OFFSET_MS = 7 * 60 * MINUTE_MS;
const FIXED_SLOT_CATCH_UP_MS = 2 * 60 * MINUTE_MS;
const MIN_PAGE_POST_GAP_MS = 5 * MINUTE_MS;

export function ztteam_getDueFixedPublishSlot(
  scheduleTimes: readonly string[],
  now: Date,
  lastPostedAt: Date | null,
): number | null {
  const nowMs = now.getTime();
  const lastPostedMs = lastPostedAt?.getTime() ?? -Infinity;
  if (nowMs - lastPostedMs < MIN_PAGE_POST_GAP_MS) {
    return null;
  }

  const localDay = Math.floor((nowMs + VIETNAM_UTC_OFFSET_MS) / DAY_MS);
  const vietnamMidnightMs = localDay * DAY_MS - VIETNAM_UTC_OFFSET_MS;
  let latestSlotMs = -Infinity;

  for (const time of scheduleTimes) {
    const match = /^(\d{1,2}):(\d{1,2})$/.exec(time.trim());
    if (!match) continue;

    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour >= 24 || minute >= 60) continue;

    const todaySlotMs = vietnamMidnightMs + (hour * 60 + minute) * MINUTE_MS;
    const latestOccurrenceMs = todaySlotMs > nowMs ? todaySlotMs - DAY_MS : todaySlotMs;
    latestSlotMs = Math.max(latestSlotMs, latestOccurrenceMs);
  }

  // One successful post covers the latest due slot and any older missed slots.
  // The catch-up window exceeds Meta's 60-minute cooldown without replaying old schedules.
  if (latestSlotMs <= lastPostedMs || nowMs - latestSlotMs >= FIXED_SLOT_CATCH_UP_MS) {
    return null;
  }

  return latestSlotMs;
}

/** ZTTeam: Số bài tối đa mỗi page trong 24h (override bằng env ZTTEAM_MAX_POSTS_PER_PAGE_PER_DAY). */
export const ZTTEAM_MAX_POSTS_PER_PAGE_PER_DAY = Math.max(
  1,
  Number(process.env.ZTTEAM_MAX_POSTS_PER_PAGE_PER_DAY) || 2,
);

/**
 * ZTTeam: Khung giờ vàng theo giờ Việt Nam (UTC+7), quy đổi từ giờ cao điểm Mỹ (New York, EST = VN - 12h):
 * - 20:00 VN = 08:00 NY (sáng, đi làm)
 * - 00:30 VN = 12:30 NY (trưa)
 * - 08:00 VN = 20:00 NY (tối, cao điểm nhất)
 */
export function ztteam_getGoldenTimesVN(postsPerDay: number): string[] {
  switch (Number(postsPerDay)) {
    case 1:
      return ['08:00'];
    case 3:
      return ['20:00', '00:30', '08:00'];
    case 2:
    default:
      return ['00:30', '08:00'];
  }
}

/**
 * ZTTeam: Độ lệch phút cho page thứ i khi rải lịch. Mỗi page +2 phút, quay vòng trong cửa sổ 120 phút
 * để mọi page vẫn nằm trong giờ cao điểm; tối đa ~3 page/phút = đúng công suất dispatcher (3 page/chu kỳ).
 */
export function ztteam_getStaggerOffsetMinutes(index: number): number {
  return (index * 2) % 120;
}

export function ztteam_addMinutesToTime(baseTime: string, addMins: number): string {
  const [h, m] = baseTime.split(':').map(Number);
  const total = (((h * 60 + m + addMins) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
