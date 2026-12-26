<script lang="ts">
  import { onMount } from 'svelte';

  import { trackScreen } from './lib/analytics';
  import { loadGame } from './lib/db';
  import { screenForGame } from './lib/game';
  import { readGuestSeat } from './lib/guestsession';
  import { reopenGameRoom } from './lib/hosting';
  import { pack, persistLanguage, t, uiLanguage } from './lib/i18n';
  import { readSavedLobby } from './lib/lobby';
  import { getActiveRoom, onActiveRoomStatus, type RoomStatus } from './lib/p2p';
  import { isWorthRestoring, persistActiveGame, readActiveGameId } from './lib/session';
  import { game, hasSaveProblem, screen } from './lib/stores';
  import { theme } from './lib/theme';
  import Button from './lib/ui/Button.svelte';
  import Modal from './lib/ui/Modal.svelte';
  import { keepScreenOn } from './lib/wakelock';
  import Home from './screens/Home.svelte';
  import HowTo from './screens/HowTo.svelte';
  import Join from './screens/Join.svelte';
  import Leaderboard from './screens/Leaderboard.svelte';
  import LearnedWords from './screens/LearnedWords.svelte';
  import NewGame from './screens/NewGame.svelte';
  import Resume from './screens/Resume.svelte';
  import Review from './screens/Review.svelte';
  import Round from './screens/Round.svelte';
  import Scoreboard from './screens/Scoreboard.svelte';

  // Keep <html dir/lang> in sync with the active language (RTL support),
  // and remember the choice across visits.
  $effect(() => {
    document.documentElement.dir = $pack.dir;
    document.documentElement.lang = $pack.code;
    persistLanguage($uiLanguage);
  });

  // Each screen counts as a page view (the app has no router or URLs).
  // Held back until the cold-start landing screen is settled: `onMount` may
  // redirect straight to `join` (?join=CODE) or restore a saved game, and the
  // transient 'home' in between is not a screen anyone saw. Back-press returns
  // to Home for real, so those views stay counted.
  let screenTrackingReady = $state(false);
  $effect(() => {
    if (screenTrackingReady) trackScreen($screen);
  });

  // Apply the theme (tokens switch on [data-theme="dark"]).
  $effect(() => {
    document.documentElement.dataset.theme = $theme;
  });

  // Hosting a phones-join game, this screen is the shared "TV" — scale it up
  // so letter, timer and scores read from across the room.
  const tvMode = $derived(
    $game?.settings.isRemote === true &&
      ($screen === 'round' || $screen === 'review' || $screen === 'scoreboard'),
  );

  /** Hosting a room: whether phones can reach it right now (null while no room is hosted). */
  let roomStatus = $state<RoomStatus | null>(null);
  /** Back while hosting asks first: Home would end the room for every phone. */
  let isLeaveConfirmOpen = $state(false);

  function leaveHostedGame(): void {
    isLeaveConfirmOpen = false;
    screen.set('home'); // Home closes the room; the game itself stays resumable
  }

  const restoreGameId = readActiveGameId();
  /**
   * The saved game is loading and its room reopening, which can take seconds.
   * Until that settles the record stays: a second reload must find it too.
   */
  let isRestoring = $state(restoreGameId !== null);

  // Remember which game is on screen, so a reload lands back in it.
  $effect(() => {
    if (!isRestoring) persistActiveGame($screen, $game);
  });

  /** The player went somewhere while the restore was still under way: it is off. */
  let hasLeftLanding = false;
  $effect(() => {
    if ($screen !== 'home') hasLeftLanding = true;
  });

  /** Reload/tab-restore mid-game: load the save and jump back to its screen. */
  async function restoreActiveGame(id: string): Promise<void> {
    const isStillWanted = (): boolean => !hasLeftLanding;
    try {
      const loaded = await loadGame(id);
      if (!loaded || !isWorthRestoring(loaded) || !isStillWanted()) return;
      if (!(await reopenGameRoom(loaded, isStillWanted))) return;
      game.set(loaded);
      screen.set(screenForGame(loaded));
    } catch (error) {
      // Storage failed — stay on the home screen.
      console.error('Restoring the game on screen failed', error);
    } finally {
      isRestoring = false;
      // Whichever way the restore ended, the landing screen is now final.
      screenTrackingReady = true;
    }
  }

  // The app has no router, so the browser back button would leave the page
  // entirely (jarring mid-game, especially back-swipes on touch). Keep one
  // sentinel entry so back returns to the Home screen instead — any running
  // game is already autosaved and reachable via Resume.
  onMount(() => {
    // Opened from a scanned QR code (?join=CODE) — jump straight to joining.
    // A tab still seated in a phones-join room rejoins it; that beats a saved
    // hosted game, which belongs to whichever tab hosted it. A tab that was
    // hosting a lobby goes back to it (the setup screen reopens the room).
    let restorePending = false;
    if (new URLSearchParams(location.search).get('join') !== null) screen.set('join');
    else if (readGuestSeat() !== null) screen.set('join');
    else if (readSavedLobby() !== null) screen.set('new-game');
    else if (restoreGameId !== null) {
      restorePending = true;
      void restoreActiveGame(restoreGameId);
    }
    // A pending restore does both itself once it settles.
    if (!restorePending) {
      isRestoring = false;
      screenTrackingReady = true;
    }
    history.pushState({ inApp: true }, '');
    const onPop = (): void => {
      // Without the search: the entry gone back to may be the scanned QR link,
      // and a later reload would open that room again.
      history.pushState({ inApp: true }, '', location.pathname);
      // Android's back gesture is one swipe away from ending everyone's game.
      if (getActiveRoom() !== null) {
        isLeaveConfirmOpen = true;
        return;
      }
      screen.set('home');
    };
    window.addEventListener('popstate', onPop);
    onActiveRoomStatus((status) => {
      roomStatus = status;
      // A host screen that sleeps drops the room off the broker.
      keepScreenOn('host', status !== null);
    });
    return () => {
      window.removeEventListener('popstate', onPop);
      onActiveRoomStatus(null);
    };
  });
