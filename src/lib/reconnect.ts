import { trackEvent, type UmamiData } from './analytics';
import { hasTurnServers, KEEP_SEAT } from './p2p';

/**
 * Getting a phone into its room and back into it. One run makes one attempt at
 * a time: the seat goes to the newest connection of a device, so two attempts
 * side by side would keep closing each other. A run has one outcome, and
 * reports it to the analytics once.
 */

/** Pauses between attempts; the last one repeats until the run is over. */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 10_000];
/** How long a phone that dropped keeps trying by itself. */
export const RECONNECT_BUDGET_MS = 10 * 60_000;
/** How long a reloaded phone tries before it shows the filled-in form again. */
export const REJOIN_BUDGET_MS = 60_000;
/** From here on the player gets a hint about what helps. */
export const SLOW_AFTER_MS = 30_000;
/**
 * A refusal (no seat for this phone) is believed once it was the only answer
 * for this long: the host needs 12 s to see that the phone's old link is dead.
 */
export const REFUSED_FINAL_MS = 20_000;

/** What a run needs from a session it can't hand over. */
interface Droppable {
  /** Drop the link, keep the seat. */
  close(): void;
  /** Drop the link and give up the seat. */
  leave(): void;
}

export interface ConnectPlan<S extends Droppable> {
  /** One attempt. Aborting the signal must end it (see joinRoom). */
  connect(signal: AbortSignal): Promise<S>;
  /** No attempt starts later than this; 0 = a single attempt. */
  budgetMs: number;
  /** Try at once (joining, a reload) instead of after the first pause (a drop). */
  isImmediate: boolean;
  onJoined(session: S): void;
  /** Out of budget, or refused for good; `error` is the last attempt's. */
  onGiveUp(error: unknown): void;
  /** An attempt failed and another one follows. */
  onRetry?(): void;
  /** Still trying after SLOW_AFTER_MS. */
  onSlow?(): void;
}

export interface Connecting {
  /** End the run, whatever it is doing. `isLeaving`: the player gives up the seat too. */
  cancel(isLeaving: boolean): void;
}

/** The host answered, and has no seat for this phone. */
export function isRefusal(error: unknown): boolean {
  return error instanceof Error && (error.message === 'started' || error.message === 'full');
}

export function startConnecting<S extends Droppable>(plan: ConnectPlan<S>): Connecting {
  /** The attempt in flight; replaced or cleared before its outcome may count. */
  let attempt: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let isOver = false;
  let failures = 0;
  let budgetFrom = Date.now();
  let refusedSince: number | null = null;
  const slowTimer = setTimeout(() => plan.onSlow?.(), SLOW_AFTER_MS);

  const clearTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const finish = (): void => {
    isOver = true;
    clearTimer();
    clearTimeout(slowTimer);
    if (typeof window === 'undefined') return;
    window.removeEventListener('online', tryNow);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };

  const run = async (): Promise<void> => {
    timer = null;
    const current = new AbortController();
    attempt = current;
    /** Cancelled, or another attempt took over, while this one was waiting. */
    const isStale = (): boolean => isOver || attempt !== current;
    let session: S;
    try {
      session = await plan.connect(current.signal);
    } catch (error) {
      if (isStale()) return;
      attempt = null;
      onFailure(error);
      return;
    }
    if (isStale()) {
      if (current.signal.reason === KEEP_SEAT) session.close();
      else session.leave();
      return;
    }
    attempt = null;
    finish();
    plan.onJoined(session);
  };

  const onFailure = (error: unknown): void => {
    const now = Date.now();
    refusedSince = isRefusal(error) ? (refusedSince ?? now) : null;
    const isRefusedForGood = refusedSince !== null && now - refusedSince >= REFUSED_FINAL_MS;
    const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)] ?? 0;
    if (isRefusedForGood || now + delay - budgetFrom > plan.budgetMs) {
      finish();
      plan.onGiveUp(error);
      return;
    }
    failures += 1;
    timer = setTimeout(() => void run(), delay);
    plan.onRetry?.();
  };

  /**
   * The network is back or the player looks at the page again. An attempt that
   * was in flight through the outage is as good as dead, so a fresh one takes
   * over, and the budget starts over: a phone asleep in a pocket wasn't trying.
   */
  function tryNow(): void {
    if (isOver) return;
    clearTimer();
    failures = 0;
    budgetFrom = Date.now();
    attempt?.abort(KEEP_SEAT);
    void run();
  }
  function onVisibilityChange(): void {
    if (document.visibilityState === 'visible') tryNow();
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', tryNow);
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  if (plan.isImmediate) {
    void run();
  } else {
    failures = 1;
    timer = setTimeout(() => void run(), RETRY_DELAYS_MS[0]);
  }

  return {
    cancel: (isLeaving) => {
      if (isOver) return;
      finish();
      if (isLeaving) attempt?.abort();
      else attempt?.abort(KEEP_SEAT);
    },
  };
}

