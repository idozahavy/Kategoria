import { type GuestInfo, roomCodeProblem, wireAvatar } from './p2p';
import { readTabStorage, removeTabStorage, writeTabStorage } from './tabstorage';

/**
 * The lobby this tab is hosting: before the first round there is no saved game
 * to restore, so a reload would leave the code on every phone leading nowhere.
 * Kept per tab, and only while the setup screen is open.
 */

const LOBBY_KEY = 'categories-lobby';

export interface SavedLobby {
  code: string;
  guests: GuestInfo[];
}

/**
 * Photos stay out: a few of them overflow the storage and nothing would be
 * remembered at all. Each phone sends its photo again when it comes back.
 */
export function rememberLobby(code: string, guests: readonly GuestInfo[]): void {
  writeTabStorage(LOBBY_KEY, {
    code,
    guests: guests.map(({ playerId, name, avatar, deviceId }) => ({
      playerId,
      name,
      deviceId,
      ...wireAvatar(avatar),
    })),
  });
}

export function forgetLobby(): void {
  removeTabStorage(LOBBY_KEY);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function readGuest(v: unknown): GuestInfo | null {
  if (!isRecord(v)) return null;
  const { playerId, name, avatar, deviceId } = v;
  if (typeof playerId !== 'string' || playerId === '') return null;
  if (typeof name !== 'string' || name === '') return null;
  return {
    playerId,
    name,
    avatar: typeof avatar === 'string' ? avatar : undefined,
    deviceId: typeof deviceId === 'string' ? deviceId : undefined,
  };
}

/** The lobby to reopen after a reload, or null when this tab wasn't hosting one. */
export function readSavedLobby(): SavedLobby | null {
  const saved = readTabStorage(LOBBY_KEY);
  if (!isRecord(saved)) return null;
  const { code, guests } = saved;
  if (typeof code !== 'string' || roomCodeProblem(code) !== null) return null;
  if (!Array.isArray(guests)) return null;
  return { code, guests: guests.map(readGuest).filter((g) => g !== null) };
}
