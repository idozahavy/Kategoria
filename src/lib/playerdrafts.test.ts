import { describe, expect, it } from 'vitest';

import { pictureForProfile, type PlayerDraft, withoutPlayer } from './playerdrafts';

const ada: PlayerDraft = { id: 'a', name: 'Ada', avatar: '🦊', savedPictureOf: 'ada' };
const ben: PlayerDraft = { id: 'b', name: 'Ben' };
const robot: PlayerDraft = { id: 'r', name: 'Robot', avatar: '🤖', isBot: true };

describe('withoutPlayer', () => {
  it('takes a player off the list', () => {
    expect(withoutPlayer([ada, ben, robot], 'a')).toEqual([ben, robot]);
    expect(withoutPlayer([ada, robot], 'r')).toEqual([ada]);
  });

  it('empties the last person’s row instead of leaving only robots', () => {
    expect(withoutPlayer([ada, robot], 'a')).toEqual([{ id: 'a', name: '' }, robot]);
    expect(withoutPlayer([ada], 'a')).toEqual([{ id: 'a', name: '' }]);
  });
});

describe('pictureForProfile', () => {
  it('stores the picture the player has', () => {
    expect(pictureForProfile(ada)).toBe('🦊');
  });

  it('removes the saved picture when the player took it off', () => {
    expect(pictureForProfile({ ...ada, avatar: undefined })).toBeNull();
  });

  it('leaves the saved picture alone when the name was only typed', () => {
    expect(pictureForProfile({ id: 'a', name: 'Ada' })).toBeUndefined();
  });

  it('leaves another player’s picture alone when the row was renamed', () => {
    expect(pictureForProfile({ ...ada, avatar: undefined, name: 'Ben' })).toBeUndefined();
  });
});
