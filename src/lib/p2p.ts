import type Peer from 'peerjs';
import type { DataConnection, PeerJSOption } from 'peerjs';

import { trackEvent } from './analytics';
import { newId } from './game';
import { tabId } from './guestsession';
import { readStorage, writeStorage } from './storage';
import { getTurnstileToken } from './turnstile';
import type { AnswerStatus } from './types';
import type { VoteChoice } from './vote';

/**
 * P2P room layer (WebRTC via PeerJS + its free public broker for signaling).
 * The host screen is authoritative: guests only render what the host sends
 * and send back their name and answers. All incoming data is untrusted and
 * validated before use.
 */

/** Category as shown on a guest device (label pre-resolved in the game language). */
export interface RoundCategory {
  id: string;
  label: string;
  emoji: string;
}

/** One player's answer in a category, as shown on every phone after a round. */
export interface ResultAnswer {
  playerId: string;
  name: string;
  word: string;
  status: AnswerStatus;
  points: number;
}

export interface ResultCategory extends RoundCategory {
  answers: ResultAnswer[];
}

/** One player's line in the standings / final scores sent to every phone. */
export interface StandingRow {
  name: string;
  score: number;
  colorIndex: number;
  /** Emoji avatar only — photos stay on the host (see wireAvatar). */
  avatar?: string;
  /** Points gained in the round just played (standings after a round). */
  delta: number;
  /** Holds the best total (final scores; nobody while nobody scored). */
  isWinner: boolean;
}

/**
 * Photo avatars are too big to repeat in every message, so only emoji travel.
 * Absent keys are left out entirely: undefined arrives as null over PeerJS.
 */
export function wireAvatar(avatar: string | undefined): { avatar?: string } {
  return avatar !== undefined && avatar !== '' && !avatar.startsWith('data:') ? { avatar } : {};
}

export type GuestMessage =
  | { type: 'hello'; name: string; avatar?: string; deviceId?: string }
  | {
      type: 'answers';
      /** The game these words belong to: a rematch reuses the round indexes. Absent from old builds. */
      gameId?: string;
      roundIndex: number;
      answers: Record<string, string>;
    }
  /** The words typed so far, in case the phone is gone when the round ends. Not a submission. */
  | { type: 'draft'; gameId?: string; roundIndex: number; answers: Record<string, string> }
  | { type: 'vote'; voteId: string; choice: VoteChoice }
  /** The player tapped Leave (a dropped phone can't say so). Handled inside the room layer. */
  | { type: 'bye' }
  /** Heartbeat — a closed tab or dead network rarely closes the connection promptly. */
  | { type: 'ping' };

export type HostMessage =
  | { type: 'welcome'; playerId: string }
  | { type: 'roster'; names: string[] }
  /** No seat for this phone: the game is on, or (`isFull`) the lobby has no room left. */
  | { type: 'busy'; isFull?: boolean }
  | {
      type: 'round';
      /** Tells a replayed round from the same index in the next game. Absent from old builds. */
      gameId?: string;
      roundIndex: number;
      roundCount: number;
      letter: string;
      /**
       * Seconds left when sent (a mid-round replay sends less than the full
       * timer); 0 means time is up, send the words now. null = no timer.
       */
      seconds: number | null;
      /** The turn's full length, for the draining timer bar. */
      totalSeconds: number | null;
      categories: RoundCategory[];
    }
  | { type: 'received' }
  | {
      type: 'vote';
      voteId: string;
      word: string;
      category: RoundCategory;
      /** Who wrote the word — they don't vote on their own answer. */
      ownerIds: string[];
    }
  | {
      type: 'results';
      roundIndex: number;
      roundCount: number;
      letter: string;
      categories: ResultCategory[];
      /** Best totals so far, top first. */
      standings: StandingRow[];
      /** 'unique' scoring: a valid word is labelled "Unique!", otherwise "Good word!". */
      isUniqueScoring: boolean;
      /** Speed bonus on: later finishers lost points, and the phones say why. */
      hasSpeedScoring?: boolean;
    }
  | { type: 'scores'; rows: StandingRow[]; winner: string }
  | { type: 'ended' }
  /** Heartbeat — lets a phone notice a host that went away without closing the connection. */
  | { type: 'ping' }
  /** The round is ending (time's up, or the host finished it): send the words typed so far. */
  | { type: 'stop'; roundIndex: number }
  /** The round is over and its words are being checked: nothing left to type or send. */
  | { type: 'closed'; roundIndex: number };

/**
 * 'offline' while the broker doesn't have the room: phones already in keep
 * playing, but nobody can join or come back until it is 'online' again.
 */
export type RoomStatus = 'online' | 'offline';

export interface GuestInfo {
  playerId: string;
  name: string;
  avatar?: string;
  /** The guest browser's stable key — lets the same device reclaim its seat. */
  deviceId?: string;
  /** A lobby seat whose phone dropped; it is kept for LOBBY_AWAY_MS. Left out otherwise. */
  isAway?: boolean;
}

/**
 * 'started': the room exists but is locked, and this phone has no seat in it.
 * 'full': its lobby has no seat left.
 * 'aborted': the caller's signal ended the attempt.
 */
type JoinFailure = 'not-found' | 'started' | 'full' | 'network' | 'aborted';

/** Peer-id namespace; the 4-letter code is the only part players type. */
const PEER_PREFIX = 'kidcategories-v1-';
/** No I/L/O/0/1 — kids must be able to read the code out loud without confusion. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 4;
const MAX_NAME_LENGTH = 20;
const MAX_DEVICE_ID_LENGTH = 64;
/** Bounds on a guest's answers payload — it lands in every save and on the shared screen. */
export const MAX_ANSWER_LENGTH = 40;
const MAX_ANSWER_ENTRIES = 50;
const MAX_CATEGORY_ID_LENGTH = 64;
const MAX_VOTE_ID_LENGTH = 64;
const MAX_GAME_ID_LENGTH = 64;
const JOIN_TIMEOUT_MS = 12000;
/** Wait for the last outgoing message to flush before tearing the connection down. */
const CLOSE_FLUSH_MS = 500;
/**
 * Pauses between attempts to put a room back on the broker after it dropped
 * the host (screen asleep, app switch, network change); the last one repeats
 * until it works. The broker frees a silent host's id only after about 100 s.
 */
