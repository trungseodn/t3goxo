import { ZTTeamInflight } from './inflight';

describe('ZTTeamInflight', () => {
  it('runs one task for concurrent calls with the same key', async () => {
    const inflight = new ZTTeamInflight<number>();
    let release: (value: number) => void = () => {};
    const task = jest.fn(() => new Promise<number>(resolve => { release = resolve; }));

    const first = inflight.run('a', task);
    const second = inflight.run('a', task);
    await Promise.resolve();
    expect(inflight.has('a')).toBe(true);
    release(7);

    expect(await Promise.all([first, second])).toEqual([7, 7]);
    expect(task).toHaveBeenCalledTimes(1);
    expect(inflight.has('a')).toBe(false);
  });

  it('keeps different keys independent and allows a later re-run', async () => {
    const inflight = new ZTTeamInflight<string>();
    const task = jest.fn(async () => 'ok');
    await Promise.all([inflight.run('a', task), inflight.run('b', task)]);
    await inflight.run('a', task);
    expect(task).toHaveBeenCalledTimes(3);
  });

  it('releases the key when the task fails', async () => {
    const inflight = new ZTTeamInflight<string>();
    await expect(inflight.run('a', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await inflight.run('a', async () => 'ok')).toBe('ok');
  });
});
