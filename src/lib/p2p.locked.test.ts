import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ABSENT_AFTER_MS,
  ALL_GONE_AFTER_MS,
  createRoom,
  type GuestInfo,
  type HostRoom,
  reopenRoom,
  STALE_AFTER_MS,
} from './p2p';
import {
  FakeConn,
  FakePeer,
  flush,
  sentTypes,
  stubNoTurnEndpoint,
  stubStorage,
} from './p2p.test-helpers';

vi.mock('peerjs', async () => {
  const { FakePeer: Peer } = await import('./p2p.test-helpers');
  return { default: Peer };
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-04T18:00:00Z'));
  FakePeer.reset();
  stubNoTurnEndpoint();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openRoom(): Promise<{ room: HostRoom; peer: FakePeer }> {
  const pending = createRoom();
  await flush();
  const peer = FakePeer.last();
  peer.emit('open');
  return { room: await pending, peer };
}

function connectAndHello(
  peer: FakePeer,
  name: string,
  extra: Record<string, unknown> = {},
): { conn: FakeConn; playerId: string } {
  const conn = new FakeConn();
  peer.emit('connection', conn);
  conn.emit('data', { type: 'hello', name, ...extra });
  const welcome = conn.sent.find((m) => (m as { type: string }).type === 'welcome') as
    { playerId: string } | undefined;
  return { conn, playerId: welcome?.playerId ?? '' };
}

const roundMsg = {
  type: 'round' as const,
  roundIndex: 0,
  roundCount: 3,
  letter: 'B',
  seconds: 60,
  totalSeconds: 60,
  categories: [{ id: 'animal', label: 'Animal', emoji: '🐾' }],
};

describe('host room after lock', () => {
  it('turns a stranger away with "busy" and closes the connection after the flush delay', async () => {
    const { room, peer } = await openRoom();
    connectAndHello(peer, 'Ida');
    room.lock();

    const stranger = connectAndHello(peer, 'Mallory');
    expect(stranger.conn.sent).toEqual([{ type: 'busy' }]);
    expect(room.guests().map((g) => g.name)).toEqual(['Ida']);
    vi.advanceTimersByTime(499);
    expect(stranger.conn.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(stranger.conn.closed).toBe(true);
  });

  it('keeps the seat of a guest who drops mid-game and stays quiet about it', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    const ido = connectAndHello(peer, 'Ido');
    room.lock();
    const before = ido.conn.sent.length;

    ida.conn.emit('close');

    expect(room.guests().map((g) => g.name)).toEqual(['Ida', 'Ido']);
    expect(ido.conn.sent).toHaveLength(before);
    room.broadcast({ type: 'received' });
    expect(sentTypes(ida.conn)).not.toContain('received');
    expect(sentTypes(ido.conn)).toContain('received');
  });

  it('lets a dropped player back in by name, with the same id and the round replayed', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    room.lock();
    room.broadcast(roundMsg);
    ida.conn.emit('close');
    vi.advanceTimersByTime(10_000);

    const back = connectAndHello(peer, 'ida', { deviceId: 'dev-new' });

    expect(back.playerId).toBe(ida.playerId);
    expect(back.conn.sent).toEqual([
      { type: 'welcome', playerId: ida.playerId },
      { type: 'roster', names: ['Ida'] },
      { ...roundMsg, seconds: 50 },
    ]);
    expect(room.guests()[0]?.deviceId).toBe('dev-new');
    room.broadcast({ type: 'received' });
    expect(sentTypes(back.conn)).toContain('received');
  });

  it('replays an untimed round unchanged and the timer floor is zero', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    room.lock();
    room.broadcast({ ...roundMsg, seconds: null });
    ida.conn.emit('close');
    const back = connectAndHello(peer, 'Ida');
    expect(back.conn.sent[2]).toEqual({ ...roundMsg, seconds: null });

    back.conn.emit('close');
    room.broadcast(roundMsg);
    vi.advanceTimersByTime(90_000);
    const again = connectAndHello(peer, 'Ida');
    expect(again.conn.sent[2]).toEqual({ ...roundMsg, seconds: 0 });
  });

  it.each([60, null])(
    "after 'stop' a phone coming back gets no time left, then the stop itself (timer: %s)",
    async (seconds) => {
      const { room, peer } = await openRoom();
      const ida = connectAndHello(peer, 'Ida');
      room.lock();
      const round = { ...roundMsg, seconds, gameId: 'g-1' };
      room.broadcast(round);
      room.broadcast({ type: 'stop', roundIndex: 0 });
      ida.conn.emit('close');
      const back = connectAndHello(peer, 'Ida');
      expect(back.conn.sent.slice(2)).toEqual([
        { ...round, seconds: 0 },
        { type: 'stop', roundIndex: 0 },
      ]);

      // The next round starts clean.
      back.conn.emit('close');
      const next = { ...round, roundIndex: 1 };
      room.broadcast(next);
      expect(connectAndHello(peer, 'Ida').conn.sent.slice(2)).toEqual([next]);
    },
  );

  it("replays 'closed' to a phone that comes back while the words are being checked", async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    room.lock();
    room.broadcast(roundMsg);
    room.broadcast({ type: 'stop', roundIndex: 0 });
    room.broadcast({ type: 'closed', roundIndex: 0 });
    ida.conn.emit('close');
    const back = connectAndHello(peer, 'Ida');
    expect(back.conn.sent.slice(2)).toEqual([{ type: 'closed', roundIndex: 0 }]);
  });

  it('prefers the final scores over the last round when both were sent', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    room.lock();
    room.broadcast(roundMsg);
    const scores = {
      type: 'scores' as const,
      rows: [{ name: 'Ida', score: 10, colorIndex: 1, delta: 0, isWinner: true }],
      winner: 'Ida',
    };
    room.broadcast(scores);
    ida.conn.emit('close');
    const back = connectAndHello(peer, 'Ida');
    expect(back.conn.sent[2]).toEqual(scores);
    expect(back.conn.sent).toHaveLength(3);
  });

  it('replays a device vote in progress to a player who comes back', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    room.lock();
    room.broadcast(roundMsg);
    const vote = {
      type: 'vote' as const,
      voteId: 'v-1',
      word: 'blorp',
      category: { id: 'animal', label: 'Animal', emoji: '🐾' },
      ownerIds: [],
    };
    room.broadcast(vote);
    ida.conn.emit('close');
    const back = connectAndHello(peer, 'Ida');
    expect(back.conn.sent[2]).toEqual(vote);
    expect(back.conn.sent).toHaveLength(3);
  });

  it('replays the last round results until the next round starts', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    room.lock();
    room.broadcast(roundMsg);
    const results = {
      type: 'results' as const,
      roundIndex: 0,
      roundCount: 3,
      letter: 'B',
      categories: [
        {
          id: 'animal',
          label: 'Animal',
          emoji: '🐾',
          answers: [
            {
              playerId: ida.playerId,
              name: 'Ida',
              word: 'bear',
              status: 'valid' as const,
              points: 10,
            },
          ],
        },
      ],
      standings: [{ name: 'Ida', score: 10, colorIndex: 1, delta: 10, isWinner: false }],
      isUniqueScoring: true,
    };
    room.broadcast(results);
    ida.conn.emit('close');
    const back = connectAndHello(peer, 'Ida');
    expect(back.conn.sent[2]).toEqual(results);

    back.conn.emit('close');
    room.broadcast({ ...roundMsg, roundIndex: 1 });
    const again = connectAndHello(peer, 'Ida');
    expect(again.conn.sent[2]).toEqual({ ...roundMsg, roundIndex: 1 });
  });

  it('lists only the players whose device is connected right now', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    const ido = connectAndHello(peer, 'Ido');
    room.lock();
    expect(room.connectedIds()).toEqual([ida.playerId, ido.playerId]);
    ida.conn.emit('close');
    expect(room.connectedIds()).toEqual([ido.playerId]);
    connectAndHello(peer, 'Ida');
    expect(room.connectedIds()).toEqual([ida.playerId, ido.playerId]);
  });

  it('drops a silent seat from the connected list until its next ping, and never forwards pings', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    const ido = connectAndHello(peer, 'Ido');
    room.lock();
    const forwarded: unknown[] = [];
    room.onGuestMessage((_, msg) => {
      forwarded.push(msg);
    });

    vi.advanceTimersByTime(STALE_AFTER_MS);
    expect(room.connectedIds()).toEqual([ida.playerId, ido.playerId]);
    vi.advanceTimersByTime(1);
    expect(room.connectedIds()).toEqual([]); // a dead tab rarely closes the connection

    ido.conn.emit('data', { type: 'ping' });
    expect(room.connectedIds()).toEqual([ido.playerId]);
    ida.conn.emit('data', { type: 'vote', voteId: 'v-1', choice: 'yes' }); // any message counts
    expect(room.connectedIds()).toEqual([ida.playerId, ido.playerId]);
    expect(forwarded).toEqual([{ type: 'vote', voteId: 'v-1', choice: 'yes' }]);
  });

  it('refuses a name-only hello for a seat whose player is still connected', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    room.lock();
    const impostor = connectAndHello(peer, 'Ida');
    expect(impostor.conn.sent).toEqual([{ type: 'busy' }]);
    room.broadcast({ type: 'received' });
    expect(sentTypes(ida.conn)).toContain('received');
    expect(sentTypes(impostor.conn)).not.toContain('received');
  });

  it('a name alone fills the seat of a link gone silent, so a lost device id gets back in', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida', { deviceId: 'dev-1' });
    room.lock();
    vi.advanceTimersByTime(STALE_AFTER_MS);
    expect(connectAndHello(peer, 'Ida', { deviceId: 'dev-2' }).conn.sent).toEqual([
      { type: 'busy' },
    ]);
    vi.advanceTimersByTime(1);
    const back = connectAndHello(peer, 'Ida', { deviceId: 'dev-2' });
    expect(back.playerId).toBe(ida.playerId);
    expect(ida.conn.closed).toBe(true); // the dead link is let go of
    expect(room.connectedIds()).toEqual([ida.playerId]);
  });

  it('hands a live seat to the same device and closes the stale connection', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida', { deviceId: 'dev-1' });
    room.lock();
    const back = connectAndHello(peer, 'Whatever', { deviceId: 'dev-1' });

    expect(back.playerId).toBe(ida.playerId);
    expect(ida.conn.closed).toBe(true);
    expect(room.guests()).toEqual([{ playerId: ida.playerId, name: 'Ida', deviceId: 'dev-1' }]);
    ida.conn.emit('close');
    room.broadcast({ type: 'received' });
    expect(sentTypes(back.conn)).toContain('received');
    expect(room.guests()).toHaveLength(1);
  });

  it('in the lobby a returning device keeps its seat but takes the new name and avatar', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida', { deviceId: 'dev-1', avatar: '🦋' });
    connectAndHello(peer, 'Ido');
    const back = connectAndHello(peer, 'Ido', { deviceId: 'dev-1', avatar: '🐙' });

    expect(back.playerId).toBe(ida.playerId);
    expect(room.guests()).toEqual([
      { playerId: ida.playerId, name: 'Ido 2', avatar: '🐙', deviceId: 'dev-1' },
      expect.objectContaining({ name: 'Ido' }),
    ]);
    expect(back.conn.sent).toEqual([
      { type: 'welcome', playerId: ida.playerId },
      { type: 'roster', names: ['Ido 2', 'Ido'] },
    ]);
  });

  it('close() tells every guest the game ended, then destroys the peer after the flush delay', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida');
    room.lock();
    room.close();
    expect(ida.conn.sent.at(-1)).toEqual({ type: 'ended' });
    expect(room.guests()).toEqual([]);
    expect(peer.destroyed).toBe(false);
    vi.advanceTimersByTime(500);
    expect(peer.destroyed).toBe(true);
  });
});

