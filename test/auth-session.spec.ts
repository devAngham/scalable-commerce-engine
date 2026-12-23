import 'reflect-metadata';
import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from '../src/auth/auth.service';

describe('sessions', () => {
  const setup = () => {
    const store = new Map([
      ['refresh:user-1:session-1', 'token-1'],
      ['session:session-1', '{}'],
      ['refresh:user-2:session-2', 'other-token'],
      ['session:session-2', '{}'],
    ]);
    let sessions = [
      { id: 'session-1', userId: 'user-1' },
      { id: 'session-2', userId: 'user-2' },
    ];
    let lastToken = 1;

    const jwt = {
      verify: () => ({ sub: 'user-1', email: 'user@example.com' }),
      sign: () => `token-${++lastToken}`,
    };
    const redis = {
      getX: async (key: string) => store.get(key) ?? null,
      setX: async (key: string, value: string) => void store.set(key, value),
      delX: async (key: string) => void store.delete(key),
    };
    const prisma = {
      session: {
        deleteMany: async ({ where }: any) => {
          const left = sessions.filter((s) => s.id !== where.id || s.userId !== where.userId);
          const count = sessions.length - left.length;
          sessions = left;
          return { count };
        },
      },
    };
    const service = new AuthService(jwt as any, { get: () => 'secret' } as any, prisma as any, redis as any, {} as any);

    return { service, store, sessionIds: () => sessions.map((s) => s.id) };
  };

  it('replaces the refresh token on every refresh', async () => {
    const { service, store } = setup();

    const { refreshToken } = await service.refresh('token-1', 'session-1');
    expect(refreshToken).not.toBe('token-1');
    expect(store.get('refresh:user-1:session-1')).toBe(refreshToken);
  });

  it('ends the session when an old refresh token is used again', async () => {
    const { service, sessionIds } = setup();
    const { refreshToken } = await service.refresh('token-1', 'session-1');

    await expect(service.refresh('token-1', 'session-1')).rejects.toThrow(UnauthorizedException);
    await expect(service.refresh(refreshToken, 'session-1')).rejects.toThrow(UnauthorizedException);
    expect(sessionIds()).toEqual(['session-2']);
  });

  it('logs out, and logging out again is not an error', async () => {
    const { service, store, sessionIds } = setup();

    await service.logout('token-1', 'session-1');
    await expect(service.logout('token-1', 'session-1')).resolves.toEqual({ message: 'Logged out successfully' });
    expect(sessionIds()).toEqual(['session-2']);
    expect([...store.keys()]).toEqual(['refresh:user-2:session-2', 'session:session-2']);
  });

  it("does not remove another user's session", async () => {
    const { service, store, sessionIds } = setup();

    await service.logout('token-1', 'session-2');
    expect(sessionIds()).toEqual(['session-1', 'session-2']);
    expect(store.has('session:session-2')).toBe(true);
  });
});