const REGISTER_RETRY_MS = [1000, 2000, 4000, 5000];
/** The last room this browser hosted and its broker token, as `CODE:token`. */
const HOST_ROOM_KEY = 'categories-host-room';
/**
 * Peer errors about the broker connection alone. A phone with an open link
 * talks to the host directly, so these don't end its game. 'peer-unavailable'
 * is one of them by then: the broker sends it for any late ICE candidate it
 * couldn't hand over, long after the link itself came up.
 */
const BROKER_ERROR_TYPES: ReadonlySet<string> = new Set([
  'network',
  'server-error',
  'socket-error',
  'socket-closed',
  'disconnected',
  'peer-unavailable',
]);
/** Guests send a ping this often while in a room. */
export const PING_INTERVAL_MS = 4000;
/** A seat silent for longer than this (three missed pings) no longer counts as connected. */
export const STALE_AFTER_MS = 12_000;
/**
 * How long a player who dropped still counts as present. A phone needs 12-16 s
 * to notice a dead link by itself and a few more to get back in.
 */
export const ABSENT_AFTER_MS = 20_000;
/** How long the lobby keeps the seat of a phone that dropped. */
export const LOBBY_AWAY_MS = 5 * 60 * 1000;
/**
 * Lobby seats, away ones included: without a limit, one device that keeps
 * joining under new ids could fill the host's memory with photo avatars.
 */
export const MAX_LOBBY_SEATS = 20;
/** With the room findable and not one phone in it for this long, nobody is expected back. */
export const ALL_GONE_AFTER_MS = 2 * 60 * 1000;
/**
 * Abort reason for joinRoom's signal: this device still wants its seat (a
 * fresh attempt follows, or the player only left the screen), so the host
 * must not be told 'bye'.
 */
export const KEEP_SEAT = 'keep-seat';

const DEVICE_ID_KEY = 'categories-device-id';
const sessionDeviceId = newId();
/**
 * Stable per-browser key sent with every hello, so a device that dropped and
 * reconnected reclaims its own seat instead of joining as "Name 2".
 */
function getDeviceId(): string {
  const existing = readStorage(DEVICE_ID_KEY);
  if (existing !== null && existing !== '') return existing;
  // Unsaved ids still dedupe within this page load.
  writeStorage(DEVICE_ID_KEY, sessionDeviceId);
  return sessionDeviceId;
}

/**
 * Whether this tab holds the browser's device id. Tabs of one browser share
 * localStorage, so two of them in one room would each reclaim the other's
 * seat forever. The first tab to join holds a Web Lock on the id for the rest
 * of its life; any other tab joins under its own variant. Asked once per page.
 */
let deviceIdLock: Promise<boolean> | null = null;

function claimDeviceIdLock(): Promise<boolean> {
  if (!('locks' in navigator)) return Promise.resolve(true);
  return new Promise((resolve) => {
    void navigator.locks
      .request(DEVICE_ID_KEY, { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        // Held until the page goes away (the browser frees it on unload).
        return lock === null ? undefined : new Promise<never>(() => undefined);
      })
      .catch(() => {
        resolve(true);
      });
  });
}

/** The device id this tab joins with: the browser's own, or this tab's variant of it. */
async function deviceIdForThisTab(): Promise<string> {
  deviceIdLock ??= claimDeviceIdLock();
  const isFirstTab = await deviceIdLock;
  const base = getDeviceId();
  return isFirstTab ? base : `${base}~${tabId()}`;
}

export function makeRoomCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)] ?? 'A';
  }
  return code;
}

export function normalizeRoomCode(raw: string): string {
  return raw.trim().toLocaleUpperCase().replace(/\s+/g, '');
}

export type RoomCodeProblem = 'empty' | 'letters' | 'length';

/**
 * Why a typed code can't be a room code, found before asking the broker —
 * a phone whose keyboard is set to Hebrew, Arabic or Russian types letters no
 * code has, and the broker would only say "no such room".
 */
export function roomCodeProblem(raw: string): RoomCodeProblem | null {
  const code = normalizeRoomCode(raw);
  if (code === '') return 'empty';
  if (!/^[A-Z]+$/.test(code)) return 'letters';
  return code.length === CODE_LENGTH ? null : 'length';
}

function sanitizeName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim().slice(0, MAX_NAME_LENGTH) : '';
  return name === '' ? 'Player' : name;
}

/** Longest accepted avatar payload — a ≤512px WebP data URL stays well under this. */
const MAX_AVATAR_LENGTH = 400_000;

/** Accept only a short emoji string or a bounded data:image URL from guests. */
function sanitizeAvatar(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  if (raw.startsWith('data:image/') && raw.length <= MAX_AVATAR_LENGTH) return raw;
  if (!raw.startsWith('data:') && raw.length <= 8) return raw;
  return undefined;
}

/** An optional id: absent keys arrive as null over PeerJS, and old builds send none. */
function isOptionalId(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.length <= MAX_GAME_ID_LENGTH);
}

/** The bounded body shared by a submission and a draft. */
function isAnswersPayload(m: Record<string, unknown>): boolean {
  if (typeof m['roundIndex'] !== 'number' || !isOptionalId(m['gameId'])) return false;
  const answers = m['answers'];
  if (typeof answers !== 'object' || answers === null) return false;
  const entries = Object.entries(answers);
  return (
    entries.length <= MAX_ANSWER_ENTRIES &&
    entries.every(
      ([categoryId, word]) =>
        categoryId.length <= MAX_CATEGORY_ID_LENGTH &&
        typeof word === 'string' &&
        word.length <= MAX_ANSWER_LENGTH,
    )
  );
}

/** Exported for tests — the security boundary for everything guests send. */
export function isGuestMessage(v: unknown): v is GuestMessage {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Record<string, unknown>;
  if (m['type'] === 'hello') {
    if (typeof m['name'] !== 'string') return false;
    // PeerJS's binary serialization turns undefined into null — accept both
    // as "absent" for the optional fields.
    const avatar = m['avatar'];
    if (
      avatar !== undefined &&
      avatar !== null &&
      (typeof avatar !== 'string' || avatar.length > MAX_AVATAR_LENGTH)
    ) {
      return false;
    }
    const deviceId = m['deviceId'];
    return (
      deviceId === undefined ||
      deviceId === null ||
      (typeof deviceId === 'string' && deviceId.length <= MAX_DEVICE_ID_LENGTH)
    );
  }
  if (m['type'] === 'answers' || m['type'] === 'draft') return isAnswersPayload(m);
  if (m['type'] === 'vote') {
    const voteId = m['voteId'];
    return (
      typeof voteId === 'string' &&
      voteId !== '' &&
      voteId.length <= MAX_VOTE_ID_LENGTH &&
      (m['choice'] === 'yes' || m['choice'] === 'no')
    );
  }
  return m['type'] === 'ping' || m['type'] === 'bye';
}

