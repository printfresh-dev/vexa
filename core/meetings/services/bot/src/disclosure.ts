import { createHash } from 'node:crypto';
import type { Page } from '@vexa/remote-browser';
import { dismissZoomPopups } from '@vexa/join';

const GOOGLE_CHAT_BUTTON_SELECTORS = [
  'button[aria-label*="chat" i]',
  '[role="button"][aria-label*="chat" i]',
  'button[data-tooltip*="chat" i]',
  '[role="button"][data-tooltip*="chat" i]',
  'button:has(i.google-material-icons:text-is("chat"))',
] as const;

// The footer button is labelled "open the chat panel" / "close the chat panel".
const ZOOM_CHAT_BUTTON_SELECTORS = [
  'button[aria-label*="chat panel" i]',
  'button[aria-label*="chat" i]',
  '[role="button"][aria-label*="chat" i]',
  'button[data-title*="chat" i]',
  '[role="button"][data-title*="chat" i]',
] as const;

const GOOGLE_CHAT_INPUT_SELECTORS = [
  'textarea[aria-label*="message" i]',
  'textarea[placeholder*="message" i]',
  '[contenteditable="true"][aria-label*="message" i]',
  '[contenteditable="true"][data-placeholder*="message" i]',
] as const;

// Meet's post-join tips and dialogs. Exact labels only: substring matches such as
// aria-label*="ok" would also hit unrelated controls in the meeting UI.
const GOOGLE_TRANSIENT_OVERLAY_SELECTORS = [
  'button:text-is("Got it")',
  'button:text-is("Dismiss")',
  'button:text-is("OK")',
  'button[aria-label="Dismiss"]',
  'button[aria-label="Close"]',
] as const;

// Zoom's composer is a TipTap (ProseMirror) editor that carries no label or placeholder of its own:
//   .chat-rtf-box__editor-outer > .chat-rtf-box__editor-wrapper > div.tiptap.ProseMirror[contenteditable]
// (live DOM, as recorded in the pre-0.12 bot's zoom/web/selectors.ts). The textarea and
// aria-label selectors below it matched nothing: in Volta production from 2026-09 to 2026-11 the
// bot was let into 28 Zoom meetings and left 27 of them with "Zoom chat input was not found".
const ZOOM_CHAT_INPUT_SELECTORS = [
  '.chat-rtf-box__editor-outer [contenteditable="true"]',
  '.tiptap.ProseMirror[contenteditable="true"]',
  'textarea[placeholder*="message" i]',
  'textarea[aria-label*="message" i]',
  '.chat-box__chat-textarea',
  '[contenteditable="true"][aria-label*="message" i]',
] as const;

// Teams web (v2) as a meeting guest: the footer `button#chat-button` opens the meeting chat, whose
// CKEditor composer is labelled "Type a message". Both are the selectors attendee's production Teams
// bot uses (noah-duncan/attendee, teams_chromedriver_payload.js / teams_bot_adapter.py).
const TEAMS_CHAT_BUTTON_SELECTORS = [
  'button#chat-button',
  'button[aria-label="Chat"]',
] as const;

const TEAMS_CHAT_INPUT_SELECTORS = [
  '[contenteditable="true"][aria-label="Type a message"]',
  '[aria-label="Type a message"]',
  '[placeholder="Type a message"]',
] as const;

// Every composer, so that text still sitting in one is never mistaken for a posted message.
const COMPOSER_SELECTOR = [
  ...GOOGLE_CHAT_INPUT_SELECTORS,
  ...ZOOM_CHAT_INPUT_SELECTORS,
  ...TEAMS_CHAT_INPUT_SELECTORS,
].join(',');

const ZOOM_PARTICIPANT_SELECTORS = [
  '.participants-item__display-name',
  '.video-avatar__avatar-footer',
  '.video-avatar__avatar-name',
  '[class*="participant"] [class*="display-name"]',
] as const;

export type DisclosurePlatform = 'google_meet' | 'zoom' | 'teams';

