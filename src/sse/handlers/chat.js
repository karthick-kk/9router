import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, handleCompositeStageChat, detectRequiredCapabilities, orderModelsByJev, orderModelsBySentryforge, extractTurn } from "open-sse/services/combo.js";
import { getRoutingState } from "open-sse/services/combo/session-state.js";
import { recordDecision, backfillOutcome } from "@/lib/db/repos/routingDecisionsRepo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { recordProbeResult } from "../services/comboHealth.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";

// The "jev", "laya", and "clef" strategies all classify each request with a
// /v1/systemone engine — TypeSafe Jev, the self-hosted Laya sidecar, or the
// Acme CLEF decision model (Cloudflare/clef behind the acme-proxy) — and
// share orderModelsByJev plus the per-combo jevRubrics/jevMode/jevLowConfidence
// settings. Only the endpoint, the auth key, and the recorded source name
// differ. Laya and CLEF are self-hosted endpoints that authenticate
// upstream themselves (the sidecar / the acme-proxy injects credentials), so
// neither needs a 9router key — a dummy value just satisfies the fail-open
// guard in orderModelsByJev without implying a real credential.
// "sentryforge" is a sibling strategy in the same family: it reuses CLEF but
// adds its own code/non-code guard so it is NOT run through orderModelsByJev.
const CLASSIFIER_STRATEGIES = new Set(["jev", "laya", "clef", "sentryforge"]);
function classifierCfg(strategy, settings, comboStrategies, modelStr) {
  const isLaya = strategy === "laya";
  const isClef = strategy === "clef" || strategy === "sentryforge";
  return {
    apiKey: isLaya ? "laya-local" : isClef ? "clef-local" : settings.jevApiKey,
    url: isLaya ? settings.layaUrl : isClef ? settings.clefUrl : settings.jevUrl,
    timeoutMs: settings.jevTimeoutMs,
    confidenceGate: settings.jevConfidenceGate,
    // CLEF sends its own decision-model selector in the body (the proxy
    // validates it as a short id); Jev/Laya send the default engine id.
    model: isClef ? settings.clefModel : undefined,
    mode: comboStrategies[modelStr]?.jevMode,
    lowConfidence: comboStrategies[modelStr]?.jevLowConfidence,
    codeConfidenceGate: comboStrategies[modelStr]?.sentryforgeCodeConfidenceGate,
    source: isLaya ? "laya" : isClef ? "clef" : "jev",
  };
}

// Run the per-request classifier for a combo strategy that classifies. "jev",
// "laya", and "clef" share orderModelsByJev; "sentryforge" needs its own
// code/non-code guard, so it is dispatched to orderModelsBySentryforge with the
// same CLEF endpoint config (source is normalized to "clef" for both).
async function classifyComboModels({ comboStrategy, body, modelStr, models, comboStrategies, settings, log, sid, turn, requiredCapabilities, onDecision }) {
  const cfg = classifierCfg(comboStrategy, settings, comboStrategies, modelStr);
  if (comboStrategy === "sentryforge") {
    return (await orderModelsBySentryforge({
      body, models, cfg, log, comboName: modelStr, sessionId: sid, turn, requiredCapabilities, onDecision,
    })) || models;
  }
  return (await orderModelsByJev({
    body, models,
    rubrics: comboStrategies[modelStr]?.jevRubrics,
    cfg,
    log,
    comboName: modelStr,
    sessionId: sid,
    turn,
    requiredCapabilities,
    onDecision,
  })) || models;
}

/**
 * Composite-stage routing state must follow one conversation across the many
 * requests of a tool loop, so it keys on the same conversation-stable id the
 * providers use for prompt caching. `scope` keeps combo state separate from a
 * provider's own session store.
 *
 * A client that sends no session id of any kind gets an unstable id on its very
 * first turn (there is no assistant text to hash yet). That degrades safely: a
 * fresh state starts on the capable tier, and the first turn is classified
 * regardless of stored state. From the second turn on, the accumulated assistant
 * text stabilizes the id. Claude Code and the other agent CLIs send a session
 * header, so they are stable from turn one.
 */
function comboSessionId(request, body) {
  const headers = request?.headers ? Object.fromEntries(request.headers.entries()) : null;
  return resolveSessionIdentity({ headers, body, scope: "combo" }).sessionId;
}

/**
 * Dispatch a composite-stage combo. Shared by both combo entry points (a combo named
 * directly, and one resolved later inside handleSingleModelChat) so the two cannot
 * drift — they already had: only one of them tagged usage with the combo name, which
 * silently lost attribution for requests arriving through the other.
 *
 * `combo`/`comboStrategy` ride on clientRawRequest because that object already flows
 * down to usage recording, so no handler signature has to change.
 */
