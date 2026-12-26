import { forgetGuestSeat } from './guestsession';
import { type HostRoom, reopenRoom, setActiveRoom } from './p2p';
import type { GameState } from './types';

/**
 * Putting a room on air from a screen. Opening one takes seconds, and the host
 * may have moved on by the time it is ready: it must then be closed instead of
 * staying live behind another screen, or replacing the room opened since.
 */

/** A phones-join game whose room can be opened again under its code. */
export function hasRoom(state: GameState): boolean {
  return state.settings.isRemote === true && state.settings.roomCode !== undefined;
}

/**
 * Make the opening room this device's live one. Null when the screen that
 * asked no longer wants it (checked before setActiveRoom, which closes the
 * previous room); rejects when the room couldn't be opened.
 */
export async function hostRoom(
  opening: Promise<HostRoom>,
  isStillWanted: () => boolean,
): Promise<HostRoom | null> {
  const room = await opening;
  if (!isStillWanted()) {
    room.close();
    return null;
  }
  // This tab hosts now: a reload must not take it back to a room it once joined.
  forgetGuestSeat();
  setActiveRoom(room);
  return room;
}

/**
 * Reopen a saved game's room under its old code, so the phones find their
 * seats. False when the caller moved on meanwhile and must not show the game.
 * A room that can't be reopened doesn't stop the game: the host can still end
 * the round alone.
 */
export async function reopenGameRoom(
  state: GameState,
  isStillWanted: () => boolean,
): Promise<boolean> {
  const { isRemote, roomCode } = state.settings;
  if (isRemote !== true || roomCode === undefined) return isStillWanted();
  const seats = state.players.map((p) => ({
    playerId: p.id,
    name: p.name,
    avatar: p.avatar,
    deviceId: p.deviceId,
  }));
  try {
    return (await hostRoom(reopenRoom(roomCode, seats), isStillWanted)) !== null;
  } catch (error) {
    console.error('Reopening the room failed', error);
    return isStillWanted();
  }
}
