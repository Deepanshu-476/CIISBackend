const mongoose = require('mongoose');
const Analytics = require('../../models/AiAssistantAnalytics');
const UnknownTermAnalytics = require('../../models/AiUnknownTermAnalytics');
const PhraseRule = require('../../models/AiPhraseRule');

const SAFE_TERMS = new Set([
  'task', 'tasks', 'project', 'projects', 'client', 'clients', 'meeting', 'attendance',
  'create', 'add', 'assign', 'update', 'edit', 'delete', 'show', 'list', 'status',
  'title', 'name', 'description', 'priority', 'deadline', 'due', 'date', 'time',
  'self', 'personal', 'team', 'report', 'reminder', 'high', 'medium', 'low',
  'today', 'tomorrow', 'kal', 'aaj', 'banao', 'bana', 'karo', 'kardo', 'dikhao',
  '\u0915\u093e\u0930\u094d\u092f', '\u0915\u093e\u0930\u094d\u092f\u094b\u0902',
  '\u092c\u0928\u093e\u0913', '\u092c\u0928\u093e\u0928\u093e', '\u0915\u0930\u094b',
  '\u0915\u0930\u0928\u093e', '\u091c\u094b\u0921\u093c\u094b', '\u0938\u094c\u0902\u092a\u094b',
  '\u0926\u093f\u0916\u093e\u0913', '\u0906\u091c', '\u0915\u0932',
]);
const COMMON_WORDS = new Set('a an the and or but if then please for to from of in on at by with is are am was were be been being i me my we our you your he she they it this that these those what when where why how can could should would will may do does did done have has had not no yes okay ok sure now hai hain ho hun hoon kya kaise kyun kab kahan mai main mera meri mere mujhe hum aap ap ko ke ki ka se tak abhi kar karo karna karne karein krdo kardo bhi hi bas aur ya ek ye yeh vo woh wo hai tha thi the ho gaya gya ji nahi nahin mat raha rahi rahe chahiye batao btao dikhao dikhayein bolo boliye'.split(/\s+/));
for (const word of [
  '\u0915\u0943\u092a\u092f\u093e', '\u092e\u0948\u0902', '\u092e\u0941\u091d\u0947', '\u0939\u092e', '\u0906\u092a',
  '\u0915\u094d\u092f\u093e', '\u0915\u0948\u0938\u0947', '\u0915\u094d\u092f\u094b\u0902', '\u0915\u092c', '\u0915\u0939\u093e\u0901', '\u0915\u0939\u093e\u0902',
  '\u0915\u094b', '\u0915\u0947', '\u0915\u0940', '\u0915\u093e', '\u0938\u0947', '\u092e\u0947\u0902', '\u092a\u0930', '\u092f\u093e', '\u092d\u0940', '\u0939\u0940',
  '\u092c\u0938', '\u0914\u0930', '\u090f\u0915', '\u092f\u0947', '\u092f\u0939', '\u0935\u094b', '\u0935\u0939', '\u0939\u0948', '\u0939\u0948\u0902',
  '\u0925\u093e', '\u0925\u0940', '\u0925\u0947', '\u0939\u094b', '\u0917\u092f\u093e', '\u0917\u092f\u0940', '\u0917\u092f\u0947', '\u091c\u0940',
  '\u0928\u0939\u0940\u0902', '\u092e\u0924', '\u0930\u0939\u093e', '\u0930\u0939\u0940', '\u0930\u0939\u0947', '\u091a\u093e\u0939\u093f\u090f',
  '\u092c\u0924\u093e\u0913', '\u0926\u093f\u0916\u093e\u0913', '\u092c\u094b\u0932\u094b',
]) COMMON_WORDS.add(word);

function istDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
  return parts;
}

function safePattern(text) {
  const words = String(text || '').normalize('NFKC').toLowerCase().match(/[a-z]{2,}/g) || [];
  return [...new Set(words.filter(word => SAFE_TERMS.has(word)))].slice(0, 8).join(' ');
}

function buildPhraseSignature(text, additionalTerms = []) {
  const vocabulary = new Set([...SAFE_TERMS, ...additionalTerms.map(term => String(term).toLowerCase())]);
  const words = String(text || '').normalize('NFKC').toLowerCase().match(/[a-z]{2,40}|[\u0900-\u097f]{2,20}/giu) || [];
  return [...new Set(words.filter(word => vocabulary.has(word) && !COMMON_WORDS.has(word)))].join(' ');
}

function getReviewableTerms(text) {
  const words = String(text || '').normalize('NFKC').toLowerCase().match(/[a-z]{2,40}|[\u0900-\u097f]{2,20}/giu) || [];
  return [...new Set(words.filter(word => !SAFE_TERMS.has(word) && !COMMON_WORDS.has(word)))];
}

