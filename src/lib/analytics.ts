/**
 * Umami Cloud analytics — anonymous, cookie-free counts of visitors, screens
 * and games played (see README → Analytics). Without a website id (CI builds,
 * deploys that skipped the setup) and in `vite dev` nothing loads and every
 * call is a no-op, so local play never pollutes the numbers. Never throws: an
 * ad blocker or offline start simply drops the counts.
 */

import type { GameState, Screen } from './types';

type UmamiValue = string | number | boolean;
export type UmamiData = Record<string, UmamiValue>;

/** What the tracker sends with a page view; `url` is overridden per screen. */
interface UmamiPageProps {
  url: string;
  [key: string]: unknown;
}

interface UmamiApi {
  track(name: string, data?: UmamiData): unknown;
  track(mutate: (props: UmamiPageProps) => UmamiPageProps): unknown;
}

declare global {
  interface Window {
    umami?: UmamiApi;
  }
}

/** Every custom event the app reports, so the dashboard vocabulary stays small. */
export type AnalyticsEvent =
  | 'game_start'
  | 'round_end'
  | 'game_finish'
  | 'game_resume'
  /** A room opened, or didn't: { ms, turn } and { reason, ms, turn }. */
  | 'room_create'
  | 'room_create_fail'
  /** The host's room is findable again after the broker dropped it: { ms }. */
  | 'room_back'
  /**
   * A player joined, or was told they couldn't: { ms, turn } and { reason, ms, turn }.
   * Plus `rejoin: true` for a reloaded phone, which is not one more player.
   */
  | 'room_join'
  | 'room_join_fail'
  /**
   * A phone that lost its room is back, or isn't: { ms, tries, phase } and
   * { …, reason }. Giving up on the final scores is no loss and not reported.
   */
  | 'link_back'
  | 'link_gave_up';

const SCRIPT_URL = 'https://cloud.umami.is/script.js';
/** Calls made before the script arrives, or while offline, wait here; any beyond this are dropped. */
const MAX_PENDING = 20;
/** A tracker that hasn't loaded by then never will (blocked, captive portal); stop queueing. */
const LOAD_TIMEOUT_MS = 15_000;

type Status = 'off' | 'loading' | 'ready' | 'failed';
type Call = (api: UmamiApi) => void;

let status: Status = 'off';
let pending: Call[] = [];

/**
 * Injects the tracker once. Returns whether analytics are active for this
 * build; page views are reported manually via `trackScreen` (the app has no
 * router, so the tracker's own auto-tracking would only ever see `/`).
 */
export function initAnalytics(): boolean {
  if (status !== 'off') return status !== 'failed';
  const websiteId = import.meta.env.VITE_UMAMI_WEBSITE_ID;
  if (websiteId === undefined || websiteId === '' || import.meta.env.DEV) return false;
  if (typeof document === 'undefined') return false;
  const script = document.createElement('script');
  script.src = SCRIPT_URL;
  script.defer = true;
  script.dataset.websiteId = websiteId;
  script.dataset.autoTrack = 'false';
  const fail = (): void => {
    status = 'failed';
    pending = [];
  };
  const timer = setTimeout(fail, LOAD_TIMEOUT_MS);
  script.onload = () => {
    clearTimeout(timer);
    if (status !== 'loading') return; // gave up already — stay consistent with initAnalytics()
    status = 'ready';
    flush();
  };
  script.onerror = () => {
    clearTimeout(timer);
    fail();
  };
  document.head.append(script);
  if (typeof window !== 'undefined') window.addEventListener('online', flush);
  status = 'loading';
  return true;
}

/**
 * The tracker sends each call once and forgets it, so one made without a
 * network is lost, and those tell of the very connection trouble worth knowing.
 */
function isOffline(): boolean {
  return typeof navigator !== 'undefined' && !((navigator.onLine as boolean | undefined) ?? true);
}

/** Send what waited, in order, once the tracker is there and the network too. */
function flush(): void {
  if (status !== 'ready' || isOffline()) return;
  const queued = pending;
  pending = [];
  const api = typeof window === 'undefined' ? undefined : window.umami;
  if (api === undefined) return;
  for (const call of queued) {
    try {
      call(api);
    } catch (error) {
      console.error('analytics call failed', error);
    }
  }
}

function dispatch(call: Call): void {
  if (status !== 'loading' && status !== 'ready') return;
  if (pending.length < MAX_PENDING) pending.push(call);
  flush();
}

/** Reports a screen as a page view (`/` for home, `/round`, …). */
export function trackScreen(screen: Screen): void {
  const url = screen === 'home' ? '/' : `/${screen}`;
  dispatch((api) => {
    void api.track((props) => ({ ...props, url }));
  });
}

/** Reports one custom event with optional plain-value data. */
export function trackEvent(name: AnalyticsEvent, data?: UmamiData): void {
  dispatch((api) => {
    void api.track(name, data);
  });
}

/** Reports a game that starts now, from the setup screen or as a rematch. */
export function trackGameStart({ players, settings }: GameState): void {
  const isEndless = settings.isEndless === true;
  trackEvent('game_start', {
    players: players.length,
    bots: players.filter((p) => p.isBot === true).length,
    language: settings.language,
    mode: settings.mode,
    remote: settings.isRemote === true,
    // 0 = endless / no timer; keep every field one type so the dashboard aggregates.
    rounds: isEndless ? 0 : settings.roundCount,
    endless: isEndless,
    timer: settings.timerSeconds ?? 0,
  });
}
