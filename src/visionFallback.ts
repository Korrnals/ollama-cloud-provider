import * as vscode from 'vscode';
import type { CancellationToken } from 'vscode';
import { createHash } from 'node:crypto';
import { AuthManager } from './auth.js';
import { createCommitWindow } from './commitWindow.js';
import {
  findConnection,
  openAiBaseUrl,
  type ConnectionConfig,
} from './connections.js';
import {
  convertMessagesToOpenAI,
  countOpenAIRequestChars,
  hasImageParts,
} from './convert.js';
import { convertToResponsesInput } from './convertResponses.js';
import {
  isChatKnownUnavailable,
  isResponsesKnownUnavailable,
  markChatAvailable,
  markChatUnavailable,
  markResponsesAvailable,
  markResponsesUnavailable,
} from './capabilityCache.js';
import { logger } from './logger.js';
import type { ModelDefinition } from './modelCatalog.js';
import { OllamaClient } from './ollamaClient.js';
import { ResponsesClient } from './responsesClient.js';
import { HttpError } from './retry.js';
import type { UsageInfo } from './protocolTypes.js';

/**
 * Vision Fallback Pass-through (ADR 0004).
 *
 * When the primary model cannot handle an image and the user has
 * enabled `ollamaCloud.visionFallback.enabled`, the extension swaps
 * to a vision-capable model for THAT single turn. The vision model
 * answers the user directly via the existing `streamChat`. The
 * primary model is not involved in that turn; the next turn returns
 * to the primary.
 *
 * Constraints (binding — ADR 0004):
 *   1. Single-hop. One vision call per turn. No loop, no multi-hop.
 *   2. Opt-in, default off (`visionFallback.enabled`).
 *   5. Auto-search first vision-capable model when model not set.
 *   6. Vision endpoint = `ConnectionConfig` (SEC-03 per-connection
 *      whitelist + key isolation). Never a standalone URL.
 *   7. Hardcoded prompt — N/A for pure pass-through: the user's
 *      original message + image is forwarded to the vision model
 *      UNCHANGED. No intermediate prompt is injected.
 *   8. Routing disclosure notification. Never silent.
 *   9. No silent degradation — fallback disabled + primary non-vision
 *      → throw (preserved in `provider.ts`).
 *
 * This module exposes three pure-ish entry points used by the
 * provider: `shouldFallback`, `resolveVisionModel`, and
 * `executePassThrough`.
 */

/** Resolved vision target — the model + the connection it lives on. */
export interface VisionTarget {
  /** The vision-capable model definition. */
  readonly model: ModelDefinition;
  /** The connection the vision model lives on. */
  readonly connection: ConnectionConfig | undefined;
}

/**
 * Returns true when the primary model cannot handle images AND the
 * request carries image parts in ANY user message.
 *
 * ALL user messages are checked — not just the last one — because
 * VS Code owns the conversation history and re-sends it on every
 * turn: image parts from earlier turns are still in the payload even
 * on text-only turns, and the primary model cannot read them. The
 * two-phase fallback replaces those stale images with their CACHED
 * descriptions (see `imageDescriptionCache` in visionTwoPhase.ts) —
 * no re-description, no vision call, but the gate must still fire so
 * the replacement happens instead of raw images reaching the primary
 * model (or the gate's `else` throwing "does not support image
 * input").
 *
 * The redundant vision call on text-only turns is prevented by the
 * DESCRIPTION CACHE, not by narrowing this check.
 */
export function shouldFallback(
  primaryModel: ModelDefinition,
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): boolean {
  if (primaryModel.capabilities.imageInput) {
    return false;
  }
  return messages.some(
    (message) =>
      message.role === vscode.LanguageModelChatMessageRole.User &&
      hasImageParts(message.content),
  );
}

/**
 * Resolves the vision model + connection for the fallback turn.
 *
 * Resolution order (ADR 0004 constraints 3, 4, 5):
 *   1. If `visionFallback.model` is set, look it up in the catalog
 *      (configured model wins). The connection is
 *      `visionFallback.connection` if set, else the primary's
 *      connection.
 *   2. If `visionFallback.model` is NOT set, auto-search the primary
 *      connection's catalog for the first vision-capable model
 *      (`capabilities.imageInput === true`).
 *   3. If neither path yields a vision model, returns `null` — the
 *      caller surfaces an error to the user.
 *
 * `primaryConnection` is the connection the primary model lives on
 * (`undefined` for the legacy cloud single-connection path).
 */