function isRoundCategory(v: unknown): v is RoundCategory {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c['id'] === 'string' && typeof c['label'] === 'string' && typeof c['emoji'] === 'string'
  );
}

function isAnswerStatus(v: unknown): v is AnswerStatus {
  return v === 'pending' || v === 'valid' || v === 'shared' || v === 'invalid';
}

function isResultAnswer(v: unknown): v is ResultAnswer {
  if (typeof v !== 'object' || v === null) return false;
  const a = v as Record<string, unknown>;
  return (
    typeof a['playerId'] === 'string' &&
    typeof a['name'] === 'string' &&
    typeof a['word'] === 'string' &&
    isAnswerStatus(a['status']) &&
    typeof a['points'] === 'number'
  );
}

function isResultCategory(v: unknown): v is ResultCategory {
  if (typeof v !== 'object' || v === null || !isRoundCategory(v)) return false;
  const answers = (v as unknown as Record<string, unknown>)['answers'];
  return Array.isArray(answers) && answers.every(isResultAnswer);
}

/** Absent keys arrive as null over the wire — see wireAvatar. */
function isStandingRow(v: unknown): v is StandingRow {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Record<string, unknown>;
  const avatar = s['avatar'];
  return (
    typeof s['name'] === 'string' &&
    typeof s['score'] === 'number' &&
    typeof s['colorIndex'] === 'number' &&
    (avatar === undefined || avatar === null || typeof avatar === 'string') &&
    typeof s['delta'] === 'number' &&
    typeof s['isWinner'] === 'boolean'
  );
}

/** Exported for tests — the security boundary for everything the host sends. */
export function isHostMessage(v: unknown): v is HostMessage {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Record<string, unknown>;
  switch (m['type']) {
    case 'welcome':
      return typeof m['playerId'] === 'string';
    case 'roster':
      return Array.isArray(m['names']) && m['names'].every((n) => typeof n === 'string');
    case 'busy':
      return true;
    case 'round':
      return (
        isOptionalId(m['gameId']) &&
        typeof m['roundIndex'] === 'number' &&
        typeof m['roundCount'] === 'number' &&
        typeof m['letter'] === 'string' &&
        (typeof m['seconds'] === 'number' || m['seconds'] === null) &&
        (typeof m['totalSeconds'] === 'number' || m['totalSeconds'] === null) &&
        Array.isArray(m['categories']) &&
        m['categories'].every(isRoundCategory)
      );
    case 'received':
      return true;
    case 'vote':
      return (
        typeof m['voteId'] === 'string' &&
        typeof m['word'] === 'string' &&
        isRoundCategory(m['category']) &&
        Array.isArray(m['ownerIds']) &&
        m['ownerIds'].every((id) => typeof id === 'string')
      );
    case 'results':
      return (
        typeof m['roundIndex'] === 'number' &&
        typeof m['roundCount'] === 'number' &&
        typeof m['letter'] === 'string' &&
        Array.isArray(m['categories']) &&
        m['categories'].every(isResultCategory) &&
        Array.isArray(m['standings']) &&
        m['standings'].every(isStandingRow) &&
        typeof m['isUniqueScoring'] === 'boolean' &&
        (m['hasSpeedScoring'] === undefined || typeof m['hasSpeedScoring'] === 'boolean')
      );
    case 'scores':
      return (
        Array.isArray(m['rows']) &&
        m['rows'].every(isStandingRow) &&
        typeof m['winner'] === 'string'
      );
    case 'ended':
      return true;
    case 'ping':
      return true;
    case 'stop':
    case 'closed':
      return typeof m['roundIndex'] === 'number';
    default:
      return false;
  }
}

/** How long to wait for the TURN-credentials endpoint before going STUN-only. */
const TURN_FETCH_TIMEOUT_MS = 2500;

/** Exported for tests — validates the /turn-credentials response before use. */
export function isIceServerArray(v: unknown): v is RTCIceServer[] {
  if (!Array.isArray(v) || v.length === 0) return false;
  return v.every((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const server = entry as Record<string, unknown>;
    const urls = server['urls'];
    const hasUrls =
      typeof urls === 'string' ||
      (Array.isArray(urls) && urls.length > 0 && urls.every((u) => typeof u === 'string'));
    if (!hasUrls) return false;
    const { username, credential } = server;
    return (
      (username === undefined || typeof username === 'string') &&
      (credential === undefined || typeof credential === 'string')
    );
  });
}

/**
 * ICE config from the deploy's Pages Function (Cloudflare Realtime TURN) —
 * the relay that lets guests connect across networks (cellular, office WiFi).
 * Remembered per page load until it nears the credentials' TTL, then fetched
 * again for the next room. When the endpoint is absent (local dev) or fails,
 * rooms work STUN-only via PeerJS defaults, exactly as before.
 */
let peerOptionsPromise: Promise<PeerJSOption> | null = null;
let peerOptionsFetchedAt = 0;
let hasTurn = false;

/** Below the 2 h TTL minted by functions/turn-credentials.ts, with margin for a long room. */
const TURN_CREDENTIALS_MAX_AGE_MS = 90 * 60 * 1000;
/** Pauses before a hosted room asks again for credentials that didn't come; the last one repeats. */
const TURN_RETRY_MS = [5000, 15_000, 60_000, 300_000];

async function fetchPeerOptions(): Promise<PeerJSOption> {
  try {
    const turnstileToken = await getTurnstileToken();
    const res = await fetch('/turn-credentials', {
      method: 'POST',
      ...(turnstileToken === null
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ turnstileToken }),
          }),
      signal: AbortSignal.timeout(TURN_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return {};
    const body: unknown = await res.json();
    const iceServers =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>)['iceServers']
        : undefined;
    return isIceServerArray(iceServers) ? { config: { iceServers } } : {};
  } catch {
    return {};
  }
}

/**
 * PeerJS and its WebRTC shims are a quarter of the app's JavaScript and only
 * phones-join games need them — the chunk is fetched when a room is opened
 * or joined, and the service worker precaches it for offline LAN play.
 */
