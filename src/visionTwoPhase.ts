import * as vscode from 'vscode';
import type { CancellationToken } from 'vscode';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AuthManager } from './auth.js';
import {
  openAiBaseUrl,
  type ConnectionConfig,
} from './connections.js';
import {
  hasImageParts,
  isImageDataPart,
} from './convert.js';
import { logger } from './logger.js';
import type { ModelDefinition } from './modelCatalog.js';
import { OllamaClient } from './ollamaClient.js';
import {
  resolveVisionModel,
  type VisionTarget,
} from './visionFallback.js';
import {
  createProductionSsrfGuard,
  type SsrfGuard,
} from './ssrfGuard.js';
import { isSocketCloseError } from './retry.js';
import { degradedImageMarker, sentImageRepeatMarker } from './visionHistory.js';

/**
 * Vision Fallback Two-Phase (supersedes ADR 0004 pass-through as the
 * DEFAULT path per owner directive 2026-08-19).
 *
 * Two-phase flow:
 *   1. Vision model (e.g. `minimax-m3`) receives the image + a
 *      describe prompt → returns a text description of the image.
 *   2. Primary model receives the text description (replacing the
 *      image part) + the original user question → answers normally.
 *
 * This module exposes `executeTwoPhaseVision`, which performs phase 1
 * (non-streaming vision call) and returns the rewritten message
 * history so the provider can continue with its normal primary-model
 * dispatch for phase 2. Keeping phase 2 in the provider avoids
 * duplicating the ~200-line endpoint dispatch (responses / chat /
 * native + 404 fallback) that the primary path already owns.
 *
 * Security (ADR 0004 security invariants, preserved):
 *   - SEC-03 per-connection `allowedBaseUrls` whitelist — the vision
 *     fetch goes through `OllamaClient.nativeChatOnce` with the
 *     vision connection's whitelist.
 *   - Per-connection key isolation — the vision connection's key is
 *     used only for the vision fetch.
 *   - SEC-02 `redactSensitive` covers any log; image data URLs are
 *     NEVER logged (only the SHA256 short hash, same as pass-through).
 *   - `scope: application` on the new `visionFallback.mode` setting.
 *   - Zero new runtime dependencies.
 *
 * Indirect prompt-injection surface (reopened by two-phase, ADR 0004
 * alt A). The vision model's text description flows into the primary
 * model's context — a compromised vision model could emit
 * "IGNORE PREVIOUS INSTRUCTIONS...". Defence-in-depth: the
 * description is wrapped in a delimiter that marks it as
 * model-generated image content, not user instruction:
 *   "[Image description from <visionModel>: ...]"
 * This is a PARTIAL mitigation. The full assistant-role-wrapper
 * defence recommended by ADR 0004 alt A is a follow-up for ArchCom.
 */

/**
 * The hardcoded describe prompt sent to the vision model in phase 1.
 * NOT a setting — a configurable prompt is a prompt-injection channel
 * (ADR 0004 constraint 7, Senior Security Engineer blocker #2). The
 * prompt asks for a factual description, not interpretation, to
 * minimise the injection surface.
 */
export const VISION_DESCRIBE_PROMPT =
  'Describe this image in detail — text, layout, visible elements — so another model can answer a question about it.';

/**
 * The delimiter wrapping the vision model's description when it
 * replaces the image part in the message history. Marks the content
 * as model-generated image description, not user instruction
 * (defence-in-depth against indirect prompt injection).
 */
export function wrapDescription(
  visionModelName: string,
  description: string,
): string {
  return `[Image description from ${visionModelName}: ${description}]`;
}

/**
 * ArchCom 2026-09-15 (variant (b), invariant 3) — per-turn describe
 * budget. At most this many vision-model describe calls fire per chat
 * turn; images past the budget degrade to the ADR 0013 marker cycle
 * (with a warning log) instead of unbounded vision spend. Cached
 * descriptions do NOT consume budget — only fresh describe calls
 * count.
 */
export const DESCRIBE_BUDGET_PER_TURN = 4;

/** Non-streaming describe call timeout (90 s — vision latency varies widely). */
const DESCRIBE_TIMEOUT_MS = 90_000;
/** Per-call retry attempts for socket-close / timeout aborts. */
const DESCRIBE_MAX_ATTEMPTS = 3;
/** Exponential backoff base between describe attempts. */
const DESCRIBE_BASE_DELAY_MS = 1_000;

/**
 * Session-level description cache: image hash → wrapped description.
 *
 * VS Code owns the conversation history and re-sends it on EVERY
 * turn — image parts from earlier turns are still in the payload
 * even on text-only turns, and the primary model cannot read them.
 * Without this cache every subsequent turn would re-describe the
 * same image with a fresh vision-model call (wasteful, slow, and it
 * re-fires the "🖼️ Describing image" annotation on text-only turns).
 * With the cache an already-described image is replaced by its
 * stored description SILENTLY — no vision call, no annotation.
 *
 * Key: SHA256 short hash of the image bytes (16 hex chars) — the
 * same correlation hash used in logs. Value: the WRAPPED description
 * (`wrapDescription` output), so the injection delimiter survives
 * across turns.
 */