export function resolveVisionModel(
  primaryModel: ModelDefinition,
  primaryConnection: ConnectionConfig | undefined,
  catalog: readonly ModelDefinition[],
  connections: readonly ConnectionConfig[],
): VisionTarget | null {
  const config = vscode.workspace.getConfiguration('ollamaCloud');
  const configuredModelId = config.get<string>('visionFallback.model') ?? '';
  const configuredConnectionId =
    config.get<string>('visionFallback.connection') ?? '';

  // Path 1 — explicit model id from settings.
  if (configuredModelId.trim()) {
    const visionModel = findVisionModelById(catalog, configuredModelId.trim());
    if (visionModel) {
      const connection = resolveVisionConnection(
        visionModel,
        configuredConnectionId,
        connections,
        primaryConnection,
      );
      return { model: visionModel, connection };
    }
    // Fall through to auto-search — a stale setting should not block
    // the auto path. The caller's log records both paths.
  }

  // Path 2 — auto-search first vision-capable model on the primary
  // connection's catalog.
  const visionModel = findFirstVisionModelOnConnection(
    catalog,
    primaryConnection,
    primaryModel,
  );
  if (!visionModel) {
    return null;
  }
  const connection = resolveVisionConnection(
    visionModel,
    configuredConnectionId,
    connections,
    primaryConnection,
  );
  return { model: visionModel, connection };
}

function findVisionModelById(
  catalog: readonly ModelDefinition[],
  modelId: string,
): ModelDefinition | undefined {
  return catalog.find(
    (model) =>
      model.id === modelId && model.capabilities.imageInput === true,
  );
}

/**
 * Finds the first vision-capable model on the primary connection. When
 * the primary connection is `undefined` (legacy cloud path), searches
 * the cloud-tagged models. Skips the primary model itself (it is
 * non-vision by the gate).
 */
function findFirstVisionModelOnConnection(
  catalog: readonly ModelDefinition[],
  primaryConnection: ConnectionConfig | undefined,
  primaryModel: ModelDefinition,
): ModelDefinition | undefined {
  const connectionId = primaryConnection?.id ?? primaryModel.connectionId;
  return catalog.find(
    (model) =>
      model.connectionId === connectionId &&
      model.id !== primaryModel.id &&
      model.capabilities.imageInput === true,
  );
}

function resolveVisionConnection(
  visionModel: ModelDefinition,
  configuredConnectionId: string,
  connections: readonly ConnectionConfig[],
  primaryConnection: ConnectionConfig | undefined,
): ConnectionConfig | undefined {
  if (configuredConnectionId.trim()) {
    const configured = findConnection(connections, configuredConnectionId.trim());
    if (configured) {
      return configured;
    }
    // M2: configured connection id is stale (user deleted the
    // connection). Warn so the user can diagnose, then fall back
    // to the vision model's own connection — graceful degrade, no
    // throw (stale config must not break the fallback turn).
    logger.warn(
      `visionFallback.connection "${configuredConnectionId.trim()}" not found — falling back to primary connection`,
      { configuredConnection: configuredConnectionId.trim() },
    );
  }
  // The vision model's own connection is the safest default — its
  // allowedBaseUrls whitelist matches the model's host.
  if (visionModel.connectionId !== 'cloud') {
    return connections.find((c) => c.id === visionModel.connectionId);
  }
  // Legacy cloud path — the model lives on the implicit cloud
  // connection. Use the primary connection (undefined for the cloud
  // single-connection path) so the legacy baseUrl resolution holds.
  return primaryConnection;
}

/** Parameters for `executePassThrough`. */
export interface PassThroughParams {
  readonly primaryModel: ModelDefinition;
  readonly primaryConnection: ConnectionConfig | undefined;
  readonly messages: readonly vscode.LanguageModelChatRequestMessage[];
  readonly options: vscode.ProvideLanguageModelChatResponseOptions;
  readonly progress: vscode.Progress<vscode.LanguageModelResponsePart>;
  readonly token: CancellationToken;
  readonly authManager: AuthManager;
  readonly catalog: readonly ModelDefinition[];
  readonly connections: readonly ConnectionConfig[];
}

