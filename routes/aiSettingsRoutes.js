const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const AiSettings = require("../models/AiSettings");
const { protect, requirePlatformOwner } = require("../middleware/authMiddleware");
const {
  refreshKeyCache,
  PERFORMANCE_PROVIDER_CONFIGS,
  inferProviderFromKey,
  resolvePerformanceModelForProvider,
} = require("../services/ai/groqKeyManager");

const maskApiKey = (key) => {
  if (!key || typeof key !== "string") return "";
  const trimmed = key.trim();
  if (trimmed.length <= 8) return "********";
  return trimmed.slice(0, 6) + "..." + trimmed.slice(-4);
};

const matchesProviderPrefix = (cleanKey = "", meta = {}) => {
  const prefixes = Array.isArray(meta.keyPrefixes) && meta.keyPrefixes.length > 0
    ? meta.keyPrefixes
    : (meta.keyPrefix ? [meta.keyPrefix] : []);
  if (prefixes.length === 0) return Boolean(cleanKey);
  return prefixes.some((p) => cleanKey.startsWith(p));
};

/**
 * Validates an API key against its provider's live models endpoint
 */
const testProviderApiKey = async (apiKey, explicitProvider = "") => {
  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
  const provider = inferProviderFromKey(cleanKey, explicitProvider);
  const meta = PERFORMANCE_PROVIDER_CONFIGS[provider] || PERFORMANCE_PROVIDER_CONFIGS.groq;

  if (!cleanKey || !matchesProviderPrefix(cleanKey, meta)) {
    const allowedText = (meta.keyPrefixes || [meta.keyPrefix]).filter(Boolean).join("' or '");
    return {
      isValid: false,
      provider,
      message: `${meta.label} API Key must start with '${allowedText}'.`,
    };
  }

  try {
    const testUrl = provider === "gemini"
      ? "https://generativelanguage.googleapis.com/v1beta/models"
      : meta.modelsUrl;
    const headers = provider === "gemini"
      ? { "x-goog-api-key": cleanKey }
      : { Authorization: `Bearer ${cleanKey}` };

    const response = await fetch(testUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(8000),
    });

    if (response.ok) {
      const data = await response.json();
      const rawList = Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : []);
      const models = rawList.map((m) => m.id || m.name).filter(Boolean);
      return {
        isValid: true,
        provider,
        message: `Connection successful! ${meta.label} key is valid and active.`,
        models,
      };
    }

    if (response.status === 401 || response.status === 403 || (provider === "gemini" && response.status === 400)) {
      return {
        isValid: false,
        provider,
        message: `Invalid API Key. Authentication failed with ${meta.label}.`,
      };
    }

    if (response.status === 429) {
      return {
        isValid: false,
        provider,
        message: `Rate limit reached for this ${meta.label} API Key.`,
      };
    }

    const errorText = await response.text().catch(() => "");
    return {
      isValid: false,
      provider,
      message: `${meta.label} error (HTTP ${response.status}): ${errorText.slice(0, 150)}`,
    };
  } catch (err) {
    if (err.name === "TimeoutError") {
      return {
        isValid: false,
        provider,
        message: `Connection timed out while connecting to ${meta.label}.`,
      };
    }
    return {
      isValid: false,
      provider,
      message: `Network error: ${err.message}`,
    };
  }
};

