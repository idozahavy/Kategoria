import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRoom } from './p2p';
import { FakePeer, flush } from './p2p.test-helpers';
import { getTurnstileToken } from './turnstile';

vi.mock('peerjs', async () => {
  const { FakePeer: Peer } = await import('./p2p.test-helpers');
  return { default: Peer };
});

vi.mock('./turnstile', () => ({ getTurnstileToken: vi.fn(() => Promise.resolve(null)) }));
const turnstileMock = vi.mocked(getTurnstileToken);

// A successful TURN lookup is remembered for the whole page load (module
// state), so this file holds only that case; the not-remembered failure cases
// live in p2p.host.test.ts where they cannot poison later tests. The tests
// run in order: each later one moves the clock past the previous credentials.

beforeEach(() => {
  FakePeer.reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  turnstileMock.mockReset();
  turnstileMock.mockImplementation(() => Promise.resolve(null));
});

async function openRoom(): Promise<FakePeer> {
  const pending = createRoom();
  await flush();
  const peer = FakePeer.last();
  peer.emit('open');
  await pending;
  return peer;
}

const HOUR_MS = 60 * 60 * 1000;
/** Host peers also carry the room's broker token. */
const ANY_TOKEN = expect.any(String) as unknown;

describe('TURN credentials for the peer', () => {
  it('asks /turn-credentials once and hands the ice servers to every peer afterwards', async () => {
    const iceServers = [{ urls: 'turn:relay.example', username: 'u', credential: 'c' }];
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(Response.json({ iceServers })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = await openRoom();
    const second = await openRoom();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/turn-credentials');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' });
    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty('body');
    expect(first.options).toEqual({ config: { iceServers }, token: ANY_TOKEN });
    expect(second.options).toEqual({ config: { iceServers }, token: ANY_TOKEN });
  });

  it('asks again once the remembered credentials near their TTL', async () => {
    const iceServers = [{ urls: 'turn:relay.example', username: 'u2', credential: 'c2' }];
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ iceServers })));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers({ toFake: ['Date'] });

    vi.setSystemTime(Date.now() + HOUR_MS);
    await openRoom();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.setSystemTime(Date.now() + 31 * 60_000);
    const later = await openRoom();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(later.options).toEqual({ config: { iceServers }, token: ANY_TOKEN });
  });

  /** A module of its own (nothing remembered), on a fully faked clock, with a room open. */
  async function freshRoom(): Promise<{ peer: FakePeer; close: () => void }> {
    vi.resetModules();
    vi.useFakeTimers();
    const fresh = await import('./p2p');
    const pending = fresh.createRoom();
    await flush();
    const peer = FakePeer.last();
    peer.emit('open');
    const room = await pending;
    return {
      peer,
      close: () => {
        room.close();
      },
    };
  }

  it('gives a room that stays open fresh credentials before the old ones expire', async () => {
    let minted = 0;
    const fetchMock = vi.fn(() => {
      minted += 1;
      return Promise.resolve(
        Response.json({
          iceServers: [{ urls: 'turn:relay.example', credential: `c${String(minted)}` }],
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const { peer, close } = await freshRoom();
    vi.advanceTimersByTime(80 * 60_000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(11 * 60_000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // PeerJS reads peer.options.config for each new connection.
    expect(peer.options).toMatchObject({
      config: { iceServers: [{ urls: 'turn:relay.example', credential: 'c2' }] },
    });
    close();
  });

  it('asks again within seconds when a room opened without credentials, then less often', async () => {
    let isUp = false;
    const iceServers = [{ urls: 'turn:relay.example', username: 'u', credential: 'late' }];
    const fetchMock = vi.fn(() =>
      Promise.resolve(isUp ? Response.json({ iceServers }) : new Response('', { status: 503 })),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { peer, close } = await freshRoom();
    expect(peer.options).not.toHaveProperty('config');
    vi.advanceTimersByTime(8000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(8000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    isUp = true;
    vi.advanceTimersByTime(8000);
    await flush();
    expect(peer.options).toMatchObject({ config: { iceServers } });
    close();
    vi.advanceTimersByTime(3 * HOUR_MS);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('sends the Turnstile token as JSON when the bot check is configured', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 10 * HOUR_MS);
    turnstileMock.mockImplementation(() => Promise.resolve('ts-token'));
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ iceServers: [] })));
    vi.stubGlobal('fetch', fetchMock);

    await openRoom();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body as string)).toEqual({ turnstileToken: 'ts-token' });
  });
});
