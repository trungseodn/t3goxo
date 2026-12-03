/**
 * ZTTeam: Gộp các lời gọi trùng khóa đang chạy thành một.
 * Lời gọi đến sau dùng chung kết quả của lời gọi đang chạy, không chạy lại tác vụ.
 */
export class ZTTeamInflight<T> {
  private readonly running = new Map<string, Promise<T>>();

  has(key: string): boolean {
    return this.running.has(key);
  }

  run(key: string, task: () => Promise<T>): Promise<T> {
    const current = this.running.get(key);
    if (current) return current;

    const promise = Promise.resolve()
      .then(task)
      .finally(() => this.running.delete(key));
    this.running.set(key, promise);
    return promise;
  }
}
