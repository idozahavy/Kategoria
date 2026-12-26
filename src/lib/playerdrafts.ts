/** Rules for the player rows of the setup screen, before they become a game's players. */

export interface PlayerDraft {
  id: string;
  name: string;
  avatar?: string;
  isBot?: boolean;
  /** Profile key of the saved player this row's picture was filled in from. */
  savedPictureOf?: string;
}

/** The key saved players are matched by: their name, whatever its case. */
export function draftKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

/**
 * Take a player off the list. The last person's row empties instead: robots
 * can't play alone, and nobody could type a name again.
 */
export function withoutPlayer(players: readonly PlayerDraft[], id: string): PlayerDraft[] {
  const others = players.filter((p) => p.id !== id);
  if (others.some((p) => p.isBot !== true)) return others;
  return players.map((p) => (p.id === id ? { id: p.id, name: '' } : p));
}

/**
 * What the player's saved profile should do with its picture (see
 * `touchProfile`): a new one replaces it, null removes it because the player
 * took off the one that came from there, undefined leaves it alone. Typing a
 * saved name without picking it must not cost that player their picture.
 */
export function pictureForProfile(draft: PlayerDraft): string | null | undefined {
  if (draft.avatar !== undefined) return draft.avatar;
  return draft.savedPictureOf === draftKey(draft.name) ? null : undefined;
}
