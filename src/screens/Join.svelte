<script lang="ts">
  import { onDestroy } from 'svelte';

  import { AVATAR_EMOJI, fileToAvatar } from '../lib/avatar';
  import { invalidReason, matchesLetter } from '../lib/game';
  import {
    createDraftSender,
    gameIdOf,
    isSameRound,
    takeUpRound,
    type Words,
  } from '../lib/guestround';
  import {
    forgetGuestDraft,
    forgetGuestSeat,
    readGuestDraft,
    readGuestSeat,
    rememberGuestSeat,
    saveGuestDraft,
  } from '../lib/guestsession';
  import { t } from '../lib/i18n';
  import {
    type GuestSession,
    type HostMessage,
    joinRoom,
    MAX_ANSWER_LENGTH,
    normalizeRoomCode,
    PING_INTERVAL_MS,
    type RoomCodeProblem,
    roomCodeProblem,
  } from '../lib/p2p';
  import { hasCamera, roomCodeFromScan, startQrScan } from '../lib/qrscan';
  import {
    type Connecting,
    isRefusal,
    type LinkPhase,
    startJoining,
    startReconnecting,
  } from '../lib/reconnect';
  import { resultsText, shareText } from '../lib/share';
  import { playFanfare, vibrate } from '../lib/sound';
  import { screen } from '../lib/stores';
  import { TIME_UP_BUZZ, timerBuzz } from '../lib/timer';
  import type { AnswerStatus } from '../lib/types';
  import AnswerRow from '../lib/ui/AnswerRow.svelte';
  import Avatar from '../lib/ui/Avatar.svelte';
  import Button from '../lib/ui/Button.svelte';
  import Card from '../lib/ui/Card.svelte';
  import Confetti from '../lib/ui/Confetti.svelte';
  import LetterTile from '../lib/ui/LetterTile.svelte';
  import Modal from '../lib/ui/Modal.svelte';
  import ScoreRow from '../lib/ui/ScoreRow.svelte';
  import Spinner from '../lib/ui/Spinner.svelte';
  import TextInput from '../lib/ui/TextInput.svelte';
  import TimerPill from '../lib/ui/TimerPill.svelte';
  import TopBar from '../lib/ui/TopBar.svelte';
  import WinnerHero from '../lib/ui/WinnerHero.svelte';
  import type { VoteChoice } from '../lib/vote';
  import { keepScreenOn } from '../lib/wakelock';

  type GuestPhase =
    | 'form'
    | 'connecting'
    | 'lobby'
    | 'entry'
    | 'waiting'
    | 'vote'
    /** A vote on the guest's own word: shown, but not theirs to decide. */
    | 'vote-own'
    | 'voted'
    | 'results'
    | 'scores'
    /** The connection dropped mid-game; retrying on its own. */
    | 'reconnecting'
    | 'error';
  type RoundMsg = Extract<HostMessage, { type: 'round' }>;
  type VoteMsg = Extract<HostMessage, { type: 'vote' }>;
  type ResultsMsg = Extract<HostMessage, { type: 'results' }>;
  type ScoresMsg = Extract<HostMessage, { type: 'scores' }>;

  let phase = $state<GuestPhase>('form');
  let code = $state('');
  let name = $state('');
  let avatar = $state<string | undefined>(undefined);
  let codeError = $state('');
  let nameError = $state('');
  let errorKey = $state('join.error.network');
  let avatarPickerOpen = $state(false);
  let avatarFileInput: HTMLInputElement | undefined = $state();
  const canScan = hasCamera();
  let scannerOpen = $state(false);
  let scanFailed = $state(false);
  let scanVideo: HTMLVideoElement | undefined = $state();

  let session: GuestSession | null = null;
  let roster = $state<string[]>([]);
  /** Our seat in the room — highlights our own rows in the round results. */
  let playerId = $state('');
  // Standings rows carry names only; the host may have renamed a clash ("Maya 2"),
  // so the name this phone plays under comes from its own answers when known.
  let myName = $state('');

  // Remember who/where this tab joined so a reload (or dropped connection)
  // can jump straight back into the running game — the host keeps the seat.
  const savedSeat = readGuestSeat();
  if (savedSeat !== null) {
    code = savedSeat.code;
    name = savedSeat.name;
    avatar = savedSeat.avatar;
  }
  // Arrived by scanning the host's QR code — the room code rides in the URL.
  const scannedCode = new URLSearchParams(location.search).get('join');
  if (scannedCode !== null && scannedCode !== '') code = scannedCode;
  // Consume the param: a later reload should land wherever the player left off,
  // not be dragged back to the join screen (the code stays prefilled above).
  if (scannedCode !== null) history.replaceState(history.state, '', location.pathname);
  // This tab is still seated in that room (a reload, or back to Home and in
  // again): rejoin right away instead of asking for the code and name again.
  // A scanned code for a different room means a new join instead.
  const shouldRejoin =
    savedSeat !== null &&
    (scannedCode === null ||
      scannedCode === '' ||
      normalizeRoomCode(scannedCode) === savedSeat.code);

  let round = $state<RoundMsg | null>(null);
  /** The results of `round` came in: the same letter and index again is a new round. */
  let isRoundSpent = false;
  let vote = $state<VoteMsg | null>(null);
  let results = $state<ResultsMsg | null>(null);
  let scores = $state<ScoresMsg | null>(null);
  // Votes already cast, by vote id. One tapped into a dying link never arrived,
  // so it is sent again when the host replays that vote.
  const castVotes = new Map<string, VoteChoice>();
  let answers = $state<Words>({});
  /** The words last sent as this round's answers; null while still typing. */
  let sentAnswers = $state.raw<Words | null>(null);
  const isSubmitted = $derived(sentAnswers !== null);
  let timeLeft = $state<number | null>(null);
  // Wall-clock anchor for the countdown, so a throttled background tab
  // doesn't slow the timer down (the host's clock keeps running regardless).
  let roundReceivedAt = 0;

  // Heartbeat, so the host can tell a phone that is still here from one whose
  // tab or network died — the connection itself rarely closes promptly.
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  function startPing(): void {
    stopPing();
    pingTimer = setInterval(() => {
      session?.send({ type: 'ping' });
    }, PING_INTERVAL_MS);
  }

  function stopPing(): void {
    if (pingTimer !== null) clearInterval(pingTimer);
    pingTimer = null;
  }

  /** Joining, or getting back in: never more than one of these at a time. */
  let connecting: Connecting | null = null;
  /** This device has a seat in the room it is connecting to (it isn't joining for the first time). */
  let hasSeat = false;
  /** Reconnecting takes long enough to say what helps. */
  let isReconnectSlow = $state(false);

  function stopConnecting(isLeaving: boolean): void {
    connecting?.cancel(isLeaving);
    connecting = null;
  }

  /** Let go of the live connection, if any. Leaving gives up the seat, closing keeps it. */
  function dropSession(isLeaving: boolean): void {
    stopPing();
    drafts.cancel();
    session?.onClose(null);
    if (isLeaving) session?.leave();
    else session?.close();
    session = null;
  }

  onDestroy(() => {
    // Off this screen the seat stays ours to come back to, once we have one.
    stopConnecting(!hasSeat);
    dropSession(false);
    keepScreenOn('guest', false);
  });

  /** The host closed the room: there is nothing to reconnect to. */
  let isEnded = $state(false);
  /** A phone left on the final scores waits this long for "Play again" before it may sleep. */
  const SCORES_AWAKE_MS = 3 * 60_000;

  // In a room, the phone stays awake: one that sleeps misses the round.
  $effect(() => {
    if (phase === 'scores') keepScreenOn('guest', !isEnded, SCORES_AWAKE_MS);
    else keepScreenOn('guest', phase !== 'form' && phase !== 'error');
  });

  /** What the code field says about a code that can't be a room code. */
  const CODE_PROBLEM_KEYS: Record<RoomCodeProblem, string> = {
    empty: 'join.error.emptyCode',
    letters: 'join.error.codeLetters',
    length: 'join.error.codeLength',
  };

  /** The message for a join the room refused or never answered. */
  function joinErrorKey(e: unknown): string {
    if (e instanceof Error && e.message === 'not-found') return 'join.error.notFound';
    if (e instanceof Error && e.message === 'started') return 'join.error.started';
    if (e instanceof Error && e.message === 'full') return 'join.error.full';
    return 'join.error.network';
  }

  function showError(key: string): void {
    errorKey = key;
    phase = 'error';
    isLeaveConfirmOpen = false;
  }

  /** Every word as the host accepts it. */
  function wordsToSend(): Words {
    return Object.fromEntries(
      Object.entries(answers).map(([id, w]) => [id, w.slice(0, MAX_ANSWER_LENGTH)]),
    );
  }

  /** The words typed so far go ahead of the final ones, in case this phone is gone by then. */
  const drafts = createDraftSender(() => {
    const r = round;
    if (!session || !r || phase !== 'entry' || isSubmitted) return;
    session.send({
      type: 'draft',
      ...gameIdOf(r),
      roundIndex: r.roundIndex,
      answers: wordsToSend(),
    });
  });

  function typeWord(categoryId: string, word: string): void {
    answers[categoryId] = word;
    drafts.schedule();
  }

  /**
   * A round, new or replayed (we reconnected, or the host reloaded). Words
   * this phone already has for it, in memory or saved before a reload, are
   * kept, and a sent sheet doesn't open again.
   */
  function takeRound(msg: RoundMsg): void {
    const isReplay = round !== null && !isRoundSpent && isSameRound(round, msg);
    const held = isReplay
      ? { answers, sent: sentAnswers }
      : readGuestDraft(normalizeRoomCode(code), msg);
    const next = takeUpRound(msg.seconds, held);
    drafts.cancel();
    round = msg;
    isRoundSpent = false;
    roundReceivedAt = Date.now();
    if (!isReplay) answers = { ...next.answers };
    sentAnswers = next.sent;
    phase = 'entry';
    if (next.action === 'resend') sendAnswers();
    else if (next.action === 'send') submitAnswers();
    else if (next.action === 'draft') drafts.sendNow();
  }

  function handleMessage(msg: HostMessage): void {
    if (msg.type === 'roster') {
      roster = msg.names;
    } else if (msg.type === 'round') {
      takeRound(msg);
    } else if (msg.type === 'closed') {
      // Too late to type or send: the words are being checked.
      drafts.cancel();
      phase = 'waiting';
    } else if (msg.type === 'vote') {
      vote = msg;
      const choice = castVotes.get(msg.voteId);
      if (msg.ownerIds.includes(playerId)) {
        phase = 'vote-own';
      } else if (choice === undefined) {
        phase = 'vote';
      } else {
        session?.send({ type: 'vote', voteId: msg.voteId, choice });
        phase = 'voted';
      }
    } else if (msg.type === 'stop') {
      // The round is ending: whatever is typed counts, like when the clock runs out.
      if (phase === 'entry' && round?.roundIndex === msg.roundIndex) submitAnswers();
    } else if (msg.type === 'results') {
      forgetGuestDraft();
      isRoundSpent = true;
      results = msg;
      const mine = msg.categories.flatMap((c) => c.answers).find((a) => a.playerId === playerId);
      if (mine) myName = mine.name;
      phase = 'results';
    } else if (msg.type === 'scores') {
      forgetGuestDraft();
      isRoundSpent = true;
      isLeaveConfirmOpen = false;
      // A replay after a reconnect doesn't celebrate twice.
      if (phase !== 'scores' && msg.rows.some((r) => r.isWinner)) {
        playFanfare();
        vibrate(200);
      }
      scores = msg;
      phase = 'scores';
    } else if (msg.type === 'ended') {
      isEnded = true;
      hasSeat = false;
      forgetGuestSeat(); // but not the words: the host may resume the game
      dropSession(false);
      // Final scores stay up even when the host closes the room afterwards.
      if (phase !== 'scores') showError('join.error.hostLeft');
    }
  }

  /** Final standings as a chat message (share sheet on phones, clipboard elsewhere). */
  let shareNote = $state('');
  async function shareResults(): Promise<void> {
    if (!scores) return;
    const text = resultsText(
      $t('share.heading'),
      scores.rows.map((r) => ({ name: r.name, score: r.score, isWinner: r.isWinner })),
      `${location.origin}${location.pathname}`,
    );
    const outcome = await shareText(text);
    if (outcome === 'copied') shareNote = $t('share.copied');
    else if (outcome === 'failed') shareNote = $t('share.failed');
    else shareNote = '';
  }

  /** Take over a fresh connection: messages, heartbeat, and drop handling. */
  function wireSession(s: GuestSession): void {
    session = s;
    playerId = s.playerId;
    if (myName === '') myName = name.trim();
    hasSeat = true;
    isEnded = false;
    rememberGuestSeat({ code: normalizeRoomCode(code), name: name.trim(), avatar });
    s.onMessage(handleMessage);
    s.onClose(() => {
      stopPing();
      drafts.cancel();
      session = null;
      if (phase !== 'error' && phase !== 'form') reconnect();
    });
    startPing();
  }

  const connect = (signal: AbortSignal): Promise<GuestSession> =>
    joinRoom(code, name.trim(), avatar, signal);

  function linkPhaseOf(p: GuestPhase): LinkPhase {
    if (p === 'vote-own' || p === 'voted') return 'vote';
    if (p === 'form' || p === 'connecting' || p === 'reconnecting' || p === 'error') return 'lobby';
    return p;
  }

  /**
   * A dropped connection (flaky Wi-Fi, the host reloading) retries on its own.
   * The same device reclaims its seat, and the host replays the current
   * screen. The final scores stay up meanwhile: the player only needs the link
   * for "Play again".
   */
  function reconnect(): void {
    const resumeAt = phase === 'reconnecting' || phase === 'connecting' ? 'lobby' : phase;
    const isQuiet = resumeAt === 'scores';
    stopConnecting(false);
    isReconnectSlow = false;
    if (!isQuiet) phase = 'reconnecting';
    connecting = startReconnecting(
      {
        connect,
        onSlow: () => (isReconnectSlow = true),
        onJoined: (s) => {
          connecting = null;
          wireSession(s);
          // Back where we were until the host's replay says otherwise.
          phase = resumeAt;
        },
        onGiveUp: (e) => {
          connecting = null;
          if (isRefusal(e)) {
            hasSeat = false;
            forgetGuestSeat();
          }
          if (!isQuiet) {
            showError(isRefusal(e) ? 'join.error.started' : 'join.error.disconnected');
          }
        },
      },
      linkPhaseOf(resumeAt),
    );
  }

  function join(): void {
    const problem = roomCodeProblem(code);
    codeError = problem === null ? '' : $t(CODE_PROBLEM_KEYS[problem]);
    nameError = name.trim() === '' ? $t('join.error.emptyName') : '';
    if (codeError !== '' || nameError !== '') return;
    stopConnecting(false);
    hasSeat = false;
    phase = 'connecting';
    connecting = startJoining(
      {
        connect,
        onJoined: (s) => {
          connecting = null;
          wireSession(s);
          phase = 'lobby';
        },
        onGiveUp: (e) => {
          connecting = null;
          showError(joinErrorKey(e));
        },
      },
      { isRejoin: false },
    );
  }

  /**
   * Back into the room this tab was seated in. The host hands the same seat
   * back and replays the current screen. The host may be reloading too, so one
   * "no such room" proves nothing; only after a while does the filled-in form
   * come back. The seat and words stay remembered unless the room refused us.
   */
  function rejoin(): void {
    hasSeat = true;
    phase = 'connecting';
    connecting = startJoining(
      {
        connect,
        onRetry: () => (phase = 'reconnecting'),
        onSlow: () => (isReconnectSlow = true),
        onJoined: (s) => {
          connecting = null;
          wireSession(s);
          phase = 'lobby'; // until the host's replay says where the game is
        },
        onGiveUp: (e) => {
          connecting = null;
          hasSeat = false;
          if (isRefusal(e)) forgetGuestSeat();
          codeError = $t(joinErrorKey(e));
          phase = 'form';
        },
      },
      { isRejoin: true },
    );
  }

  // Keep this round's words in the tab, so a reload rejoins with them.
  $effect(() => {
    const r = round;
    if (!r || (phase !== 'entry' && phase !== 'waiting')) return;
    saveGuestDraft({
      code: normalizeRoomCode(code),
      ...gameIdOf(r),
      letter: r.letter,
      roundIndex: r.roundIndex,
      answers: { ...answers },
      sent: sentAnswers,
    });
  });

  function submitAnswers(): void {
    if (!session || !round || isSubmitted) return;
    sentAnswers = wordsToSend();
    sendAnswers();
  }

  /** Send, or resend: the host may have missed the first time, and twice is harmless. */
  function sendAnswers(): void {
    const r = round;
    if (!session || !r || sentAnswers === null) return;
    drafts.cancel();
    session.send({
      type: 'answers',
      ...gameIdOf(r),
      roundIndex: r.roundIndex,
      answers: sentAnswers,
    });
    phase = 'waiting';
  }

  /** A tap meant for the last word must not decide the next one. */
  const VOTE_GUARD_MS = 500;
  let isVoteReady = $state(false);
  const openVoteId = $derived(phase === 'vote' && vote ? vote.voteId : null);
  $effect(() => {
    isVoteReady = false;
    if (openVoteId === null) return;
    const timer = setTimeout(() => (isVoteReady = true), VOTE_GUARD_MS);
    return () => {
      clearTimeout(timer);
    };
  });

  function castVote(choice: VoteChoice): void {
    const v = vote;
    if (!session || !v || phase !== 'vote' || !isVoteReady) return;
    castVotes.set(v.voteId, choice);
    session.send({ type: 'vote', voteId: v.voteId, choice });
    phase = 'voted';
  }

  /** Enter hops to the next category's input; on the last one it sends the words. */
  function onAnswerKeydown(e: KeyboardEvent, index: number): void {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (index >= (round?.categories.length ?? 0) - 1) {
      submitAnswers();
      return;
    }
    const inputs = document.querySelectorAll<HTMLInputElement>('.cards .inp');
    inputs[index + 1]?.focus();
  }

  // Local countdown mirroring the host's; auto-sends when it runs out.
  // Wall-clock based, anchored to when the round message arrived.
  $effect(() => {
    const seconds = phase === 'entry' ? (round?.seconds ?? null) : null;
    if (!seconds) {
      timeLeft = null;
      return;
    }
    const startedAt = roundReceivedAt;
    const total = round?.totalSeconds ?? seconds;
    let lastBuzzAt: number | null = null;
    const tick = (): void => {
      const left = seconds - Math.floor((Date.now() - startedAt) / 1000);
      timeLeft = Math.max(left, 0);
      const buzz = timerBuzz(left, total);
      if (buzz > 0 && lastBuzzAt !== left) vibrate(buzz);
      lastBuzzAt = left;
      if (left <= 0) {
        clearInterval(id);
        vibrate(TIME_UP_BUZZ);
        submitAnswers();
      }
    };
    const id = setInterval(tick, 1000);
    tick();
    return () => {
      clearInterval(id);
    };
  });

  /** The back arrow asks first while there is a game to drop out of. */
  let isLeaveConfirmOpen = $state(false);
  const ASK_BEFORE_LEAVING: readonly GuestPhase[] = [
    'entry',
    'waiting',
    'vote',
    'vote-own',
    'voted',
    'results',
  ];

  function onBack(): void {
    if (ASK_BEFORE_LEAVING.includes(phase)) isLeaveConfirmOpen = true;
    else leave();
  }

  function leave(): void {
    stopConnecting(true);
    dropSession(true);
    forgetGuestSeat();
    forgetGuestDraft();
    screen.set('home');
  }

  function retry(): void {
    stopConnecting(false);
    dropSession(false);
    phase = 'form';
  }

  function pickAvatar(a: string | undefined): void {
    avatar = a;
    avatarPickerOpen = false;
  }

  async function onAvatarFile(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const picked = await fileToAvatar(file);
    if (picked !== null) pickAvatar(picked);
  }

  function openScanner(): void {
    scanFailed = false;
    scannerOpen = true;
  }

  function onScanned(text: string): void {
    const scanned = roomCodeFromScan(text);
    if (scanned === '') return;
    code = scanned;
    codeError = '';
    scannerOpen = false;
    // Name already filled in? Then the scan is the last tap needed.
    if (name.trim() !== '') join();
  }

  // Run the camera only while the scanner modal is showing its <video>;
  // closing the modal (or leaving the screen) releases the camera.
  $effect(() => {
    const video = scanVideo;
    if (!scannerOpen || !video) return;
    let stop: (() => void) | null = null;
    let cancelled = false;
    startQrScan(video, onScanned)
      .then((s) => {
        if (cancelled) s();
        else stop = s;
      })
      .catch((e: unknown) => {
        console.error('Camera unavailable', e);
        scanFailed = true;
      });
    return () => {
      cancelled = true;
      stop?.();
    };
  });

  function roundTitleFor(index: number, count: number): string {
    return $t('round.title')
      .replace('{n}', String(index + 1))
      .replace('{total}', count === 0 ? '∞' : String(count));
  }

  const roundTitle = $derived(round ? roundTitleFor(round.roundIndex, round.roundCount) : '');
  const resultsTitle = $derived(
    results ? roundTitleFor(results.roundIndex, results.roundCount) : '',
  );
  /** "Join a game" only until the game is on; then the header follows it. */
  const headerTitle = $derived.by(() => {
    // Reconnecting mid-game keeps the round's title: the player is still in it.
    if ((phase === 'entry' || phase === 'waiting' || phase === 'reconnecting') && round) {
      return roundTitle;
    }
    if (phase === 'vote' || phase === 'vote-own' || phase === 'voted') return $t('review.title');
    if (phase === 'results' && results) return resultsTitle;
    if (phase === 'scores') return $t('score.title');
    return $t('join.title');
  });
  const voteQuestion = $derived(
    vote
      ? $t('review.vote.question')
          .replace('{word}', vote.word)
          .replace('{category}', vote.category.label)
      : '',
  );

  function statusLabel(status: AnswerStatus, word: string): string {
    if (status === 'valid')
      return $t(results?.isUniqueScoring === false ? 'review.good' : 'review.unique');
    if (status === 'shared') return $t('review.shared');
    return $t(`review.invalid.${invalidReason(word, results?.letter ?? '')}`);
  }

  if (shouldRejoin) rejoin();
