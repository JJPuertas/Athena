import { DragEvent, FormEvent, KeyboardEvent, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ImagePlus, Send, TerminalSquare } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  desktop,
  type EmbeddedTerminalDataPayload,
  type EmbeddedTerminalExitPayload,
  type EmbeddedTerminalSession,
} from "../electron";
import {
  CHAT_STREAM_ANCHOR_CHARS,
  chatDraftForSession,
  chatStreamEndForBuffer,
  confirmedChatPrompts,
  promptHistoryForSession,
  recordChatPromptForSession,
  saveChatDraft,
  subscribeChatPromptHistory,
  type SentPromptBlock,
  updateChatStreamAnchor,
  rendererPlatform,
  writePromptSequence,
} from "../chat-mode";
import { ChatTranscriptParser, SNAPSHOT_PARSE_CHARS, type ChatBlock } from "../chat-parse";
import { isNearScrollBottom } from "../embedded-scroll";
import { nativeChatView, nextUnrecordedCheck, unrecordedPrompt, withTerminalTail } from "../native-chat";
import { useNativeChat } from "../use-native-chat";
import { errorText, submitGuarded } from "../voice/dictation-engine";
import { appendDictated, isListening, type PaneDictation } from "../voice/dictation-state";
import { useDictationActions, useDictationPane } from "../voice/DictationProvider";
import { DictationStrip } from "./DictationStrip";
import { COMPACT_PANE_HEIGHT, keyboardIsFree } from "./DictationTray";
import { releaseLiveTerminal } from "./live-terminal";
import "./chat.css";

type Props = {
  session: EmbeddedTerminalSession;
  onOpenTerminal?: () => void;
};

/** Minimum spacing between parses/renders while output keeps streaming (TUIs redraw constantly). */
const CHAT_OUTPUT_FLUSH_MS = 200;
/** Delay for the first flush after a quiet period, so sporadic output (echo, short replies) stays snappy. */
const CHAT_OUTPUT_IDLE_FLUSH_MS = 32;
/** Output beyond this per flush is dropped from the front (the parser records the gap). */
const MAX_PENDING_OUTPUT_CHARS = SNAPSHOT_PARSE_CHARS;
const EXIT_STREAM_RECOVERY_MS = 2_500;
const EMPTY_BLOCKS: ChatBlock[] = [];
// The main process's wording when a guarded submit fails without a reason of its own.
const DICTATION_SEND_FAILED = "The text was not sent.";
// How long a guarded send waits for the pane's last words. Far above the 3 s the voice process takes [C4], even on
// the processor; only a process that stopped answering reaches it.
const FINISH_WAIT_MS = 60_000;
// The composer's height range (chat.css), and the lines it shows while the pane dictates into it.
const COMPOSER_MIN_HEIGHT = 42;
const COMPOSER_MAX_HEIGHT = 160;
const DICTATION_COMPOSER_LINES = 3;

// The chat drafts that hold dictated text, even corrected by hand (Ruling 3). Such a draft only goes out through
// the guarded submit [C2]. In memory only, beside the drafts chat-mode.ts keeps, so a draft keeps its flag when the
// chat view remounts (the terminal view and back, another room); a draft that empties is typed text again.
const dictatedChatDrafts = new Set<string>();

// A delivery can outlive the chat view (Terminal, project switch). Its lock and outcome belong to
// the draft. Only the currently mounted view receives the completion, even if it is a different one.
type ChatDelivery = { writing: boolean; complete?: (error: string | null) => void };
const chatDeliveries = new Map<string, ChatDelivery>();