// Teams draws no stable participant tiles, so presence comes from Teams' own call object, the source
// attendee's ParticipantsPoller reads: `participants` lists remote participants only (the bot is
// `localSignalingParticipant`), and state 7 is someone still waiting in the lobby. If a Teams build
// stops exposing the call, nobody is ever seen and the bot leaves `no_participant` without posting
// or capturing.
const TEAMS_LOBBY_PARTICIPANT_STATE = 7;
let teamsCallMissingLogged = false;

async function teamsRemoteParticipantKeys(page: Page, normalizedBotName: string): Promise<Set<string>> {
  const result = await page.evaluate(({ botName, lobbyState }) => {
    interface TeamsParticipant { id?: unknown; displayName?: unknown; state?: unknown }
    interface TeamsCall { participants?: Iterable<TeamsParticipant> }
    const teams = globalThis as unknown as {
      callingDebug?: { observableCall?: TeamsCall };
      msteamscalling?: { deref(): { callingService?: { getActiveCall?(): TeamsCall | undefined } } | undefined };
    };
    const call = teams.callingDebug?.observableCall
      ?? teams.msteamscalling?.deref()?.callingService?.getActiveCall?.();
    if (!call) return { callFound: false, keys: [] as string[] };
    const keys = Array.from(call.participants ?? []).flatMap((participant) => {
      const name = typeof participant.displayName === 'string' ? participant.displayName.trim().toLocaleLowerCase() : '';
      if (
        typeof participant.id !== 'string'
        || name.length === 0
        || participant.state === lobbyState
        || (botName.length > 0 && name.includes(botName))
      ) {
        return [];
      }
      return [participant.id];
    });
    return { callFound: true, keys };
  }, { botName: normalizedBotName, lobbyState: TEAMS_LOBBY_PARTICIPANT_STATE })
    .catch(() => ({ callFound: false, keys: [] as string[] }));
  if (!result.callFound && !teamsCallMissingLogged) {
    teamsCallMissingLogged = true;
    console.error('[bot] disclosure: Teams call object not found; participants cannot be detected');
  }
  return new Set(result.keys);
}

function platformName(platform: DisclosurePlatform): string {
  if (platform === 'zoom') return 'Zoom';
  if (platform === 'teams') return 'Teams';
  return 'Google Meet';
}

const STEP_TIMEOUT_MS = 10_000;
const PARTICIPANT_POLL_MS = 250;
const PARTICIPANT_MONITOR_MS = 1_000;
const DISCLOSURE_RETRY_MS = 10_000;

export interface VoltaDisclosureConfig {
  text: string;
  callbackUrl: string;
  internalSecret: string;
  botName: string;
  participantDeadlineAt: string;
}

