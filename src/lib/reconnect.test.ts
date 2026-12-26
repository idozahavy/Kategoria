import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KEEP_SEAT } from './p2p';
import {
  type Connecting,
  type ConnectPlan,
  RECONNECT_BUDGET_MS,
  REJOIN_BUDGET_MS,
  SLOW_AFTER_MS,
  startConnecting,
} from './reconnect';

interface FakeSession {
  close: () => void;
  leave: () => void;
}

/** One connect() call: settle it by hand. */
interface Attempt {
  at: number;
  signal: AbortSignal;
  succeed: (session: FakeSession) => Promise<void>;
  fail: (reason: string) => Promise<void>;
}

let attempts: Attempt[] = [];
let win: EventTarget;
let doc: EventTarget & { visibilityState: string };

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** The attempts neither settled nor aborted. */
const isLive = new Set<Attempt>();

beforeEach(() => {
  vi.useFakeTimers();
  attempts = [];
  isLive.clear();
  win = new EventTarget();
  doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Like joinRoom: an aborted attempt rejects. */
function connect(signal: AbortSignal): Promise<FakeSession> {
  return new Promise((resolve, reject) => {
    const attempt: Attempt = {
      at: Date.now(),
      signal,
      succeed: (session) => {
        isLive.delete(attempt);
        resolve(session);
        return settle();
      },
      fail: (reason) => {
        isLive.delete(attempt);
        reject(new Error(reason));
        return settle();
      },
    };
    attempts.push(attempt);
    isLive.add(attempt);
    signal.addEventListener('abort', () => {
      isLive.delete(attempt);
      reject(new Error('aborted'));
    });
  });
}

function fakeSession(): FakeSession & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    close: () => {
      calls.push('close');
    },
    leave: () => {
      calls.push('leave');
    },
  };
}

function start(plan: Partial<ConnectPlan<FakeSession>> = {}): {
  run: Connecting;
  onJoined: ReturnType<typeof vi.fn>;
  onGiveUp: ReturnType<typeof vi.fn>;
} {
  const onJoined = vi.fn();
  const onGiveUp = vi.fn();
  const run = startConnecting<FakeSession>({
    connect,
    budgetMs: RECONNECT_BUDGET_MS,
    isImmediate: false,
    onJoined,
    onGiveUp,
    ...plan,
  });
  return { run, onJoined, onGiveUp };
}

function last(): Attempt {
  const attempt = attempts[attempts.length - 1];
  if (!attempt) throw new Error('no attempt was made');
  return attempt;
}

/** Fail every attempt with `reason` as it comes, for `ms`. */
async function failFor(ms: number, reason: string): Promise<void> {
  for (let passed = 0; passed < ms; passed += 500) {
    vi.advanceTimersByTime(500);
    if (attempts.length > 0 && isLive.has(last())) await last().fail(reason);
  }
}