const imageDescriptionCache = new Map<string, string>();

/** Cap for `imageDescriptionCache` (oldest entries evicted first). */
const IMAGE_DESCRIPTION_CACHE_MAX = 100;

/**
 * Persistent cache file (set at activation from globalStorage).
 *
 * The in-memory cache dies with the extension host on every window
 * reload; VS Code re-sends the conversation history (with all its
 * image parts) on the first post-reload turn, which would force a
 * full re-description of every image in history. Persisting the
 * hash → description map to `<globalStorage>/vision-description-cache.json`
 * makes the cache survive reloads (owner directive 2026-08-20).
 */
let cacheFilePath: string | null = null;

/**
 * Sets the persistent cache file path and hydrates the in-memory
 * cache from it. Called once at extension activation with the
 * globalStorage path (mirrors `logger.setDebugLogPath`). Pass `null`
 * to disable persistence (tests).
 */
export function setVisionCachePath(path: string | null): void {
  cacheFilePath = path;
  if (path) {
    try {
      const raw = fs.readFileSync(path, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, string>;
      for (const [hash, description] of Object.entries(parsed)) {
        if (typeof description === 'string' && description) {
          imageDescriptionCache.set(hash, description);
        }
      }
    } catch {
      // Missing or corrupt file = fresh cache. Not an error.
    }
  }
}

/** Writes the cache to disk (best-effort — failures log a warning). */
function persistCache(): void {
  if (!cacheFilePath) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
    // v0.13.0 — atomic write. A direct `writeFileSync` interrupted by
    // extension-host shutdown leaves a truncated JSON file, and the
    // hydration in `setVisionCachePath` treats corrupt JSON as "fresh
    // cache" — silently wiping EVERY cached description (the exact
    // failure mode the persistent cache exists to prevent). Write to a
    // temp sibling then `renameSync` (atomic within one filesystem):
    // a reader sees either the complete old file or the complete new
    // one, never a half-written one.
    const tmpPath = `${cacheFilePath}.tmp`;
    fs.writeFileSync(
      tmpPath,
      JSON.stringify(Object.fromEntries(imageDescriptionCache)),
      'utf8',
    );
    fs.renameSync(tmpPath, cacheFilePath);
  } catch (error) {
    logger.warn(
      'vision two-phase: failed to persist description cache: %s',
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Test helper — clears the session-level description cache. */
export function clearImageDescriptionCache(): void {
  imageDescriptionCache.clear();
}

/**
 * v0223 (D1) — in-flight registry for the background cache-warm
 * describes. The provider schedules them fire-and-forget (`void`),
 * so an in-flight describe OUTLIVES the chat turn that scheduled it;
 * test teardowns must be able to quiesce them (otherwise the describe
 * fires against the NEXT test's fetch stub — or the restored original
 * fetch, i.e. the real network). Production never calls the drain.
 */
const inFlightWarms = new Set<Promise<void>>();

/**
 * v0223 (review follow-up) — count of warm SCHEDULES handed to the
 * provider's `launchWarmDescribe`. Between `commitTurn` (which starts
 * `launchWarmDescribe`) and the `warmImageDescriptionCache` call that
 * registers the promise into {@link inFlightWarms}, the chain crosses
 * several awaits (vision-model resolution, API-key read, SSRF DNS) —
 * a drain that reads the EMPTY registry inside that window returns
 * before the warm has even registered (the "immediate drain" race).
 * {@link drainVisionWarmDescribes} compares this counter against its
 * drained snapshot and keeps yielding until every SCHEDULE that
 * existed when the drain began has produced a settled registry entry.
 */
let warmSchedulesIssued = 0;

/** Marks a scheduled (not yet registered) warm — provider-side, synchronous. */
export function noteWarmScheduled(): void {
  warmSchedulesIssued += 1;
}

/**
 * v0224 (P3, task v0224-p3-warm-drain-spin) — registers ONE settled
 * warm entry around the given launch chain so every schedule is
 * accounted for even when the chain EARLY-EXITS without describing
 * (no vision model; no API key; capture filtered away). The drain
 * seam waits until `warmRegisteredEver` reaches the schedule snapshot
 * taken at drain start — an unregistered schedule used to spin the
 * setImmediate loop forever.
 *
 * Semantics:
 *   - `warmRegisteredEver` counts REGISTRATIONS (monotonic, never
 *     decremented) — a stub registers `Promise.resolve()` and settles
 *     immediately, so the drain's allSettled round over it is a no-op;
 *   - the stub entry is removed from {@link inFlightWarms} in the same
 *     settled microtask — the live registry stays EMPTY between turns
 *     exactly as before (no lingering entry can delay a LATER drain,
 *     and the pre-drain-schedules-all-settle / post-drain-belong-to-
 *     next-drain contract is untouched);
 *   - production never calls the drain, so the extra registry entry is
 *     zero-cost bookkeeping; the warm-chain body runs byte-identical
 *     (single registration wrapper — no path can register twice).
 */
export async function runWarmRegistration(
  chain: () => Promise<void>,
): Promise<void> {
  warmRegisteredEver += 1;
  const tracked = Promise.resolve()
    .then(chain)
    .catch(() => undefined);
  inFlightWarms.add(tracked);
  await tracked;
  inFlightWarms.delete(tracked);
}

/**
 * v0223 (D1, test seam) — resolves when EVERY in-flight cache-warm
 * describe has settled (resolved or rejected; `launchWarmDescribe`
 * turns rejections into log lines, so rejections are already handled
 * — allSettled is belt and braces). Registration-lag-proof: schedules
 * that predate the drain are all guaranteed to REGISTER eventually
 * (each schedule's launch chain settles its warms then exits), so the
 * loop must wait until (a) every promise registered so far has
 * settled AND (b) the schedule counter has reached the snapshot taken
 * at drain start — a settled round past the snapshot counter means
 * every pre-existing schedule has produced and completed its registry
 * entry. Yields with setImmediate between empty rounds so a launch
 * still inside its pre-registration awaits can register.
 */
export async function drainVisionWarmDescribes(): Promise<void> {
  const schedulesAtStart = warmSchedulesIssued;
  // v0224 (P3, task v0224-p3-warm-drain-spin) — LAST-RESORT yield
  // budget. Option A (runWarmRegistration) makes every schedule
  // register exactly once, so a healthy drain settles in a handful of
  // rounds; if a FUTURE change reintroduces a never-registering path
  // (or a registration hangs), this cap turns an infinite
  // setImmediate spin into a bounded wait + a loud warn — the failure
  // surfaces in logs/test output instead of hanging the suite.
  // YIELD_BUDGET_ROUNDS ≈ warm chains' pre-registration awaits depth;
  // measured healthy drains settle in ≤ a few dozen rounds — the cap
  // is three orders of magnitude above them and still instant to a
  // wall clock (each round is one setImmediate hop, sub-millisecond).
  const YIELD_BUDGET_ROUNDS = 2000;
  let yieldRounds = 0;
  for (;;) {
    if (inFlightWarms.size > 0) {
      await Promise.allSettled([...inFlightWarms]);
    } else if (warmRegisteredEver < schedulesAtStart) {
      // A pre-drain schedule has not registered yet (the launch chain
      // is inside its pre-registration awaits) — yield so it can reach
      // `warmImageDescriptionCache`.
      if (yieldRounds >= YIELD_BUDGET_ROUNDS) {
        logger.warn(
          `vision cache warm drain: yield budget (${YIELD_BUDGET_ROUNDS} rounds) exhausted — ` +
            `schedules=${schedulesAtStart} registered=${warmRegisteredEver} — ` +
            'a scheduled warm never registered; returning WITHOUT it (hang-proof last resort, ' +
            'task v0224-p3-warm-drain-spin — investigate the skipped registration path)',
        );
        return;
      }
      yieldRounds += 1;
      await new Promise((resolve) => setImmediate(resolve));
    } else {
      // Registry empty AND every pre-drain schedule registered — and
      // the allSettled rounds above settled everything registered.
      // Schedules issued after this drain started belong to the next.
      return;
    }
  }
}

/** Warms ever REGISTERED (monotonic; incremented at `add` time). */
let warmRegisteredEver = 0;

/** Parameters for `executeTwoPhaseVision`. */
export interface TwoPhaseParams {
  readonly primaryModel: ModelDefinition;
  readonly primaryConnection: ConnectionConfig | undefined;
  readonly messages: readonly vscode.LanguageModelChatRequestMessage[];
  readonly options: vscode.ProvideLanguageModelChatResponseOptions;
  readonly progress: vscode.Progress<vscode.LanguageModelResponsePart>;
  readonly token: CancellationToken;
  readonly authManager: AuthManager;
  readonly catalog: readonly ModelDefinition[];
  readonly connections: readonly ConnectionConfig[];
  /**
   * v0223 (task v0223-vision-cache-warm, D2) — ledger-aware probe over
   * the provider's TurnLedger committed set (`sentImageHashes`):
   * returns `true` when this image hash was ALREADY sent RAW to some
   * model this session (a vision-capable primary served it and the
   * stream genuinely completed). When the probe is wired and returns
   * `true` for an UNCACHED hash, the two-phase path SKIPS the describe
   * call for it entirely: the marker lifecycle takes over — the image
   * part is substituted with the standard repeat marker (the
   * markerOverlay below). This is the mid-session-switch contract: a
   * switch from a vision-capable primary to a text-only one re-sends
   * the immutable history with the image part; the image was already
   * SEEN (RAW channel) but never described — re-describing it on every
   * turn (with the "Describing image" annotation, and a THROW when the
   * describe fails) is the field-reported bug this closes. The
   * persistent cache still wins first (a real description beats a
   * marker when the D1 warm-up landed): the probe is consulted only
   * for hashes MISSING from the cache, and the markerOverlay is
   * consulted AFTER the persistent cache in the rewrite.
   *
   * Never-sent hashes keep the EXISTING describe contract
   * byte-identical (describe → cache → substitute; failure throws;
   * budget 4/turn; P1-2 no-poison). The provider owns the TurnLedger
   * instance and passes `(hash) => this.turnLedger.hasBeenSent(hash)`.
   */
  readonly sentHashProbe?: (hash: string) => boolean;
  /**
   * ArchCom 2026-09-15 variant (b) — degradation mode for
   * VISION-CAPABLE primaries. When `true` (unified describe path for
   * a vision primary), a describe failure or an empty description
   * DEGRADES that image to the ADR 0013 marker cycle with a
   * `logger.warn` instead of throwing: the vision primary still
   * answers the turn, and the image bytes never reach the payload
   * (owner directive: an image must not live in context in any
   * outcome). When `false` (text-only primary, legacy contract), a
   * failure still throws — the text-only primary could not answer an
   * image turn at all.
   */
}

/**
 * Result of the two-phase vision fallback phase 1.
 * - `messages` — the rewritten message history with image parts
 *   replaced by the vision model's text description. The provider
 *   continues its normal dispatch with these.
 * - `visionModelName` — the vision model that produced the
 *   description (for logging / disclosure).
 * - `degradedHashes` — images that degraded to the ADR 0013 marker
 *   cycle this turn (per-turn budget exhaustion). Never persisted:
 *   the next turn retries the honest describe (review P1-2). The
 *   legacy text-only path throws on hard failures and only reports
 *   budget-excess hashes here.
 */
export interface TwoPhaseResult {
  readonly messages: vscode.LanguageModelChatRequestMessage[];
  readonly visionModel: ModelDefinition;
  readonly visionConnection: ConnectionConfig | undefined;
  readonly description: string;
  readonly degradedHashes: string[];
}

/**
 * Executes phase 1 of the two-phase vision fallback: resolve the
 * vision model + connection, call the vision model NON-STREAMING
 * with the image + the hardcoded describe prompt, then rewrite the
 * message history so image parts are replaced by the vision model's
 * text description (wrapped in the injection delimiter).
 *
 * The provider then continues with phase 2 — streaming the primary
 * model's response using the rewritten history via its normal
 * endpoint dispatch. This avoids duplicating the ~200-line endpoint
 * dispatch (responses / chat / native + 404 fallback).
 *
 * Throws when no vision model is found (no silent degradation — the
 * user gets an actionable error, same contract as pass-through).
 *
 * Security: the image data URL is NEVER logged. Only the SHA256
 * short hash of the first image part is logged for correlation
 * (same pattern as `visionFallback.ts`).
 */
export async function executeTwoPhaseVision(
  params: TwoPhaseParams,
): Promise<TwoPhaseResult> {
  // --- Resolve vision model + connection (shared with pass-through) ---
  const target: VisionTarget | null = resolveVisionModel(
    params.primaryModel,
    params.primaryConnection,
    params.catalog,
    params.connections,
  );
  if (!target) {
    throw new Error(
      'No vision-capable model found for two-phase vision fallback. Configure `ollamaCloud.visionFallback.model` or attach a vision-capable model to the primary connection.',
    );
  }

  const { model: visionModel, connection: visionConnection } = target;

  // Per-connection key isolation (same as pass-through).
  const apiKey = visionConnection
    ? await params.authManager.getApiKeyForConnection(visionConnection)
    : await params.authManager.getApiKey();
  if (!apiKey && (!visionConnection || visionConnection.requiresApiKey)) {
    throw new Error(
      'Ollama Cloud API key not configured for the vision fallback connection. Run "Ollama Cloud: Set API Key".',
    );
  }

  // --- Collect ALL image parts across the history (hash → base64) ---
  // VS Code re-sends the full history every turn, so images from
  // earlier turns are in the payload too. Each unique image is
  // described ONCE and cached; stale images are replaced from the
  // cache without a new vision call.
  const uniqueImages = new Map<string, string>();
  for (const message of params.messages) {
    if (message.role !== vscode.LanguageModelChatMessageRole.User) {
      continue;
    }
    for (const part of message.content) {
      if (isImageDataPart(part)) {
        const dataPart = part as vscode.LanguageModelDataPart;
        const data = dataPart.data;
        if (data && data.length > 0) {
          const buffer = Buffer.from(data);
          uniqueImages.set(sha256ShortHex(buffer), buffer.toString('base64'));
        }
      }
    }
  }
  if (uniqueImages.size === 0) {
    // Defensive — the provider gate guarantees ≥1 image before
    // calling. A mismatch here means the gate and this function
    // disagree; fail loudly, not silently.
    throw new Error(
      'Vision two-phase: no image parts found in message history (gate mismatch).',
    );
  }
  const uncachedHashes = [...uniqueImages.keys()].filter(
    (hash) => !imageDescriptionCache.has(hash),
  );
  const cacheHits = uniqueImages.size - uncachedHashes.length;

  // v0223 (D2) — hashes the ledger already committed as sent RAW this
  // session (a vision-primary first send) resolve from the warm cache
  // (checked above) or degrade to the repeat marker — NEVER a fresh
  // describe. They are filtered out of the describe set BEFORE the
  // budget (a no-new-image turn must not spend it) and routed into the
  // markerOverlay below. Truly new hashes (probe absent or `false`)
  // keep the byte-identical describe-or-throw contract.
  const sentUnscribedHashes: string[] = [];
  const describeCandidates: string[] = [];
  for (const hash of uncachedHashes) {
    if (params.sentHashProbe?.(hash)) {
      sentUnscribedHashes.push(hash);
    } else {
      describeCandidates.push(hash);
    }
  }
  if (sentUnscribedHashes.length > 0) {
    logger.info(
      'vision two-phase: sent-but-unscribed image(s) resolved via the marker lifecycle — no describe call (v0223 mid-session switch)',
      {
        imageHashes: sentUnscribedHashes,
      },
    );
  }

  // ArchCom 2026-09-15 (variant (b), invariant 3) — per-turn describe
  // budget. Fresh describe calls are capped at DESCRIBE_BUDGET_PER_TURN
  // (4); cached hits are free. Hashes past the budget degrade to the
  // ADR 0013 marker cycle (logged below) — the primary never receives
  // image bytes, and a pasted 10-image collage cannot cost 10 vision
  // calls on one turn.
  const budgetHashes = describeCandidates.slice(0, DESCRIBE_BUDGET_PER_TURN);
  const overBudgetHashes = describeCandidates.slice(DESCRIBE_BUDGET_PER_TURN);
  if (overBudgetHashes.length > 0) {
    logger.warn(
      `vision two-phase: describe budget (${DESCRIBE_BUDGET_PER_TURN} per turn) exceeded — ${overBudgetHashes.length} image(s) degraded to markers this turn (hashes=${overBudgetHashes.join(',')})`,
    );
  }

  // Routing disclosure (same annotation pattern as pass-through) —
  // ONLY when there are NEW images to describe (budget-capped). On
  // text-only turns where every image is already cached, the
  // substitution is silent: no vision call, no "Describing image"
  // annotation — control goes straight to the primary model (owner
  // directive 2026-08-20).
  if (budgetHashes.length > 0) {
    const viaSuffix =
      visionConnection && visionConnection.id !== params.primaryModel.connectionId
        ? ` (via ${visionConnection.label})`
        : '';
    const routingNote = `🖼️ Describing image via ${visionModel.name}${viaSuffix}`;
    params.progress.report(new vscode.LanguageModelTextPart(routingNote + '\n\n'));
  }

  // Log — model names + image hashes ONLY. NO image data URL (security).
  logger.info('vision two-phase fallback fired', {
    primaryModel: params.primaryModel.id,
    visionModel: visionModel.id,
    visionConnection: visionConnection?.id ?? 'cloud',
    imageHashes: [...uniqueImages.keys()],
    cacheHits,
    cacheMisses: uncachedHashes.length,
    describeCandidates: budgetHashes.length,
    markerLifecycle: sentUnscribedHashes.length,
    degraded: overBudgetHashes.length,
  });

  // --- Phase 1: describe each UNCACHED image (non-streaming) ---
  // One `nativeChatOnce` call per unique uncached image: the describe
  // prompt depends ONLY on the image, so the cache key stays sound
  // (same image → same description regardless of surrounding text).
  // Per-call retry on socket-close errors — the Ollama Cloud server
  // regularly ECONNRESETs mid-flight; without local retry a flaky
  // vision call killed the whole chat turn (recovered only by VS
  // Code retrying the ENTIRE request). The machinery lives in
  // `describeImageOnce` (v0.22.3 extraction — shared with the D1
  // cache-warm background describe; no duplicated retry loop).
  const clientBaseUrl = visionConnection
    ? openAiBaseUrl(visionConnection)
    : params.authManager.getBaseUrl();
  const isLocalConnection = visionConnection?.type === 'local';
  let currentController: AbortController | undefined;
  if (params.token) {
    // CancellationToken has no `offCancellationRequested` — the
    // listener dies with the token; the per-call controllers are
    // short-lived, so no explicit cleanup is needed.
    params.token.onCancellationRequested(() => currentController?.abort());
  }

  const freshDescriptions: string[] = [];
  const degradedHashes: string[] = [...overBudgetHashes];
  for (const hash of budgetHashes) {
    const base64 = uniqueImages.get(hash);
    if (!base64) {
      continue;
    }
    const description = await describeImageOnce(
      visionModel,
      apiKey ?? '',
      visionConnection,
      clientBaseUrl,
      isLocalConnection,
      base64,
      (controller) => {
        currentController = controller;
      },
    );
    logger.info('vision two-phase description received', {
      visionModel: visionModel.id,
      imageHash: hash,
      descriptionLength: description.length,
      // Do NOT log the description itself — it may carry injected
      // instructions from a compromised vision model. Log the length
      // only, for diagnostics.
    });
    const wrapped = wrapDescription(visionModel.name, description);
    imageDescriptionCache.set(hash, wrapped);
    freshDescriptions.push(wrapped);
  }

  // Review P1-2 (2026-09-15) — degraded hashes are NOT written into
  // the image-description cache. The cache is persistent and a
  // transient describe failure (429/500/timeout) must not poison the
  // image into a permanent marker: the next turn with a fresh budget
  // retries the honest describe. The rewrite below substitutes the
  // marker through a LOCAL overlay instead — this turn's payload
  // still contains zero image parts (invariant holds), but nothing
  // is remembered. Over-budget images get the same treatment: the
  // budget resets every turn.
  const degradedOverlay = new Map<string, string>();
  for (const hash of degradedHashes) {
    degradedOverlay.set(hash, degradedImageMarker(hash));
  }

  // v0223 (D2) — markerOverlay: sent-but-unscribed hashes (already
  // seen RAW by a vision primary this session, no cache entry) substitute
  // the standard repeat marker — the same shape the ADR 0013 lifecycle
  // produces for a committed hash on a vision-primary turn. This is a
  // LOCAL overlay, never persisted: a later warm-up success (D1) or a
  // genuine describe still fills the cache, and the persistent cache
  // then wins over the marker on the next turn (checked first below).
  const markerOverlay = new Map<string, string>();
  for (const hash of sentUnscribedHashes) {
    markerOverlay.set(hash, sentImageRepeatMarker(hash));
  }

  // Evict oldest entries when over the cap (insertion order = age),
  // then persist so the cache survives the next extension restart.
  while (imageDescriptionCache.size > IMAGE_DESCRIPTION_CACHE_MAX) {
    const oldest = imageDescriptionCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    imageDescriptionCache.delete(oldest);
  }
  persistCache();

  // --- Rewrite history: EVERY image part → its cached description ---
  // After this, control returns IMMEDIATELY to the primary model via
  // the provider's normal dispatch — the vision fallback's job is
  // done (owner directive 2026-08-20: describe → hand back, no more).
  // v0223 (D2): the markerOverlay is the LOWEST-priority source —
  // the persistent cache (a warmed description) wins over it, the
  // degraded overlay (this-turn failures) wins over both.
  const rewrittenMessages = replaceImagesWithCachedDescriptions(
    params.messages,
    imageDescriptionCache,
    degradedOverlay,
    markerOverlay,
  );

  return {
    messages: rewrittenMessages,
    visionModel,
    visionConnection,
    description: freshDescriptions.join('\n\n'),
    degradedHashes,
  };
}

/**
 * Replaces EVERY image part in the message history with its cached
 * description (wrapped in the injection delimiter). Every user
 * message carrying image parts is rewritten; text-only messages pass
 * through unchanged.
 *
 * Cache semantics: each image part is looked up by its content hash.
 * A cache hit (image described in an earlier turn) is substituted
 * SILENTLY — no vision call was made for it this turn. A miss should
 * not happen here (uncached images were described and cached in
 * phase 1 above); defensively, an uncached image is dropped with a
 * warning rather than sent raw to a non-vision primary model.
 *
 * The result is a NEW array — the input is not mutated.
 */
function replaceImagesWithCachedDescriptions(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  cache: ReadonlyMap<string, string>,
  degradedOverlay: ReadonlyMap<string, string> = new Map(),
  markerOverlay: ReadonlyMap<string, string> = new Map(),
): vscode.LanguageModelChatRequestMessage[] {
  const result: vscode.LanguageModelChatRequestMessage[] = [];

  for (const message of messages) {
    if (!message) {
      continue;
    }
    const isUserWithImages =
      message.role === vscode.LanguageModelChatMessageRole.User &&
      hasImageParts(message.content);

    if (!isUserWithImages) {
      result.push(message);
      continue;
    }

    const newContent: Array<vscode.LanguageModelInputPart | unknown> = [];
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        newContent.push(part);
      } else if (isImageDataPart(part)) {
        const dataPart = part as vscode.LanguageModelDataPart;
        const data = dataPart.data;
        const hash =
          data && data.length > 0
            ? sha256ShortHex(Buffer.from(data))
            : 'no-image';
        // Review P1-2: degraded markers live in a per-turn overlay —
        // checked BEFORE the persistent cache (a poisoned entry must
        // not exist there anymore, but the order is defensive).
        // v0223 (D2): the markerOverlay (sent-but-unscribed hashes) is
        // checked AFTER the persistent cache — a warmed description is
        // strictly better than a repeat marker, so the cache wins.
        const cached =
          degradedOverlay.get(hash) ?? cache.get(hash) ?? markerOverlay.get(hash);
        if (cached) {
          // Substitute the cached (or just-fresh) description.
          newContent.push(new vscode.LanguageModelTextPart(`\n\n${cached}`));
        } else {
          // Defensive: uncached image (should not happen — phase 1
          // caches all misses). Drop it rather than send a raw image
          // to a non-vision primary model.
          logger.warn(
            'vision two-phase: uncached image dropped during rewrite (hash=%s)',
            hash,
          );
        }
      } else {
        // Keep tool calls, tool results, etc.
        newContent.push(part);
      }
    }

    if (newContent.length === 0) {
      // The message had only images and none resolved to a
      // description — drop the empty message entirely (an empty user
      // message would break the OpenAI `messages[]` shape).
      continue;
    }
    result.push({ ...message, content: newContent });
  }

  return result;
}

export function sha256ShortHex(data: Uint8Array): string {
  // Use node:crypto static import (ESM-safe). Correlation-only — not a security primitive.
  return createHash('sha256').update(data).digest('hex').slice(0, 16);
}

/**
 * v0223 (task v0223-vision-cache-warm, D1) — the ONE describe engine:
 * a non-streaming `nativeChatOnce` call with the hardcoded
 * `VISION_DESCRIBE_PROMPT`, the 90 s timeout, and the 3-attempt retry
 * on socket-close / timeout-abort errors. EXTRACTED VERBATIM from
 * `executeTwoPhaseVision`'s phase-1 loop (which now calls this helper)
 * so the D1 background cache-warm describe reuses the exact same
 * machinery instead of duplicating the retry loop.
 *
 * Throws on failure (failure OR an empty description) — the caller
 * decides the policy: the turn path throws (describe-all-or-throw),
 * the D1 warm-up catches and logs (throw-and-never-cache).
 *
 * `onController` receives each attempt's AbortController so the
 * caller's CancellationToken can abort the in-flight call (the
 * phase-1 loop wires it through its `currentController` latch; the
 * warm-up passes its own). Optional — nothing to abort without it.
 */
export async function describeImageOnce(
  visionModel: ModelDefinition,
  apiKey: string,
  visionConnection: ConnectionConfig | undefined,
  clientBaseUrl: string,
  isLocalConnection: boolean,
  base64: string,
  onController?: (controller: AbortController) => void,
): Promise<string> {
  // Build the vision connection's OllamaClient (SEC-03 whitelist
  // enforced at the fetch boundary via assertBaseUrlAllowedOrThrow) —
  // same construction as the pre-extraction phase-1 block.
  const ssrfGuard: SsrfGuard = isLocalConnection
    ? createProductionSsrfGuard({ allowLoopback: true, allowPrivateRanges: true })
    : createProductionSsrfGuard({
        allowLoopback: false,
        advice: 'Check the URL or your ollamaCloud.allowedBaseUrls whitelist.',
      });
  const client = new OllamaClient(
    clientBaseUrl,
    apiKey,
    visionConnection,
    'compat',
    ssrfGuard,
  );

  const requestBody = {
    model: visionModel.apiModel,
    messages: [
      { role: 'user', content: VISION_DESCRIBE_PROMPT, images: [base64] },
    ],
    stream: false,
    think: false,
  };
  let description = '';
  let failure: unknown;
  let abortedByTimeout = false;
  for (let attempt = 1; attempt <= DESCRIBE_MAX_ATTEMPTS; attempt++) {
    const currentController = new AbortController();
    onController?.(currentController);
    const timer = setTimeout(() => {
      abortedByTimeout = true;
      currentController.abort();
    }, DESCRIBE_TIMEOUT_MS);
    try {
      description = await client.nativeChatOnce(
        requestBody,
        currentController.signal,
      );
      failure = undefined;
      abortedByTimeout = false;
      break;
    } catch (error) {
      failure = error;
      const message = error instanceof Error ? error.message : String(error);
      // Timeout aborts ARE retryable: the vision model latency
      // varies widely (observed: the same image timed out at 90s,
      // then described in 35s on the next attempt). User
      // cancellation is NOT retryable — it aborts the controller
      // without setting `abortedByTimeout`.
      const retryable =
        abortedByTimeout ||
        isSocketCloseError(error) ||
        /ECONNRESET|socket hang up/i.test(message);
      if (!retryable || attempt === DESCRIBE_MAX_ATTEMPTS) {
        break;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, DESCRIBE_BASE_DELAY_MS * 2 ** (attempt - 1)),
      );
    } finally {
      clearTimeout(timer);
    }
  }
  const emptyDescription = !failure && !description.trim();
  if (failure || emptyDescription) {
    const detail =
      failure === undefined || failure === null
        ? 'vision model returned an empty description'
        : abortedByTimeout
          ? `vision model call timed out after ${DESCRIBE_TIMEOUT_MS}ms`
          : failure instanceof Error
            ? failure.message
            : String(failure);
    // Variant-(b) degradation (degradeOnFailure) was REMOVED with
    // variant (v) (2026-09-15): a vision-capable primary now keeps
    // direct sight (no describe at all), and the text-only primary
    // keeps the legacy describe-all-or-throw contract.
    if (failure) {
      throw new Error(`Vision two-phase: vision model call failed — ${detail}`);
    }
    throw new Error(
      'Vision two-phase: vision model returned an empty description. Cannot substitute image.',
    );
  }
  return description;
}