/** Let time pass while these phones keep up their heartbeat. */
function passWithPings(ms: number, ...conns: FakeConn[]): void {
  for (let left = ms; left > 0; left -= 1000) {
    vi.advanceTimersByTime(Math.min(left, 1000));
    for (const conn of conns) conn.emit('data', { type: 'ping' });
  }
}

describe('presentIds: who the game waits for', () => {
  async function threePlayers(): Promise<{
    room: HostRoom;
    peer: FakePeer;
    ida: { conn: FakeConn; playerId: string };
    ido: { conn: FakeConn; playerId: string };
    bo: { conn: FakeConn; playerId: string };
  }> {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida', { deviceId: 'dev-ida' });
    const ido = connectAndHello(peer, 'Ido', { deviceId: 'dev-ido' });
    const bo = connectAndHello(peer, 'Bo', { deviceId: 'dev-bo' });
    room.lock();
    return { room, peer, ida, ido, bo };
  }

  it('gives a phone that dropped 20 s to come back while others are connected', async () => {
    const { room, ida, ido, bo } = await threePlayers();
    ida.conn.emit('close');
    expect(room.connectedIds()).toEqual([ido.playerId, bo.playerId]);
    passWithPings(ABSENT_AFTER_MS - 1000, ido.conn, bo.conn);
    expect(room.presentIds()).toEqual([ida.playerId, ido.playerId, bo.playerId]);
    passWithPings(1000, ido.conn, bo.conn);
    expect(room.presentIds()).toEqual([ido.playerId, bo.playerId]);
  });

  it('counts a silent phone as gone from the moment its silence got too long', async () => {
    const { room, ida, ido, bo } = await threePlayers();
    const all = [ida.playerId, ido.playerId, bo.playerId];
    passWithPings(STALE_AFTER_MS + 1000, ido.conn, bo.conn);
    expect(room.connectedIds()).not.toContain(ida.playerId);
    passWithPings(ABSENT_AFTER_MS - 2000, ido.conn, bo.conn);
    expect(room.presentIds()).toEqual(all);
    passWithPings(1000, ido.conn, bo.conn);
    expect(room.presentIds()).toEqual([ido.playerId, bo.playerId]);
    // The dead link finally closing is no news: it must not buy another 20 s.
    ida.conn.emit('close');
    expect(room.presentIds()).toEqual([ido.playerId, bo.playerId]);
  });

  it('nobody runs out of time while no phone is connected; the first one back restarts it', async () => {
    const { room, peer, ida, ido, bo } = await threePlayers();
    const all = [ida.playerId, ido.playerId, bo.playerId];
    for (const p of [ida, ido, bo]) p.conn.emit('close');
    vi.advanceTimersByTime(ALL_GONE_AFTER_MS - 1000);
    expect(room.connectedIds()).toEqual([]);
    expect(room.presentIds()).toEqual(all);

    const back = connectAndHello(peer, 'Ida', { deviceId: 'dev-ida' });
    passWithPings(ABSENT_AFTER_MS - 1000, back.conn);
    expect(room.presentIds()).toEqual(all);
    passWithPings(1000, back.conn);
    expect(room.presentIds()).toEqual([ida.playerId]);
  });

  it('gives up on everyone after 2 min on the broker without a single phone', async () => {
    const { room, peer, ida, ido, bo } = await threePlayers();
    for (const p of [ida, ido, bo]) p.conn.emit('close');
    vi.advanceTimersByTime(ALL_GONE_AFTER_MS - 1);
    expect(room.presentIds()).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(room.presentIds()).toEqual([]);
    // One coming back after all starts the wait for the others over.
    connectAndHello(peer, 'Ida', { deviceId: 'dev-ida' });
    expect(room.presentIds()).toHaveLength(3);
  });

  it('waits on while the room is off the broker, and 2 full minutes once it is back', async () => {
    const { room, peer, ida, ido, bo } = await threePlayers();
    for (const p of [ida, ido, bo]) p.conn.emit('close');
    peer.dropBroker();
    vi.advanceTimersByTime(10 * 60_000);
    expect(room.status()).toBe('offline');
    expect(room.presentIds()).toHaveLength(3);
    peer.emit('open');
    vi.advanceTimersByTime(ALL_GONE_AFTER_MS - 1);
    expect(room.presentIds()).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(room.presentIds()).toEqual([]);
  });

  it('time the host slept through does not count, even before it hears that its links are dead', async () => {
    const { room } = await threePlayers();
    vi.setSystemTime(Date.now() + 60 * 60_000); // asleep: no timers, no 'disconnected' yet
    expect(room.status()).toBe('online');
    expect(room.presentIds()).toHaveLength(3);
    vi.advanceTimersByTime(ALL_GONE_AFTER_MS);
    expect(room.presentIds()).toEqual([]);
  });

  it('a host that slept waits again once the first phone is heard, with every link still open', async () => {
    const { room, ida, ido, bo } = await threePlayers();
    vi.setSystemTime(Date.now() + 5 * 60_000); // asleep: no pings, no timers
    ido.conn.emit('data', { type: 'ping' });
    expect(room.connectedIds()).toEqual([ido.playerId]);
    expect(room.presentIds()).toEqual([ida.playerId, ido.playerId, bo.playerId]);
  });

  it('starts everyone over when the room is back on the broker', async () => {
    const { room, peer, ida, ido, bo } = await threePlayers();
    ida.conn.emit('close');
    peer.dropBroker();
    passWithPings(ABSENT_AFTER_MS, ido.conn, bo.conn);
    expect(room.presentIds()).toEqual([ido.playerId, bo.playerId]);
    peer.emit('open'); // only now can Ida find the room again
    expect(room.presentIds()).toEqual([ida.playerId, ido.playerId, bo.playerId]);
  });

  it("doesn't wait for a player who tapped Leave, but lets them back in", async () => {
    const { room, peer, ida, ido, bo } = await threePlayers();
    const forwarded = vi.fn();
    room.onGuestMessage(forwarded);
    ida.conn.emit('data', { type: 'bye' });
    expect(forwarded).not.toHaveBeenCalled();
    expect(ida.conn.closed).toBe(true);
    expect(room.guests()).toHaveLength(3);
    expect(room.presentIds()).toEqual([ido.playerId, bo.playerId]);
    ido.conn.emit('close');
    bo.conn.emit('close');
    expect(room.presentIds()).toEqual([ido.playerId, bo.playerId]);

    const back = connectAndHello(peer, 'Ida', { deviceId: 'dev-ida' });
    expect(back.playerId).toBe(ida.playerId);
    back.conn.emit('close');
    expect(room.presentIds()).toContain(ida.playerId); // a drop this time
  });
});