</script>

<main class="shell" class:tv={tvMode}>
  {#if roomStatus === 'offline'}
    <p class="status-banner room-banner" role="status">📶 {$t('room.offline')}</p>
  {/if}
  {#if $hasSaveProblem}
    <p class="status-banner" role="status">⚠️ {$t('save.failed')}</p>
  {/if}
  {#if $screen === 'home'}
    <Home />
  {:else if $screen === 'new-game'}
    <NewGame />
  {:else if $screen === 'join'}
    <Join />
  {:else if $screen === 'resume'}
    <Resume />
  {:else if $screen === 'round'}
    <Round />
  {:else if $screen === 'review'}
    <Review />
  {:else if $screen === 'scoreboard'}
    <Scoreboard />
  {:else if $screen === 'learned'}
    <LearnedWords />
  {:else if $screen === 'leaderboard'}
    <Leaderboard />
  {:else if $screen === 'how-to'}
    <HowTo />
  {/if}
</main>

<Modal open={isLeaveConfirmOpen} onclose={() => (isLeaveConfirmOpen = false)}>
  <p class="modal-text">{$t('room.leaveConfirm')}</p>
  <div class="modal-actions">
    <Button variant="secondary" block onclick={() => (isLeaveConfirmOpen = false)}
      >{$t('common.cancel')}</Button
    >
    <Button variant="danger" block onclick={leaveHostedGame}>{$t('room.leave')}</Button>
  </div>
</Modal>

<style>
  .status-banner {
    background: var(--color-warning);
    color: var(--color-on-warning);
    border-radius: var(--radius-md);
    padding-block: var(--space-2);
    padding-inline: var(--space-3);
    font-size: var(--font-size-body);
    font-weight: var(--font-weight-subheading);
    text-align: center;
    text-wrap: balance;
  }
  .modal-text {
    font-weight: var(--font-weight-subheading);
    margin-block-end: var(--space-4);
  }
  .modal-actions {
    display: flex;
    gap: var(--space-3);
  }
  .shell {
    --tv-scale: 1;
    inline-size: 100%;
    max-inline-size: 480px;
    /* `zoom` scales the shell's own box, so a flat 100dvh would make the
       document 1.3x the viewport tall on the TV shell no matter how little
       content there is. Divide it back out. */
    min-block-size: calc(100dvh / var(--tv-scale));
    display: flex;
    flex-direction: column;
    padding: var(--space-4);
    gap: var(--space-4);
  }
  .shell.tv {
    max-inline-size: 560px;
    /* design-ignore: provisional shared-screen scale — real TV type tokens are an open design question */
    --tv-scale: 1.3;
    zoom: var(--tv-scale);
  }
  /* Hosting from a phone: the device *is* the small screen, so don't zoom. */
  @media (max-width: 600px) {
    .shell.tv {
      --tv-scale: 1;
    }
  }
</style>
