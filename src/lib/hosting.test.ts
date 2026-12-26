import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createGame } from './game';
import { forgetGuestSeat } from './guestsession';
import { hostRoom, reopenGameRoom } from './hosting';
import { type HostRoom, reopenRoom, setActiveRoom } from './p2p';
import type { GameSettings, GameState } from './types';

vi.mock('./p2p', () => ({ reopenRoom: vi.fn(), setActiveRoom: vi.fn() }));
vi.mock('./guestsession', () => ({ forgetGuestSeat: vi.fn() }));

/** Only what putting a room on air touches. */
function fakeRoom(): { room: HostRoom; close: ReturnType<typeof vi.fn> } {
  const close = vi.fn();
  return { room: { code: 'ABCD', close } as unknown as HostRoom, close };
}

function makeGame(settings: Partial<GameSettings> = {}): GameState {
  return createGame(
    {
      language: 'en',
      mode: 'classic',
      scoring: 'unique',
      validation: 'none',
      categories: [{ id: 'animal', nameKey: 'animal' }],
      roundCount: 1,
      timerSeconds: null,
      ...settings,
    },
    [{ id: 'p1', name: 'Ida', colorIndex: 1, avatar: '🦊', deviceId: 'dev-1' }],
  );
}

const remote = { isRemote: true, roomCode: 'ABCD' };

beforeEach(() => {
  vi.mocked(reopenRoom).mockReset();
  vi.mocked(setActiveRoom).mockReset();
  vi.mocked(forgetGuestSeat).mockReset();
});

describe('hostRoom', () => {
  it('puts the room on air and gives up this tab’s seat in another room', async () => {
    const { room } = fakeRoom();
    await expect(hostRoom(Promise.resolve(room), () => true)).resolves.toBe(room);
    expect(setActiveRoom).toHaveBeenCalledWith(room);
    expect(forgetGuestSeat).toHaveBeenCalledTimes(1);
  });

  it('closes a room that finished opening after the host left, without touching the live one', async () => {
    const { room, close } = fakeRoom();
    let isWanted = true;
    let open: (r: HostRoom) => void = () => undefined;
    const hosted = hostRoom(
      new Promise((resolve) => {
        open = resolve;
      }),
      () => isWanted,
    );
    isWanted = false; // back on Home while the broker was still answering
    open(room);
    await expect(hosted).resolves.toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
    expect(setActiveRoom).not.toHaveBeenCalled();
    expect(forgetGuestSeat).not.toHaveBeenCalled();
  });

  it('passes on a room that could not be opened', async () => {
    await expect(hostRoom(Promise.reject(new Error('network')), () => true)).rejects.toThrow();
    expect(setActiveRoom).not.toHaveBeenCalled();
  });
});

describe('reopenGameRoom', () => {
  it('reopens the room under its code with every player’s seat', async () => {
    const { room } = fakeRoom();
    vi.mocked(reopenRoom).mockResolvedValue(room);
    await expect(reopenGameRoom(makeGame(remote), () => true)).resolves.toBe(true);
    expect(reopenRoom).toHaveBeenCalledWith('ABCD', [
      { playerId: 'p1', name: 'Ida', avatar: '🦊', deviceId: 'dev-1' },
    ]);
    expect(setActiveRoom).toHaveBeenCalledWith(room);
  });

  it('tells the caller to stop when the host moved on meanwhile', async () => {
    const { room, close } = fakeRoom();
    vi.mocked(reopenRoom).mockResolvedValue(room);
    await expect(reopenGameRoom(makeGame(remote), () => false)).resolves.toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(setActiveRoom).not.toHaveBeenCalled();
  });

  it('lets the game go on when the room cannot be reopened', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(reopenRoom).mockRejectedValue(new Error('network'));
    await expect(reopenGameRoom(makeGame(remote), () => true)).resolves.toBe(true);
    await expect(reopenGameRoom(makeGame(remote), () => false)).resolves.toBe(false);
    logged.mockRestore();
  });

  it('opens no room for a game played on one device', async () => {
    await expect(reopenGameRoom(makeGame(), () => true)).resolves.toBe(true);
    await expect(reopenGameRoom(makeGame(), () => false)).resolves.toBe(false);
    expect(reopenRoom).not.toHaveBeenCalled();
  });
});