export type DisclosureOutcome =
  | { status: 'disclosed'; participantKeys: ReadonlySet<string> }
  | { status: 'no_participant' };

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('disclosure_aborted');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function firstVisible(
  page: Page,
  selectors: readonly string[],
  signal?: AbortSignal,
) {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  do {
    throwIfAborted(signal);
    for (const selector of selectors) {
      const candidate = page.locator(selector).first();
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
    if (Date.now() < deadline) await page.waitForTimeout(100);
  } while (Date.now() < deadline);
  return null;
}

async function firstVisibleNow(
  page: Page,
  selectors: readonly string[],
) {
  for (const selector of selectors) {
    const candidate = page.locator(selector).first();
    if (await candidate.isVisible().catch(() => false)) return candidate;
  }
  return null;
}

async function dismissGoogleMeetPopups(page: Page): Promise<void> {
  // Live 2026-10-01: a click-to-close scrim (<div jsname="GGAcbc" jsaction="click:KY1IRb">)
  // intercepted every chat click for minutes. Escape closes Meet dialogs and side sheets
  // without leaving the call.
  try { await page.keyboard.press('Escape'); } catch { /* no keyboard in this context */ }
  for (const selector of GOOGLE_TRANSIENT_OVERLAY_SELECTORS) {
    try {
      const button = page.locator(selector).first();
      if (await button.isVisible({ timeout: 0 })) {
        await button.click({ timeout: STEP_TIMEOUT_MS });
      }
    } catch { /* not present or already gone */ }
  }
}

interface BrowserElement {
  isContentEditable: boolean;
  textContent: string | null;
  value?: string;
  querySelector(selector: string): BrowserElement | null;
}

interface BrowserParticipantElement {
  textContent: string | null;
  getAttribute(name: string): string | null;
  querySelector(selector: string): BrowserParticipantElement | null;
}

interface BrowserGlobal {
  document: {
    querySelectorAll(selector: string): ArrayLike<BrowserElement>;
  };
  getComputedStyle(element: BrowserElement): { display: string; visibility: string };
}

async function verifyRenderedText(page: Page, text: string): Promise<boolean> {
  return page.waitForFunction(({ expected, composerSelector }) => {
    const browser = globalThis as unknown as BrowserGlobal;
    const composers = Array.from(browser.document.querySelectorAll(composerSelector));
    if (composers.some((element) => {
      const style = browser.getComputedStyle(element);
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && (element.value ?? element.textContent ?? '').trim() !== '';
    })) {
      return false;
    }
    const elements = Array.from(browser.document.querySelectorAll('div, span, p'));
    return elements.some((element) => {
      if (element.isContentEditable || element.querySelector(composerSelector) !== null) return false;
      const style = browser.getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      return element.textContent?.trim() === expected;
    });
  }, { expected: text, composerSelector: COMPOSER_SELECTOR }, { timeout: STEP_TIMEOUT_MS }).then(() => true, () => false);
}

async function remoteParticipantKeys(
  page: Page,
  botName: string,
  platform: DisclosurePlatform,
): Promise<Set<string>> {
  const normalizedBotName = botName.trim().toLocaleLowerCase();
  if (platform === 'teams') return teamsRemoteParticipantKeys(page, normalizedBotName);
  const selector = platform === 'zoom'
    ? ZOOM_PARTICIPANT_SELECTORS.join(',')
    : '[data-participant-id]';
  const keys = await page.locator(selector).evaluateAll((elements, input) => {
    const { expectedBotName, meetingPlatform } = input as {
      expectedBotName: string;
      meetingPlatform: DisclosurePlatform;
    };
    const normalize = (value: string | null): string => value?.trim().toLocaleLowerCase() ?? '';
    const effectsTile = /visual_effects|backgrounds and effects/i;
    const selfLabel = /(?:^|[\s,(])(?:you|me)(?:$|[\s,)])/i;
    const participants = Array.from(elements) as unknown as BrowserParticipantElement[];
    return participants.flatMap((element) => {
      const label = element.getAttribute('aria-label') || (element.textContent || '').trim();
      const normalizedLabel = normalize(label);
      const selfName = element.getAttribute('data-self-name')
        || element.querySelector('[data-self-name]')?.getAttribute('data-self-name')
        || '';
      if (
        normalizedLabel.length === 0
        || effectsTile.test(normalizedLabel)
        || normalize(selfName).length > 0
        || normalizedLabel === 'participants'
        || (expectedBotName.length > 0 && normalizedLabel.includes(expectedBotName))
        || selfLabel.test(label)
      ) {
        return [];
      }
      if (meetingPlatform === 'zoom') return [normalizedLabel];
      return [element.getAttribute('data-participant-id') || normalizedLabel];
    });
  }, { expectedBotName: normalizedBotName, meetingPlatform: platform }).catch(() => [] as string[]);
  return new Set(keys);
}

async function waitForRemoteParticipant(
  page: Page,
  config: VoltaDisclosureConfig,
  platform: DisclosurePlatform,
  signal?: AbortSignal,
): Promise<Set<string> | null> {
  const deadline = Date.parse(config.participantDeadlineAt);
  if (!Number.isFinite(deadline)) {
    throw new Error('disclosure_failed: participant deadline is invalid');
  }
  while (Date.now() <= deadline) {
    throwIfAborted(signal);
    const participants = await remoteParticipantKeys(page, config.botName, platform);
    if (participants.size > 0) return participants;
    await page.waitForTimeout(Math.min(PARTICIPANT_POLL_MS, Math.max(1, deadline - Date.now())));
  }
  return null;
}

async function postDisclosure(
  page: Page,
  connectionId: string,
  config: VoltaDisclosureConfig,
  platform: DisclosurePlatform,
  signal?: AbortSignal,
): Promise<void> {
  if (platform === 'zoom') await dismissZoomPopups(page);
  const buttonSelectors = platform === 'zoom'
    ? ZOOM_CHAT_BUTTON_SELECTORS
    : platform === 'teams' ? TEAMS_CHAT_BUTTON_SELECTORS : GOOGLE_CHAT_BUTTON_SELECTORS;
  const inputSelectors = platform === 'zoom'
    ? ZOOM_CHAT_INPUT_SELECTORS
    : platform === 'teams' ? TEAMS_CHAT_INPUT_SELECTORS : GOOGLE_CHAT_INPUT_SELECTORS;
  const name = platformName(platform);
  let input = await firstVisibleNow(page, inputSelectors);
  if (input === null) {
    if (platform === 'google_meet') await dismissGoogleMeetPopups(page);
    const button = await firstVisible(page, buttonSelectors, signal);
    if (!button) throw new Error(`disclosure_failed: ${name} chat button was not found`);
    try {
      await button.click({ timeout: STEP_TIMEOUT_MS });
    } catch (error) {
      throw new Error(`disclosure_failed: ${name} chat button click failed: ${errorMessage(error)}`);
    }
    input = await firstVisible(page, inputSelectors, signal);
  }
  if (!input) throw new Error(`disclosure_failed: ${name} chat input was not found`);
  try {
    if (platform === 'teams') {
      // CKEditor keeps its own model; real key events reach it where fill()'s synthetic insert may not.
      await input.click({ timeout: STEP_TIMEOUT_MS });
      await page.keyboard.type(config.text);
    } else {
      await input.fill(config.text, { timeout: STEP_TIMEOUT_MS });
    }
  } catch (error) {
    throw new Error(`disclosure_failed: ${name} chat input fill failed: ${errorMessage(error)}`);
  }
  const renderedAt = new Date().toISOString();
  try {
    await input.press('Enter', { timeout: STEP_TIMEOUT_MS });
  } catch (error) {
    throw new Error(`disclosure_failed: ${name} chat message submission failed: ${errorMessage(error)}`);
  }
  if (!await verifyRenderedText(page, config.text)) {
    throw new Error(`disclosure_failed: sent text could not be verified in ${name} chat`);
  }
  throwIfAborted(signal);
  await reportDisclosureVerified(connectionId, config, renderedAt, signal);
}

async function reportDisclosureVerified(
  connectionId: string,
  config: VoltaDisclosureConfig,
  renderedAt: string,
  signal?: AbortSignal,
): Promise<void> {
  const verifiedAt = new Date().toISOString();
  let response: Response;
  try {
    response = await fetch(config.callbackUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-secret': config.internalSecret,
      },
      body: JSON.stringify({
        connection_id: connectionId,
        status: 'disclosure_verified',
        rendered_text_sha256: createHash('sha256').update(config.text, 'utf8').digest('hex'),
        rendered_at: renderedAt,
        verified_at: verifiedAt,
      }),
      signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
    });
  } catch (error) {
    throwIfAborted(signal);
    throw new Error(`disclosure_failed: callback request failed: ${errorMessage(error)}`);
  }
  if (!response.ok) {
    throw new Error(`disclosure_failed: callback returned HTTP ${response.status}`);
  }
}

