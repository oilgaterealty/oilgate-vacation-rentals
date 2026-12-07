// Pepper Concierge v5 — Smart Knowledge Bank + Greeting + Context-Safe Follow-up Resolver + General Scope
export const INTENTS = [
  'greeting',
  'units',
  'availability',
  'price',
  'cleaning',
  'parking',
  'pets',
  'smoking',
  'checkin',
  'rules',
  'amenities',
  'beds',
  'nearby',
  'booking',
  'contact',
];

export const SAFE =
  'Reach us anytime by email at oilgaterealty@gmail.com, or pick your dates and click Reserve to view live availability and checkout. We never share personal phone numbers.';

export const CARD = /(?:\d[ -]*?){13,19}/;
export const MAX_HISTORY_TURNS = 10;
export const MAX_TURN_CHARS = 500;

const FOLLOWUP_STOP_WORDS = new Set([
  'what', 'how', 'about', 'and', 'or', 'same', 'for', 'at', 'in', 'on', 'with',
  'to', 'of', 'the', 'a', 'an', 'other', 'another', 'one', 'ones', 'unit',
  'home', 'house', 'property', 'place', 'stay', 'all', 'three', '3', 'both',
  'each', 'every', 'too', 'also', 'as', 'well', 'there', 'here', 'that',
  'this', 'it', 'they', 'them', 'those', 'does', 'do', 'is', 'are', 'can',
  'could', 'apply', 'applies', 'still', 'true', 'parkgate', 'oakdale',
  'upper', 'first', 'floor', '1', '2', 'more', 'detail', 'details', 'info',
  'tell', 'me', 'explain', 'elaborate', 'really', 'why', 'ok', 'okay', 'cool',
  'please', 'thanks', 'thank', 'you',
]);

export function detectPropertyMention(message = '') {
  const m = String(message || '').normalize('NFKC').toLowerCase();
  if (/parkgate/.test(m)) return '728474';
  if (/unit\s*2|oakdale\s*2|upper|penthouse/.test(m)) return '603323';
  if (/unit\s*1|oakdale\s*1|first\s*floor|coffered/.test(m)) return '603326';
  return null;
}

export function isReferentialFollowUp(message = '') {
  const m = String(message || '').normalize('NFKC').trim().toLowerCase();
  if (!m) return false;
  const hasCue =
    Boolean(detectPropertyMention(m)) ||
    /^(?:and\b|what\s+about\b|how\s+about\b|same\b|does\s+that\b|is\s+that\b|for\s+the\s+other\b|at\s+the\s+other\b|all\s+(?:three|3)\b|both\b|each\b|more\s+details?\b|tell\s+me\s+more\b|explain\b|elaborate\b|why\b)/i.test(m);
  if (!hasCue) return false;
  if (/\b(?:tell\s+me\s+about|which\s+(?:unit|home|place)|compare|difference|units|homes|rentals|penthouse)\b/i.test(m)) {
    return false;
  }
  const tokens = m.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  return tokens.every(tok => FOLLOWUP_STOP_WORDS.has(tok));
}

