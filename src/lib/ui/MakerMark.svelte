<script lang="ts">
  /**
   * The maker's mark: the "IDO." letters, black on the light theme and white on
   * the dark one, with no tile and no border. Not a link. The caller places it.
   */
  import blackLetters from '../../assets/ido-letters-black.svg';
  import whiteLetters from '../../assets/ido-letters-white.svg';
  import { theme } from '../theme';

  /** A name, the same in every language. */
  const LABEL = 'Made by IDO';
</script>

<img src={$theme === 'dark' ? whiteLetters : blackLetters} width="42" height="14" alt={LABEL} />

<style>
  img {
    display: block;
  }
</style>