function collectUnknownTerms(text, entityNames = []) {
  const cleaned = String(text || '')
    .replace(/https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu, ' ')
    .replace(/\b\+?\d[\d\s().-]{6,}\d\b/g, ' ');
  const knownEntityWords = new Set((Array.isArray(entityNames) ? entityNames : [])
    .flatMap(name => String(name || '').normalize('NFKC').toLowerCase().match(/[a-z\u0900-\u097f]{2,}/giu) || []));
  const terms = cleaned.normalize('NFKC').toLowerCase().match(/[a-z]{3,40}|[\u0900-\u097f]{3,20}/giu) || [];
  return [...new Set(terms.filter(term =>
    !SAFE_TERMS.has(term) && !COMMON_WORDS.has(term) && !knownEntityWords.has(term) &&
    !/^([a-z])\1{2,}$/i.test(term) && !/^(?:https?|www)$/i.test(term)
  ))].slice(0, 20);
}

function safeIntent(value) {
  const intent = String(value || 'unknown').toLowerCase().replace(/[^a-z_]/g, '').slice(0, 48);
  return intent || 'unknown';
}

async function recordTurn({ req, message, result, path = null, tokens = null, language = null, stt = false, audioSeconds = 0, entityNames = [] } = {}) {
  const company = req?.user?.company?._id || req?.user?.company || req?.user?.companyId;
  if (!company) return;
  const day = istDate();
  const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const matchedPath = stt ? 'stt' : (path || (result?.meta?.agentic ? 'llm' : 'local'));
  const pattern = safePattern(message);
  const values = {
    company,
    date: day,
    intent: stt ? 'voice_transcription' : safeIntent(result?.draft?.intent || result?.intent?.type),
    language: String(language || result?.language || 'unknown').slice(0, 16),
    path: ['local', 'llm', 'unknown', 'stt'].includes(matchedPath) ? matchedPath : 'unknown',
    pattern,
  };
  try {
    await Analytics.updateOne(values, {
      $inc: {
        count: 1,
        tokens: Math.max(0, Number(tokens ?? result?.meta?.totalTokens) || 0),
        audioSeconds: Math.max(0, Number(audioSeconds) || 0),
      },
      $set: { expiresAt },
      $setOnInsert: values,
    }, { upsert: true });
    const unknownTerms = stt ? [] : collectUnknownTerms(message, entityNames);
    if (unknownTerms.length) {
      await UnknownTermAnalytics.bulkWrite(unknownTerms.map(term => ({
        updateOne: {
          filter: { company, date: day, term },
          update: { $inc: { count: 1 }, $set: { lastSeen: new Date(), expiresAt }, $setOnInsert: { company, date: day, term } },
          upsert: true,
        },
      })), { ordered: false });
    }
  } catch (error) {
    // Analytics must never interrupt or fail the user's AI request.
    console.warn('[ai-analytics] aggregate write skipped:', error?.message || error);
  }
}

function normalizePhrase(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9\u0900-\u097f\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

let ruleCache = { expiresAt: 0, rules: [] };
function invalidatePhraseRuleCache() { ruleCache = { expiresAt: 0, rules: [] }; }
async function findApprovedPhraseRule(message) {
  const normalized = normalizePhrase(message);
  if (!normalized) return null;
  // Do not apply a learned action rule to questions, negations, or cancellations.
  if (/\b(?:not|no|dont|don't|never|cancel|stop|kya|kyun|kaise|batao|dikhao|can|could|should|how|what|why)\b/i.test(normalized) || /(?:नहीं|मत|क्यों|कैसे|क्या|रद्द)/u.test(String(message || ''))) return null;
  if (Date.now() >= ruleCache.expiresAt) {
    const canQueryRules = mongoose.connection.readyState === 1 || PhraseRule.find !== mongoose.Model.find;
    const rules = canQueryRules
      ? await PhraseRule.find({ enabled: true }).select('phrase intent').lean().catch(() => [])
      : [];
    ruleCache = { rules, expiresAt: Date.now() + 10_000 };
  }
  const rules = ruleCache.rules;
  const approvedWords = rules.flatMap(rule => normalizePhrase(rule.phrase).split(/\s+/).filter(Boolean));
  const signature = buildPhraseSignature(message, approvedWords);
  if (!signature) return null;
  return rules.find(rule => {
    const phrase = normalizePhrase(rule.phrase);
    if (!phrase) return false;
    // Match the full safe keyword signature, not a substring that could occur
    // inside an unrelated question or a task title.
    return phrase === signature;
  }) || null;
}

module.exports = { recordTurn, safePattern, collectUnknownTerms, normalizePhrase, buildPhraseSignature, getReviewableTerms, findApprovedPhraseRule, invalidatePhraseRuleCache };