/**
 * Executes the pass-through turn: resolve vision model + connection,
 * build the vision connection's `OllamaClient`, fire the routing
 * disclosure notification, then stream the vision model's response
 * to the user via the same `progress` reporter.
 *
 * Throws when no vision model is found (constraint 9 — no silent
 * degradation; the user gets an actionable error).
 */
export async function executePassThrough(
  params: PassThroughParams,
): Promise<void> {
  const target = resolveVisionModel(
    params.primaryModel,
    params.primaryConnection,
    params.catalog,
    params.connections,
  );
  if (!target) {
    throw new Error(
      'No vision-capable model found for fallback. Configure `ollamaCloud.visionFallback.model` or attach a vision-capable model to the primary connection.',
    );
  }

  const { model: visionModel, connection: visionConnection } = target;

  // Per-connection key isolation (constraint 6 + security invariants).
  // The vision connection's key is used ONLY for the vision fetch.
  const apiKey = visionConnection
    ? await params.authManager.getApiKeyForConnection(visionConnection)
    : await params.authManager.getApiKey();
  if (!apiKey && (!visionConnection || visionConnection.requiresApiKey)) {
    throw new Error(
      'Ollama Cloud API key not configured for the vision fallback connection. Run "Ollama Cloud: Set API Key".',
    );
  }

  // Routing disclosure (constraint 8). Never silent — but organic.
  // ArchCom 0011b: replaced popup notification with an inline
  // thinking-part annotation that flows naturally in the chat
  // stream. The user sees it in context, not as a separate popup.
  const viaSuffix =
    visionConnection && visionConnection.id !== params.primaryModel.connectionId
      ? ` (via ${visionConnection.label})`
      : '';
  const routingNote = `🖼️ Processing image via ${visionModel.name}${viaSuffix}`;
  params.progress.report(new vscode.LanguageModelTextPart(routingNote + '\n\n'));

  // Log — model names + image hash ONLY. NO image data URL (security).
  const imageHash = computeImageHash(params.messages);
  logger.info('vision fallback fired', {
    primaryModel: params.primaryModel.id,
    visionModel: visionModel.id,
    visionConnection: visionConnection?.id ?? 'cloud',
    imageHash,
  });

  // Build the vision connection's OllamaClient. The connection is
  // passed so the SEC-03 per-connection whitelist is enforced at the
  // fetch boundary (`assertBaseUrlAllowedForConnection`).
  const clientBaseUrl = visionConnection
    ? openAiBaseUrl(visionConnection)
    : params.authManager.getBaseUrl();
  const client = new OllamaClient(clientBaseUrl, apiKey ?? '', visionConnection);

  const openaiMessages = convertMessagesToOpenAI(params.messages);
  const requestChars = countOpenAIRequestChars(openaiMessages);

  // ADR 0006 Phase 3 — endpoint dispatch mirrors `provider.ts`.
  // The user picks a primary endpoint via the global
  // `ollamaCloud.preferredEndpoint` setting (default 'auto'). An
  // explicit per-connection `preferredEndpoint` overrides this. The
  // other endpoint is the automatic fallback on HTTP 404. Local Ollama
  // always uses /chat/completions. The capability cache
  // short-circuits the primary attempt once a prior 404 has been
  // memoized. No mid-stream fallback — POST is non-idempotent and a
  // retry would bill twice (ADR 0001/0005). The vision model answers
  // directly (pass-through), so the same dispatch applies.
  const connectionId = visionConnection?.id ?? 'cloud';
  const isLocal =
    visionConnection?.type === 'local' || visionConnection?.type === 'lan';
  const connectionPreferred = visionConnection?.preferredEndpoint ?? 'auto';
  const globalPreferred = vscode.workspace
    .getConfiguration('ollamaCloud')
    .get<'responses' | 'chat' | 'native' | 'auto'>('preferredEndpoint', 'auto');
  // Resolve `auto`/`native` explicitly. The vision pass-through path
  // does NOT yet implement a native dispatch block (it would need
  // `convertMessagesToNative` + a native `OllamaClient`), so both the
  // package.json default `'auto'` and an explicit `'native'` resolve to
  // `responses` (the OpenAI-compat shape). Without this, the default
  // `'auto'` would flow through as an invalid `'responses' | 'chat'`
  // value (no dispatch block matches `'auto'`, and `'native'` would
  // silently mishandle the native wire format). Native vision
  // pass-through is deferred to a follow-up slice.
  const resolvedGlobal =
    globalPreferred === 'auto' || globalPreferred === 'native'
      ? 'responses'
      : globalPreferred;
  const primaryEndpoint: 'responses' | 'chat' =
    isLocal
      ? 'chat'
      : connectionPreferred === 'auto'
        ? resolvedGlobal
        : connectionPreferred === 'native'
          ? 'responses'
          : connectionPreferred;

  const runResponsesStream = (): Promise<void> => {
    const responsesClient = new ResponsesClient(
      clientBaseUrl,
      apiKey ?? '',
      visionConnection,
    );
    const { input, instructions } = convertToResponsesInput(params.messages);
    // Review fix P2-1 (commit-window remediation) — the pass-through
    // streams used BARE callbacks, so a mid-stream break was terminal
    // on the first attempt (the window is the only silent-retry
    // boundary) and the user waited in silence. Wrap in a commit
    // window exactly like provider.runStream: early breaks heal
    // silently, post-window breaks fail honestly. Fresh window per
    // runner — the runners are alternatives (404 fallback), never
    // concurrent, and each deserves its own retry boundary.
    const commitWindow = createCommitWindow();
    return new Promise<void>((resolve, reject) => {
      void responsesClient
        .streamResponses(
          {
            model: visionModel.apiModel,
            input,
            ...(instructions !== undefined ? { instructions } : {}),
            // Pass-through forwards the user's message + image
            // unchanged. No prompt injection (constraint 7
            // clarification for B). Tool calling is not part of the
            // fallback turn — the user asked about an image, not for
            // tool orchestration.
          },
          commitWindow.wrap({
            onText: (text: string) => {
              params.progress.report(new vscode.LanguageModelTextPart(text));
            },
            onThinking: (text: string) => {
              const thinkingPart = createThinkingPart(text);
              if (thinkingPart) {
                params.progress.report(thinkingPart);
              }
            },
            onToolCall: () => {
              // Vision fallback turns do not surface tool calls.
            },
            onUsage: (usage: UsageInfo) => {
              logger.info(
                `vision fallback usage tokens=${usage.totalTokens ?? 0} chars=${requestChars}`,
              );
            },
            onDone: () => {
              markResponsesAvailable(connectionId);
              resolve();
            },
            onError: (error: Error) => reject(error),
            // Zero-byte extra attempt announcement (ArchCom §3.4) —
            // same inline visibility as the primary path.
            onNotice: (text: string) => {
              params.progress.report(
                new vscode.LanguageModelTextPart(text),
              );
            },
          }),
          params.token,
        )
        .catch((error: unknown) => {
          // Flush before rejecting: received (billed) tokens must not
          // vanish on a thrown terminal error.
          commitWindow.controller.flush();
          reject(
            error instanceof Error ? error : new Error(String(error)),
          );
        });
    });
  };

  const runChatStream = (): Promise<void> => {
    // Single-hop (constraint 1) — one streamChat call, the same
    // CancellationToken + progress reporter the primary path uses.
    // Review fix P2-1 — commit-window wrapped, same as
    // runResponsesStream above (see the comment there).
    const commitWindow = createCommitWindow();
    return new Promise<void>((resolve, reject) => {
      void client.streamChat(
        {
          model: visionModel.apiModel,
          messages: openaiMessages,
          // Pass-through forwards the user's message + image
          // unchanged. No prompt injection (constraint 7
          // clarification for B). Tool calling is not part of the
          // fallback turn — the user asked about an image, not for
          // tool orchestration.
        },
        commitWindow.wrap({
          onText: (text: string) => {
            params.progress.report(new vscode.LanguageModelTextPart(text));
          },
          onToolCall: () => {
            // Vision fallback turns do not surface tool calls.
          },
          onUsage: (usage: UsageInfo) => {
            logger.info(
              `vision fallback usage tokens=${usage.totalTokens ?? 0} chars=${requestChars}`,
            );
          },
          onDone: () => {
            markChatAvailable(connectionId);
            resolve();
          },
          onError: (error: Error) => reject(error),
          // Zero-byte extra attempt announcement (ArchCom §3.4).
          onNotice: (text: string) => {
            params.progress.report(new vscode.LanguageModelTextPart(text));
          },
        }),
        params.token,
      ).catch((error: unknown) => {
        // Flush before rejecting (see runResponsesStream).
        commitWindow.controller.flush();
        reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      });
    });
  };

  if (primaryEndpoint === 'responses' && !isResponsesKnownUnavailable(connectionId)) {
    try {
      await runResponsesStream();
      return; // success — no fallback needed
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 || error.status === 410)) {
        markResponsesUnavailable(connectionId);
        logger.info(
          `Vision fallback: /v1/responses returned ${error.status} for connection "${connectionId}" — falling back to /chat/completions`,
        );
        // fall through to /chat/completions below
      } else {
        throw error; // non-404 — surface, no fallback (no double billing)
      }
    }
  }

  // /chat/completions path — primary when setting is 'chat', or
  // fallback from responses 404, or the only path for local.
  if (!isLocal && primaryEndpoint === 'chat' && !isChatKnownUnavailable(connectionId)) {
    try {
      await runChatStream();
      markChatAvailable(connectionId);
      return;
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 || error.status === 410)) {
        markChatUnavailable(connectionId);
        logger.info(
          `Vision fallback: /chat/completions returned ${error.status} for connection "${connectionId}" — falling back to /v1/responses`,
        );
        // fall through to /v1/responses below
      } else {
        throw error;
      }
    }
  }

  // Symmetric fallback: chat 404'd → try responses
  if (!isLocal && primaryEndpoint === 'chat' && isChatKnownUnavailable(connectionId)) {
    try {
      await runResponsesStream();
      return;
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 || error.status === 410)) {
        markResponsesUnavailable(connectionId);
        logger.info(
          `Vision fallback: /v1/responses also returned ${error.status} for connection "${connectionId}" — both endpoints unavailable`,
        );
      }
      throw error;
    }
  }

  // Local connection — only /chat/completions, no fallback
  await runChatStream();
}

