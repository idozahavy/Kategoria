import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackEvent } from './analytics';
import { createRoom, type GuestSession, joinRoom } from './p2p';
import {
  type FakeConn,
  FakePeer,
  flush,
  stubNoTurnEndpoint,
  stubStorage,
} from './p2p.test-helpers';
import { type Connecting, RECONNECT_BUDGET_MS, startJoining, startReconnecting } from './reconnect';

/** Which connection events reach the analytics: one per outcome, and nothing personal. */

vi.mock('peerjs', async () => {
  const { FakePeer: Peer } = await import('./p2p.test-helpers');
  return { default: Peer };
});
vi.mock('./analytics', () => ({ trackEvent: vi.fn() }));
const tracked = vi.mocked(trackEvent);

const CODE = 'ABCD';
const NAME = 'Ida';

beforeEach(() => {
  vi.useFakeTimers();
  tracked.mockReset();
  FakePeer.reset();
  stubNoTurnEndpoint();
  stubStorage({ 'categories-device-id': 'dev-1' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const connect = (signal: AbortSignal): Promise<GuestSession> =>
  joinRoom(CODE, NAME, undefined, signal);

const ignore = {
  connect,
  onJoined: (): void => undefined,
  onGiveUp: (): void => undefined,
};

/** Let the newest attempt through to the host's welcome. */
async function welcome(): Promise<FakeConn> {
  await flush();
  const peer = FakePeer.last();
  peer.emit('open');
  const conn = peer.connections[0]?.conn;
  if (!conn) throw new Error('no connection was made');
  conn.emit('open');
  conn.emit('data', { type: 'welcome', playerId: 'guest-1-1' });
  await flush();
  return conn;
}

/** A room nobody can find, for the long runs. */
const unreachable = (): Promise<GuestSession> => Promise.reject(new Error('not-found'));

/** Fail every attempt with 'not-found' as it comes, for `ms`. */
async function failFor(ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += 1000) {
    vi.advanceTimersByTime(1000);
    await flush();
    const peer = FakePeer.last();
    if (!peer.destroyed) peer.emit('error', { type: 'peer-unavailable' });
    await flush();
  }
}

describe('joining', () => {
  it('reports one room_join for a player who got in', async () => {
    startJoining(ignore, { isRejoin: false });
    await flush();
    vi.advanceTimersByTime(700);
    await welcome();
    expect(tracked.mock.calls).toEqual([['room_join', { ms: 700, turn: false }]]);
  });

  it('says whether a relay was available', async () => {
    vi.setSystemTime(Date.now() + 86_400_000); // nothing remembered from another test
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json({ iceServers: [{ urls: 'turn:relay.example' }] })),
    );
    startJoining(ignore, { isRejoin: false });
    await welcome();
    expect(tracked.mock.calls).toEqual([['room_join', { ms: 0, turn: true }]]);
    vi.setSystemTime(Date.now() + 86_400_000);
    stubNoTurnEndpoint();
    startJoining(ignore, { isRejoin: false });
    await welcome();
    expect(tracked).toHaveBeenLastCalledWith('room_join', { ms: 0, turn: false });
  });

  it('reports one room_join_fail with a bare reason', async () => {
    startJoining(ignore, { isRejoin: false });
    await failFor(1000);
    expect(tracked.mock.calls).toEqual([
      ['room_join_fail', { reason: 'not-found', ms: 1000, turn: false }],
    ]);
  });

  it('marks a reload getting back in as a rejoin, whichever way it ends', async () => {
    startJoining(ignore, { isRejoin: true });
    await welcome();
    expect(tracked.mock.calls).toEqual([['room_join', { ms: 0, turn: false, rejoin: true }]]);
    tracked.mockReset();

    startJoining({ ...ignore, connect: unreachable }, { isRejoin: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tracked).not.toHaveBeenCalled(); // several attempts failed, but it goes on
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tracked).toHaveBeenCalledTimes(1);
    expect(tracked).toHaveBeenCalledWith(
      'room_join_fail',
      expect.objectContaining({ reason: 'not-found', rejoin: true }),
    );
  });

  it('a cancelled join reports nothing', async () => {
    const run = startJoining(ignore, { isRejoin: false });
    await flush();
    run.cancel(true);
    await flush();
    vi.advanceTimersByTime(60_000);
    expect(tracked).not.toHaveBeenCalled();
  });
});

describe('an outage on the phone', () => {
  /** Joined, and wired like the Join screen: a lost link starts a reconnect. */
  async function joinedPhone(): Promise<{ conn: FakeConn; peer: FakePeer; run: () => Connecting }> {
    let run: Connecting | null = null;
    startJoining(
      {
        ...ignore,
        onJoined: (session) => {
          session.onClose(() => {
            run = startReconnecting(ignore, 'entry');
          });
        },
      },
      { isRejoin: false },
    );
    const conn = await welcome();
    tracked.mockReset();
    return {
      conn,
      peer: FakePeer.last(),
      run: () => {
        if (!run) throw new Error('no reconnect started');
        return run;
      },
    };
  }

  it('is one link_back, however many signals the drop gave', async () => {
    const { conn, peer } = await joinedPhone();
    conn.emit('error', new Error('ice failed'));
    conn.emit('close');
    peer.emit('error', { type: 'webrtc' });
    peer.dropBroker();
    peer.emit('close');
    await failFor(1000);
    vi.advanceTimersByTime(2000);
    await welcome();
    vi.advanceTimersByTime(RECONNECT_BUDGET_MS);
    await flush();
    expect(tracked.mock.calls).toEqual([['link_back', { ms: 3000, tries: 2, phase: 'entry' }]]);
  });

  it('is one link_gave_up when the time is over, not one per retry', async () => {
    startReconnecting({ ...ignore, connect: unreachable }, 'entry');
    await vi.advanceTimersByTimeAsync(RECONNECT_BUDGET_MS + 60_000);
    expect(tracked).toHaveBeenCalledTimes(1);
    expect(tracked.mock.calls[0]).toEqual([
      'link_gave_up',
      expect.objectContaining({ phase: 'entry', reason: 'timeout' }),
    ]);
  });

  it('is no loss on the final scores: the host closing the page after the game is normal', async () => {
    startReconnecting({ ...ignore, connect: unreachable }, 'scores');
    await vi.advanceTimersByTimeAsync(RECONNECT_BUDGET_MS + 60_000);
    startReconnecting({ ...ignore, connect: unreachable }, 'scores').cancel(true);
    expect(tracked).not.toHaveBeenCalled();
  });

  it("is one link_gave_up 'left' when the player leaves, and none after it is settled", async () => {
    const { conn, run } = await joinedPhone();
    conn.emit('close');
    vi.advanceTimersByTime(400);
    run().cancel(true);
    run().cancel(true);
    expect(tracked.mock.calls).toEqual([
      ['link_gave_up', { ms: 400, tries: 0, phase: 'entry', reason: 'left' }],
    ]);

    const other = startReconnecting(ignore, 'scores');
    vi.advanceTimersByTime(1000);
    await welcome();
    other.cancel(false);
    expect(tracked).toHaveBeenCalledTimes(2);
    expect(tracked).toHaveBeenLastCalledWith('link_back', { ms: 1000, tries: 1, phase: 'scores' });
  });
});

describe('the hosted room', () => {
  it('reports opening, and coming back after each drop but not the first registration', async () => {
    const pending = createRoom();
    await flush();
    const peer = FakePeer.last();
    vi.advanceTimersByTime(250);
    peer.emit('open');
    const room = await pending;
    expect(tracked.mock.calls).toEqual([['room_create', { ms: 250, turn: false }]]);

    peer.dropBroker();
    vi.advanceTimersByTime(1000);
    peer.dropBroker(); // the first attempt to return failed: still the same outage
    vi.advanceTimersByTime(2000);
    peer.emit('open');
    expect(tracked.mock.calls.slice(1)).toEqual([['room_back', { ms: 3000 }]]);

    peer.dropBroker();
    room.close();
    peer.emit('open');
    expect(tracked).toHaveBeenCalledTimes(2);
  });

  it('reports one room_create_fail with the broker reason, after its retries', async () => {
    const pending = createRoom();
    pending.catch(() => undefined);
    for (let i = 0; i < 3; i++) {
      await flush();
      FakePeer.last().emit('error', { type: 'unavailable-id' });
    }
    await expect(pending).rejects.toThrow('network');
    expect(tracked.mock.calls).toEqual([
      ['room_create_fail', { reason: 'unavailable-id', ms: 0, turn: false }],
    ]);
  });
});

it('no event carries the code, the name or an id, and every ms is whole', async () => {
  startJoining(ignore, { isRejoin: false });
  await welcome();
  startReconnecting(ignore, 'lobby').cancel(true);
  const sent = JSON.stringify(tracked.mock.calls);
  expect(tracked).toHaveBeenCalledTimes(2);
  for (const secret of [CODE, NAME, 'dev-1', 'guest-1-1']) expect(sent).not.toContain(secret);
  for (const [, data] of tracked.mock.calls) expect(Number.isInteger(data?.['ms'])).toBe(true);
});