const formatSettingsResponse = (settings) => {
  const activePrimaryVaultId = settings.primaryVaultId || null;
  const activeSecondaryVaultId = settings.secondaryVaultId || null;
  const activePerformanceVaultId = settings.performanceVaultId || null;

  const activeVault = [];
  const deletedVault = [];

  (settings.keyVault || []).forEach((item) => {
    const isPrimary = activePrimaryVaultId
      ? activePrimaryVaultId === item.id
      : Boolean(settings.primaryApiKey && settings.primaryApiKey === item.apiKey);
    const isSecondary = activeSecondaryVaultId
      ? activeSecondaryVaultId === item.id
      : Boolean(settings.secondaryApiKey && settings.secondaryApiKey === item.apiKey);
    const isPerformance = activePerformanceVaultId
      ? activePerformanceVaultId === item.id
      : Boolean(settings.performanceApiKey && settings.performanceApiKey === item.apiKey);

    const formatted = {
      id: item.id,
      label: item.label,
      provider: inferProviderFromKey(item.apiKey, item.provider),
      apiKeyMasked: maskApiKey(item.apiKey),
      isPrimary,
      isSecondary,
      isPerformance,
      status: item.status,
      isDeleted: Boolean(item.isDeleted),
      deletedAt: item.deletedAt || null,
      lastTestedAt: item.lastTestedAt,
      addedAt: item.addedAt,
    };

    if (item.isDeleted) {
      deletedVault.push(formatted);
    } else {
      activeVault.push(formatted);
    }
  });

  const activePrimaryItem = (settings.keyVault || []).find((k) =>
    activePrimaryVaultId ? k.id === activePrimaryVaultId : k.apiKey === settings.primaryApiKey
  );
  const activePerfItem = (settings.keyVault || []).find((k) =>
    activePerformanceVaultId ? k.id === activePerformanceVaultId : k.apiKey === settings.performanceApiKey
  );
  const perfProvider = inferProviderFromKey(settings.performanceApiKey || "", settings.performanceProvider || activePerfItem?.provider);
  const perfMeta = PERFORMANCE_PROVIDER_CONFIGS[perfProvider] || PERFORMANCE_PROVIDER_CONFIGS.groq;

  return {
    _id: settings._id,
    primaryApiKeyMasked: maskApiKey(settings.primaryApiKey),
    secondaryApiKeyMasked: maskApiKey(settings.secondaryApiKey),
    performanceApiKeyMasked: maskApiKey(settings.performanceApiKey),
    hasPrimaryApiKey: Boolean(settings.primaryApiKey),
    hasSecondaryApiKey: Boolean(settings.secondaryApiKey),
    hasPerformanceApiKey: Boolean(settings.performanceApiKey),
    primaryVaultId: settings.primaryVaultId,
    secondaryVaultId: settings.secondaryVaultId,
    performanceVaultId: settings.performanceVaultId || null,
    primaryLabel: activePrimaryItem ? activePrimaryItem.label : "",
    performanceLabel: activePerfItem ? activePerfItem.label : "",
    performanceProvider: settings.performanceApiKey ? perfProvider : "groq",
    performanceModel: resolvePerformanceModelForProvider
      ? resolvePerformanceModelForProvider(perfProvider, settings.performanceModel)
      : (String(settings.performanceModel || "").trim() || perfMeta.defaultModel),
    keyVault: activeVault,
    deletedVault: deletedVault,
    selectedModel: settings.selectedModel || "qwen/qwen3.8-27b",
    selectedSttModel: settings.selectedSttModel || "whisper-large-v3-turbo",
    isEnabled: settings.isEnabled !== false,
    lastTestedAt: settings.lastTestedAt,
    testStatus: settings.testStatus,
    testMessage: settings.testMessage,
    updatedAt: settings.updatedAt,
  };
};

// GET /api/ai-settings: Super Admin retrieves current AI settings + Key Vault
router.get("/", protect, requirePlatformOwner, async (req, res) => {
  try {
    const settings = await AiSettings.getOrCreateSettings();
    return res.json({ success: true, settings: formatSettingsResponse(settings) });
  } catch (error) {
    console.error("❌ Get AI settings error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch AI settings" });
  }
});