/**
 * Computes a correlation-only hash of the first image part in the
 * request. SHA256 first 16 hex chars. NEVER returns the image data
 * or data URL — this is for log correlation only (security).
 */
/**
 * ADR 0006 Phase 3 — structured reasoning. Maps `onThinking` text to
 * `vscode.LanguageModelThinkingPart` when the API is present
 * (VS Code 1.103+), otherwise falls back to `LanguageModelTextPart`
 * so the reasoning content is still surfaced to the user on older
 * VS Code versions. Mirrors `provider.ts` semantics.
 */
function createThinkingPart(
  text: string,
): vscode.LanguageModelResponsePart {
  const vscodeWithThinking = vscode as typeof vscode & {
    LanguageModelThinkingPart?: new (
      value: string,
    ) => vscode.LanguageModelResponsePart;
  };
  if (typeof vscodeWithThinking.LanguageModelThinkingPart === 'function') {
    return new vscodeWithThinking.LanguageModelThinkingPart(text);
  }
  return new vscode.LanguageModelTextPart(text);
}

function computeImageHash(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): string {
  for (const message of messages) {
    for (const part of message.content) {
      if (isImagePart(part)) {
        const data = (part as { data: Uint8Array }).data;
        // Use the global crypto subtle when available; fall back to a
        // length-based hash for the test stub environment. The hash
        // is correlation-only — not a security primitive.
        return sha256ShortHex(data);
      }
    }
  }
  return 'no-image';
}

function isImagePart(part: unknown): boolean {
  if (!part || typeof part !== 'object') {
    return false;
  }
  const candidate = part as { mimeType?: unknown; data?: unknown };
  return (
    typeof candidate.mimeType === 'string' &&
    candidate.mimeType.toLowerCase().startsWith('image/') &&
    candidate.data instanceof Uint8Array
  );
}

function sha256ShortHex(data: Uint8Array): string {
  // Node's `node:crypto` is available in the extension host (Node 18+).
  // This is correlation-only — not used for any security decision.
  // The image bytes never leave this function; only the first 16 hex
  // chars of the digest are returned.
  return createHash('sha256').update(data).digest('hex').slice(0, 16);
}