describe('reconnecting after a drop', () => {
  it('tries after 1, 2, 4 and 8 s, then every 10 s', async () => {
    const from = Date.now();
    start();
    await failFor(46_000, 'network');
    expect(attempts.map((a) => (a.at - from) / 1000)).toEqual([1, 3, 7, 15, 25, 35, 45]);
  });

  it('hands over the session of the first attempt that works, and stops', async () => {
    const { onJoined, onGiveUp } = start();
    await failFor(1000, 'not-found');
    vi.advanceTimersByTime(2000);
    const session = fakeSession();
    await last().succeed(session);
    expect(onJoined).toHaveBeenCalledExactlyOnceWith(session);
    expect(session.calls).toEqual([]);
    win.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(RECONNECT_BUDGET_MS * 2);
    expect(attempts).toHaveLength(2);
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('keeps going for 10 minutes, then gives up with the last error', async () => {
    const { onGiveUp } = start();
    await failFor(RECONNECT_BUDGET_MS - 11_000, 'network');
    expect(onGiveUp).not.toHaveBeenCalled();
    await failFor(12_000, 'not-found');
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith(new Error('not-found'));
    const made = attempts.length;
    vi.advanceTimersByTime(RECONNECT_BUDGET_MS);
    expect(attempts).toHaveLength(made);
  });

  it('says so once when it takes longer than 30 s', async () => {
    const onSlow = vi.fn();
    start({ onSlow });
    await failFor(SLOW_AFTER_MS - 500, 'network');
    expect(onSlow).not.toHaveBeenCalled();
    await failFor(60_000, 'network');
    expect(onSlow).toHaveBeenCalledTimes(1);
  });
});

describe('waking up', () => {
  it.each(['online', 'visible'])(
    'tries at once on %s, then starts the pauses over',
    async (what) => {
      start();
      await failFor(16_000, 'network'); // the next pause would be 10 s
      const before = attempts.length;
      if (what === 'online') win.dispatchEvent(new Event('online'));
      else doc.dispatchEvent(new Event('visibilitychange'));
      expect(attempts).toHaveLength(before + 1);
      await last().fail('network');
      vi.advanceTimersByTime(1000);
      expect(attempts).toHaveLength(before + 2);
    },
  );

  it('does nothing when the page is hidden', async () => {
    start();
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(attempts).toHaveLength(0);
  });

  it('never leaves two attempts alive, and the replaced one keeps the seat', async () => {
    const { onJoined } = start();
    vi.advanceTimersByTime(1000);
    const first = last();
    win.dispatchEvent(new Event('online'));
    doc.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(attempts).toHaveLength(3);
    expect(isLive.size).toBe(1);
    expect(first.signal.aborted).toBe(true);
    expect(first.signal.reason).toBe(KEEP_SEAT);
    // Its failure must not start a loop of its own.
    vi.advanceTimersByTime(60_000);
    expect(attempts).toHaveLength(3);
    const session = fakeSession();
    await last().succeed(session);
    expect(onJoined).toHaveBeenCalledExactlyOnceWith(session);
  });

  it('gives a phone that slept past the budget a full new one', async () => {
    const { onGiveUp } = start();
    await failFor(2000, 'network');
    vi.setSystemTime(Date.now() + 2 * RECONNECT_BUDGET_MS); // asleep: no timers ran
    doc.dispatchEvent(new Event('visibilitychange'));
    await last().fail('network'); // the Wi-Fi isn't up yet
    expect(onGiveUp).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(isLive.size).toBe(1);
  });
});

describe("'started': no seat for this phone", () => {
  it('is believed only after 20 s of nothing else', async () => {
    const { onGiveUp } = start();
    await failFor(20_500, 'started');
    expect(onGiveUp).not.toHaveBeenCalled(); // the dead link needs 12 s to go stale
    await failFor(10_000, 'started');
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith(new Error('started'));
  });

  it('a full lobby is such an answer too', async () => {
    const { onGiveUp } = start();
    await failFor(30_500, 'full');
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith(new Error('full'));
  });

  it('starts counting again after any other answer', async () => {
    const { onGiveUp } = start();
    await failFor(16_000, 'started');
    await failFor(10_000, 'network');
    await failFor(15_000, 'started');
    expect(onGiveUp).not.toHaveBeenCalled();
  });
});

describe('joining and rejoining', () => {
  it('a join from the form is a single attempt, made at once', async () => {
    const { onGiveUp } = start({ budgetMs: 0, isImmediate: true });
    expect(attempts).toHaveLength(1);
    await last().fail('started');
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith(new Error('started'));
    vi.advanceTimersByTime(60_000);
    expect(attempts).toHaveLength(1);
  });

  it('a reload keeps looking for the room for a minute before it gives up', async () => {
    const onRetry = vi.fn();
    const { onGiveUp } = start({ budgetMs: REJOIN_BUDGET_MS, isImmediate: true, onRetry });
    expect(attempts).toHaveLength(1);
    await last().fail('not-found');
    expect(onRetry).toHaveBeenCalledTimes(1);
    await failFor(45_000, 'not-found');
    expect(onGiveUp).not.toHaveBeenCalled();
    await failFor(15_000, 'not-found');
    expect(onGiveUp).toHaveBeenCalledExactlyOnceWith(new Error('not-found'));
  });
});

describe('cancelling', () => {
  it('a player who leaves mid-attempt aborts it, and nothing follows', async () => {
    const { run, onJoined, onGiveUp } = start();
    vi.advanceTimersByTime(1000);
    run.cancel(true);
    expect(last().signal.aborted).toBe(true);
    expect(last().signal.reason).not.toBe(KEEP_SEAT);
    await settle();
    win.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(RECONNECT_BUDGET_MS * 2);
    expect(attempts).toHaveLength(1);
    expect(onJoined).not.toHaveBeenCalled();
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('between attempts it just stops', () => {
    const { run } = start();
    run.cancel(true);
    vi.advanceTimersByTime(60_000);
    expect(attempts).toHaveLength(0);
  });

  it('a session that made it through anyway is given up, or only closed to keep the seat', async () => {
    /** An attempt whose welcome was already in when the abort came. */
    let welcome: (session: FakeSession) => void = () => undefined;
    const deaf = (): Promise<FakeSession> =>
      new Promise((resolve) => {
        welcome = resolve;
      });
    for (const [isLeaving, call] of [
      [true, 'leave'],
      [false, 'close'],
    ] as const) {
      const { run, onJoined } = start({ connect: deaf, isImmediate: true });
      const session = fakeSession();
      welcome(session);
      run.cancel(isLeaving);
      await settle();
      expect(session.calls).toEqual([call]);
      expect(onJoined).not.toHaveBeenCalled();
    }
  });
});