async function loadPeer(): Promise<typeof Peer> {
  return (await import('peerjs')).default;
}

function getPeerOptions(): Promise<PeerJSOption> {
  if (Date.now() - peerOptionsFetchedAt > TURN_CREDENTIALS_MAX_AGE_MS) peerOptionsPromise = null;
  if (peerOptionsPromise === null) {
    peerOptionsFetchedAt = Date.now();
    peerOptionsPromise = fetchPeerOptions().then((options) => {
      // A failure isn't remembered — the next room or join tries the endpoint again.
      if (options.config === undefined) peerOptionsPromise = null;
      hasTurn = options.config !== undefined;
      return options;
    });
  }
  return peerOptionsPromise;
}

/** For the analytics: did the latest credentials lookup give a relay? */
export function hasTurnServers(): boolean {
  return hasTurn;
}

// ---------------------------------------------------------------------------
// Host side
// ---------------------------------------------------------------------------

export interface HostRoom {
  code: string;
  guests(): GuestInfo[];
  broadcast(msg: HostMessage): void;
  sendTo(playerId: string, msg: HostMessage): void;
  onGuestsChange(cb: ((guests: GuestInfo[]) => void) | null): void;
  /**
   * Replace the guest-message handler. Returns an unsubscribe that only
   * clears the handler while it is still the current one, so a screen tearing
   * down can't drop the handler the next screen already installed.
   */
  onGuestMessage(cb: ((playerId: string, msg: GuestMessage) => void) | null): () => void;
  /** Players whose device is connected and has been heard from recently: right now. */
  connectedIds(): string[];
  /**
   * Players to wait for: connected, or away for less than ABSENT_AFTER_MS. The
   * away time doesn't run while no phone at all is connected (the host slept,
   * reloaded or lost its network), and starts over for everyone when the first
   * phone is back and when the room is back on the broker. A room that phones
   * could reach for ALL_GONE_AFTER_MS without one coming waits for nobody.
   */
  presentIds(): string[];
  /** Lobby only: take a player whose phone is away off the list. */
  removeSeat(playerId: string): void;
  /** Stop accepting new joins (called when the game starts). Away seats stay, as players. */
  lock(): void;
  /** Whether new and returning phones can reach the room right now. */
  status(): RoomStatus;
  onStatusChange(cb: ((status: RoomStatus) => void) | null): void;
  close(): void;
}

function roomPeerId(code: string): string {
  return PEER_PREFIX + code;
}

/**
 * The broker hands a room's id to a socket that shows the room's token, even
 * while the old socket still lingers — so a reloaded host page takes its room
 * straight back instead of waiting ~100 s for the broker to drop the old page.
 * Remembered for the last room this browser hosted.
 */
function roomToken(code: string, isNewRoom: boolean): string {
  const prefix = `${code}:`;
  const saved = readStorage(HOST_ROOM_KEY);
  if (!isNewRoom && saved?.startsWith(prefix) === true) return saved.slice(prefix.length);
  const token = newId();
  writeStorage(HOST_ROOM_KEY, prefix + token);
  return token;
}

/** Register a peer under `id`; rejects with the broker's error type (or 'timeout'). */
function openPeer(PeerCtor: typeof Peer, id: string, options: PeerJSOption): Promise<Peer> {
  return new Promise((resolve, reject) => {
    const peer = new PeerCtor(id, options);
    let settled = false;
    const fail = (reason: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      peer.destroy();
      reject(new Error(reason));
    };
    const timeout = setTimeout(() => {
      fail('timeout');
    }, JOIN_TIMEOUT_MS);
    peer.on('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(peer);
    });
    peer.on('error', (err) => {
      fail(err.type);
    });
  });
}

/** Open a room on the public broker; retries with a fresh code on collision. */
export async function createRoom(attempts = 3): Promise<HostRoom> {
  const startedAt = Date.now();
  const report = (): { ms: number; turn: boolean } => ({
    ms: Math.round(Date.now() - startedAt),
    turn: hasTurnServers(),
  });
  let PeerCtor: typeof Peer;
  let options: PeerJSOption;
  try {
    [options, PeerCtor] = await Promise.all([getPeerOptions(), loadPeer()]);
  } catch (e) {
    trackEvent('room_create_fail', { reason: 'load', ...report() });
    throw e;
  }
  for (let left = attempts; ; left--) {
    const code = makeRoomCode();
    const token = roomToken(code, true);
    let peer: Peer;
    try {
      peer = await openPeer(PeerCtor, roomPeerId(code), { ...options, token });
    } catch (e) {
      // openPeer rejects with the broker's error type, or 'timeout'.
      const reason = e instanceof Error ? e.message : 'network';
      if (reason === 'unavailable-id' && left > 1) continue;
      trackEvent('room_create_fail', { reason, ...report() });
      throw new Error('network');
    }
    trackEvent('room_create', report());
    return buildHostRoom({ code, token, options, PeerCtor, peer });
  }
}

/**
 * Re-register a room under its original code after the host page reloaded.
 * The room starts locked with an empty (disconnected) seat per known player,
 * so guests rejoin their seats by name exactly like a dropped-connection
 * reconnect. With `isLobby` the game hasn't started: the room is open to new
 * phones and the known ones hold away seats. Resolves at once with the room
 * 'offline'; it turns 'online' when the broker gives the id back — right away
 * with this browser's saved token, otherwise once the broker drops the old
 * page (it keeps trying until then).
 */
export async function reopenRoom(
  code: string,
  players: GuestInfo[],
  { isLobby = false }: { isLobby?: boolean } = {},
): Promise<HostRoom> {
  const [options, PeerCtor] = await Promise.all([getPeerOptions(), loadPeer()]);
  const normalized = normalizeRoomCode(code);
  return buildHostRoom({
    code: normalized,
    token: roomToken(normalized, false),
    options,
    PeerCtor,
    peer: null,
    seed: players,
    isLobby,
  });
}

interface RoomLink {
  code: string;
  /** The broker token that lets this room take its id back. */
  token: string;
  options: PeerJSOption;
  PeerCtor: typeof Peer;
  /** Already registered (a new room), or null to register first (a reopened one). */
  peer: Peer | null;
  /** Reopened room: the players who already have a seat. */
  seed?: GuestInfo[];
  /** Reopened room: the game hasn't started, so new phones may still join. */
  isLobby?: boolean;
}