/** In-join attempts at the Meet notice; bounds repeat posts if verification itself is broken. */
const MEET_DISCLOSURE_MAX_ATTEMPTS = 6;

export async function discloseInMeeting(
  page: Page,
  connectionId: string,
  config: VoltaDisclosureConfig,
  platform: DisclosurePlatform,
  signal?: AbortSignal,
): Promise<DisclosureOutcome> {
  const participantKeys = await waitForRemoteParticipant(page, config, platform, signal);
  if (participantKeys === null) return { status: 'no_participant' };
  if (platform !== 'google_meet') {
    try {
      await postDisclosure(page, connectionId, config, platform, signal);
    } catch (error) {
      console.error(`[bot] disclosure: ${errorMessage(error)}`);
      throw error;
    }
    return { status: 'disclosed', participantKeys };
  }
  const deadline = Date.parse(config.participantDeadlineAt);
  let attempt = 1;
  while (true) {
    try {
      // A retry must not post the notice again if an earlier attempt already rendered it
      // (e.g. only verification or the callback failed): confirm the visible notice instead.
      if (attempt > 1 && await verifyRenderedText(page, config.text)) {
        await reportDisclosureVerified(connectionId, config, new Date().toISOString(), signal);
      } else {
        await postDisclosure(page, connectionId, config, platform, signal);
      }
      return { status: 'disclosed', participantKeys };
    } catch (error) {
      throwIfAborted(signal);
      console.error(`[bot] disclosure: ${errorMessage(error)}`);
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || attempt >= MEET_DISCLOSURE_MAX_ATTEMPTS) throw error;
      await page.waitForTimeout(Math.min(DISCLOSURE_RETRY_MS, remainingMs));
      if (Date.now() > deadline) throw error;
      throwIfAborted(signal);
      attempt += 1;
      console.log(`[bot] disclosure: retry attempt ${attempt}`);
    }
  }
}