/** A plan whose timing is settled by what the phone is doing. */
export type RunPlan<S extends Droppable> = Omit<ConnectPlan<S>, 'budgetMs' | 'isImmediate'>;

/** What the player was doing when the link went. */
export type LinkPhase = 'lobby' | 'entry' | 'waiting' | 'vote' | 'results' | 'scores';

/** The bare reasons joinRoom rejects with; anything else never leaves the phone. */
function joinFailReason(error: unknown): string {
  const reason = error instanceof Error ? error.message : '';
  return reason === 'not-found' || isRefusal(error) ? reason : 'network';
}

/** The player pressed Join (one attempt), or this page was reloaded in a room (`isRejoin`). */
export function startJoining<S extends Droppable>(
  plan: RunPlan<S>,
  { isRejoin }: { isRejoin: boolean },
): Connecting {
  const startedAt = Date.now();
  const report = (): UmamiData => ({
    ms: Math.round(Date.now() - startedAt),
    turn: hasTurnServers(),
    // Back in after a reload is not one more player.
    ...(isRejoin ? { rejoin: true } : {}),
  });
  return startConnecting({
    ...plan,
    budgetMs: isRejoin ? REJOIN_BUDGET_MS : 0,
    isImmediate: true,
    onJoined: (session) => {
      trackEvent('room_join', report());
      plan.onJoined(session);
    },
    onGiveUp: (error) => {
      trackEvent('room_join_fail', { reason: joinFailReason(error), ...report() });
      plan.onGiveUp(error);
    },
  });
}

/** The link dropped just now: get back in. */
export function startReconnecting<S extends Droppable>(
  plan: RunPlan<S>,
  phase: LinkPhase,
): Connecting {
  const droppedAt = Date.now();
  let tries = 0;
  let isReported = false;
  const report = (name: 'link_back' | 'link_gave_up', reason?: string): void => {
    if (isReported) return;
    isReported = true;
    // The game was over: a host closing the page after it is no lost player.
    if (name === 'link_gave_up' && phase === 'scores') return;
    const ms = Math.round(Date.now() - droppedAt);
    trackEvent(name, { ms, tries, phase, ...(reason === undefined ? {} : { reason }) });
  };
  const run = startConnecting({
    ...plan,
    connect: (signal) => {
      tries += 1;
      return plan.connect(signal);
    },
    budgetMs: RECONNECT_BUDGET_MS,
    isImmediate: false,
    onJoined: (session) => {
      report('link_back');
      plan.onJoined(session);
    },
    onGiveUp: (error) => {
      report('link_gave_up', isRefusal(error) ? joinFailReason(error) : 'timeout');
      plan.onGiveUp(error);
    },
  });
  return {
    cancel: (isLeaving) => {
      report('link_gave_up', 'left');
      run.cancel(isLeaving);
    },
  };
}