function buildHostRoom(link: RoomLink): HostRoom {
  const { code, seed } = link;
  interface Seat {
    /** null while the guest is disconnected (its seat is kept for its return). */
    conn: DataConnection | null;
    name: string;
    avatar?: string;
    deviceId?: string;
    /** Epoch ms of the last message on the live connection — pings keep it fresh. */
    lastSeenAt: number;
    /** Epoch ms since when `conn` is null. */
    droppedAt: number;
    /** The player tapped Leave: nobody waits for this seat, but it can be taken up again. */
    hasLeft: boolean;
  }
  const seats = new Map<string, Seat>();
  // A reopened room starts with a seat per known player, waiting for its guest.
  for (const p of seed ?? []) {
    seats.set(p.playerId, {
      conn: null,
      name: p.name,
      avatar: p.avatar,
      deviceId: p.deviceId,
      lastSeenAt: 0,
      droppedAt: Date.now(),
      hasLeft: false,
    });
  }
  let locked = seed !== undefined && link.isLobby !== true;
  let guestsChangeCb: ((guests: GuestInfo[]) => void) | null = null;
  let guestMessageCb: ((playerId: string, msg: GuestMessage) => void) | null = null;
  let seatCounter = 0;
  // Replayed to reconnecting guests so they land on the current screen: the
  // latest of round / closed / vote / results / scores.
  let lastScreen: HostMessage | null = null;
  let lastRoundAt = 0;
  /** The round on `lastScreen` was told to stop: a phone coming back must send at once. */
  let lastStop: Extract<HostMessage, { type: 'stop' }> | null = null;

  const isConnected = (s: Seat): boolean =>
    s.conn !== null && Date.now() - s.lastSeenAt <= STALE_AFTER_MS;

  // --- Who to wait for ---------------------------------------------------
  // A phone that blinks out gets ABSENT_AFTER_MS to come back before the game
  // goes on without it. When every phone is gone the trouble is the host's
  // (asleep, reloaded, offline), so nobody's time runs; it starts over once
  // phones can reach the room again. Only a room that stays empty although it
  // is on the broker and its host awake (ALL_GONE_AFTER_MS) gives up on them.
  let awayClockAt = 0;
  /** Epoch ms since when this page has been running without a break. */
  let awakeSince = Date.now();
  let lastAwakeAt = awakeSince;

  /**
   * A page that slept wakes with old clocks, and with a broker link it
   * doesn't know is dead yet: the time it slept says nothing about the phones.
   */
  const noteAwake = (): void => {
    const now = Date.now();
    if (now - lastAwakeAt > STALE_AFTER_MS) awakeSince = now;
    lastAwakeAt = now;
  };

  /** Call before counting a phone as heard from: is it the first one back? */
  const restartAwayClockIfAlone = (): void => {
    if (![...seats.values()].some(isConnected)) awayClockAt = Date.now();
  };

  /** Epoch ms when this seat stopped being connected: its close, or when its silence got too long. */
  const awaySince = (s: Seat): number =>
    s.conn === null ? s.droppedAt : s.lastSeenAt + STALE_AFTER_MS;

  /** Nobody is connected: could the phones have come back all this time, and didn't? */
  const isEveryoneGone = (): boolean => {
    if (status !== 'online') return false;
    const emptySince = Math.max(awayClockAt, awakeSince, ...[...seats.values()].map(awaySince));
    return Date.now() - emptySince >= ALL_GONE_AFTER_MS;
  };

  const presentIds = (): string[] => {
    noteAwake();
    const isAnyoneHere = [...seats.values()].some(isConnected);
    const isWaitingForAll = !isAnyoneHere && !isEveryoneGone();
    const isPresent = (s: Seat): boolean => {
      if (isConnected(s)) return true;
      if (s.hasLeft) return false;
      return isWaitingForAll || Date.now() - Math.max(awaySince(s), awayClockAt) < ABSENT_AFTER_MS;
    };
    return [...seats.entries()].filter(([, s]) => isPresent(s)).map(([playerId]) => playerId);
  };

  const guests = (): GuestInfo[] =>
    [...seats.entries()].map(([playerId, s]) => ({
      playerId,
      name: s.name,
      avatar: s.avatar,
      deviceId: s.deviceId,
      ...(!locked && s.conn === null ? { isAway: true } : {}),
    }));

  const broadcast = (msg: HostMessage): void => {
    if (msg.type === 'round') lastRoundAt = Date.now();
    if (
      msg.type === 'round' ||
      msg.type === 'closed' ||
      msg.type === 'vote' ||
      msg.type === 'results' ||
      msg.type === 'scores'
    ) {
      lastScreen = msg;
      lastStop = null;
    }
    if (msg.type === 'stop' && lastScreen?.type === 'round') {
      if (lastScreen.roundIndex === msg.roundIndex) lastStop = msg;
    }
    for (const s of seats.values()) if (s.conn) void s.conn.send(msg);
  };

  /**
   * What puts a returning phone on the current screen. A round's timer is
   * reduced by the time already spent. A round already told to stop goes out
   * with no time left, then the 'stop' itself: builds from before seconds 0
   * meant "send now" read it as "no timer", but they do obey the stop.
   */
  const replayMessages = (): HostMessage[] => {
    if (!lastScreen) return [];
    if (lastScreen.type !== 'round') return [lastScreen];
    if (lastStop) return [{ ...lastScreen, seconds: 0 }, lastStop];
    if (lastScreen.seconds === null) return [lastScreen];
    const elapsed = Math.floor((Date.now() - lastRoundAt) / 1000);
    return [{ ...lastScreen, seconds: Math.max(lastScreen.seconds - elapsed, 0) }];
  };

  const notifyRoster = (): void => {
    guestsChangeCb?.(guests());
    broadcast({ type: 'roster', names: guests().map((g) => g.name) });
  };

  /** Same visible name twice would be indistinguishable on the shared screen. */
  const uniqueName = (wanted: string, excludeId?: string): string => {
    const taken = new Set(
      [...seats.entries()]
        .filter(([id]) => id !== excludeId)
        .map(([, s]) => s.name.toLocaleLowerCase()),
    );
    if (!taken.has(wanted.toLocaleLowerCase())) return wanted;
    for (let n = 2; ; n++) {
      const candidate = `${wanted} ${String(n)}`;
      if (!taken.has(candidate.toLocaleLowerCase())) return candidate;
    }
  };

  /**
   * Is there a lobby seat for one more phone? In a full lobby the phone that
   * has been away the longest gives up its seat; a connected one never does.
   */
  const makeRoomForOne = (): boolean => {
    if (seats.size < MAX_LOBBY_SEATS) return true;
    const [longestAway] = [...seats.entries()]
      .filter(([, s]) => s.conn === null)
      .sort(([, a], [, b]) => a.droppedAt - b.droppedAt);
    if (!longestAway) return false;
    seats.delete(longestAway[0]);
    return true;
  };

  const onConnection = (conn: DataConnection): void => {
    let seatId: string | null = null;

    /** The link is gone; the seat stays so the player can come back, in the lobby too. */
    const dropped = (): void => {
      if (!seatId) return;
      const seat = seats.get(seatId);
      if (!seat || seat.conn !== conn) return; // superseded by a reconnect
      // A link that had gone silent stopped being connected before it closed.
      seat.droppedAt = Math.min(Date.now(), awaySince(seat));
      seat.conn = null;
      if (!locked) notifyRoster();
    };

    /** Hand an existing seat to this (re)connection, superseding a stale one. */
    const reclaimSeat = (playerId: string, seat: Seat): void => {
      restartAwayClockIfAlone();
      // Reassign before closing: the stale conn's close handler bails once the
      // seat no longer points at it, so it can't drop the reclaimed seat.
      const stale = seat.conn;
      seat.conn = conn;
      seat.lastSeenAt = Date.now();
      seat.hasLeft = false;
      stale?.close();
      seatId = playerId;
      void conn.send({ type: 'welcome', playerId } satisfies HostMessage);
      if (locked) {
        void conn.send({ type: 'roster', names: guests().map((g) => g.name) });
        for (const msg of replayMessages()) void conn.send(msg);
      } else {
        notifyRoster();
      }
    };

    conn.on('data', (data) => {
      if (!isGuestMessage(data)) return;
      if (data.type === 'hello') {
        if (seatId) return; // duplicate hello on this connection
        const wanted = sanitizeName(data.name);
        const deviceId =
          typeof data.deviceId === 'string' && data.deviceId !== '' ? data.deviceId : undefined;
        // A returning device reclaims its own seat — lobby or mid-game — even
        // when its old connection is still lingering as a zombie. A device
        // that lost its id is matched by name, but a name alone may only fill
        // an EMPTY seat: taking over a live one needs the seat's own deviceId,
        // or anyone with the code and a player's name could kick that player
        // out. Mid-game a link gone silent counts as empty too, or a player
        // would be told "already started" until it finally closed.
        const byDevice = deviceId
          ? [...seats.entries()].find(([, s]) => s.deviceId === deviceId)
          : undefined;
        const known =
          byDevice ??
          [...seats.entries()].find(
            ([, s]) =>
              s.name.toLocaleLowerCase() === wanted.toLocaleLowerCase() &&
              (locked ? !isConnected(s) : s.conn === null),
          );
        if (known) {
          const [playerId, seat] = known;
          if (locked) {
            seat.deviceId ??= deviceId; // future drops match by device
          } else {
            // Still in the lobby: honor the latest name/avatar the guest
            // picked, and the seat belongs to the device sitting in it.
            seat.name = uniqueName(wanted, playerId);
            seat.avatar = sanitizeAvatar(data.avatar) ?? seat.avatar;
            seat.deviceId = deviceId ?? seat.deviceId;
          }
          reclaimSeat(playerId, seat);
          return;
        }
        // After lock only a known player may come back; a full lobby has no seat to give.
        if (locked || !makeRoomForOne()) {
          const refusal: HostMessage = locked ? { type: 'busy' } : { type: 'busy', isFull: true };
          void conn.send(refusal);
          setTimeout(() => {
            conn.close();
          }, CLOSE_FLUSH_MS);
          return;
        }
        let playerId: string;
        do {
          // The counter starts over with the page: a reopened lobby already has seats.
          seatCounter += 1;
          playerId = `guest-${String(seatCounter)}-${String(Date.now() % 100000)}`;
        } while (seats.has(playerId));
        restartAwayClockIfAlone();
        seats.set(playerId, {
          conn,
          name: uniqueName(wanted),
          avatar: sanitizeAvatar(data.avatar),
          deviceId,
          lastSeenAt: Date.now(),
          droppedAt: 0,
          hasLeft: false,
        });
        seatId = playerId;
        void conn.send({ type: 'welcome', playerId } satisfies HostMessage);
        notifyRoster();
        return;
      }
      if (!seatId) return;
      const seat = seats.get(seatId);
      if (!seat || seat.conn !== conn) return;
      if (data.type === 'bye') {
        // Leaving on purpose: a lobby seat goes, a player's seat stays (they
        // may change their mind) but nobody waits for it.
        if (locked) {
          dropped();
          seat.hasLeft = true;
        } else {
          seats.delete(seatId);
          notifyRoster();
        }
        conn.close();
        return;
      }
      restartAwayClockIfAlone();
      seat.lastSeenAt = Date.now();
      if (data.type === 'ping') return; // liveness only — nothing for the screens
      guestMessageCb?.(seatId, data);
    });

    conn.on('close', dropped);
    conn.on('error', dropped);
  };

  // --- Staying on the broker ---------------------------------------------
  // The broker only matters to phones that aren't connected yet (new ones, or
  // ones coming back): when it drops the host, the room plays on but can't be
  // found. A host whose screen slept or who switched apps would otherwise show
  // a code that leads nowhere ("Couldn't find that room") for the rest of the
  // game. So the room keeps registering itself until it is back.
  let peer: Peer | null = null;
  let status: RoomStatus = 'offline';
  let statusCb: ((status: RoomStatus) => void) | null = null;
  let isClosed = false;
  let isRegistering = false;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let registerTimer: ReturnType<typeof setTimeout> | null = null;

  /** When the broker dropped this room; null while it is on, or was never on yet. */
  let droppedOffAt: number | null = null;

  const setStatus = (next: RoomStatus): void => {
    if (status === next) return;
    status = next;
    if (next === 'online') {
      // No phone could come back while the room was off the broker.
      awayClockAt = Date.now();
      if (droppedOffAt !== null && !isClosed) {
        trackEvent('room_back', { ms: Math.round(Date.now() - droppedOffAt) });
      }
      droppedOffAt = null;
    } else {
      droppedOffAt = Date.now();
    }
    statusCb?.(next);
  };

  const clearRegisterTimer = (): void => {
    if (registerTimer !== null) clearTimeout(registerTimer);
    registerTimer = null;
  };

  const retryLater = (): void => {
    if (isClosed || retryTimer !== null) return;
    const delay = REGISTER_RETRY_MS[Math.min(retries, REGISTER_RETRY_MS.length - 1)] ?? 0;
    retries += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      register();
    }, delay);
  };

  // --- Fresh relay credentials ---------------------------------------------
  // PeerJS reads the peer's ICE config for each new connection, so a phone
  // joining or coming back late in a long evening needs credentials that still
  // work, and one failed lookup must not leave the room without a relay.
  let options = link.options;
  let iceFailures = 0;
  let isFetchingIce = false;

  /** When to ask for credentials again, by the clock: a slept page's timers run late. */
  const nextIceFetchAt = (): number => {
    if (iceFailures === 0) return peerOptionsFetchedAt + TURN_CREDENTIALS_MAX_AGE_MS + 1;
    return Date.now() + (TURN_RETRY_MS[Math.min(iceFailures, TURN_RETRY_MS.length) - 1] ?? 0);
  };

  /** Hand the peer the credentials for the connections it makes from now on. */
  const applyIce = (p: Peer): void => {
    if (options.config !== undefined) p.options.config = options.config;
  };

  if (options.config === undefined) iceFailures = 1;
  let iceFetchAt = nextIceFetchAt();

  const refreshIce = async (): Promise<void> => {
    if (isClosed || isFetchingIce || Date.now() < iceFetchAt) return;
    isFetchingIce = true;
    const fresh = await getPeerOptions();
    isFetchingIce = false;
    iceFailures = fresh.config === undefined ? iceFailures + 1 : 0;
    iceFetchAt = nextIceFetchAt();
    if (fresh.config === undefined) return; // whatever the peer has now may still work
    options = fresh;
    if (peer) applyIce(peer);
  };

  const adopt = (p: Peer): void => {
    peer = p;
    applyIce(p);
    p.on('connection', onConnection);
    p.on('open', () => {
      // Back on the broker after a drop.
      isRegistering = false;
      clearRegisterTimer();
      retries = 0;
      setStatus('online');
    });
    p.on('disconnected', () => {
      isRegistering = false;
      clearRegisterTimer();
      if (isClosed) return;
      setStatus('offline');
      retryLater();
    });
    setStatus('online');
  };

  function register(): void {
    if (isClosed || status === 'online' || isRegistering) return;
    isRegistering = true;
    const current = peer;
    if (current) {
      // Same peer, id and token: the broker gives the id straight back and the
      // phones' connections stay up. Its next 'open' or 'disconnected' says
      // how it went; a socket that hangs is cut after the timeout.
      if (current.disconnected && !current.destroyed) current.reconnect();
      registerTimer = setTimeout(() => {
        registerTimer = null;
        if (status !== 'online') current.disconnect();
      }, JOIN_TIMEOUT_MS);
      return;
    }
    // Reopened after a reload: a fresh peer per attempt, since the broker
    // destroys one whose id it still holds for the old page.
    void openPeer(link.PeerCtor, roomPeerId(code), { ...options, token: link.token }).then(
      (p) => {
        isRegistering = false;
        if (isClosed) p.destroy();
        else adopt(p);
      },
      () => {
        isRegistering = false;
        retryLater();
      },
    );
  }

  /** The page is back in view or the network returned: try now instead of waiting. */
  const registerNow = (): void => {
    if (iceFailures > 0) iceFetchAt = 0;
    void refreshIce();
    if (isClosed || status === 'online') return;
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    retries = 0;
    register();
  };
  const onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') registerNow();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('online', registerNow);
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  if (link.peer) adopt(link.peer);
  else register();

  /** Lobby seats whose phone has been away too long go, or they'd become absent players. */
  const dropLongAwaySeats = (): void => {
    if (locked) return;
    const expired = [...seats.entries()].filter(
      ([, s]) => s.conn === null && Date.now() - s.droppedAt >= LOBBY_AWAY_MS,
    );
    for (const [playerId] of expired) seats.delete(playerId);
    if (expired.length > 0) notifyRoster();
  };

  // Heartbeat to every phone, so a phone can tell a host that went away from a quiet game.
  const pingTimer = setInterval(() => {
    noteAwake();
    for (const s of seats.values()) if (s.conn) void s.conn.send({ type: 'ping' });
    dropLongAwaySeats();
    void refreshIce();
  }, PING_INTERVAL_MS);

  return {
    code,
    guests,
    broadcast,
    sendTo: (playerId, msg) => {
      const conn = seats.get(playerId)?.conn;
      if (conn) void conn.send(msg);
    },
    onGuestsChange: (cb) => {
      guestsChangeCb = cb;
    },
    onGuestMessage: (cb) => {
      guestMessageCb = cb;
      return () => {
        if (guestMessageCb === cb) guestMessageCb = null;
      };
    },
    connectedIds: () =>
      [...seats.entries()].filter(([, s]) => isConnected(s)).map(([playerId]) => playerId),
    presentIds,
    removeSeat: (playerId) => {
      // A phone that came back just as the host tapped keeps its seat.
      if (locked || seats.get(playerId)?.conn !== null) return;
      seats.delete(playerId);
      notifyRoster();
    },
    lock: () => {
      locked = true;
    },
    status: () => status,
    onStatusChange: (cb) => {
      statusCb = cb;
    },
    close: () => {
      isClosed = true;
      clearInterval(pingTimer);
      if (retryTimer !== null) clearTimeout(retryTimer);
      clearRegisterTimer();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', registerNow);
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      broadcast({ type: 'ended' });
      const last = peer;
      setTimeout(() => {
        last?.destroy();
      }, CLOSE_FLUSH_MS);
      seats.clear();
    },
  };
}

