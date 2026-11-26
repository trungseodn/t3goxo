import { ztteam_getDueFixedPublishSlot } from './publisher-schedule';

describe('fixed publish schedule', () => {
  const vn = (time: string) => new Date(`${time}:00+07:00`);

  it('keeps the slot eligible after the Meta cooldown', () => {
    const slot = vn('2026-11-25T20:00');
    expect(ztteam_getDueFixedPublishSlot(['20:00'], vn('2026-11-25T21:10'), null))
      .toBe(slot.getTime());
    expect(ztteam_getDueFixedPublishSlot(['20:00'], vn('2026-11-25T22:00'), null))
      .toBeNull();
  });

  it('catches up across midnight, including on the first day of the year', () => {
    expect(ztteam_getDueFixedPublishSlot(['23:50', '01:00'], vn('2027-01-01T00:20'), null))
      .toBe(vn('2026-12-31T23:50').getTime());
  });

  it('selects only the most recent due slot and stops retrying after success', () => {
    const times = ['21:00', '20:00', '20:30'];
    const now = vn('2026-11-25T21:20');
    expect(ztteam_getDueFixedPublishSlot(times, now, null))
      .toBe(vn('2026-11-25T21:00').getTime());
    expect(ztteam_getDueFixedPublishSlot(times, now, vn('2026-11-25T21:05')))
      .toBeNull();
  });

  it('enforces the five-minute gap without marking a new slot as posted early', () => {
    const lastPost = vn('2026-11-25T20:58');
    expect(ztteam_getDueFixedPublishSlot(['21:00'], vn('2026-11-25T21:02'), lastPost))
      .toBeNull();
    expect(ztteam_getDueFixedPublishSlot(['21:00'], vn('2026-11-25T21:03'), lastPost))
      .toBe(vn('2026-11-25T21:00').getTime());
  });

  it('does not dispatch a future slot or accept an invalid time', () => {
    expect(ztteam_getDueFixedPublishSlot(['20:30', '19:65', '24:00'], vn('2026-11-25T20:10'), null))
      .toBeNull();
  });
});
