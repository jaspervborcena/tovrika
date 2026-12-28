import { applyCreateTimestamps, applyUpdateTimestamp } from './firestore-timestamps';

describe('applyCreateTimestamps', () => {
  it('preserves an explicit updatedAt when createdAt is historical', () => {
    const createdAt = new Date('2026-12-27T16:00:00.000Z');
    const updatedAt = new Date('2026-12-28T01:30:00.000Z');

    expect(applyCreateTimestamps({ createdAt, updatedAt }, true)).toEqual({
      createdAt,
      updatedAt
    });
    expect(applyCreateTimestamps({ createdAt, updatedAt }, false)).toEqual({
      createdAt,
      updatedAt
    });
  });

  it('assigns a fresh updatedAt for later document changes', () => {
    const createdAt = new Date(Date.now() - 60_000);
    type TimestampedUpdates = {
      status: string;
      updatedAt?: Date | string;
    } & Record<string, unknown>;

    for (const online of [true, false]) {
      const updates = applyUpdateTimestamp<TimestampedUpdates>({ status: 'completed' }, online);
      if (updates.updatedAt === undefined) throw new Error('updatedAt was not applied');
      const updatedAt = updates.updatedAt instanceof Date
        ? updates.updatedAt.getTime()
        : Date.parse(updates.updatedAt);
      expect(updatedAt).toBeGreaterThan(createdAt.getTime());
    }
  });
});
