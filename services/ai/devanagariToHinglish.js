/**
 * Deterministic CRM-aware Devanagari -> Roman Hinglish transliterator.
 * Runs with zero LLM tokens and near-zero latency.
 * Keeps ASCII/English text untouched and maps Hindi script into natural Roman Hinglish.
 */

const DEVANAGARI_RE = /[\u0900-\u097F]/;

const WORD_DICTIONARY = new Map([
  // CRM / Task Agent domain words (lowercase by default for natural user bubbles)
  ['टास्क', 'task'],
  ['टास्क्स', 'tasks'],
  ['प्रायोरिटी', 'priority'],
  ['प्राइऑरिटी', 'priority'],
  ['स्टेटस', 'status'],
  ['रिमाइंडर', 'reminder'],
  ['डिस्क्रिप्शन', 'description'],
  ['डेस्क्रिप्शन', 'description'],
  ['चेकपॉइंट', 'checkpoint'],
  ['चेकपॉइंट्स', 'checkpoints'],
  ['प्रोजेक्ट', 'project'],
  ['प्रोजेक्ट्स', 'projects'],
  ['क्लाइंट', 'client'],
  ['मीटिंग', 'meeting'],
  ['असाइन', 'assign'],
  ['असाइनी', 'assignee'],
  ['क्रिएट', 'create'],
  ['अपडेट', 'update'],
  ['डिलीट', 'delete'],
  ['एडिट', 'edit'],
  ['पेंडिंग', 'pending'],
  ['कम्प्लीट', 'complete'],
  ['कम्प्लीटेड', 'completed'],
  ['कंप्लीट', 'complete'],
  ['कंप्लीटेड', 'completed'],
  ['प्रोग्रेस', 'progress'],
  ['हाई', 'high'],
  ['मीडियम', 'medium'],
  ['लो', 'low'],
  ['अर्जेंट', 'urgent'],
  ['ड्यू', 'due'],
  ['डेट', 'date'],
  ['टाइम', 'time'],
  ['रिपोर्ट', 'report'],
  ['परफॉर्मेंस', 'performance'],
  ['अटेंडेंस', 'attendance'],
  ['लीव', 'leave'],
  ['लॉगिन', 'login'],
  ['लॉगआउट', 'logout'],
  ['क्लॉक', 'clock'],
  ['ब्रेक', 'break'],
  ['सबमिट', 'submit'],
  ['टाइटल', 'title'],
  ['नेम', 'name'],
  ['यूजर', 'user'],
  ['एडमिन', 'admin'],
  ['सुपरएडमिन', 'superadmin'],
  ['मैनेजर', 'manager'],
  ['एम्प्लॉयी', 'employee'],
  ['एम्प्लॉई', 'employee'],
  ['कंपनी', 'company'],
  ['डिटेल', 'detail'],
  ['डिटेल्स', 'details'],
  ['कन्फर्म', 'confirm'],
  ['कैंसल', 'cancel'],
  ['लिस्ट', 'list'],
  ['शो', 'show'],
  ['चेक', 'check'],
  ['ऐड', 'add'],
  ['रिमूव', 'remove'],
  ['फिक्स', 'fix'],
  ['बग', 'bug'],
  ['टेस्टिंग', 'testing'],
  ['टेस्ट', 'test'],
  ['टीम', 'team'],
  ['रीओपन', 'reopen'],
  ['अटैचमेंट', 'attachment'],
  ['अटैचमेंट्स', 'attachments'],
  ['नोटिफिकेशन', 'notification'],
  ['मैसेज', 'message'],
  ['चैट', 'chat'],
  ['रिकॉर्ड', 'record'],
  ['डैशबोर्ड', 'dashboard'],
  ['ओवरव्यू', 'overview'],
  ['सॉरी', 'sorry'],
  ['ओके', 'ok'],
  ['यस', 'yes'],
  ['नो', 'no'],
  ['प्लीज', 'please'],
  ['थैंक', 'thank'],
  ['यू', 'you'],
  ['टुडे', 'today'],
  ['टुमॉरो', 'tomorrow'],

  // Common Hindi pronouns, verbs, postpositions, time words
  ['मेरा', 'mera'],
  ['मेरी', 'meri'],
  ['मेरे', 'mere'],
  ['मैं', 'main'],
  ['मैंने', 'maine'],
  ['मुझे', 'mujhe'],
  ['मुझको', 'mujhko'],
  ['हम', 'hum'],
  ['हमारा', 'hamara'],
  ['हमारी', 'hamari'],
  ['हमारे', 'hamare'],
  ['तुम', 'tum'],
  ['तुम्हारा', 'tumhara'],
  ['आप', 'aap'],
  ['आपका', 'aapka'],
  ['आपकी', 'aapki'],
  ['आपके', 'aapke'],
  ['वह', 'wo'],
  ['वो', 'wo'],
  ['यह', 'ye'],
  ['ये', 'ye'],
  ['इस', 'is'],
  ['उस', 'us'],
  ['इन', 'in'],
  ['उन', 'un'],
  ['आज', 'aaj'],
  ['कल', 'kal'],
  ['परसों', 'parso'],
  ['शाम', 'shaam'],
  ['सुबह', 'subah'],
  ['दोपहर', 'dopahar'],
  ['रात', 'raat'],
  ['बजे', 'baje'],
  ['घंटे', 'ghante'],
  ['घंटा', 'ghanta'],
  ['मिनट', 'minute'],
  ['दिन', 'din'],
  ['हफ्ते', 'hafte'],
  ['महीने', 'mahine'],
  ['हाँ', 'haan'],
  ['हां', 'haan'],
  ['नहीं', 'nahi'],
  ['ना', 'na'],
  ['मत', 'mat'],
  ['कर', 'kar'],
  ['करो', 'karo'],
  ['करना', 'karna'],
  ['करनी', 'karni'],
  ['करने', 'karne'],
  ['करवा', 'karwa'],
  ['दें', 'dein'],
  ['दो', 'do'],
  ['दीजिए', 'dijiye'],
  ['बना', 'bana'],
  ['बनाओ', 'banao'],
  ['बनाना', 'banana'],
  ['बनाने', 'banane'],
  ['बनानी', 'banani'],
  ['दिखा', 'dikha'],
  ['दिखाओ', 'dikhao'],
  ['दिखाना', 'dikhana'],
  ['बता', 'bata'],
  ['बताओ', 'batao'],
  ['बताइए', 'bataiye'],
  ['बताना', 'batana'],
  ['समझ', 'samajh'],
  ['गया', 'gaya'],
  ['गई', 'gayi'],
  ['गए', 'gaye'],
  ['ली', 'li'],
  ['लिया', 'liya'],
  ['लिए', 'liye'],
  ['लिये', 'liye'],
  ['है', 'hai'],
  ['हैं', 'hain'],
  ['हूँ', 'hoon'],
  ['हूं', 'hoon'],
  ['हो', 'ho'],
  ['था', 'tha'],
  ['थी', 'thi'],
  ['थे', 'the'],
  ['का', 'ka'],
  ['की', 'ki'],
  ['के', 'ke'],
  ['को', 'ko'],
  ['से', 'se'],
  ['में', 'mein'],
  ['पर', 'par'],
  ['पे', 'pe'],
  ['तक', 'tak'],
  ['और', 'aur'],
  ['या', 'ya'],
  ['भी', 'bhi'],
  ['तो', 'to'],
  ['ही', 'hi'],
  ['क्या', 'kya'],
  ['क्यों', 'kyu'],
  ['क्योंकि', 'kyunki'],
  ['कैसे', 'kaise'],
  ['कैसा', 'kaisa'],
  ['कैसी', 'kaisi'],
  ['कब', 'kab'],
  ['कहाँ', 'kahan'],
  ['कहां', 'kahan'],
  ['कौन', 'kaun'],
  ['किस', 'kis'],
  ['किसको', 'kisko'],
  ['किसका', 'kiska'],
  ['किसकी', 'kiski'],
  ['किसके', 'kiske'],
  ['साथ', 'saath'],
  ['बाद', 'baad'],
  ['पहले', 'pehle'],
  ['अभी', 'abhi'],
  ['फिर', 'phir'],
  ['नया', 'naya'],
  ['नयी', 'nayi'],
  ['नई', 'nayi'],
  ['नए', 'naye'],
  ['नये', 'naye'],
  ['पुराना', 'purana'],
  ['सब', 'sab'],
  ['सभी', 'sabhi'],
  ['कुछ', 'kuch'],
  ['कोई', 'koi'],
  ['नोट', 'note'],
  ['मिला', 'mila'],
  ['मिली', 'mili'],
  ['मिले', 'mile'],
  ['रहा', 'raha'],
  ['रही', 'rahi'],
  ['रहे', 'rahe'],
  ['चाहिए', 'chahiye'],
  ['सकता', 'sakta'],
  ['सकती', 'sakti'],
  ['सकते', 'sakte'],
  ['कृपया', 'kripya'],
  ['धन्यवाद', 'dhanyavaad'],
  ['शुक्रिया', 'shukriya'],
  ['कर्मचारी', 'karmchari'],
  ['ठीक', 'theek'],
  ['नाम', 'naam'],
  ['काम', 'kaam'],
  ['खुद', 'khud'],
  ['अपने', 'apne'],
  ['अपना', 'apna'],
  ['अपनी', 'apni'],
  ['जल्दी', 'jaldi'],
  ['जरूरी', 'zaroori'],
  ['ज़रूरी', 'zaroori'],
  ['सिर्फ', 'sirf'],
  ['सिर्फ़', 'sirf'],
  ['बिना', 'bina'],
  ['अलावा', 'alawa'],
  ['वाला', 'wala'],
  ['वाली', 'wali'],
  ['वाले', 'wale'],
  ['यहाँ', 'yahan'],
  ['यहां', 'yahan'],
  ['वहाँ', 'wahan'],
  ['वहां', 'wahan'],
  ['अगर', 'agar'],
  ['लेकिन', 'lekin'],
  ['मगर', 'magar'],
  ['वरना', 'warna'],
  ['बहुत', 'bahut'],
  ['थोड़ा', 'thoda'],
  ['ज्यादा', 'zyada'],
  ['कम', 'kam'],
  ['अच्छा', 'achha'],
  ['अच्छी', 'achhi'],
  ['अच्छे', 'achhe'],
  ['बढ़िया', 'badhiya'],
  ['सही', 'sahi'],
  ['गलत', 'galat'],
  ['तैयार', 'taiyar'],
  ['शुरू', 'shuru'],
  ['खत्म', 'khatam'],
  ['पूरा', 'pura'],
  ['पूरी', 'puri'],
  ['पूरे', 'pure'],
  ['भेज', 'bhej'],
  ['भेजो', 'bhejo'],
  ['रखो', 'rakho'],
  ['डाल', 'daal'],
  ['डालो', 'daalo'],
  ['लिखो', 'likho'],
  ['हटाओ', 'hatao'],
  ['देखो', 'dekho'],
  ['सुनो', 'suno'],
  ['रोको', 'roko'],
  ['खोलो', 'kholo'],
  ['बंद', 'band'],
]);