/**
 * The live room survives across screens (lobby → rounds → scoreboard) but is
 * runtime-only — never part of GameState (connections can't be serialized).
 */
let activeRoom: HostRoom | null = null;
let activeStatusCb: ((status: RoomStatus | null) => void) | null = null;

export function setActiveRoom(room: HostRoom | null): void {
  if (activeRoom && activeRoom !== room) activeRoom.close();
  activeRoom = room;
  room?.onStatusChange((status) => {
    if (activeRoom === room) activeStatusCb?.(status);
  });
  activeStatusCb?.(room?.status() ?? null);
}

/** Follow the hosted room's broker status; null while no room is hosted. */
export function onActiveRoomStatus(cb: ((status: RoomStatus | null) => void) | null): void {
  activeStatusCb = cb;
  cb?.(activeRoom?.status() ?? null);
}

export function getActiveRoom(): HostRoom | null {
  return activeRoom;
}

// ---------------------------------------------------------------------------
// Guest side
// ---------------------------------------------------------------------------

export interface GuestSession {
  playerId: string;
  send(msg: GuestMessage): void;
  onMessage(cb: ((msg: HostMessage) => void) | null): void;
  onClose(cb: (() => void) | null): void;
  /** Drop the link; the host keeps the seat for this device to come back to. */
  close(): void;
  /** The player is leaving: tell the host, then drop the link. */
  leave(): void;
}