</script>

<div class="join">
  <TopBar title={headerTitle} onback={onBack} backLabel={$t('setup.back')} />

  {#if phase === 'form'}
    <div class="content">
      <div class="emoji">📱</div>
      <TextInput
        label={$t('join.codeLabel')}
        bind:value={code}
        placeholder="ABCD"
        autocapitalize="characters"
        spellcheck={false}
        error={codeError}
        oninput={() => (codeError = '')}
      />
      {#if canScan}
        <Button variant="secondary" block onclick={openScanner}>📷 {$t('join.scan')}</Button>
      {/if}
      <div class="name-row">
        <button
          type="button"
          class="avatar-btn"
          class:is-empty={avatar === undefined}
          aria-label={$t('setup.avatar')}
          onclick={() => (avatarPickerOpen = true)}
        >
          <Avatar {name} {avatar} size={44} />
        </button>
        <TextInput
          label={$t('join.nameLabel')}
          bind:value={name}
          error={nameError}
          oninput={() => (nameError = '')}
        />
      </div>
      <Button variant="accent" block onclick={join}>{$t('join.go')}</Button>
    </div>
  {:else if phase === 'connecting'}
    <Spinner label={$t('join.connecting')} />
  {:else if phase === 'reconnecting'}
    <Spinner emoji="📶" label={$t('join.reconnecting')}>
      <!-- Always laid out, so nothing moves when it shows up. -->
      <p class="reconnect-hint" class:is-shown={isReconnectSlow}>
        {$t('join.reconnecting.hint')}
      </p>
    </Spinner>
    <div class="reconnect-actions">
      <Button variant="ghost" onclick={leave}>{$t('join.leave')}</Button>
    </div>
  {:else if phase === 'lobby'}
    <div class="center">
      <div class="emoji">🎉</div>
      <p class="big">{$t('join.lobby')}</p>
      <div class="roster">
        {#each roster as n (n)}
          <span class="roster-chip">{n}</span>
        {/each}
      </div>
    </div>
  {:else if phase === 'entry' && round}
    <div class="letter-row">
      <LetterTile letter={round.letter} />
      {#if round.seconds}
        <TimerPill
          seconds={timeLeft ?? round.seconds}
          total={round.totalSeconds ?? round.seconds}
        />
      {/if}
    </div>
    <div class="cards">
      {#each round.categories as cat, i (cat.id)}
        {@const val = answers[cat.id] ?? ''}
        <Card>
          <div class="cat-header">
            <span class="cat-emoji">{cat.emoji}</span>
            <span class="cat-name">{cat.label}</span>
          </div>
          <TextInput
            bind:value={() => answers[cat.id] ?? '', (v) => typeWord(cat.id, v)}
            ariaLabel={cat.label}
            enterkeyhint={i === round.categories.length - 1 ? 'done' : 'next'}
            maxlength={MAX_ANSWER_LENGTH}
            onkeydown={(e) => onAnswerKeydown(e, i)}
            error={val !== '' && !matchesLetter(val, round.letter)
              ? $t('round.letterHint').replace('{letter}', round.letter)
              : ''}
          />
        </Card>
      {/each}
    </div>
    <Button variant="primary" block disabled={isSubmitted} onclick={submitAnswers}
      >{$t('round.done')}</Button
    >
  {:else if phase === 'waiting'}
    <div class="center">
      <div class="emoji">👀</div>
      <p class="big">{$t('join.waiting')}</p>
    </div>
  {:else if phase === 'vote' && vote}
    <div class="center">
      <div class="emoji">🤔</div>
      <p class="big">{voteQuestion}</p>
      <div class="vote-actions">
        <Button variant="primary" block disabled={!isVoteReady} onclick={() => castVote('yes')}
          >{$t('review.vote.yes')}</Button
        >
        <Button variant="danger" block disabled={!isVoteReady} onclick={() => castVote('no')}
          >{$t('review.vote.no')}</Button
        >
      </div>
    </div>
  {:else if phase === 'vote-own' && vote}
    <div class="center">
      <div class="emoji">✍️</div>
      <p class="big">{vote.category.emoji} {vote.word}</p>
      <p class="muted">{$t('join.vote.yours')}</p>
    </div>
  {:else if phase === 'voted'}
    <div class="center">
      <div class="emoji">🗳️</div>
      <p class="big">{$t('join.vote.sent')}</p>
    </div>
  {:else if phase === 'results' && results}
    <div class="letter-row">
      <LetterTile letter={results.letter} />
    </div>
    <div class="cards">
      {#each results.categories as cat (cat.id)}
        <Card>
          <div class="cat-header">
            <span class="cat-emoji">{cat.emoji}</span>
            <span class="cat-name">{cat.label}</span>
          </div>
          <ul class="answer-list">
            {#each cat.answers as a (a.playerId)}
              <AnswerRow
                name={a.name}
                word={a.word}
                status={a.status}
                points={a.points}
                label={statusLabel(a.status, a.word)}
                meLabel={a.playerId === playerId ? $t('join.you') : undefined}
              />
            {/each}
          </ul>
        </Card>
      {/each}
      {#if results.hasSpeedScoring === true}
        <p class="speed-note">{$t('review.speedNote')}</p>
      {/if}
      <Card>
        <p class="standings-title">🏆 {$t('review.standings')}</p>
        <div class="score-rows">
          {#each results.standings as row (row.name)}
            <ScoreRow
              name={row.name}
              score={row.score}
              from={row.score - row.delta}
              delta={row.delta}
              colorIndex={row.colorIndex}
              avatar={row.avatar}
              meLabel={row.name === myName ? $t('join.you') : undefined}
              deltaLabel={$t('score.deltaLabel').replace('{n}', String(row.delta))}
              scoreLabel={$t('score.totalLabel').replace('{n}', String(row.score))}
            />
          {/each}
        </div>
      </Card>
      <p class="round-title">
        {results.roundCount !== 0 && results.roundIndex + 1 >= results.roundCount
          ? $t('join.results.final')
          : $t('join.results.next')}
      </p>
    </div>
  {:else if phase === 'scores' && scores}
    {@const winners = scores.rows.filter((r) => r.isWinner)}
    {#if winners.length > 0}
      <Confetti />
    {/if}
    <div class="content">
      <WinnerHero
        {winners}
        text={winners.length === 0
          ? $t('score.noWinner')
          : $t(winners.length > 1 ? 'score.winners' : 'score.winner').replace(
              '{name}',
              scores.winner,
            )}
      />
      <div class="score-rows">
        {#each scores.rows as row (row.name)}
          <ScoreRow
            name={row.name}
            score={row.score}
            from={0}
            colorIndex={row.colorIndex}
            avatar={row.avatar}
            meLabel={row.name === myName ? $t('join.you') : undefined}
          />
        {/each}
      </div>
      <Button variant="secondary" block onclick={() => void shareResults()}
        >📤 {$t('share.action')}</Button
      >
      <p class="share-note" aria-live="polite">{shareNote}</p>
      <Button variant="primary" block onclick={leave}>{$t('score.home')}</Button>
    </div>
  {:else if phase === 'error'}
    <div class="center">
      <div class="emoji">🙈</div>
      <p class="big">{$t(errorKey)}</p>
      <div class="error-actions">
        <Button variant="primary" onclick={retry}>{$t('join.tryAgain')}</Button>
        <Button variant="ghost" onclick={leave}>{$t('score.home')}</Button>
      </div>
    </div>
  {/if}
</div>

<Modal open={isLeaveConfirmOpen} onclose={() => (isLeaveConfirmOpen = false)}>
  <p class="modal-text">{$t('join.leaveConfirm')}</p>
  <div class="modal-actions">
    <Button variant="secondary" block onclick={() => (isLeaveConfirmOpen = false)}
      >{$t('common.cancel')}</Button
    >
    <Button variant="danger" block onclick={leave}>{$t('join.leave')}</Button>
  </div>
</Modal>

<Modal open={scannerOpen} onclose={() => (scannerOpen = false)}>
  <p class="avatar-title">{$t('join.scan')}</p>
  {#if scanFailed}
    <div class="emoji">🙈</div>
    <p class="muted">{$t('join.scan.error')}</p>
  {:else}
    <video class="viewfinder" bind:this={scanVideo} autoplay muted playsinline></video>
    <p class="muted scan-hint">{$t('join.scan.hint')}</p>
  {/if}
  <div class="avatar-actions">
    <Button variant="ghost" block onclick={() => (scannerOpen = false)}>{$t('common.close')}</Button
    >
  </div>
</Modal>

<Modal open={avatarPickerOpen} onclose={() => (avatarPickerOpen = false)}>
  <p class="avatar-title">{$t('setup.avatar')}</p>
  <div class="emoji-grid">
    {#each AVATAR_EMOJI as emoji (emoji)}
      <button type="button" class="emoji-option" onclick={() => pickAvatar(emoji)}>{emoji}</button>
    {/each}
  </div>
  <div class="avatar-actions">
    <Button variant="secondary" block onclick={() => avatarFileInput?.click()}
      >{$t('setup.avatar.upload')}</Button
    >
    <Button variant="ghost" block onclick={() => pickAvatar(undefined)}
      >{$t('common.remove')}</Button
    >
    <Button variant="ghost" block onclick={() => (avatarPickerOpen = false)}
      >{$t('common.close')}</Button
    >
  </div>
  <input
    type="file"
    accept="image/*"
    hidden
    bind:this={avatarFileInput}
    onchange={(e) => void onAvatarFile(e)}
  />
</Modal>

<style>
  .join {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .content {
    flex: 1;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: var(--space-3);
  }
  .center {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-3);
    text-align: center;
  }
  .share-note {
    color: var(--color-muted);
    font-size: var(--font-size-small);
    text-align: center;
  }
  .share-note:empty {
    display: none;
  }
  .emoji {
    font-size: var(--size-illustration);
    text-align: center;
  }
  .big {
    font-size: var(--font-size-h2);
    font-weight: var(--font-weight-heading);
    line-height: var(--line-height-h2);
    max-inline-size: 320px;
    text-align: center;
    margin-inline: auto;
  }
  .muted {
    color: var(--color-muted);
  }
  .roster {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--space-2);
  }
  .roster-chip {
    background: var(--color-surface);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-pill);
    padding-block: var(--space-1);
    padding-inline: var(--space-3);
    font-weight: var(--font-weight-subheading);
  }
  .viewfinder {
    display: block;
    inline-size: 100%;
    aspect-ratio: 1;
    object-fit: cover;
    border-radius: var(--radius-md);
    background: var(--color-text);
    margin-block-end: var(--space-3);
  }
  .scan-hint {
    margin-block-end: var(--space-3);
  }
  .name-row {
    display: flex;
    align-items: flex-end;
    gap: var(--space-2);
  }
  .name-row :global(.field) {
    flex: 1;
  }
  .avatar-btn {
    background: none;
    border: none;
    padding: var(--space-1);
    min-inline-size: var(--size-touch);
    min-block-size: var(--size-touch);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    border-radius: var(--radius-pill);
    position: relative;
  }
  .avatar-btn.is-empty::after {
    content: '✏️';
    position: absolute;
    inset-block-end: 0;
    inset-inline-end: 0;
    font-size: var(--font-size-small);
    line-height: 1;
    background: var(--color-surface);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-pill);
    /* No padding: a padded badge reaches the avatar's centred letter. */
    padding: 0;
  }
  .avatar-title {
    font-size: var(--font-size-h2);
    font-weight: var(--font-weight-heading);
    margin-block-end: var(--space-3);
  }
  .emoji-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: var(--space-2);
    margin-block-end: var(--space-4);
  }
  .emoji-option {
    min-block-size: var(--size-touch);
    font-size: var(--font-size-h1);
    background: var(--color-bg);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-md);
    cursor: pointer;
  }
  .avatar-actions {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .letter-row {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    justify-content: center;
    /* Pinned while the (often long) category list scrolls, so the letter and
       the ticking timer stay in view. Bleeds into the shell padding so cards
       vanish cleanly behind it. */
    position: sticky;
    inset-block-start: 0;
    z-index: var(--z-sticky);
    background: var(--color-bg);
    margin-inline: calc(-1 * var(--space-4));
    padding-inline: var(--space-4);
    padding-block: var(--space-2);
  }
  .reconnect-hint {
    color: var(--color-muted);
    text-wrap: balance;
    visibility: hidden;
  }
  .reconnect-hint.is-shown {
    visibility: visible;
  }
  .reconnect-actions {
    display: flex;
    justify-content: center;
  }
  .modal-text {
    font-weight: var(--font-weight-subheading);
    margin-block-end: var(--space-4);
  }
  /* Stacked like the app's other long-labelled dialogs: side by side,
     "Leave the game" wraps in half the panel's width. */
  .modal-actions {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .speed-note {
    text-align: center;
    color: var(--color-muted);
    font-size: var(--font-size-small);
  }
  .round-title {
    text-align: center;
    color: var(--color-muted);
    font-weight: var(--font-weight-subheading);
  }
  .cards {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    flex: 1;
  }
  .cat-header {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-block-end: var(--space-2);
  }
  .cat-emoji {
    font-size: var(--font-size-h2);
  }
  .cat-name {
    font-weight: var(--font-weight-subheading);
    font-size: var(--font-size-body);
  }
  .vote-actions {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    inline-size: 100%;
    max-inline-size: 320px;
  }
  .answer-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    list-style: none;
  }
  .standings-title {
    font-weight: var(--font-weight-subheading);
    margin-block-end: var(--space-2);
  }
  .score-rows {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .error-actions {
    display: flex;
    gap: var(--space-2);
  }
</style>
