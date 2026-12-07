import type { Page } from '@vexa/remote-browser';
import {
  discloseInGoogleMeet,
  discloseInMeeting,
  type VoltaDisclosureConfig,
} from './disclosure.js';

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m  ${name}`);
    passed += 1;
  } else {
    console.log(`  \x1b[31mFAIL\x1b[0m  ${name}`);
    failed += 1;
  }
}

interface ParticipantElement {
  textContent: string;
  getAttribute(name: string): string | null;
  querySelector(): ParticipantElement | null;
}

function participant(id: string, label: string, selfName?: string): ParticipantElement {
  return {
    textContent: label,
    getAttribute(name) {
      if (name === 'data-participant-id') return id;
      if (name === 'aria-label') return label;
      if (name === 'data-self-name') return selfName ?? null;
      return null;
    },
    querySelector() { return null; },
  };
}

function fakePage(input: {
  participantSets: ParticipantElement[][];
  actions: string[];
  advanceTime?: (milliseconds: number) => void;
  chatInitiallyOpen?: boolean;
  submissionRenders?: boolean;
  zoomPopupOpen?: boolean;
  meetOverlayOpen?: boolean;
  chatClickFailures?: number;
  verificationFailures?: number;
  meetScrimOpen?: boolean;
}): Page {
  let participantRead = 0;
  let chatOpen = input.chatInitiallyOpen ?? false;
  let composerText = '';
  let renderedText = false;
  let zoomPopupOpen = input.zoomPopupOpen ?? false;
  let meetOverlayOpen = input.meetOverlayOpen ?? false;
  let chatClickFailures = input.chatClickFailures ?? 0;
  let verificationFailures = input.verificationFailures ?? 0;
  let meetScrimOpen = input.meetScrimOpen ?? false;
  const chatButton = {
    isVisible: async () => true,
    click: async () => {
      input.actions.push('chat-click');
      if (zoomPopupOpen || meetOverlayOpen || meetScrimOpen) throw new Error('chat button is covered by popup');
      if (chatClickFailures > 0) {
        chatClickFailures -= 1;
        throw new Error('transient chat click failure');
      }
      chatOpen = !chatOpen;
    },
  };
  const popupButton = {
    isVisible: async () => zoomPopupOpen || meetOverlayOpen,
    click: async () => {
      zoomPopupOpen = false;
      meetOverlayOpen = false;
      input.actions.push('popup-dismiss');
    },
  };
  const chatInput = {
    isVisible: async () => chatOpen,
    fill: async (text: string) => {
      composerText = text;
      input.actions.push(`fill:${text}`);
    },
    press: async (key: string) => {
      input.actions.push(`press:${key}`);
      if (key === 'Enter' && input.submissionRenders !== false) {
        composerText = '';
        renderedText = true;
      }
    },
  };
  return {
    locator(selector: string) {
      if (
        selector === '[data-participant-id]'
        || selector.includes('.participants-item__display-name')
      ) {
        return {
          evaluateAll: async (
            callback: (elements: ParticipantElement[], payload: unknown) => string[],
            payload: unknown,
          ) => {
            const index = Math.min(participantRead, input.participantSets.length - 1);
            participantRead += 1;
            return callback(input.participantSets[index] ?? [], payload);
          },
        };
      }
      if (selector.includes(':has-text(') || selector.includes(':text-is(') || selector === 'button[aria-label="Close"]') {
        return { first: () => popupButton };
      }
      if (selector.includes('textarea') || selector.includes('contenteditable')) {
        return { first: () => chatInput };
      }
      if (selector.toLocaleLowerCase().includes('chat')) {
        return { first: () => chatButton };
      }
      return { first: () => ({ isVisible: async () => false }) };
    },
    waitForFunction: async () => {
      if (verificationFailures > 0) {
        verificationFailures -= 1;
        throw new Error('message was not visible yet');
      }
      if (composerText !== '' || !renderedText) throw new Error('message was not rendered');
    },
    waitForTimeout: async (milliseconds: number) => {
      input.actions.push('participant-wait');
      input.advanceTime?.(milliseconds);
    },
    isClosed: () => false,
    keyboard: {
      press: async (key: string) => {
        input.actions.push(`key:${key}`);
        if (key === 'Escape') meetScrimOpen = false;
      },
    },
  } as unknown as Page;
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (_input, init) => {
  const body = JSON.parse(String(init?.body)) as { status?: string };
  check('reports server-verified disclosure evidence', body.status === 'disclosure_verified');
  return new Response(null, { status: 204 });
};

console.log('\n=== disclosure: participant presence gates meeting chat ===');
const text = 'This meeting is being transcribed by Volta for authorized participants.';
const config: VoltaDisclosureConfig = {
  callbackUrl: 'https://control.example.test/disclosure',
  internalSecret: 'secret',
  text,
  botName: 'Volta Notetaker',
  participantDeadlineAt: new Date(Date.now() + 10_000).toISOString(),
};
const bot = participant('bot', 'Volta Notetaker (You)', 'Volta Notetaker');
const alice = participant('alice', 'Alice Example');
const actions: string[] = [];
const outcome = await discloseInGoogleMeet(
  fakePage({ participantSets: [[bot], [bot], [bot, alice]], actions }),
  'connection-1',
  config,
);
check('waits while only the bot is present', actions.filter((action) => action === 'participant-wait').length === 2);
check('does not open chat before a remote participant appears', actions.indexOf('chat-click') > actions.lastIndexOf('participant-wait'));
check('posts the exact configured disclosure', actions.includes(`fill:${text}`));
check('submits the message', actions.includes('press:Enter'));
check('returns disclosed participants', outcome.status === 'disclosed' && outcome.participantKeys.has('alice'));

const openChatActions: string[] = [];
await discloseInGoogleMeet(
  fakePage({
    participantSets: [[bot, alice]],
    actions: openChatActions,
    chatInitiallyOpen: true,
  }),
  'connection-open-chat',
  config,
);
check('does not toggle an already-open chat panel closed', !openChatActions.includes('chat-click'));

const zoomActions: string[] = [];
const zoomOutcome = await discloseInMeeting(
  fakePage({
    participantSets: [[participant('zoom-bot', 'Volta Notetaker (Me)'), alice]],
    actions: zoomActions,
  }),
  'connection-zoom',
  config,
  'zoom',
);
check('posts verified disclosure in Zoom chat', zoomActions.includes(`fill:${text}`));
check(
  'returns Zoom remote participants without the bot',
  zoomOutcome.status === 'disclosed'
    && zoomOutcome.participantKeys.has('alice example')
    && !zoomOutcome.participantKeys.has('volta notetaker (me)'),
);

let overlayDisclosureSucceeded = true;
const overlayActions: string[] = [];
try {
  await discloseInMeeting(
    fakePage({
      participantSets: [[participant('zoom-bot', 'Volta Notetaker (Me)'), alice]],
      actions: overlayActions,
      zoomPopupOpen: true,
    }),
    'connection-zoom-overlay',
    config,
    'zoom',
  );
} catch {
  overlayDisclosureSucceeded = false;
}
check(
  'dismisses a Zoom overlay before opening chat',
  overlayDisclosureSucceeded
    && overlayActions.indexOf('popup-dismiss') < overlayActions.indexOf('chat-click'),
);

const meetOverlayActions: string[] = [];
const meetOverlayOutcome = await discloseInGoogleMeet(
  fakePage({
    participantSets: [[bot, alice]],
    actions: meetOverlayActions,
    meetOverlayOpen: true,
  }),
  'connection-meet-overlay',
  config,
);
check(
  'dismisses a Meet overlay before opening chat',
  meetOverlayOutcome.status === 'disclosed'
    && meetOverlayActions.indexOf('popup-dismiss') < meetOverlayActions.indexOf('chat-click'),
);

const retryActions: string[] = [];
const retryOutcome = await discloseInGoogleMeet(
  fakePage({
    participantSets: [[bot, alice]],
    actions: retryActions,
    chatClickFailures: 1,
  }),
  'connection-meet-retry',
  { ...config, participantDeadlineAt: new Date(Date.now() + 30_000).toISOString() },
);
check(
  'retries a transient Meet chat failure inside the same join',
  retryOutcome.status === 'disclosed'
    && retryActions.filter((action) => action === 'chat-click').length === 2
    && retryActions.filter((action) => action === `fill:${text}`).length === 1,
);

// Live 2026-10-01: a Meet scrim intercepted every chat click; Escape closes it before chat.
const scrimActions: string[] = [];
const scrimOutcome = await discloseInGoogleMeet(
  fakePage({ participantSets: [[bot, alice]], actions: scrimActions, meetScrimOpen: true }),
  'connection-meet-scrim',
  config,
);
check(
  'Escape closes an intercepting Meet scrim before the first chat click',
  scrimOutcome.status === 'disclosed'
    && scrimActions.indexOf('key:Escape') < scrimActions.indexOf('chat-click')
    && scrimActions.filter((action) => action === 'chat-click').length === 1,
);

// Production risk: a notice that posted but failed verification must not be posted again.
const repostActions: string[] = [];
const repostOutcome = await discloseInGoogleMeet(
  fakePage({
    participantSets: [[bot, alice]],
    actions: repostActions,
    verificationFailures: 1,
  }),
  'connection-meet-no-repost',
  { ...config, participantDeadlineAt: new Date(Date.now() + 30_000).toISOString() },
);
check(
  'confirms an already-rendered Meet notice on retry without posting it again',
  repostOutcome.status === 'disclosed'
    && repostActions.filter((action) => action === `fill:${text}`).length === 1,
);

const originalDateNow = Date.now;
let fakeNow = 1_000;
Date.now = () => fakeNow;
let unsentDisclosureRejected = false;
try {
  await discloseInGoogleMeet(
    fakePage({
      participantSets: [[bot, alice]],
      actions: [],
      submissionRenders: false,
      advanceTime: (milliseconds) => { fakeNow += milliseconds; },
    }),
    'connection-unsent',
    { ...config, participantDeadlineAt: new Date(fakeNow + 500).toISOString() },
  );
} catch (error) {
  unsentDisclosureRejected = String(error).includes('sent text could not be verified');
}
Date.now = originalDateNow;
check('rejects a disclosure retained only in the composer', unsentDisclosureRejected);

// Live 2026-12: callbacks to the runtime timed out (8 of 116 over 10 s). A notice already in chat
// is reported again, never posted again, on every platform; Zoom no longer leaves over it.
const reportingFetch = globalThis.fetch;
let callbackFailures = 1;
let callbacks = 0;
globalThis.fetch = async (input, init) => {
  callbacks += 1;
  if (callbackFailures > 0) {
    callbackFailures -= 1;
    throw new Error('The operation was aborted due to timeout');
  }
  return reportingFetch(input, init);
};
const slowCallbackActions: string[] = [];
const slowCallbackOutcome = await discloseInMeeting(
  fakePage({ participantSets: [[participant('zoom-bot', 'Volta Notetaker (Me)'), alice]], actions: slowCallbackActions }),
  'connection-zoom-slow-callback',
  { ...config, participantDeadlineAt: new Date(Date.now() + 30_000).toISOString() },
  'zoom',
);
globalThis.fetch = reportingFetch;
check(
  'retries a failed report without posting the notice again',
  slowCallbackOutcome.status === 'disclosed'
    && slowCallbackActions.filter((action) => action === `fill:${text}`).length === 1
    && callbacks === 2,
);

fakeNow = 1_000;
Date.now = () => fakeNow;
const emptyOutcome = await discloseInGoogleMeet(
  fakePage({
    participantSets: [[bot]],
    actions: [],
    advanceTime: (milliseconds) => { fakeNow += milliseconds; },
  }),
  'connection-2',
  { ...config, participantDeadlineAt: new Date(fakeNow + 500).toISOString() },
);
Date.now = originalDateNow;
check('returns no_participant when the meeting stays empty', emptyOutcome.status === 'no_participant');
globalThis.fetch = originalFetch;

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