/**
 * Join a room by code; rejects with Error('not-found' | 'started' | 'full' |
 * 'network' | 'aborted'). Aborting `signal` before the join is through tears the attempt
 * down so no late welcome can seat a player who left; a host that may already
 * have seated them is told 'bye', unless the abort reason is KEEP_SEAT.
 */
export async function joinRoom(
  code: string,
  name: string,
  avatar?: string,
  signal?: AbortSignal,
): Promise<GuestSession> {
  const [options, PeerCtor, deviceId] = await Promise.all([
    getPeerOptions(),
    loadPeer(),
    deviceIdForThisTab(),
  ]);
  if (signal?.aborted === true) throw new Error('aborted' satisfies JoinFailure);
  return new Promise((resolve, reject) => {
    const peer = new PeerCtor(options);
    /** The open link to the host, once 'hello' went out over it. */
    let greeted: DataConnection | null = null;
    let settled = false;
    let messageCb: ((msg: HostMessage) => void) | null = null;
    let closeCb: (() => void) | null = null;
    // Once joined, only the link to the host matters. The broker is just the
    // meeting point: when it drops this phone (a network blip, the screen
    // locking) the connection to the host plays on, and tearing it down would
    // kick the player out of a working game. The link counts as lost when the
    // connection closes or errors, the peer dies, or the host's heartbeat
    // stops (a dead network rarely closes the channel promptly). That tells
    // the room exactly once, even when one outage fires several events. The
    // stale peer is torn down first, so it can't linger beside the new one the
    // Join screen's reconnect loop opens (the host lets the new connection
    // reclaim the seat by deviceId).
    let peerDown = false;
    let hostWatch: ReturnType<typeof setInterval> | null = null;
    const stopHostWatch = (): void => {
      if (hostWatch !== null) clearInterval(hostWatch);
      hostWatch = null;
    };
    const firePeerDown = (): void => {
      if (peerDown) return;
      peerDown = true;
      stopHostWatch();
      peer.destroy();
      closeCb?.();
    };

    /** The attempt is over, one way or the other. */
    const settle = (): void => {
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (reason: JoinFailure): void => {
      if (settled) return;
      settle();
      peer.destroy();
      reject(new Error(reason));
    };

    /** Say 'bye', and let it flush: destroying the peer cuts whatever is still on its way. */
    const sayBye = (conn: DataConnection): void => {
      void conn.send({ type: 'bye' } satisfies GuestMessage);
      setTimeout(() => {
        conn.close();
        peer.destroy();
      }, CLOSE_FLUSH_MS);
    };

    function onAbort(): void {
      if (settled) return;
      settle();
      peerDown = true;
      if (greeted && signal?.reason !== KEEP_SEAT) sayBye(greeted);
      else peer.destroy();
      reject(new Error('aborted' satisfies JoinFailure));
    }
    signal?.addEventListener('abort', onAbort);

    const timeout = setTimeout(() => {
      fail('network');
    }, JOIN_TIMEOUT_MS);

    peer.on('error', (err) => {
      // With the link to the host open, the broker's troubles don't matter.
      if (greeted && BROKER_ERROR_TYPES.has(err.type)) return;
      if (settled) firePeerDown();
      else fail(err.type === 'peer-unavailable' ? 'not-found' : 'network');
    });
    peer.on('close', () => {
      if (settled) firePeerDown();
    });

    peer.on('open', () => {
      if (settled) return;
      const conn = peer.connect(roomPeerId(normalizeRoomCode(code)), { reliable: true });
      conn.on('open', () => {
        if (settled) return;
        // Undefined values don't survive the wire (they arrive as null) —
        // include optional keys only when they carry a value.
        const hello: Extract<GuestMessage, { type: 'hello' }> = { type: 'hello', name, deviceId };
        if (avatar !== undefined) hello.avatar = avatar;
        greeted = conn;
        void conn.send(hello);
      });
      // When the host was last heard from. Its heartbeat arms the watch: a
      // host page from before the heartbeat existed never sends one.
      let lastHeardAt = Date.now();
      let hasHostBeat = false;
      conn.on('data', (data) => {
        if (!isHostMessage(data)) return;
        lastHeardAt = Date.now();
        if (data.type === 'ping') {
          hasHostBeat = true;
          return;
        }
        if (!settled && data.type === 'welcome') {
          settle();
          hostWatch = setInterval(() => {
            if (hasHostBeat && Date.now() - lastHeardAt > STALE_AFTER_MS) firePeerDown();
          }, PING_INTERVAL_MS);
          resolve({
            playerId: data.playerId,
            send: (msg) => {
              void conn.send(msg);
            },
            onMessage: (cb) => {
              messageCb = cb;
            },
            onClose: (cb) => {
              closeCb = cb;
            },
            close: () => {
              peerDown = true; // an intentional close is not a failure
              stopHostWatch();
              conn.close();
              peer.destroy();
            },
            leave: () => {
              if (peerDown) return; // the link is already gone: nobody to tell
              peerDown = true;
              stopHostWatch();
              messageCb = null;
              sayBye(conn);
            },
          });
          return;
        }
        if (!settled && data.type === 'busy') {
          fail(data.isFull === true ? 'full' : 'started');
          return;
        }
        messageCb?.(data);
      });
      conn.on('close', () => {
        if (!settled) fail('network');
        else firePeerDown();
      });
      conn.on('error', () => {
        if (!settled) fail('network');
        else firePeerDown();
      });
    });
  });
}