describe('reopenRoom', () => {
  const players: GuestInfo[] = [
    { playerId: 'guest-1-1', name: 'Ida', avatar: '🦋', deviceId: 'dev-1' },
    { playerId: 'guest-2-1', name: 'Ido' },
  ];

  async function reopen(
    code = 'ABCD',
    options?: { isLobby?: boolean },
  ): Promise<{ room: HostRoom; peer: FakePeer }> {
    const room = await reopenRoom(code, players, options);
    const peer = FakePeer.last();
    peer.emit('open');
    await flush();
    return { room, peer };
  }

  it('waits for every player after a host reload, and 20 s for the rest once one is back', async () => {
    const { room, peer } = await reopen();
    vi.advanceTimersByTime(60_000);
    expect(room.presentIds()).toEqual(['guest-1-1', 'guest-2-1']);
    const ida = connectAndHello(peer, 'Ida', { deviceId: 'dev-1' });
    passWithPings(ABSENT_AFTER_MS - 1000, ida.conn);
    expect(room.presentIds()).toEqual(['guest-1-1', 'guest-2-1']);
    passWithPings(1000, ida.conn);
    expect(room.presentIds()).toEqual(['guest-1-1']);
  });

  it('reopens a lobby unlocked: its phones hold away seats and new ones can join', async () => {
    const { room, peer } = await reopen('ABCD', { isLobby: true });
    expect(room.guests()).toEqual(players.map((p) => ({ ...p, isAway: true })));
    const ida = connectAndHello(peer, 'Ida', { deviceId: 'dev-1' });
    const bo = connectAndHello(peer, 'Bo');
    expect(ida.playerId).toBe('guest-1-1');
    expect(room.guests().map((g) => [g.name, g.isAway])).toEqual([
      ['Ida', undefined],
      ['Ido', true],
      ['Bo', undefined],
    ]);
    expect(bo.playerId).not.toBe('');
    room.lock();
    expect(connectAndHello(peer, 'Mallory').conn.sent).toEqual([{ type: 'busy' }]);
  });

  it('never hands a new phone the id of a seat that is already there', async () => {
    // The page's seat counter starts over, and the clock part can repeat.
    vi.setSystemTime(1_700_000_000_000);
    const taken = `guest-1-${String(1_700_000_000_000 % 100000)}`;
    const room = await reopenRoom('ABCD', [{ playerId: taken, name: 'Ida' }], { isLobby: true });
    const peer = FakePeer.last();
    peer.emit('open');
    await flush();
    const bo = connectAndHello(peer, 'Bo');
    expect(bo.playerId).not.toBe(taken);
    expect(room.guests().map((g) => g.name)).toEqual(['Ida', 'Bo']);
  });

  it('reopens under the normalized code with a locked, empty seat per known player', async () => {
    const room = await reopenRoom(' ab cd ', players);
    // Resolves before the broker answers: the game is back on screen at once.
    expect(room.status()).toBe('offline');
    const peer = FakePeer.last();
    peer.emit('open');
    await flush();
    expect(room.status()).toBe('online');
    expect(room.code).toBe('ABCD');
    expect(peer.id).toBe('kidcategories-v1-ABCD');
    expect(room.guests()).toEqual(players);

    const stranger = connectAndHello(peer, 'Mallory');
    expect(stranger.conn.sent).toEqual([{ type: 'busy' }]);
  });

  it('lets known players back into their original seats by name or device', async () => {
    const { room, peer } = await reopen();
    const ido = connectAndHello(peer, 'ido');
    const ida = connectAndHello(peer, 'New name', { deviceId: 'dev-1' });
    expect(ido.playerId).toBe('guest-2-1');
    expect(ida.playerId).toBe('guest-1-1');
    expect(room.guests().map((g) => g.name)).toEqual(['Ida', 'Ido']);
  });

  it('keeps trying while the broker still holds the old page (it can take ~100 s)', async () => {
    const room = await reopenRoom('ABCD', players);
    // More attempts than the old fixed three, each after a longer pause.
    for (const pause of [1000, 2000, 4000, 5000, 5000, 5000]) {
      const before = FakePeer.instances.length;
      FakePeer.last().emit('error', { type: 'unavailable-id' });
      await flush();
      expect(FakePeer.last().destroyed).toBe(true);
      vi.advanceTimersByTime(pause - 1);
      expect(FakePeer.instances).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(FakePeer.instances).toHaveLength(before + 1);
    }
    expect(room.status()).toBe('offline');
    FakePeer.last().emit('open');
    await flush();
    expect(room.status()).toBe('online');
  });

  it('tries a fresh peer when the broker never answers within 12 s', async () => {
    await reopenRoom('ABCD', players);
    const first = FakePeer.last();
    vi.advanceTimersByTime(11_999);
    expect(first.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    await flush();
    expect(first.destroyed).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(FakePeer.instances).toHaveLength(2);
  });

  it("asks for the id with this browser's own token, so the broker hands it straight back", async () => {
    stubStorage();
    const { room, peer } = await openRoom();
    const { token } = peer.options as { token: string };
    expect(token).not.toBe('');
    room.close();

    await reopenRoom(room.code, players);
    expect(FakePeer.last().options).toMatchObject({ token });
    await reopenRoom(room.code === 'ABCD' ? 'BCDE' : 'ABCD', players);
    expect(FakePeer.last().options).not.toMatchObject({ token });
  });

  it('a closed room stops trying, and frees a peer the broker accepts too late', async () => {
    const room = await reopenRoom('ABCD', players);
    FakePeer.last().emit('error', { type: 'unavailable-id' });
    await flush();
    room.close();
    vi.advanceTimersByTime(60_000);
    expect(FakePeer.instances).toHaveLength(1);

    const late = await reopenRoom('ABCD', players);
    late.close();
    const peer = FakePeer.last();
    peer.emit('open');
    await flush();
    expect(peer.destroyed).toBe(true);
  });
});

describe('superseded connections', () => {
  it('a ping from the stale connection of a reclaimed seat does not count as liveness', async () => {
    const { room, peer } = await openRoom();
    const ida = connectAndHello(peer, 'Ida', { deviceId: 'dev-1' });
    room.lock();
    const back = connectAndHello(peer, 'Ida', { deviceId: 'dev-1' });
    expect(back.playerId).toBe(ida.playerId);

    vi.advanceTimersByTime(STALE_AFTER_MS + 1);
    expect(room.connectedIds()).toEqual([]);
    ida.conn.emit('data', { type: 'ping' }); // the zombie tab is still talking
    expect(room.connectedIds()).toEqual([]);
    back.conn.emit('data', { type: 'ping' });
    expect(room.connectedIds()).toEqual([ida.playerId]);
  });
});