const VOWELS = {
  'अ': 'a',
  'आ': 'aa',
  'इ': 'i',
  'ई': 'ee',
  'उ': 'u',
  'ऊ': 'oo',
  'ऋ': 'ri',
  'ए': 'e',
  'ऐ': 'ai',
  'ओ': 'o',
  'औ': 'au',
  'ऑ': 'o',
  'ऍ': 'e',
};

const MATRAS = {
  'ा': 'a',
  'ि': 'i',
  'ी': 'ee',
  'ु': 'u',
  'ू': 'oo',
  'ृ': 'ri',
  'े': 'e',
  'ै': 'ai',
  'ो': 'o',
  'ौ': 'au',
  'ॉ': 'o',
  'ॅ': 'e',
};

const CONSONANTS = {
  'क': 'k',
  'ख': 'kh',
  'ग': 'g',
  'घ': 'gh',
  'ङ': 'ng',
  'च': 'ch',
  'छ': 'chh',
  'ज': 'j',
  'झ': 'jh',
  'ञ': 'ny',
  'ट': 't',
  'ठ': 'th',
  'ड': 'd',
  'ढ': 'dh',
  'ण': 'n',
  'त': 't',
  'थ': 'th',
  'द': 'd',
  'ध': 'dh',
  'न': 'n',
  'प': 'p',
  'फ': 'ph',
  'ब': 'b',
  'भ': 'bh',
  'म': 'm',
  'य': 'y',
  'र': 'r',
  'ल': 'l',
  'व': 'v',
  'श': 'sh',
  'ष': 'sh',
  'स': 's',
  'ह': 'h',
  'ळ': 'l',
};

