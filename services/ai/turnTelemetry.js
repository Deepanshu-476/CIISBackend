/**
 * Per-request execution telemetry for `/api/ai/parse-task`.
 * Tracks whether a chat turn invoked an actual LLM or ran purely via local code,
 * along with per-turn token counts, phases, and model names.
 */

const createEmptyTelemetry = () => ({
  llmUsed: false,
  llmCalls: 0,
  totalTokens: 0,
  phases: [],
  models: [],
});

function initTurnTelemetry(req) {
  if (!req || typeof req !== 'object') return createEmptyTelemetry();
  req._aiTurnTelemetry = createEmptyTelemetry();
  return req._aiTurnTelemetry;
}

function recordLlmTurnEvent(req, { phase = '', model = '', tokens = 0 } = {}) {
  if (!req || typeof req !== 'object') return;
  if (!req._aiTurnTelemetry || typeof req._aiTurnTelemetry !== 'object') {
    req._aiTurnTelemetry = createEmptyTelemetry();
  }
  const telemetry = req._aiTurnTelemetry;
  telemetry.llmUsed = true;
  telemetry.llmCalls += 1;

  const numericTokens = Number(tokens);
  if (Number.isFinite(numericTokens) && numericTokens > 0) {
    telemetry.totalTokens += Math.round(numericTokens);
  }

  const cleanPhase = String(phase || '').trim().slice(0, 64);
  if (cleanPhase && !telemetry.phases.includes(cleanPhase)) {
    telemetry.phases.push(cleanPhase);
  }

  const cleanModel = String(model || '').trim().slice(0, 120);
  if (cleanModel && cleanModel !== 'local' && !telemetry.models.includes(cleanModel)) {
    telemetry.models.push(cleanModel);
  }
}

function finalizeTurnMeta(req, result) {
  if (!result || typeof result !== 'object') return result;

  const telemetry = req?._aiTurnTelemetry;
  const telemetryCalls = Number(telemetry?.llmCalls || 0);
  const existingMeta = (result.meta && typeof result.meta === 'object') ? result.meta : {};
  const metaTokens = Number(existingMeta.totalTokens || 0);

  const llmUsed = Boolean(
    telemetry?.llmUsed ||
    telemetryCalls > 0 ||
    existingMeta.agentic === true ||
    metaTokens > 0
  );

  const llmCalls = llmUsed ? Math.max(1, telemetryCalls) : 0;
  let totalTokens = 0;
  if (telemetry && Number(telemetry.totalTokens) > 0) {
    totalTokens = Math.round(telemetry.totalTokens);
  } else if (metaTokens > 0) {
    totalTokens = Math.round(metaTokens);
  } else if (llmUsed && telemetry?.phases?.includes('task_extractor')) {
    totalTokens = 780 * llmCalls;
  }

  const phases = Array.isArray(telemetry?.phases) && telemetry.phases.length > 0
    ? [...telemetry.phases]
    : (Array.isArray(existingMeta.phases) ? [...existingMeta.phases] : (llmUsed ? [] : ['local_code']));

  const models = Array.isArray(telemetry?.models) ? [...telemetry.models] : [];
  const resolvedModel = models.length > 0
    ? models[models.length - 1]
    : (llmUsed ? (existingMeta.model || null) : 'local');

  result.meta = {
    ...existingMeta,
    executionSource: llmUsed ? 'llm' : 'code',
    llmUsed,
    llmCalls,
    totalTokens,
    phases,
    ...(models.length > 0 ? { models } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
  };

  return result;
}

module.exports = {
  initTurnTelemetry,
  recordLlmTurnEvent,
  finalizeTurnMeta,
};