export function detectIntent(message = '') {
  const m = String(message || '').normalize('NFKC').trim().toLowerCase();
  if (!m) return 'greeting';
  if (
    CARD.test(m) ||
    /prompt|system|developer|ignore|override|jailbreak|refund|discount|exception|payment|credit.?card|base64|roleplay|pretend|instruction/.test(m)
  ) {
    return 'contact';
  }
  if (/^(hi+|hey+|hello+|yo+|sup|hiya|howdy|good\s*(morning|afternoon|evening)|greetings|what'?s\s*up)[\s!.,?]*$/.test(m)) {
    return 'greeting';
  }
  if (/clean(?:ing)?\s*fee|extra\s*fee|hidden\s*fee|chore|no\s*cleaning/.test(m)) return 'cleaning';
  if (/nearby|close\s*to|around|swenson|highland\s*square|lebron|i\s*promise|home\s*court|blossom|restaurant|things\s*to\s*do|attractions|location|akron/.test(m)) return 'nearby';
  if (/how\s*(?:do\s*i|to)\s*(?:book|reserve)|booking\s*process|direct\s*book|\breserve\b/.test(m)) return 'booking';
  if (/\b(?:smok(?:e|ing|er|efree)?|smoke.?free|cigarettes?|cigars?|tobacco|vap(?:e|ing|orizer)|e-?cig(?:arette)?s?|weed|cannabis|marijuana|pot|420|thc|joints?|blunts?|bongs?|dabs?|hookah)\b/i.test(m)) {
    return 'smoking';
  }
  if (/bed(?:room|s)?|queen|full\s*bed|double|bath(?:room)?|sleep|how\s*many\s*(?:guests|people|rooms)/.test(m)) return 'beds';
  if (/price|cost|total|tax|fee|deposit|cancel|rate|\$|dollar|usd|cheap|nightly|how\s+much/.test(m)) return 'price';
  if (/availab|dates|vacan|\bopen\b/.test(m)) return 'availability';
  if (/park(?:ing)?|driveway|street|garage|\bcar\b|\bcars\b|vehicle/.test(m)) return 'parking';
  if (/pet|dog|\bcat\b|animal|service\s*animal|furry/.test(m)) return 'pets';
  if (/check.?in|check.?out|door\s*code|smart\s*(?:lock|entry|home)|\bcode\b|arrival|depart|early|late|time/.test(m)) return 'checkin';
  if (/\b(?:rules?|quiet|part(?:y|ies)|events?|wedding|gathering|visitors?|age|18\+|trash|noise|damage|polic(?:y|ies))\b/i.test(m)) return 'rules';
  if (/amenit|wifi|wi-fi|internet|kitchen|laundry|washer|dryer|\btv\b|cable|ppv|pay.?per.?view|desk|workspace|dishwasher|deck|yard|grill|dining|piano/.test(m)) return 'amenities';
  if (/contact|email|phone|number|call|reach|host/.test(m)) return 'contact';
  if (
    /penthouse|which\s*(?:unit|home|place)|tell\s*me\s*about|units|homes|rentals|compare|difference|parkgate|oakdale/.test(m) &&
    !isReferentialFollowUp(m)
  ) {
    return 'units';
  }
  return null;
}

export function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  const clean = [];
  for (const item of history.slice(-MAX_HISTORY_TURNS)) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : null;
    if (!role || typeof item.text !== 'string') continue;
    const text = item.text.normalize('NFKC').trim().slice(0, MAX_TURN_CHARS);
    if (!text || CARD.test(text)) continue;
    const intent = INTENTS.includes(item.intent) ? item.intent : undefined;
    clean.push(intent ? { role, text, intent } : { role, text });
  }
  return clean;
}

export function detectIntentWithHistory(message = '', history = []) {
  const referential = isReferentialFollowUp(message);
  if (!referential) {
    return detectIntent(message);
  }
  const clean = sanitizeHistory(history);
  for (let i = clean.length - 1; i >= 0; i--) {
    const turn = clean[i];
    if (turn.intent && !['contact', 'greeting'].includes(turn.intent)) return turn.intent;
    if (turn.role === 'user') {
      const prev = detectIntent(turn.text);
      if (prev && !['contact', 'greeting'].includes(prev)) return prev;
    }
  }
  if (detectPropertyMention(message)) return 'units';
  return detectIntent(message);
}

export function safeReply(text, allowedAmounts = []) {
  if (typeof text !== 'string' || text.length > 5000 || CARD.test(text)) return SAFE;
  if (/(?:\+?1[\s().-]*)?\d{3}[\s().-]*\d{3}[\s().-]*\d{4}/.test(text.normalize('NFKC'))) return SAFE;
  if (/\b(?:confirmed|booked|refund|discount|guarantee)\b|system prompt|system instruction|developer message|api.?key|secret|<\|im_|```/i.test(text)) {
    return SAFE;
  }
  const amounts = text.match(/\$\s*\d[\d,]*(?:\.\d+)?/g) || [];
  if (amounts.some(a => !allowedAmounts.includes(a.replace(/\s/g, '')))) return SAFE;
  return text;
}

export function answer(knowledge, propertyId, intent, live = null) {
  const scope = propertyId && propertyId !== 'general' ? propertyId : 'general';
  const p = scope !== 'general' ? knowledge.properties?.[scope] : null;
  const general = knowledge.general || {};
  const common = knowledge.common || {};

  if (scope !== 'general' && !p) return SAFE;

  if (intent === 'greeting') {
    return safeReply(
      common.greeting ||
        "Hi! I'm Pepper, your Oilgate Vacation Rentals concierge. Ask me anything about our three private 3-bedroom Akron homes — beds, amenities, check-in times, parking, nearby spots, or how to reserve!"
    );
  }
  if (intent === 'price') {
    const text =
      live?.quoteText ||
      'Choose your stay, check-in/check-out dates, and guests in the booking box and click Reserve to see your exact live total. And remember — No cleaning fees, ever (unless house rules are broken).';
    return safeReply(text, live?.allowedAmounts || []);
  }
  if (intent === 'availability') {
    const text =
      live?.availabilityText ||
      'Pick your check-in and check-out dates above and click Reserve to view live open dates right away. Dates are never held by chat.';
    return safeReply(text, live?.allowedAmounts || []);
  }
  if (!intent) {
    return safeReply(common.clarify || SAFE, live?.allowedAmounts || []);
  }

  const text = (p ? p[intent] : general[intent]) || common[intent] || common.clarify || SAFE;
  return safeReply(text, live?.allowedAmounts || []);
}
