import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  forgetGuestDraft,
  forgetGuestSeat,
  readGuestDraft,
  readGuestSeat,
  rememberGuestSeat,
  saveGuestDraft,
  tabId,
} from './guestsession';

/** A Map-backed sessionStorage: Node has none. */
function stubSessionStorage(): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  });
  return store;
}

describe('guest seat', () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = stubSessionStorage();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('remembers the room and name; forgetting them keeps the words (the host may resume)', () => {
    expect(readGuestSeat()).toBeNull();
    rememberGuestSeat({ code: 'ABCD', name: 'Ida', avatar: '🦊' });
    expect(readGuestSeat()).toEqual({ code: 'ABCD', name: 'Ida', avatar: '🦊' });
    const round = { gameId: 'g-1', letter: 'A', roundIndex: 0 };
    saveGuestDraft({ code: 'ABCD', ...round, answers: { animal: 'ant' }, sent: null });
    forgetGuestSeat();
    expect(readGuestSeat()).toBeNull();
    expect(readGuestDraft('ABCD', round)?.answers).toEqual({ animal: 'ant' });
  });

  it('ignores a corrupt or incomplete entry', () => {
    store.set('categories-guest', '{not json');
    expect(readGuestSeat()).toBeNull();
    store.set('categories-guest', JSON.stringify({ code: 'ABCD' }));
    expect(readGuestSeat()).toBeNull();
    store.set('categories-guest', JSON.stringify({ code: '', name: 'Ida' }));
    expect(readGuestSeat()).toBeNull();
    store.set('categories-guest', JSON.stringify({ code: 'ABCD', name: 'Ida', avatar: 5 }));
    expect(readGuestSeat()).toEqual({ code: 'ABCD', name: 'Ida', avatar: undefined });
  });

  it('works without storage at all (private mode)', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    });
    expect(() => {
      rememberGuestSeat({ code: 'ABCD', name: 'Ida' });
      forgetGuestSeat();
    }).not.toThrow();
    expect(readGuestSeat()).toBeNull();
  });
});

describe('guest draft', () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = stubSessionStorage();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const round = { gameId: 'g-1', letter: 'A', roundIndex: 1 };

  it("returns the words only for the same room's same round of the same game", () => {
    const draft = { code: 'ABCD', ...round, answers: { animal: 'ant' }, sent: null };
    saveGuestDraft(draft);
    expect(readGuestDraft('ABCD', round)).toEqual(draft);
    expect(readGuestDraft('ABCD', { ...round, roundIndex: 2 })).toBeNull();
    expect(readGuestDraft('ABCD', { ...round, letter: 'B' })).toBeNull();
    expect(readGuestDraft('ABCD', { ...round, gameId: 'g-2' })).toBeNull(); // the rematch
    expect(readGuestDraft('WXYZ', round)).toBeNull();
  });

  it('matches without a game id when the host or the saved draft comes from an old build', () => {
    saveGuestDraft({ code: 'ABCD', ...round, answers: { animal: 'ant' }, sent: null });
    expect(readGuestDraft('ABCD', { letter: 'A', roundIndex: 1 })).not.toBeNull();
    expect(readGuestDraft('ABCD', { letter: 'B', roundIndex: 1 })).toBeNull();
    // Saved by the build before letters were: a reload brought the new one.
    const old = { code: 'ABCD', roundIndex: 1, answers: { animal: 'ant' }, sent: null };
    store.set('categories-guest-draft', JSON.stringify(old));
    expect(readGuestDraft('ABCD', round)?.answers).toEqual({ animal: 'ant' });
    expect(readGuestDraft('ABCD', { ...round, roundIndex: 0 })).toBeNull();
  });

  it('keeps what was already sent, so a rejoin can resend it', () => {
    const sent = { animal: 'ant', food: 'apple' };
    saveGuestDraft({ code: 'ABCD', ...round, answers: sent, sent });
    expect(readGuestDraft('ABCD', round)?.sent).toEqual(sent);
  });

  it('drops a draft whose words are not all strings', () => {
    const saved = { code: 'ABCD', ...round };
    store.set(
      'categories-guest-draft',
      JSON.stringify({ ...saved, answers: { animal: 3 }, sent: null }),
    );
    expect(readGuestDraft('ABCD', round)).toBeNull();
    store.set('categories-guest-draft', JSON.stringify({ ...saved, answers: {}, sent: ['ant'] }));
    expect(readGuestDraft('ABCD', round)).toBeNull();
  });

  it("a round's results spend its draft", () => {
    const sent = { animal: 'ant' };
    saveGuestDraft({ code: 'ABCD', ...round, answers: sent, sent });
    forgetGuestDraft();
    expect(readGuestDraft('ABCD', round)).toBeNull();
  });
});

describe('tab id', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is short and stays the same across reloads of one tab', () => {
    const store = stubSessionStorage();
    const id = tabId();
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(tabId()).toBe(id);
    store.clear(); // another tab
    expect(tabId()).not.toBe(id);
  });
});