// POST /api/ai-settings/vault/add: Add a new API key to the Vault
router.post("/vault/add", protect, requirePlatformOwner, async (req, res) => {
  try {
    const { label, provider, apiKey, setAsPrimary, setAsSecondary, setAsPerformance } = req.body;

    if (!label || typeof label !== "string" || !label.trim()) {
      return res.status(400).json({ success: false, message: "Please provide a friendly label for this key." });
    }
    const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
    const resolvedProvider = inferProviderFromKey(cleanKey, provider);
    const providerMeta = PERFORMANCE_PROVIDER_CONFIGS[resolvedProvider] || PERFORMANCE_PROVIDER_CONFIGS.groq;

    if (!cleanKey || !matchesProviderPrefix(cleanKey, providerMeta)) {
      const allowedText = (providerMeta.keyPrefixes || [providerMeta.keyPrefix]).filter(Boolean).join("' or '");
      return res.status(400).json({
        success: false,
        message: `${providerMeta.label} API Key must start with '${allowedText}'.`,
      });
    }
    if ((setAsPrimary || setAsSecondary) && resolvedProvider !== "groq") {
      return res.status(400).json({
        success: false,
        message: "Only Groq keys can be set as Primary or Secondary Fallback (Chat & STT). Use 'Set for Performance' for Gemini/OpenAI/OpenRouter keys.",
      });
    }

    const settings = await AiSettings.getOrCreateSettings();
    const cleanLabel = label.trim();

    // Check duplicate key
    const duplicate = (settings.keyVault || []).find((k) => k.apiKey === cleanKey);
    if (duplicate) {
      return res.status(400).json({
        success: false,
        message: `This API Key already exists in the vault under the name "${duplicate.label}".`,
      });
    }

    // Live test key
    const testResult = await testProviderApiKey(cleanKey, resolvedProvider);
    const newId = new mongoose.Types.ObjectId().toString();

    const vaultItem = {
      id: newId,
      label: cleanLabel,
      provider: resolvedProvider,
      apiKey: cleanKey,
      status: testResult.isValid ? "valid" : "invalid",
      lastTestedAt: new Date(),
      addedAt: new Date(),
    };

    if (!settings.keyVault) settings.keyVault = [];
    settings.keyVault.push(vaultItem);

    if (setAsPrimary) {
      settings.primaryApiKey = cleanKey;
      settings.primaryVaultId = newId;
      settings.testStatus = vaultItem.status;
      settings.testMessage = testResult.message;
      settings.lastTestedAt = new Date();
      if (settings.secondaryVaultId === newId) {
        settings.secondaryVaultId = null;
        settings.secondaryApiKey = "";
      }
    } else if (setAsSecondary) {
      settings.secondaryApiKey = cleanKey;
      settings.secondaryVaultId = newId;
      if (settings.primaryVaultId === newId) {
        settings.primaryVaultId = null;
        settings.primaryApiKey = "";
      }
    }

    if (setAsPerformance) {
      settings.performanceApiKey = cleanKey;
      settings.performanceVaultId = newId;
      settings.performanceProvider = resolvedProvider;
      settings.performanceModel = providerMeta.defaultModel;
    }

    settings.updatedBy = req.user?._id || null;
    await settings.save();

    if (setAsPrimary || setAsSecondary || setAsPerformance) {
      await refreshKeyCache();
    }

    return res.json({
      success: true,
      message: `Key "${cleanLabel}" (${providerMeta.label}) saved to vault successfully!`,
      settings: formatSettingsResponse(settings),
    });
  } catch (error) {
    console.error("❌ Add to vault error:", error);
    return res.status(500).json({ success: false, message: "Failed to add key to vault" });
  }
});

// POST /api/ai-settings/vault/set-active: One-click switch Primary, Secondary, or Performance key
router.post("/vault/set-active", protect, requirePlatformOwner, async (req, res) => {
  try {
    const { vaultId, target } = req.body;
    if (!vaultId || !["primary", "secondary", "performance"].includes(target)) {
      return res.status(400).json({ success: false, message: "Invalid vaultId or target (must be 'primary', 'secondary', or 'performance')." });
    }

    const settings = await AiSettings.getOrCreateSettings();
    const item = (settings.keyVault || []).find((k) => k.id === vaultId);
    if (!item) {
      return res.status(404).json({ success: false, message: "Key not found in vault." });
    }

    const itemProvider = inferProviderFromKey(item.apiKey, item.provider);
    if ((target === "primary" || target === "secondary") && itemProvider !== "groq") {
      return res.status(400).json({
        success: false,
        message: "Only Groq keys can be activated for Primary / Secondary (Chat & STT). Assign this key to Performance Reports instead.",
      });
    }

    if (target === "primary") {
      // If was secondary, clear secondary
      if (settings.secondaryVaultId === item.id) {
        settings.secondaryVaultId = null;
        settings.secondaryApiKey = "";
      }
      settings.primaryApiKey = item.apiKey;
      settings.primaryVaultId = item.id;

      // Retest key connectivity
      const test = await testProviderApiKey(item.apiKey, itemProvider);
      item.status = test.isValid ? "valid" : "invalid";
      item.lastTestedAt = new Date();
      settings.testStatus = item.status;
      settings.testMessage = test.message;
      settings.lastTestedAt = item.lastTestedAt;
    } else if (target === "secondary") {
      if (settings.primaryVaultId === item.id) {
        return res.status(400).json({
          success: false,
          message: "This key is currently active as Primary. Select another key for Primary before setting it as Secondary.",
        });
      }
      settings.secondaryApiKey = item.apiKey;
      settings.secondaryVaultId = item.id;
    } else if (target === "performance") {
      const providerMeta = PERFORMANCE_PROVIDER_CONFIGS[itemProvider] || PERFORMANCE_PROVIDER_CONFIGS.groq;
      settings.performanceApiKey = item.apiKey;
      settings.performanceVaultId = item.id;
      settings.performanceProvider = itemProvider;
      const validProviderModels = providerMeta.fallbackModels || [];
      if (!settings.performanceModel || !validProviderModels.includes(settings.performanceModel)) {
        settings.performanceModel = providerMeta.defaultModel;
      }
      const test = await testProviderApiKey(item.apiKey, itemProvider);
      item.status = test.isValid ? "valid" : "invalid";
      item.lastTestedAt = new Date();
    }

    settings.updatedBy = req.user?._id || null;
    await settings.save();
    await refreshKeyCache();

    const targetLabel = target === "primary"
      ? "Active Primary"
      : target === "secondary"
        ? "Secondary Fallback"
        : `Performance Report Engine (${itemProvider.toUpperCase()})`;

    return res.json({
      success: true,
      message: `Key "${item.label}" is now set as ${targetLabel}!`,
      settings: formatSettingsResponse(settings),
    });
  } catch (error) {
    console.error("❌ Set active key error:", error);
    return res.status(500).json({ success: false, message: "Failed to switch active key" });
  }
});

