import { type DBSchema, type IDBPDatabase, openDB } from 'idb';

import type { GameState, PlayerProfile, SaveSummary, StatsChange } from './types';

/** Words the app has confirmed over past games (dictionary hits, accepted votes). */
interface LearnedEntry {
  /** `${language}:${categoryId}` */
  key: string;
  language: string;
  categoryId: string;
  /** Normalized (trimmed, lowercased), deduplicated. */
  words: string[];
}

interface GameDB extends DBSchema {
  saves: {
    key: string;
    value: GameState;
    indexes: { updatedAt: number };
  };
  learned: {
    key: string;
    value: LearnedEntry;
  };
  profiles: {
    key: string;
    value: PlayerProfile;
  };
}

const DB_NAME = 'kategoria';
const STORE = 'saves';
const LEARNED_STORE = 'learned';
const PROFILE_STORE = 'profiles';

let dbPromise: Promise<IDBPDatabase<GameDB>> | null = null;

/**
 * The shared connection, opened on first use. One that failed to open or was
 * lost is forgotten, so the next call opens a new one instead of failing for
 * as long as the page stays open.
 */
function db(): Promise<IDBPDatabase<GameDB>> {
  if (!dbPromise) {
    const opening: Promise<IDBPDatabase<GameDB>> = openDB<GameDB>(DB_NAME, 3, {
      upgrade(database, oldVersion) {
        if (oldVersion < 1) {
          const store = database.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('updatedAt', 'updatedAt');
        }
        if (oldVersion < 2) {
          database.createObjectStore(LEARNED_STORE, { keyPath: 'key' });
        }
        if (oldVersion < 3) {
          database.createObjectStore(PROFILE_STORE, { keyPath: 'key' });
        }
      },
      // The browser dropped the connection (storage cleared, backend crash).
      terminated: () => {
        forget();
      },
      // Another tab runs a newer version: it can't upgrade while this is open.
      blocking: () => {
        forget();
        void opening.then((database) => {
          database.close();
        });
      },
    });
    const forget = (): void => {
      if (dbPromise === opening) dbPromise = null;
    };
    opening.catch(forget);
    dbPromise = opening;
  }
  return dbPromise;
}

function learnedKey(language: string, categoryId: string): string {
  return `${language}:${categoryId}`;
}

export async function getLearnedWords(language: string, categoryId: string): Promise<string[]> {
  const entry = await (await db()).get(LEARNED_STORE, learnedKey(language, categoryId));
  return entry?.words ?? [];
}

/** Add one normalized word to the persistent per-language/category list (idempotent). */
export async function addLearnedWord(
  language: string,
  categoryId: string,
  word: string,
): Promise<void> {
  const key = learnedKey(language, categoryId);
  const d = await db();
  const tx = d.transaction(LEARNED_STORE, 'readwrite');
  const store = tx.objectStore(LEARNED_STORE);
  const entry = (await store.get(key)) ?? { key, language, categoryId, words: [] };
  if (!entry.words.includes(word)) {
    entry.words.push(word);
    await store.put(entry);
  }
  await tx.done;
}

/** Everything learned so far, for export/inspection. */
export async function listLearnedWords(): Promise<LearnedEntry[]> {
  return (await db()).getAll(LEARNED_STORE);
}

/** Remove one learned word; drops the whole entry when it was the last word. */
export async function removeLearnedWord(
  language: string,
  categoryId: string,
  word: string,
): Promise<void> {
  const key = learnedKey(language, categoryId);
  const d = await db();
  const tx = d.transaction(LEARNED_STORE, 'readwrite');
  const store = tx.objectStore(LEARNED_STORE);
  const entry = await store.get(key);
  if (entry) {
    entry.words = entry.words.filter((w) => w !== word);
    if (entry.words.length === 0) await store.delete(key);
    else await store.put(entry);
  }
  await tx.done;
}

function profileKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

/** Profiles by most recently played. */
export async function listProfiles(): Promise<PlayerProfile[]> {
  const all = await (await db()).getAll(PROFILE_STORE);
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Remember (or refresh) a player's name + avatar when a game starts.
 * `avatar`: undefined leaves the remembered picture alone, null removes it.
 */
export async function touchProfile(name: string, avatar: string | null | undefined): Promise<void> {
  const key = profileKey(name);
  if (key === '') return;
  const d = await db();
  const existing = await d.get(PROFILE_STORE, key);
  const profile: PlayerProfile = existing ?? {
    key,
    name: name.trim(),
    gamesPlayed: 0,
    wins: 0,
    totalPoints: 0,
    updatedAt: 0,
  };
  profile.name = name.trim();
  if (avatar === null) delete profile.avatar;
  else if (avatar !== undefined) profile.avatar = avatar;
  profile.updatedAt = Date.now();
  await d.put(PROFILE_STORE, profile);
}

/** Apply a game's result (or a revived game's correction) to a player's lifetime stats. */
export async function recordGameResult(name: string, change: StatsChange): Promise<void> {
  const key = profileKey(name);
  if (key === '') return;
  const d = await db();
  const profile = await d.get(PROFILE_STORE, key);
  if (!profile) return; // only players saved at game start are tracked
  profile.gamesPlayed += change.games;
  profile.wins = Math.max(0, profile.wins + change.wins);
  profile.totalPoints = Math.max(0, profile.totalPoints + change.points);
  profile.updatedAt = Date.now();
  await d.put(PROFILE_STORE, profile);
}

/**
 * Store the game. Results another tab already recorded for it are kept when
 * this copy has none: a tab that loaded the game before it ended would erase
 * them, and the leaderboard would count the game again.
 */
export async function saveGame(state: GameState): Promise<void> {
  state.updatedAt = Date.now();
  const tx = (await db()).transaction(STORE, 'readwrite');
  const recordedResults = state.recordedResults ?? (await tx.store.get(state.id))?.recordedResults;
  const row = recordedResults === undefined ? state : { ...state, recordedResults };
  await Promise.all([tx.store.put(row), tx.done]);
}

export async function loadGame(id: string): Promise<GameState | undefined> {
  return (await db()).get(STORE, id);
}

export async function deleteGame(id: string): Promise<void> {
  await (await db()).delete(STORE, id);
}

export async function listSaves(): Promise<SaveSummary[]> {
  const all = await (await db()).getAll(STORE);
  return all
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((g) => ({
      id: g.id,
      updatedAt: g.updatedAt,
      playerNames: g.players.map((p) => p.name),
      roundsPlayed: g.rounds.filter((r) => r.phase === 'done').length,
      roundCount: g.settings.roundCount,
      isEndless: g.settings.isEndless === true,
      language: g.settings.language,
      status: g.status,
      isRemote: g.settings.isRemote === true,
    }));
}
