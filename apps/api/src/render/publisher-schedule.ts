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
