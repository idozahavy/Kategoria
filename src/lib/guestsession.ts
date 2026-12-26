/**
 * A phone's seat in a phones-join room, remembered per browser tab
 * (sessionStorage) so a reload — or the mobile browser discarding the tab —
 * rejoins the room instead of landing on Home. The words typed in the current
 * round ride along, so the rejoin doesn't wipe them.
 *
 * sessionStorage, not localStorage: the seat belongs to this tab only. A
 * second tab on the same device is a different player (or the host).
 */

import { newId } from './game';
import { type HeldWords, isSameRound, type RoundKey } from './guestround';
import { readTabStorage, removeTabStorage, writeTabStorage } from './tabstorage';

const SESSION_KEY = 'categories-guest';
const DRAFT_KEY = 'categories-guest-draft';
const TAB_KEY = 'categories-tab-id';

export interface GuestSeat {
  code: string;
  name: string;
  avatar?: string;
}

/** The words of one round, typed or sent (`sent` is resent on rejoin). */
export interface GuestDraft extends RoundKey, HeldWords {
  code: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isWordMap(v: unknown): v is Record<string, string> {
  return isRecord(v) && Object.values(v).every((w) => typeof w === 'string');
}

export function readGuestSeat(): GuestSeat | null {
  const s = readTabStorage(SESSION_KEY);
  if (!isRecord(s) || typeof s['code'] !== 'string' || typeof s['name'] !== 'string') return null;
  if (s['code'] === '' || s['name'] === '') return null;
  return {
    code: s['code'],
    name: s['name'],
    avatar: typeof s['avatar'] === 'string' ? s['avatar'] : undefined,
  };
}

export function rememberGuestSeat(seat: GuestSeat): void {
  writeTabStorage(SESSION_KEY, seat);
}

/**
 * Out of the room: the next reload doesn't go back to it. The words stay: a
 * host that ended the game may resume it, and the round goes on where it was.
 */
export function forgetGuestSeat(): void {
  removeTabStorage(SESSION_KEY);
}

/** The words saved for this very round in this room, if any. */
export function readGuestDraft(code: string, round: RoundKey): GuestDraft | null {
  const d = readTabStorage(DRAFT_KEY);
  if (!isRecord(d) || d['code'] !== code) return null;
  const { gameId, letter, roundIndex, answers, sent } = d;
  if (typeof roundIndex !== 'number') return null;
  if (!isWordMap(answers) || (sent !== null && !isWordMap(sent))) return null;
  const saved: RoundKey = {
    gameId: typeof gameId === 'string' ? gameId : null,
    // A reload can bring a new build: the one before it saved no letter.
    letter: typeof letter === 'string' ? letter : round.letter,
    roundIndex,
  };
  return isSameRound(saved, round) ? { code, ...saved, answers, sent } : null;
}

export function saveGuestDraft(draft: GuestDraft): void {
  writeTabStorage(DRAFT_KEY, draft);
}

/** The round's results are in, or the player left on purpose: its words are spent. */
export function forgetGuestDraft(): void {
  removeTabStorage(DRAFT_KEY);
}

/** A short id for this tab that survives its reloads (a second tab's device-id variant). */
export function tabId(): string {
  const saved = readTabStorage(TAB_KEY);
  // Bounded: it rides in the device id, which the host caps at 64 characters.
  if (typeof saved === 'string' && /^[\w-]{1,16}$/.test(saved)) return saved;
  const id = newId().slice(0, 8);
  writeTabStorage(TAB_KEY, id);
  return id;
}