const NUKTA_CONSONANTS = {
  'क': 'q',
  'ख': 'kh',
  'ग': 'gh',
  'ज': 'z',
  'ड': 'd',
  'ढ': 'dh',
  'फ': 'f',
  'य': 'y',
};

const DEVANAGARI_DIGITS = {
  '०': '0',
  '१': '1',
  '२': '2',
  '३': '3',
  '४': '4',
  '५': '5',
  '६': '6',
  '७': '7',
  '८': '8',
  '९': '9',
};

const VIRAMA = '्';
const NUKTA = '़';

function hasDevanagari(text) {
  return typeof text === 'string' && DEVANAGARI_RE.test(text);
}

function transliterateDevanagariWord(word) {
  if (!word || !DEVANAGARI_RE.test(word)) return word;

  if (WORD_DICTIONARY.has(word)) {
    return WORD_DICTIONARY.get(word);
  }

  let out = '';
  const chars = Array.from(word);

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];

    if (DEVANAGARI_DIGITS[ch] !== undefined) {
      out += DEVANAGARI_DIGITS[ch];
      continue;
    }

    if (ch === '।' || ch === '॥') {
      out += '.';
      continue;
    }

    if (ch === 'ं') {
      const next = chars[i + 1];
      const nextCons = CONSONANTS[next] || '';
      out += /^[pbmf]/.test(nextCons) ? 'm' : 'n';
      continue;
    }

    if (ch === 'ँ') {
      out += 'n';
      continue;
    }

    if (ch === 'ः') {
      out += 'h';
      continue;
    }

    if (VOWELS[ch]) {
      out += VOWELS[ch];
      continue;
    }

    if (CONSONANTS[ch]) {
      let base = CONSONANTS[ch];
      // Handle special conjuncts: क्ष, त्र, ज्ञ, श्र
      if (ch === 'क' && chars[i + 1] === VIRAMA && chars[i + 2] === 'ष') {
        base = 'ksh';
        i += 2;
      } else if (ch === 'त' && chars[i + 1] === VIRAMA && chars[i + 2] === 'र') {
        base = 'tr';
        i += 2;
      } else if (ch === 'ज' && chars[i + 1] === VIRAMA && chars[i + 2] === 'ञ') {
        base = 'gy';
        i += 2;
      } else if (ch === 'श' && chars[i + 1] === VIRAMA && chars[i + 2] === 'र') {
        base = 'shr';
        i += 2;
      } else if (chars[i + 1] === NUKTA) {
        base = NUKTA_CONSONANTS[ch] || base;
        i += 1;
      }

      const next = chars[i + 1];
      if (next === VIRAMA) {
        out += base;
        i += 1;
        continue;
      }

      if (next && MATRAS[next]) {
        out += base + MATRAS[next];
        i += 1;
        continue;
      }

      // Implicit schwa: keep 'a' unless it is the final character of the word (schwa deletion)
      const isLast = i === chars.length - 1;
      const isOnlyChar = chars.length === 1;
      if (!isLast || isOnlyChar) {
        out += base + 'a';
      } else {
        out += base;
      }
      continue;
    }

    if (MATRAS[ch]) {
      out += MATRAS[ch];
      continue;
    }

    if (ch === VIRAMA || ch === NUKTA) {
      continue;
    }

    out += ch;
  }

  return out;
}

/**
 * Converts any Devanagari segments in `text` into Roman Hinglish while preserving
 * English words, Markdown formatting, whitespace, punctuation, and URLs.
 */
function transliterateDevanagariToHinglish(text) {
  if (typeof text !== 'string' || !text || !hasDevanagari(text)) {
    return text;
  }

  const normalized = text.replace(/।|॥/g, '.');
  return normalized.replace(/[\u0900-\u097F]+/g, (segment) => transliterateDevanagariWord(segment));
}

module.exports = {
  DEVANAGARI_RE,
  hasDevanagari,
  transliterateDevanagariToHinglish,
};