function dispatchCompositeStage({ body, modelStr, models, comboStrategies, clientRawRequest, request, apiKey }) {
  log.info("CHAT", `Combo "${modelStr}" with ${models.length} models (strategy: composite-stage)`);
  const compositeRawReq = clientRawRequest
    ? { ...clientRawRequest, combo: modelStr, comboStrategy: "composite-stage" }
    : null;

  // Per-request decision holder: onDecision fills it, onServed backfills it.
  // Composite never shares a holder with the Jev path — a composite request only
  // goes through dispatchCompositeStage.
  const decision = { id: null };

  return handleCompositeStageChat({
    body,
    models,
    handleSingleModel: (b, m, isClassifier) => {
      let rawReq = compositeRawReq;
      // The classifier is a side request, not the user's turn: strip its tools from
      // the logged raw request, the same way fusion treats a panel call.
      if (isClassifier && compositeRawReq) {
        const { tools, tool_choice, ...cleanBody } = compositeRawReq.body || {};
        rawReq = { ...compositeRawReq, body: cleanBody };
      }
      return handleSingleModelChat(b, m, rawReq, request, apiKey);
    },
    log,
    comboName: modelStr,
    sessionId: comboSessionId(request, body),
    config: comboStrategies[modelStr]?.composite,
    onDecision: (rec) => { recordDecision(rec).then((id) => { decision.id = id; }); },
    // The handler measures its own latencyMs, so the outcome passes through as-is.
    onServed: (outcome) => { backfillOutcome(decision.id, outcome); },
  });
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: modelStr, contextMarker } = stripModelContextMarker(body.model);
  if (contextMarker) body.model = modelStr;

  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Per-key access control: a restricted key may call only its listed combos and
  // models. Checked once on the requested target, before bypass, combo expansion
  // and any credential lookup; an allowed combo grants the members it routes to.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    // Attribute usage to this combo. saveUsageStats records combo/comboStrategy
    // from clientRawRequest, and before this only composite-stage stamped them,
    // so every other strategy (sentryforge included) wrote meta=null and its
    // traffic was invisible to the routing-overview cost queries.
    if (clientRawRequest) clientRawRequest = { ...clientRawRequest, combo: modelStr, comboStrategy };
    // Per-request decision holder: the Jev capture (below) fills it, and the
    // onServed hook (Task 4) backfills it after the response.
    const decision = { id: null };
    const sid = comboSessionId(request, body);
    const { continuation } = extractTurn(body);
    const st = sid ? getRoutingState(modelStr, sid) : null;
    // composite-stage owns its own counter (handleCompositeStageChat increments
    // state.turnCounter per request) — incrementing here too would double-count.
    if (st && !continuation && comboStrategy !== "composite-stage") st.turnCounter += 1;
    let routedModels = comboModels;
    if (CLASSIFIER_STRATEGIES.has(comboStrategy)) {
      routedModels = (await classifyComboModels({
        comboStrategy,
        body,
        modelStr,
        models: comboModels,
        comboStrategies,
        settings,
        log,
        sid,
        turn: st ? st.turnCounter : 1,
        requiredCapabilities,
        onDecision: (rec) => { recordDecision(rec).then((id) => { decision.id = id; }); },
      })) || comboModels;
    }
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(routedModels, requiredCapabilities, settings), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
        onDecision: (rec) => { recordDecision(rec).then((id) => { decision.id = id; }); },
        onServed: (outcome) => { backfillOutcome(decision.id, outcome); },
        decisionSessionId: sid,
        decisionTurn: st ? st.turnCounter : 1,
      });
    }

    if (comboStrategy === "composite-stage") {
      return dispatchCompositeStage({
        body, modelStr, models: comboModels, comboStrategies,
        clientRawRequest, request, apiKey,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
      // The adaptive preset is per-combo (comboStrategies[modelStr].adaptivePreset),
      // not the global strategy — one combo can run adaptive "fastest" while another
      // runs "reliable". Null → adaptive-scoring's default ("reliable").
      adaptivePreset: comboStrategies[modelStr]?.adaptivePreset,
      // Jev already records its own decision (orderModelsByJev) — a second record
      // here would double-count. The backfill still runs against the Jev id.
      onDecision: CLASSIFIER_STRATEGIES.has(comboStrategy) ? undefined : (rec) => { recordDecision(rec).then((id) => { decision.id = id; }); },
      onServed: (outcome) => { backfillOutcome(decision.id, outcome); },
      decisionSessionId: sid,
      decisionTurn: st ? st.turnCounter : 1,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    const comboStrategy = getActiveAdapterStrategy(requiredCapabilities, settings);
    // Per-request decision holder, same shape as the combo branch above. The
    // adapter strategy is never "jev"/"composite-stage", so the guards below are
    // inert but keep the call identical to the other handleComboChat site.
    const decision = { id: null };
    const sid = comboSessionId(request, body);
    const { continuation } = extractTurn(body);
    const st = sid ? getRoutingState(modelStr, sid) : null;
    if (st && !continuation && comboStrategy !== "composite-stage") st.turnCounter += 1;
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      onDecision: CLASSIFIER_STRATEGIES.has(comboStrategy) ? undefined : (rec) => { recordDecision(rec).then((id) => { decision.id = id; }); },
      onServed: (outcome) => { backfillOutcome(decision.id, outcome); },
      decisionSessionId: sid,
      decisionTurn: st ? st.turnCounter : 1,
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null);
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, requestedModel = null) {
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      // Attribute usage to this combo, mirroring the top-level combo branch above.
      if (clientRawRequest) clientRawRequest = { ...clientRawRequest, combo: modelStr, comboStrategy };
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      // Per-request decision holder: the Jev capture (below) fills it, and the
      // onServed hook (Task 4) backfills it after the response.
      const decision = { id: null };
      const sid = comboSessionId(request, body);
      const { continuation } = extractTurn(body);
      const st = sid ? getRoutingState(modelStr, sid) : null;
      // composite-stage owns its own counter (handleCompositeStageChat increments
      // state.turnCounter per request) — incrementing here too would double-count.
      if (st && !continuation && comboStrategy !== "composite-stage") st.turnCounter += 1;
      let routedModels = comboModels;
      if (CLASSIFIER_STRATEGIES.has(comboStrategy)) {
        routedModels = (await classifyComboModels({
          comboStrategy,
          body,
          modelStr,
          models: comboModels,
          comboStrategies,
          settings: chatSettings,
          log,
          sid,
          turn: st ? st.turnCounter : 1,
          requiredCapabilities,
          onDecision: (rec) => { recordDecision(rec).then((id) => { decision.id = id; }); },
        })) || comboModels;
      }
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(routedModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
          onDecision: (rec) => { recordDecision(rec).then((id) => { decision.id = id; }); },
          onServed: (outcome) => { backfillOutcome(decision.id, outcome); },
          decisionSessionId: sid,
          decisionTurn: st ? st.turnCounter : 1,
        });
      }

      if (comboStrategy === "composite-stage") {
        return dispatchCompositeStage({
          body, modelStr, models: comboModels, comboStrategies,
          clientRawRequest, request, apiKey,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
        // Per-combo adaptive preset; null → adaptive-scoring's default ("reliable").
        adaptivePreset: comboStrategies[modelStr]?.adaptivePreset,
        // Jev already records its own decision (orderModelsByJev) — a second record
        // here would double-count. The backfill still runs against the Jev id.
        onDecision: CLASSIFIER_STRATEGIES.has(comboStrategy) ? undefined : (rec) => { recordDecision(rec).then((id) => { decision.id = id; }); },
        onServed: (outcome) => { backfillOutcome(decision.id, outcome); },
        decisionSessionId: sid,
        decisionTurn: st ? st.turnCounter : 1,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { requestedModel: requestedModel || model });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: chatSettings.customPrompt || "",
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });

    if (result.success) {
      // A live success is the strongest liveness evidence there is; clear any
      // probe-built "suspect" count so a recovered model isn't held hostage
      // until the next scheduled tick. Keyed by the raw member string: the
      // health map (probe loop, filterOfflineModels) uses combo membership
      // verbatim, and `provider` here is already alias-resolved (krb →
      // kiro-cli) which would never match those keys.
      recordProbeResult(modelStr, { ok: true });
      return result.response;
    }

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback) {
      // Feed an in-request liveness vote to the combo-health tag, but only on
      // the connect-timeout signature — a shared-proxy blip (ECONNREFUSED on
      // every member) or a rate-limit must NOT wipe a provider's whole tag set.
      // Same raw-member key as above.
      if (result.status === 502 && typeof result.error === "string" && result.error.includes("fetch connect timeout")) {
        recordProbeResult(modelStr, { ok: false, error: result.error });
      }
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}