export function discloseInGoogleMeet(
  page: Page,
  connectionId: string,
  config: VoltaDisclosureConfig,
  signal?: AbortSignal,
): Promise<DisclosureOutcome> {
  return discloseInMeeting(page, connectionId, config, 'google_meet', signal);
}

export type DisclosureMonitorScheduler = (inspect: () => Promise<void>) => () => void;

const intervalDisclosureMonitor: DisclosureMonitorScheduler = (inspect) => {
  const timer = setInterval(() => { void inspect(); }, PARTICIPANT_MONITOR_MS);
  timer.unref();
  return () => clearInterval(timer);
};

export function startDisclosureMonitor(
  page: Page,
  connectionId: string,
  config: VoltaDisclosureConfig,
  platform: DisclosurePlatform,
  initiallyDisclosedParticipants: ReadonlySet<string>,
  schedule: DisclosureMonitorScheduler = intervalDisclosureMonitor,
): () => void {
  const disclosedParticipants = new Set(initiallyDisclosedParticipants);
  let stopped = false;
  let posting = false;
  let retryAt = 0;
  let attempt = 0;
  const inspect = async (): Promise<void> => {
    if (stopped || posting || page.isClosed() || Date.now() < retryAt) return;
    const participants = await remoteParticipantKeys(page, config.botName, platform);
    const hasUndisclosedParticipant = [...participants].some((key) => !disclosedParticipants.has(key));
    if (!hasUndisclosedParticipant) return;
    attempt += 1;
    if (attempt > 1) console.log(`[bot] disclosure: retry attempt ${attempt}`);
    posting = true;
    try {
      await postDisclosure(page, connectionId, config, platform);
      for (const key of participants) disclosedParticipants.add(key);
      retryAt = 0;
      attempt = 0;
    } catch (error) {
      retryAt = Date.now() + DISCLOSURE_RETRY_MS;
      console.error(`[bot] disclosure: ${errorMessage(error)}; retry scheduled`);
    } finally {
      posting = false;
    }
  };
  const cancelScheduledInspection = schedule(inspect);
  return () => {
    stopped = true;
    cancelScheduledInspection();
  };
}

export function startGoogleMeetDisclosureMonitor(
  page: Page,
  connectionId: string,
  config: VoltaDisclosureConfig,
  initiallyDisclosedParticipants: ReadonlySet<string>,
  schedule: DisclosureMonitorScheduler = intervalDisclosureMonitor,
): () => void {
  return startDisclosureMonitor(
    page,
    connectionId,
    config,
    'google_meet',
    initiallyDisclosedParticipants,
    schedule,
  );
}