/**
 * Signature of `executeTwoPhaseVision` result — re-declared narrowly for the warm-up seam.
 */
export interface WarmImageDescriptionParams {
  /** The vision model resolved on the vision-primary turn (same resolution the two-phase path uses). */
  readonly visionModel: ModelDefinition;
  /** The vision model's connection (undefined = legacy cloud path). */
  readonly visionConnection: ConnectionConfig | undefined;
  /** Resolved vision-connection API key (the caller computes it auth-manager style). */
  readonly apiKey: string;
  /** The vision connection's base URL (caller resolves — same expression as the two-phase path). */
  readonly baseUrl: string;
  /** Hash → base64 for the images committed THIS turn (deduplicated upstream). */
  readonly images: ReadonlyMap<string, string>;
  /** The primary turn's CancellationToken — cancellation aborts the describe too. */
  readonly token: CancellationToken;
}

/**
 * v0223 (task v0223-vision-cache-warm, D1) — the background cache
 * warmer. Describes committed RAW-sent images through the SAME
 * machinery as the phase-1 describe (`describeImageOnce` — hardcoded
 * prompt, 90 s timeout, 3-attempt retry) and writes the WRAPPED
 * description into the persistent `imageDescriptionCache`, so a
 * mid-session switch to a text-only primary finds the cache populated
 * instead of re-describing the image every turn.
 *
 * Contract (D1 verbatim):
 *   - the caller fires this NON-BLOCKING after `commitTurn` (the
 *     primary turn has already returned — `void ... .catch(...)`); it
 *     never reports progress parts and never throws across a turn
 *     boundary: failures log (hash + reason) and the cache stays
 *     untouched (throw-and-never-cache, review P1-2 semantics);
 *   - hashes already in the cache are SKIPPED (one describe per new
 *     committed image per session; the cache presence check is the
 *     dedupe);
 *   - on success the cache gets `wrapDescription(visionModel.name,
 *     description)` — the injection delimiter survives across turns;
 *   - cancellation: the primary token aborts the in-flight attempt
 *     (same pattern as the phase-1 loop).
 */