function EmbeddedChatTerminalView({ session, onOpenTerminal }: Props) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const dragDepthRef = useRef(0);
  const parserRef = useRef<ChatTranscriptParser | null>(null);
  const [prompt, setPromptState] = useState(() => chatDraftForSession(session.id));
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const attachmentRef = useRef<HTMLInputElement | null>(null);
  const flushRef = useRef<(() => void) | null>(null);
  const [sending, setSending] = useState(() => chatDeliveries.has(session.id));
  const [sendError, setSendError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const { snapshot, snapshotRef, snapshotChangedAt, historyError } = useNativeChat(session);
  function setPrompt(value: string) {
    saveChatDraft(session.id, value);
    if (!value) dictatedChatDrafts.delete(session.id);
    setPromptState(value);
  }
  // Dictation in the chat view: the pane's text moves into the composer, and the strip says what it is doing.
  const paneDictation = useDictationPane(session.id);
  const { mute, setDraft, hideTray, clear } = useDictationActions();
  // A Send requested in the terminal view owns the entire draft, including finals still to come.
  // If that delivery fails, the whole draft can then move into this composer for review.
  const terminalDelivery = Boolean(paneDictation?.sendAfterFinish || paneDictation?.pendingSend || paneDictation?.sending);
  const dictating = isListening(paneDictation) || paneDictation?.status === "finishing";
  const paneDictationRef = useRef(paneDictation);
  // The pane state whose text already moved into the composer, so a state is never moved twice.
  const movedDictationRef = useRef<PaneDictation | undefined>(undefined);
  // A guarded send waiting for the pane's last words; it gets the composer's text, or null if the pane failed.
  const finishWaiterRef = useRef<((text: string | null) => void) | null>(null);
  const completeSend = useCallback((error: string | null) => {
    setPromptState(chatDraftForSession(session.id));
    setSendError(error);
    setSending(false);
    window.setTimeout(() => composerRef.current?.focus(), 0);
  }, [session.id]);
  useLayoutEffect(() => {
    const delivery = chatDeliveries.get(session.id);
    if (delivery) delivery.complete = completeSend;
    return () => {
      const current = chatDeliveries.get(session.id);
      if (current?.complete === completeSend) delete current.complete;
    };
  }, [session.id, completeSend]);
  const caretRef = useRef<{ start: number; end: number; value: string } | null>(null);
  const [sentPrompts, setSentPrompts] = useState<SentPromptBlock[]>(() => promptHistoryForSession(session));
  const sentPromptsRef = useRef(sentPrompts);
  const titleRef = useRef(session.title);
  const [chatBlocks, setChatBlocks] = useState<ChatBlock[]>(EMPTY_BLOCKS);
  const chatBlocksRef = useRef(chatBlocks);
  const [imageDropActive, setImageDropActive] = useState(false);
  const [clock, setClock] = useState(() => Date.now());
  // Reconciling sends with native history costs O(prompts × messages): only redo it when either changes.
  const nativeView = useMemo(
    () => (snapshot ? nativeChatView(snapshot.messages, sentPrompts, session.title, confirmedChatPrompts(session.id)) : null),
    [snapshot, sentPrompts, session.title, session.id],
  );
  // A send the native session never recorded (it moved on via /clear, /new or
  // /resume, or it was a command): from there on the terminal shows the turns.
  const tailFrom = nativeView ? unrecordedPrompt(nativeView.pending, snapshotChangedAt, clock) : undefined;
  const nextTailCheck = nativeView && !tailFrom ? nextUnrecordedCheck(nativeView.pending, snapshotChangedAt) : null;
  // Parser blocks are only built and rendered when something shows them.
  const parserVisible = !nativeView || tailFrom !== undefined;
  const parserVisibleRef = useRef(parserVisible);
  const visibleBlocks = useMemo(
    () => (nativeView ? withTerminalTail(nativeView, tailFrom, chatBlocks) : chatBlocks),
    [nativeView, tailFrom, chatBlocks],
  );
  const visibleSignature = useMemo(() => visibleBlocks.map((block) => `${block.id}:${block.text.length}`).join("|"), [visibleBlocks]);

  useEffect(() => {
    if (nextTailCheck === null) return;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.max(0, nextTailCheck - Date.now()));
    return () => window.clearTimeout(timer);
  }, [nextTailCheck]);

  // The composer fits its text, up to its cap and the room its chat view has. When the pane starts dictating it
  // takes room for three lines at once (as the tray's box) if the pane has it, and then keeps its height and scrolls,
  // so the form never moves under the words landing in it (Ruling 48); once it stops, it fits them again.
  const dictationHeightTaken = useRef(false);
  useLayoutEffect(() => {
    const input = composerRef.current;
    if (!input) return;
    if (dictating) {
      if (dictationHeightTaken.current) return;
      dictationHeightTaken.current = true;
      const style = getComputedStyle(input);
      const chrome = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
        + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      const room = Math.min(COMPOSER_MAX_HEIGHT, DICTATION_COMPOSER_LINES * parseFloat(style.lineHeight) + chrome);
      // A short pane has no room to give: the composer stays as it is, and the form still fits under the strip.
      const paneElement = input.closest<HTMLElement>("[data-pane-id]");
      const roomy = !paneElement || paneElement.getBoundingClientRect().height >= COMPACT_PANE_HEIGHT;
      if (roomy && input.getBoundingClientRect().height < room) input.style.height = `${room}px`;
      input.scrollTop = input.scrollHeight;
      return;
    }
    dictationHeightTaken.current = false;
    input.style.height = "auto";
    const wanted = Math.min(COMPOSER_MAX_HEIGHT, Math.max(COMPOSER_MIN_HEIGHT, input.scrollHeight));
    input.style.height = `${Math.max(COMPOSER_MIN_HEIGHT, Math.min(wanted, composerRoom(input)))}px`;
  }, [prompt, dictating, paneDictation?.status, paneDictation?.error, paneDictation?.voiceReady]);

  // Dictated text is always added at the end. If the user was editing elsewhere in the composer, the caret stays
  // where it was instead of jumping to the end; otherwise the composer scrolls to the newest words.
  useLayoutEffect(() => {
    const input = composerRef.current;
    if (!input) return;
    const before = caretRef.current;
    if (before && before.value !== prompt && prompt.startsWith(before.value)) {
      if (document.activeElement === input && before.end < before.value.length) input.setSelectionRange(before.start, before.end);
      else input.scrollTop = input.scrollHeight;
    }
    caretRef.current = { start: input.selectionStart, end: input.selectionEnd, value: input.value };
  }, [prompt]);

  const rememberCaret = () => {
    const input = composerRef.current;
    if (input) caretRef.current = { start: input.selectionStart, end: input.selectionEnd, value: input.value };
  };

  useLayoutEffect(() => {
    paneDictationRef.current = paneDictation;
  });

  // Ruling 3: what the pane heard moves into the composer and leaves the pane, so a final never shows twice (in the
  // composer and in the terminal view's tray). Each move is a functional update on the composer's current value,
  // so two finals in a row never overwrite each other [C8]; the draft is saved as typed drafts are. Runs after every
  // render, as a layout effect, so what it moves is always the pane's latest text.
  useLayoutEffect(() => {
    const pane = paneDictation;
    if (!pane || movedDictationRef.current === pane) return;
    // The tray is sending it (sent from the terminal view), or a guarded submit is out: it waits.
    if (terminalDelivery || chatDeliveries.get(session.id)?.writing) return;
    movedDictationRef.current = pane;
    if (pane.draft !== "") {
      const heard = pane.draft;
      setPromptState((current) => {
        const next = appendDictated(current, heard);
        saveChatDraft(session.id, next);
        return next;
      });
      dictatedChatDrafts.add(session.id);
      setDraft(session.id, "");
      return;
    }
    // Its words are all here now: an open, empty tray is not wanted in the terminal view.
    if (pane.status === "muted" && pane.trayOpen && !pane.error && !pane.voiceReady) hideTray(session.id);
  });

  // A guarded send waits here: the pane has finished, and everything it heard is in the composer.
  useLayoutEffect(() => {
    const waiter = finishWaiterRef.current;
    if (!waiter) return;
    const pane = paneDictation;
    if (pane && (isListening(pane) || pane.status === "finishing" || pane.draft !== "")) return;
    finishWaiterRef.current = null;
    waiter(pane?.status === "error" ? null : prompt);
  });
  // A chat view that goes while a send waits gives the send up; the text stays in the draft.
  useEffect(() => () => {
    finishWaiterRef.current?.(null);
    finishWaiterRef.current = null;
  }, []);

  // A click on the mic, and a finished download, hand the keyboard to the composer, so Enter sends instead of
  // pressing the mic again; unless the user took it elsewhere meanwhile.
  const dictationStatus = paneDictation?.status ?? "muted";
  const previousDictationStatus = useRef(dictationStatus);
  useLayoutEffect(() => {
    const before = previousDictationStatus.current;
    previousDictationStatus.current = dictationStatus;
    const active = (status: string) => status === "loading" || status === "listening";
    const started = active(dictationStatus) && !active(before);
    const downloaded = before === "downloading" && dictationStatus === "muted";
    if (!started && !downloaded) return;
    const input = composerRef.current;
    if (!input || input.disabled) return;
    const focused = document.activeElement;
    const onOwnMic = focused instanceof HTMLElement && focused.classList.contains("dictationButton")
      && Boolean(input.closest("[data-pane-id]")?.contains(focused));
    if (!keyboardIsFree() && !onOwnMic) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [dictationStatus]);

  function returnKeyboardToComposer() {
    composerRef.current?.focus();
  }

  // Rebuild the visible blocks from the parser; re-render only when they changed
  // (the parser returns the same array instance when nothing visible changed).
  const publish = useCallback((parser: ChatTranscriptParser | null) => {
    if (!parser || parser !== parserRef.current) return;
    if (!parserVisibleRef.current) {
      // Native history is on screen: keep turn boundaries current for a later
      // fallback, but build no blocks and cause no render.
      parser.setMarkers(sentPromptsRef.current.map((block) => block.marker));
      return;
    }
    const next = parser.view(sentPromptsRef.current, titleRef.current);
    if (next === chatBlocksRef.current) return;
    chatBlocksRef.current = next;
    setChatBlocks(next);
  }, []);

  useLayoutEffect(() => {
    sentPromptsRef.current = sentPrompts;
    titleRef.current = session.title;
    parserVisibleRef.current = parserVisible;
    publish(parserRef.current);
  }, [publish, sentPrompts, session.title, parserVisible]);

  useEffect(() => {
    const parser = new ChatTranscriptParser();
    parserRef.current = parser;
    if (chatBlocksRef.current !== EMPTY_BLOCKS) {
      chatBlocksRef.current = EMPTY_BLOCKS;
      setChatBlocks(EMPTY_BLOCKS);
    }
    let mounted = true;
    let attached = false;
    let streamEpoch: string | null = null;
    let throughSequence = 0;
    let attachGeneration = 0;
    let pendingExit: EmbeddedTerminalExitPayload | null = null;
    let exitRendered = false;
    let exitReattachAttempted = false;
    let exitRecoveryTimer = 0;
    const beforeAttach: EmbeddedTerminalDataPayload[] = [];
    let pendingData = "";
    let droppedChars = 0;
    let flushTimer = 0;
    let lastFlushAt = -Infinity;
    let attachRetryTimer = 0;
    const clearFlushTimer = () => {
      if (flushTimer) window.clearTimeout(flushTimer);
      flushTimer = 0;
    };
    const resetStream = (text: string) => {
      clearFlushTimer();
      pendingData = "";
      droppedChars = 0;
      // Map the snapshot into the session's stream coordinates so prompt
      // markers recorded before a remount still land in the right place.
      const end = chatStreamEndForBuffer(session.id, text);
      parser.reset(text, sentPromptsRef.current.map((block) => block.marker), end - text.length);
      publish(parser);
    };
    const appendNow = (text: string) => {
      parser.append(text);
      updateChatStreamAnchor(session.id, parser.position, parser.recentRaw(CHAT_STREAM_ANCHOR_CHARS));
      publish(parser);
    };
    const flushPendingData = () => {
      clearFlushTimer();
      if (!mounted || (!pendingData && !droppedChars)) return;
      const data = pendingData;
      const dropped = droppedChars;
      pendingData = "";
      droppedChars = 0;
      lastFlushAt = performance.now();
      parser.skip(dropped);
      appendNow(data);
    };
    flushRef.current = flushPendingData;
    const scheduleFlush = () => {
      if (flushTimer) return;
      const wait = Math.max(CHAT_OUTPUT_IDLE_FLUSH_MS, lastFlushAt + CHAT_OUTPUT_FLUSH_MS - performance.now());
      flushTimer = window.setTimeout(flushPendingData, wait);
    };
    const enqueueOutput = (data: string) => {
      pendingData += data;
      if (pendingData.length > MAX_PENDING_OUTPUT_CHARS) {
        const excess = pendingData.length - MAX_PENDING_OUTPUT_CHARS;
        droppedChars += excess;
        pendingData = pendingData.slice(excess);
      }
      scheduleFlush();
    };
    const renderPendingExit = () => {
      if (!pendingExit || exitRendered || !attached) return;
      if (pendingExit.epoch && streamEpoch && pendingExit.epoch !== streamEpoch) {
        if (!exitReattachAttempted) {
          exitReattachAttempted = true;
          void attachStream();
          return;
        }
        const exit = pendingExit;
        pendingExit = null;
        exitRendered = true;
        if (exitRecoveryTimer) window.clearTimeout(exitRecoveryTimer);
        exitRecoveryTimer = 0;
        flushPendingData();
        appendNow(
          "\n[Athena: final terminal history expired before this view attached]"
          + `\n[process exited: ${exit.exitCode ?? "unknown"}]\n`,
        );
        return;
      }
      if ((pendingExit.throughSequence ?? throughSequence) > throughSequence) {
        if (!exitRecoveryTimer) {
          exitRecoveryTimer = window.setTimeout(() => {
            exitRecoveryTimer = 0;
            if (pendingExit && !exitRendered) void attachStream();
          }, EXIT_STREAM_RECOVERY_MS);
        }
        return;
      }
      const exit = pendingExit;
      pendingExit = null;
      exitRendered = true;
      if (exitRecoveryTimer) window.clearTimeout(exitRecoveryTimer);
      exitRecoveryTimer = 0;
      flushPendingData();
      appendNow(`\n[process exited: ${exit.exitCode ?? "unknown"}]\n`);
    };
    const applyPayload = (payload: EmbeddedTerminalDataPayload) => {
      if (!attached) {
        beforeAttach.push(payload);
        return;
      }
      if (payload.epoch !== streamEpoch || (!payload.reset && payload.fromSequence > throughSequence + 1)) {
        void attachStream();
        return;
      }
      if (payload.sequence <= throughSequence) return;
      throughSequence = payload.sequence;
      if (payload.reset) resetStream(payload.data);
      else enqueueOutput(payload.data);
      renderPendingExit();
    };
    const attachStream = async () => {
      // A new attach supersedes any scheduled retry.
      window.clearTimeout(attachRetryTimer);
      attachRetryTimer = 0;
      const generation = ++attachGeneration;
      attached = false;
      let snapshot;
      try {
        snapshot = await desktop.attachEmbeddedTerminalStream(session.id);
      } catch (error) {
        if (!mounted || generation !== attachGeneration) return;
        setStreamError(error instanceof Error ? error.message : "Could not connect to the conversation.");
        beforeAttach.length = 0;
        window.clearTimeout(attachRetryTimer);
        attachRetryTimer = window.setTimeout(() => void attachStream(), 2_000);
        return;
      }
      if (!mounted || generation !== attachGeneration) return;
      setStreamError(null);
      streamEpoch = snapshot.epoch;
      throughSequence = snapshot.throughSequence;
      resetStream(snapshot.buffer);
      attached = true;
      const deferred = beforeAttach.splice(0);
      for (const payload of deferred) {
        if (payload.epoch === snapshot.epoch && payload.sequence <= snapshot.throughSequence) continue;
        applyPayload(payload);
      }
      renderPendingExit();
    };

    // The chat reads the pane's output itself: a terminal still reading it would fight over main's cursor.
    releaseLiveTerminal(session.id);
    const removeData = desktop.onEmbeddedTerminalDataFor(session.id, applyPayload);
    void attachStream();
    const removeExit = desktop.onEmbeddedTerminalExit((payload) => {
      if (payload.id === session.id) {
        pendingExit = payload;
        exitReattachAttempted = false;
        renderPendingExit();
      }
    });

    return () => {
      mounted = false;
      attachGeneration += 1;
      if (exitRecoveryTimer) window.clearTimeout(exitRecoveryTimer);
      window.clearTimeout(attachRetryTimer);
      flushRef.current = null;
      clearFlushTimer();
      pendingData = "";
      beforeAttach.length = 0;
      removeData();
      removeExit();
      if (parserRef.current === parser) parserRef.current = null;
    };
  }, [publish, session.id, retry]);

  // Follow new output only when the blocks changed and the reader is already at
  // the bottom (tracked on scroll), so reading older bubbles is never yanked.
  useLayoutEffect(() => {
    if (!stickToBottomRef.current) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visibleSignature]);

  // The dictation strip opening above the form shortens the conversation: if it was following the newest output,
  // it still shows it.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // A draft that holds dictated text, or a pane still dictating into it, takes the guarded path [C2]: the pane
  // finishes first and its last words land in the composer, then the text goes out through desktop.submitDictation,
  // never writePromptSequence. Typed text alone keeps the usual path. Either way the send always ends unlocked, with
  // the text sent and recorded, or kept in the composer with the reason shown.
  async function submitPrompt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (session.status !== "running" || terminalDelivery || chatDeliveries.has(session.id)) return;
    const waitsForDictation = dictatedChatDrafts.has(session.id) || dictating;
    if (!waitsForDictation && !prompt.trim()) return;
    const delivery: ChatDelivery = { writing: false, complete: completeSend };
    chatDeliveries.set(session.id, delivery);
    let failure: string | null = null;
    setSending(true);
    setSendError(null);
    // Until the pane has finished, a failure is a dictation failure.
    let guarded = waitsForDictation;
    try {
      const text = waitsForDictation ? await finishDictation() : prompt;
      // The pane failed while finishing: its error shows in the strip, and the text stays here.
      if (text === null) return;
      const trimmed = text.trim();
      if (!trimmed) return;
      // Nothing was heard after all when the pane was only listening: typed text, the usual path.
      guarded = dictatedChatDrafts.has(session.id);
      // Pending terminal output belongs to the preceding turn, not this prompt.
      flushRef.current?.();
      const marker = parserRef.current?.position ?? 0;
      const nativeAfter = snapshotRef.current?.messages.at(-1)?.id;
      stickToBottomRef.current = true;
      delivery.writing = true;
      if (guarded) {
        await submitGuarded(desktop, session.id, trimmed);
      } else {
        await writePromptToSession(session, trimmed);
      }
      setSentPrompts(recordChatPromptForSession(session.id, trimmed, marker, nativeAfter));
      saveChatDraft(session.id, "");
      dictatedChatDrafts.delete(session.id);
      if (guarded) dismissDictationError();
    } catch (error) {
      failure = guarded
        ? errorText(error) || DICTATION_SEND_FAILED
        : `Message could not be sent: ${error instanceof Error ? error.message : String(error)}. Your draft is saved. Open the terminal to check whether any text reached the agent before retrying.`;
    } finally {
      chatDeliveries.delete(session.id);
      delivery.complete?.(failure);
    }
  }

  // Stops a pane that is still listening and resolves once its last words are in the composer, with the composer's
  // text; with null if the pane failed instead. A pane that is not dictating resolves at once. A voice process that
  // never answers does not hold the composer: past FINISH_WAIT_MS the send is given up, the text kept.
  function finishDictation(): Promise<string | null> {
    const pane = paneDictationRef.current;
    if (!pane || !(isListening(pane) || pane.status === "finishing")) return Promise.resolve(prompt);
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (finishWaiterRef.current !== settle) return;
        finishWaiterRef.current = null;
        reject(new Error(DICTATION_SEND_FAILED));
      }, FINISH_WAIT_MS);
      const settle = (text: string | null) => {
        window.clearTimeout(timer);
        resolve(text);
      };
      finishWaiterRef.current = settle;
      if (isListening(pane)) mute(session.id, "user");
    });
  }

  // A pane error left from earlier (shown in the strip) is over once what the pane kept has been sent.
  function dismissDictationError() {
    const pane = paneDictationRef.current;
    if (pane?.error && (pane.status === "error" || pane.status === "muted") && pane.draft === "" && !pane.sending) clear(session.id);
  }

  useEffect(() => {
    setSentPrompts(promptHistoryForSession(session));
    return subscribeChatPromptHistory(session.id, () => setSentPrompts(promptHistoryForSession(session)));
  }, [session.id]);

  function handleTranscriptScroll() {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = isNearScrollBottom(el);
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (!hasImageFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setImageDropActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (!hasImageFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setImageDropActive(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!hasImageFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setImageDropActive(false);
  }

  async function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (!hasImageFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setImageDropActive(false);

    const images = Array.from(event.dataTransfer.files).filter(isImageFile);
    if (images.length === 0) return;
    await attachImages(images);
  }

  async function attachImages(images: File[]) {
    const paths = await desktop.getDroppedFilePaths(images).catch(() => []);
    if (chatDeliveries.has(session.id)) return;
    const pasted = paths.filter(Boolean).map(quoteTerminalPath).join(" ");
    if (!pasted) { setSendError("Could not attach the image. Try dragging it from your file manager."); return; }
    const current = chatDraftForSession(session.id);
    setPrompt(`${current}${current && !current.endsWith(" ") ? " " : ""}${pasted} `);
    composerRef.current?.focus();
  }

  return (
    <div
      className={imageDropActive ? "embeddedChatTerminal imageDropActive" : "embeddedChatTerminal"}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="embeddedChatStatus">
        <span className={`chatStatusDot ${session.status}`} />
        <strong>{session.status === "running" ? (sending ? "Sending…" : "Connected") : session.status === "failed" ? "Failed" : "Exited"}</strong>
        <em>{session.title}</em>
        {session.status === "running" && <button type="button" disabled={sending} title="Send Escape to interrupt or dismiss a prompt" onClick={() => {
          void desktop.writeEmbeddedTerminal(session.id, "\x1b").catch((error) => setSendError(String(error)));
        }}>Esc</button>}
        {onOpenTerminal && <button type="button" onClick={onOpenTerminal} title="Open terminal for approvals, menus, and live activity"><TerminalSquare size={14} /> Terminal</button>}
      </div>
      <div className="embeddedChatTranscript" ref={scrollRef} onScroll={handleTranscriptScroll} aria-label="Conversation">
        {visibleBlocks.length ? (
          visibleBlocks.map((block) => <ChatBubble key={block.id} block={block} />)
        ) : (
          <div className="chatEmptyState">
            <strong>{session.status === "running" ? `Message ${session.title}` : "No conversation captured"}</strong>
            <span>{session.status === "running" ? "Send a message to get started. Open Terminal if the agent needs an approval or a menu selection." : "Open Terminal to inspect the session output."}</span>
          </div>
        )}
      </div>
      {/* Between the conversation and the form, so opening it never moves the form. */}
      <DictationStrip session={session} onReturnKeyboard={returnKeyboardToComposer} />
      <form className="embeddedChatComposer" onSubmit={submitPrompt}>
        {(sendError || streamError || historyError || session.error) && <div className="chatError" role="alert">
          <span>{sendError || streamError || historyError || session.error}</span>
          {streamError && <button type="button" onClick={() => setRetry((value) => value + 1)}>Reconnect</button>}
        </div>}
        <input ref={attachmentRef} type="file" accept="image/*" multiple hidden onChange={(event) => {
          void attachImages(Array.from(event.target.files ?? []));
          event.target.value = "";
        }} />
        <button type="button" title="Attach image" aria-label="Attach image" disabled={session.status !== "running" || sending} onClick={() => attachmentRef.current?.click()}><ImagePlus size={16} /></button>
        <textarea
          ref={composerRef}
          aria-label={`Message ${session.title}`}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          onSelect={rememberCaret}
          onKeyDown={handleComposerKeyDown}
          placeholder={session.status === "running" ? `Message ${session.title}` : "Session is not running"}
          disabled={session.status !== "running" || sending}
          rows={1}
        />
        <button type="submit" disabled={session.status !== "running" || terminalDelivery || sending || (prompt.trim().length === 0 && !dictating)} title="Send message" aria-label="Send message">
          <Send size={14} />
        </button>
        <small className="chatComposerHint">Enter to send · Shift+Enter for a new line</small>
      </form>
    </div>
  );
}

const ChatBubble = memo(function ChatBubble({ block }: { block: ChatBlock }) {
  return (
    <article className={`chatBubble ${block.role}`}>
      <span>
        {block.role === "status" ? <AlertTriangle size={13} /> : block.role === "assistant" ? <TerminalSquare size={13} /> : null}
        {block.label}
      </span>
      {/* Markdown only for provider-recorded replies; scraped terminal text is plain. */}
      {block.markdown
        ? <div className="chatMarkdown"><Markdown remarkPlugins={[remarkGfm]} components={{
            a: ({ children, href }) => <a href={href} onClick={(event) => {
              event.preventDefault();
              if (href) void desktop.openExternalUrl(href).catch(() => undefined);
            }}>{children}</a>,
          }}>{block.text}</Markdown></div>
        : <pre>{block.text}</pre>}
    </article>
  );
}, (prev, next) => prev.block === next.block || (
  prev.block.role === next.block.role
  && prev.block.label === next.block.label
  && prev.block.text === next.block.text
  && prev.block.markdown === next.block.markdown
));

/**
 * Parent panes re-render (and hand us fresh session objects) on every session
 * poll; only re-render for the session fields this view actually reads.
 */
export const EmbeddedChatTerminal = memo(EmbeddedChatTerminalView, (prev, next) => {
  const a = prev.session;
  const b = next.session;
  return a === b || (
    a.id === b.id
    && a.kind === b.kind
    && a.status === b.status
    && a.pid === b.pid
    && a.title === b.title
    && a.workspace === b.workspace
    && a.initialTask === b.initialTask
    && a.providerSessionId === b.providerSessionId
    && a.error === b.error
  );
});

async function writePromptToSession(session: EmbeddedTerminalSession, prompt: string): Promise<void> {
  await writePromptSequence(
    session.kind,
    prompt,
    (data) => desktop.writeEmbeddedTerminal(session.id, data),
    delay,
    rendererPlatform(),
  );
}

// The most the composer can take in its chat view: everything but the conversation (the status bar, the dictation
// strip and the rest of the form) at its own height, so in a short pane the conversation gives way, never the form.
function composerRoom(input: HTMLTextAreaElement): number {
  const view = input.closest<HTMLElement>(".embeddedChatTerminal");
  const form = input.form;
  if (!view || !form) return Infinity;
  let others = form.getBoundingClientRect().height - input.getBoundingClientRect().height;
  for (const child of Array.from(view.children)) {
    if (child !== form && !child.classList.contains("embeddedChatTranscript")) others += child.getBoundingClientRect().height;
  }
  return view.clientHeight - others;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function hasImageFiles(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.items).some((item) => item.kind === "file" && item.type.startsWith("image/"))
    || Array.from(dataTransfer.files).some(isImageFile);
}

function isImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  return /\.(avif|bmp|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i.test(file.name);
}

function quoteTerminalPath(path: string): string {
  return `"${path.replace(/"/g, '\\"')}"`;
}