// POST /api/ai-settings/vault/:id/test: Test a specific key in the vault
router.post("/vault/:id/test", protect, requirePlatformOwner, async (req, res) => {
  try {
    const { id } = req.params;
    const settings = await AiSettings.getOrCreateSettings();
    const item = (settings.keyVault || []).find((k) => k.id === id);
    if (!item) {
      return res.status(404).json({ success: false, message: "Key not found in vault." });
    }

    const itemProvider = inferProviderFromKey(item.apiKey, item.provider);
    const testResult = await testProviderApiKey(item.apiKey, itemProvider);
    item.status = testResult.isValid ? "valid" : "invalid";
    item.lastTestedAt = new Date();

    if (settings.primaryVaultId === item.id || settings.primaryApiKey === item.apiKey) {
      settings.testStatus = item.status;
      settings.testMessage = testResult.message;
      settings.lastTestedAt = item.lastTestedAt;
    }

    await settings.save();

    return res.json({
      success: true,
      isValid: testResult.isValid,
      message: testResult.message,
      item: {
        id: item.id,
        label: item.label,
        provider: itemProvider,
        status: item.status,
        lastTestedAt: item.lastTestedAt,
      },
    });
  } catch (error) {
    console.error("❌ Test vault key error:", error);
    return res.status(500).json({ success: false, message: "Failed to test key" });
  }
});