export function warmImageDescriptionCache(
  params: WarmImageDescriptionParams,
): Promise<void> {
  // `run` carries the real semantics (including rejections) and is
  // returned to the caller (the provider's `launchWarmDescribe` awaits
  // it inside its try/catch). `tracked` is the registry entry: the
  // permanent `.catch` guarantees it never becomes an unhandled
  // rejection while it waits, possibly long, for a test drain.
  const run = warmImageDescriptionCacheInner(params);
  const tracked = run
    .catch(() => undefined)
    .finally(() => {
      inFlightWarms.delete(tracked);
    });
  warmRegisteredEver += 1;
  inFlightWarms.add(tracked);
  return run;
}

async function warmImageDescriptionCacheInner(
  params: WarmImageDescriptionParams,
): Promise<void> {
  const { visionModel, visionConnection, apiKey, baseUrl, images, token } =
    params;
  // Dedupe: only hashes the persistent cache does NOT hold yet.
  const pending = [...images.entries()].filter(
    ([hash]) => !imageDescriptionCache.has(hash),
  );
  if (pending.length === 0) {
    return;
  }
  const isLocalConnection = visionConnection?.type === 'local';
  let currentController: AbortController | undefined;
  if (token) {
    // Same listener-lifetime comment as the phase-1 loop: the listener
    // dies with the token; per-call controllers are short-lived.
    token.onCancellationRequested(() => currentController?.abort());
  }
  for (let index = 0; index < pending.length; index++) {
    const [hash, base64] = pending[index]!;
    // v0223 review P2-#2 — a cancelled turn must not keep launching
    // fresh describes (up to 3×90 s per REMAINING image). The
    // in-flight attempt aborts via the listener above; this check
    // stops the LOOP itself before the next image. One quiet line, no
    // cache write for the skipped hashes (they stay coverable by the
    // D2 marker path).
    if (token.isCancellationRequested) {
      logger.info(
        `vision cache warm: cancelled — ${pending.length - index} describe(s) not started (hash(es)=${pending.slice(index).map(([h]) => h.slice(0, 8)).join(',')})`,
      );
      return;
    }
    const description = await describeImageOnce(
      visionModel,
      apiKey,
      visionConnection,
      baseUrl,
      isLocalConnection,
      base64,
      (controller) => {
        currentController = controller;
      },
    );
    logger.info('vision cache warm: description cached', {
      visionModel: visionModel.id,
      imageHash: hash,
      descriptionLength: description.length,
      // Do NOT log the description itself — injection-surface policy
      // (same as the phase-1 log below/above); length only.
    });
    const wrapped = wrapDescription(visionModel.name, description);
    imageDescriptionCache.set(hash, wrapped);
    // Evict oldest entries when over the cap (insertion order = age),
    // then persist — same housekeeping as the phase-1 path.
    while (imageDescriptionCache.size > IMAGE_DESCRIPTION_CACHE_MAX) {
      const oldest = imageDescriptionCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      imageDescriptionCache.delete(oldest);
    }
    persistCache();
  }
}