// DELETE /api/ai-settings/vault/:id: Soft-delete a key from vault
router.delete("/vault/:id", protect, requirePlatformOwner, async (req, res) => {
  try {
    const { id } = req.params;
    const settings = await AiSettings.getOrCreateSettings();
    const item = (settings.keyVault || []).find((k) => k.id === id);
    if (!item) {
      return res.status(404).json({ success: false, message: "Key not found in vault." });
    }

    if (settings.primaryVaultId === item.id || settings.primaryApiKey === item.apiKey) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete active Primary key "${item.label}". Please set another key as Primary before deleting.`,
      });
    }

    if (settings.secondaryVaultId === item.id || settings.secondaryApiKey === item.apiKey) {
      settings.secondaryVaultId = null;
      settings.secondaryApiKey = "";
    }

    if (settings.performanceVaultId === item.id || settings.performanceApiKey === item.apiKey) {
      settings.performanceVaultId = null;
      settings.performanceApiKey = "";
      settings.performanceModel = "";
    }

    // SOFT DELETE
    item.isDeleted = true;
    item.deletedAt = new Date();
    settings.updatedBy = req.user?._id || null;
    await settings.save();
    await refreshKeyCache();

    return res.json({
      success: true,
      message: `Key "${item.label}" moved to trash (soft-deleted). You can restore it anytime!`,
      settings: formatSettingsResponse(settings),
    });
  } catch (error) {
    console.error("❌ Delete vault key error:", error);
    return res.status(500).json({ success: false, message: "Failed to delete key from vault" });
  }
});

// POST /api/ai-settings/vault/:id/restore: Restore a soft-deleted key back to active vault
router.post("/vault/:id/restore", protect, requirePlatformOwner, async (req, res) => {
  try {
    const { id } = req.params;
    const settings = await AiSettings.getOrCreateSettings();
    const item = (settings.keyVault || []).find((k) => k.id === id);
    if (!item) {
      return res.status(404).json({ success: false, message: "Key not found in vault." });
    }

    item.isDeleted = false;
    item.deletedAt = null;
    settings.updatedBy = req.user?._id || null;
    await settings.save();

    return res.json({
      success: true,
      message: `Key "${item.label}" restored to active vault successfully!`,
      settings: formatSettingsResponse(settings),
    });
  } catch (error) {
    console.error("❌ Restore vault key error:", error);
    return res.status(500).json({ success: false, message: "Failed to restore key" });
  }
});

// POST /api/ai-settings/test: Super Admin tests a Groq API key live before saving
router.post("/test", protect, requirePlatformOwner, async (req, res) => {
  try {
    let apiKey = req.body?.apiKey;
    if (!apiKey) {
      const current = await AiSettings.getOrCreateSettings();
      apiKey = current.primaryApiKey;
    }

    if (!apiKey) {
      return res.status(400).json({
        success: false,
        isValid: false,
        message: "Please enter a Groq API Key to test.",
      });
    }

    const testResult = await testProviderApiKey(apiKey, req.body?.provider);
    return res.json({
      success: true,
      isValid: testResult.isValid,
      message: testResult.message,
      models: testResult.models || [],
    });
  } catch (error) {
    console.error("❌ Test AI key error:", error);
    return res.status(500).json({ success: false, message: "Internal server error during key test" });
  }
});

// PUT /api/ai-settings: Super Admin updates API keys and models
router.put("/", protect, requirePlatformOwner, async (req, res) => {
  try {
    const {
      primaryApiKey,
      secondaryApiKey,
      selectedModel,
      selectedSttModel,
      performanceModel,
      isEnabled,
    } = req.body;

    const settings = await AiSettings.getOrCreateSettings();

    if (primaryApiKey !== undefined && primaryApiKey !== "") {
      const cleanPrimary = String(primaryApiKey).trim();
      settings.primaryApiKey = cleanPrimary;
      // Sync into vault
      const existing = (settings.keyVault || []).find((k) => k.apiKey === cleanPrimary);
      if (!existing) {
        const newId = new mongoose.Types.ObjectId().toString();
        settings.keyVault.push({
          id: newId,
          label: "Primary Production Key",
          apiKey: cleanPrimary,
          status: "untested",
          isDeleted: false,
          addedAt: new Date(),
        });
        settings.primaryVaultId = newId;
      } else {
        existing.isDeleted = false;
        settings.primaryVaultId = existing.id;
      }
    }

    if (secondaryApiKey !== undefined) {
      const cleanSecondary = String(secondaryApiKey || "").trim();
      settings.secondaryApiKey = cleanSecondary;
      if (cleanSecondary) {
        const existingSec = (settings.keyVault || []).find((k) => k.apiKey === cleanSecondary);
        if (!existingSec) {
          const newId = new mongoose.Types.ObjectId().toString();
          settings.keyVault.push({
            id: newId,
            label: "Secondary Fallback Key",
            apiKey: cleanSecondary,
            status: "untested",
            isDeleted: false,
            addedAt: new Date(),
          });
          settings.secondaryVaultId = newId;
        } else {
          existingSec.isDeleted = false;
          settings.secondaryVaultId = existingSec.id;
        }
      } else {
        settings.secondaryVaultId = null;
      }
    }
    if (selectedModel) {
      settings.selectedModel = String(selectedModel).trim();
    }
    if (selectedSttModel) {
      settings.selectedSttModel = String(selectedSttModel).trim();
    }
    if (performanceModel !== undefined) {
      settings.performanceModel = String(performanceModel || "").trim();
    }
    if (isEnabled !== undefined) {
      settings.isEnabled = Boolean(isEnabled);
    }

    settings.updatedBy = req.user?._id || null;

    // Test primary key connectivity on save if provided
    if (settings.primaryApiKey) {
      const test = await testProviderApiKey(settings.primaryApiKey, "groq");
      settings.testStatus = test.isValid ? "valid" : "invalid";
      settings.testMessage = test.message;
      settings.lastTestedAt = new Date();
    }

    await settings.save();

    // Instantly invalidate backend in-memory cache so all requests immediately switch to new key!
    if (refreshKeyCache) {
      await refreshKeyCache();
    }

    return res.json({
      success: true,
      message: "AI settings saved and switched successfully!",
      settings: formatSettingsResponse(settings),
    });
  } catch (error) {
    console.error("❌ Save AI settings error:", error);
    return res.status(500).json({ success: false, message: "Failed to save AI settings" });
  }
});

module.exports = router;
