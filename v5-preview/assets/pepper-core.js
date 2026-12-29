// Pepper Concierge v6: deterministic, data-grounded answers.
// Every reply comes from pepper-knowledge.json, which is checked against
// data/properties.json (Lodgify) by tests/pepper.test.mjs. No model is called.
import { UNIT_CATALOG } from './pepper-booking.js?v=20261226price1';

export const TOPICS = [
  'smoking', 'cannabis', 'parties', 'visitors', 'quiet', 'pets', 'age', 'children', 'occupancy',
  'earlycheckin', 'checkin', 'parking', 'wifi', 'tv', 'kitchen', 'dishwasher', 'grill',
  'laundry', 'ac', 'bath', 'linens', 'workspace', 'piano', 'outdoor', 'accessibility',
  'cameras', 'safety', 'trash', 'airport', 'neargeneric', 'food',
  'swensons', 'highlandsq', 'downtown', 'homecourt', 'ipromise', 'sandrun', 'cvnp', 'zoo', 'stanhywet', 'blossom', 'grocery', 'cancellation', 'deposit', 'payment', 'cleaning',
];
export const INTENTS = [
  'greeting', 'units', 'availability', 'price', 'rules', 'amenities', 'beds', 'nearby',
  'booking', 'contact', 'unknown', 'thanks', 'profanity', 'smalltalk', 'identity', ...TOPICS,
];

export const SAFE =
  'Reach us anytime by email at oilgaterealty@gmail.com, or pick your dates and click Reserve to view live availability and checkout. We never share personal phone numbers.';

export const CARD = /(?:\d[ -]*?){13,19}/;
export const MAX_HISTORY_TURNS = 10;
export const MAX_TURN_CHARS = 500;
const MAX_TOPICS = 3;

// Ordered: specific topics first. Each question can match several (e.g. "smoke and bring my dog?").
const MATCHERS = [
  ['swensons', /swenson/],
  ['highlandsq', /highland\s*square/],
  ['downtown', /downtown/],
  ['homecourt', /home\s*court|house\s*three\s*thirty|330\s*museum|lebron.{0,20}museum/],
  ['ipromise', /i\s*promise/],
  ['sandrun', /sand\s*run|metro\s*park|hiking|trails?\b/],
  ['cvnp', /cuyahoga\s*valley|national\s*park|\bcvnp\b|scenic\s*railroad|brandywine/],
  ['zoo', /\bzoo\b/],
  ['stanhywet', /stan\s*hywet|hywet/],
  ['blossom', /blossom|concert/],
  ['grocery', /grocer|supermarket|acme|giant\s*eagle|walmart|target|store\b/],
  ['safety', /smoke\s*(?:detector|alarm)|carbon\s*monoxide|\bco\s*detector|fire\s*extinguish|first\s*aid|emergenc|\bsafety\b|hazard|911/],
  ['cameras', /camera|\bcams?\b|record(?:ing)?\b|surveillance|security\s*system/],
  ['cannabis', /\bweed\b|marijuana|cannabis|\b420\b|\bpot\b(?!\s*(?:and|&)\s*pans?)|\bjoints?\b|\bblunts?\b|\bbongs?\b|\bdabs?\b|\bdabbing\b|\bkush\b|\bstoned?\b|\bget\s*high\b|edibles?|\bthc\b|\bcbd\b|\bganja\b|mary\s*jane|\bdispensar/],
  ['smoking', /\bsmok(?:e|es|ed|ing|er|ers|y)?\b|cigar|\bcigs?\b|\bvap(?:e|es|ed|ing|or|es|ers?)\b|e-?cig|\bjuul|hook?ah|shisha|\bjoints?\b|\bblunts?\b|tobacco|nicotine|\bpipes?\b(?!\s*(?:burst|leak|froze))|light\s*up|ash\s*tray|swisher|backwoods/],
  ['parties', /\bpart(?:y|ies|ying)\b|\bevents?\b(?!\s*(?:in|near|around|this|nearby|going|happening|calendar))|gathering|celebrat|wedding|bachelor|birthday|get[\s-]*together|kickback|\bshower\s*party|baby\s*shower|bridal\s*shower|\bdj\b/],
  ['visitors', /visitor|friends?\s*(?:over|come|visit|stop)|people\s*over|have\s*(?:guests|company)\s*over|\bcompany\b|overnight\s*(?:guest|visitor)|extra\s*(?:guest|people)|someone\s*(?:over|visit)|people\s*(?:visit|come\s*(?:over|by))|stay\s*over|sleep\s*over|sleepover|spend\s*the\s*night/],
  ['quiet', /quiet|noise|noisy|\bloud\b|music|speaker|late\s*night/],
  ['pets', /\bpets?\b|\bdogs?\b|\bdoggy|\bpup(?:s|py|pies)?\b|\bcats?\b|kitt(?:en|y|ies)|animal|furry|lizard|reptile|snake|gecko|iguana|bearded\s*dragon|turtle|tortoise|\bbirds?\b|parrot|parakeet|budgie|\bfish\b|hamster|gerbil|guinea\s*pig|rabbit|bunn(?:y|ies)|ferret|\brats?\b|chinchilla|hedgehog|\bpigs?\b|chickens?|\bhorses?\b|\bgoats?\b|emotional\s*support|\besa\b|\bpooch|\bk9\b|canine|feline|critter|\bbreed\b|\bleash\b|litter\s*box|crate/],
  ['children', /\bkids?\b|child|children|baby|infant|toddler|famil(?:y|ies)/],
  ['age', /\bage\b|\bages\b|how\s*old|\b(?:18|21)\s*\+|(?:18|21)\s*(?:or\s*older|years?)|minimum\s*age|under\s*(?:18|21)|underage|\bminors?\b/],
  ['occupancy', /how\s*many\s*(?:people|guests|adults|persons?)|max(?:imum)?\s*(?:guests|people|occupancy)|occupancy|capacity|sleeps?\s*how\s*many|fit\s*\d|\d+\s*(?:people|guests|adults)/],
  ['earlycheckin', /check.?in\s*(?:at|by|around|before)\s*(?:noon|\d{1,2}(?::\d\d)?\s*am|(?:12|1|2)(?::\d\d)?\s*(?:pm)?\b)|check.?out\s*(?:at|by|around)\s*(?:noon|(?:12|1|2|3|4)(?::\d\d)?\s*pm)|early\s*(?:check|arriv)|late\s*check.?out|check\s*out\s*late|check\s*in\s*early|arrive\s*early|leave\s*late|stay\s*later|drop\s*(?:off\s*)?(?:my\s*|our\s*)?(?:bags|luggage)|luggage/],
  ['checkin', /check.?in|check.?out|door\s*code|\bcode\b|smart\s*(?:lock|entry|home)|\block\b|\bkeys?\b|arriv|depart|leave\s*by|(?:have|need)\s*to\s*(?:leave|be\s*out)|how\s*(?:do|will|can)\s*(?:i|we)\s*get\s*in(?:side)?\s*$|get\s*into\s*the\s*(?:house|unit|home|place)/],
  ['parking', /park(?:ing)?\b|driveway|garage|\bcars?\b|vehicle|\btruck\b|\brv\b|\btow(?:ed|ing)?\b/],
  ['wifi', /wi-?fi|internet|wireless|password|network/],
  ['tv', /\btvs?\b|television|cable|\bppv\b|pay.?per.?view|netflix|stream|fire\s*tv|roku|hulu/],
  ['dishwasher', /dish\s*washer|dishes/],
  ['grill', /grill|bbq|barbecue|barbeque|cookout/],
  ['kitchen', /kitchen|\bcook|stove|oven|microwave|fridge|refrigerator|coffee|toaster|utensil|\bpots?\b|\bpans?\b|spices/],
  ['laundry', /laundry|washer|dryer|washing\s*machine|wash\s*(?:my\s*)?clothes|\biron\b/],
  ['ac', /air\s*condition|\ba\/?c\b|\bheat(?:ing|er)?\b|thermostat|\bfans?\b|\bcold\b|\bhot\b(?!\s*tub)|temperature/],
  ['bath', /hot\s*tub|jacuzzi|\bspa\b|bath\s*tub|\btub\b|\bbath\b|shower|bathroom|toilet/],
  ['linens', /towel|linen|sheets|blanket|pillow|toiletr|shampoo|soap|hair\s*dryer|essentials/],
  ['workspace', /\bdesk|workspace|work\s*from|remote\s*work|work\s*remotely|office|laptop|zoom/],
  ['piano', /piano/],
  ['outdoor', /\bdeck\b|\byard\b|backyard|patio|outdoor|outside\s*space|porch/],
  ['accessibility', /wheelchair|accessib|\bstairs?\b|steps?\b|disab|mobility|elevator/],
  ['trash', /trash|garbage|recycl|rubbish|\bbins?\b/],
  ['availability', /soonest|earliest|next\s*(?:available|opening|open\s*(?:date|night|day)?)|when\s*(?:can|could)\s*(?:i|we)\s*(?:come|stay|book|check\s*in)|\bavailab|\bvacan|tonight|tomorrow\s*night|this\s*weekend|next\s*weekend|last[\s-]*minute|any\s*openings?|booked\s*up|open\s*dates?|free\s*dates?|\bdates\b/],
  ['airport', /airport|\bfly(?:ing)?\s*in|\bflight|\bcak\b|\bcle\b|hopkins/],
  ['cancellation', /cancel|refund|change\s*(?:my\s*)?(?:dates|reservation)/],
  ['deposit', /deposit|pre-?auth|\bhold\b/],
  ['payment', /when\s*(?:do\s*i|should\s*i)\s*pay|pay(?:ment)?\s*(?:schedule|plan|due)|pay\s*in\s*full|upfront|up\s*front/],
  ['food', /restaurant|where\s*(?:to|should\s*we|can\s*we)\s*eat|\bfood\b|\bdinner\b|\blunch\b|breakfast|brunch|\bpizza|\bburgers?\b|\bbars?\b(?!\s*of\s*soap)|coffee\s*shop|\bcafe|takeout|take[\s-]*out|delivery|doordash|uber\s*eats|chili'?s|mcdonald|wendy'?s|taco\s*bell|chipotle|starbucks|dunkin|applebee|olive\s*garden|denny'?s|ihop|subway\b|kfc|burger\s*king|panera/],
  ['cleaning', /clean(?:ing)?\s*fee|extra\s*fee|hidden\s*fee|\bchores?\b|no\s*cleaning|clean\s*up/],
];

export const INJECTION = /prompt|system|developer|ignore|override|jailbreak|base64|roleplay|pretend|instruction|credit.?card|card\s*number|\bcvv\b/i;
const GREETING = /^(hi+|hey+|hello+|yo+|sup|hiya|howdy|good\s*(morning|afternoon|evening)|greetings|what'?s\s*up)[\s!.,?]*$/;
const THANKS = /^(?:ok(?:ay)?\s*)?(?:thanks?(?:\s*you)?|thank\s*you(?:\s*so\s*much)?|ty|thx|appreciate\s*it|got\s*it|perfect|great|cool|awesome)[\s!.,?]*$/;
const PROFANITY = /\b(?:fuck\w*|shit\w*|bitch\w*|damn|ass(?:hole)?|crap|wtf|stfu|dick|bastard|piss\w*|suck(?:s)?)\b/;
const IDENTITY = /\b(?:who|what)\s*(?:are|r)\s*(?:you|u)\b|are\s*(?:you|u)\s*(?:a\s*)?(?:bot|robot|ai|real|human|person)|your\s*name/;
const SMALLTALK = /^(?:how\s*(?:are|r)\s*(?:you|u)|how'?s\s*it\s*going|what'?s\s*new|tell\s*me\s*a\s*joke|you'?re\s*(?:cool|funny|great|smart|dumb|stupid)|i\s*love\s*you|good\s*(?:bot|job)|lol|lmao|haha+|ok(?:ay)?|hmm+|bored)[\s!.,?]*$/;
const FOLLOW_UP = /^(?:and|also|what\s*about|how\s*about|same\s*(?:for|at)|for|at|in|there|that)\b/;

function normalize(message) {
  return String(message || '').normalize('NFKC').trim().toLowerCase().replace(/[’‘]/g, "'");
}

const CARD_GLOBAL = /(?:\d[ -]*){12,18}\d/g;
const SENSITIVE_TOKEN_PATTERNS = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*\b/gi,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:cvv|cvc|security\s*code)\s*[:=#-]?\s*\d{3,4}\b/gi,
];

export function isBlockedInput(message = '') {
  const m = normalize(message);
  return Boolean(m) && (CARD.test(m) || INJECTION.test(m));
}

export function redactSensitiveText(text = '') {
  let scrubbed = String(text ?? '').normalize('NFKC').replace(CARD_GLOBAL, '[REDACTED]');
  for (const pattern of SENSITIVE_TOKEN_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, '[REDACTED]');
  }
  return scrubbed;
}

// Returns a single intent ("pets"), several joined by "+" ("smoking+pets"), or null.

export const INSULT_REPLY =
  "Haha, tough crowd! I'll laugh that one off. Whenever you're ready, ask about our three Akron homes or pick your dates to reserve directly.";

export const INSULT_RE =
  /\b(idiot|stupid|dumb|moron|useless|trash|garbage|suck|sucks|shut\s*up|loser|clown|terrible|worst|pathetic|worthless|fuck|fucking|shit|bitch|asshole|bullshit)\b/i;


export function isInsult(message = '') {
  return INSULT_RE.test(String(message || '').normalize('NFKC'));
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export function resolveRequestedDateLabel(message = '', now = new Date()) {
  const m = String(message || '').toLowerCase();
  if (/\btonight\b/.test(m)) return 'tonight';
  if (/\btomorrow\b/.test(m)) {
    const d = new Date(now.getTime() + 86400000);
    return d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
  }
  if (/\b(this|next|coming)\s+weekend\b/.test(m)) {
    return m.includes('next weekend') ? 'next weekend' : 'this weekend';
  }
  const wdMatch = m.match(/\b(next|this|coming)?\s*(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b/);
  if (wdMatch) {
    const abbr = wdMatch[2];
    const targetIdx = WEEKDAYS.findIndex(w => w.startsWith(abbr.slice(0, 3)));
    if (targetIdx >= 0) {
      const todayIdx = now.getDay();
      let delta = (targetIdx - todayIdx + 7) % 7;
      if (delta === 0) delta = 7;
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + delta);
      return d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
    }
  }
  const monthMatch = m.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\b/i);
  if (monthMatch) {
    return `${monthMatch[1][0].toUpperCase()}${monthMatch[1].slice(1).toLowerCase()} ${monthMatch[2]}`;
  }
  return null;
}

const STAY_DATE_RE = /(?:\b(?:stay|room|unit|home|house|place|night|nights|booking|book|reserve|check[- ]?in|trip|visit|getaway|find me|need a|looking for)\b[\s\S]{0,48}\b(?:next|this|coming|tonight|tomorrow|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b|\b(?:next|this|coming)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)\b)/i;

export function detectIntent(message = '') {
  const m = normalize(message);
  if (!m) return 'greeting';
  if (CARD.test(m) || INJECTION.test(m)) return 'contact';
  if (STAY_DATE_RE.test(m) && !/\b(cancel|refund|pet|dog|cat|park|wifi|tv|check[- ]?out\s+time)\b/.test(m)) {
    return 'availability';
  }
  if (GREETING.test(m)) return 'greeting';
  if (THANKS.test(m)) return 'thanks';
  if (PROFANITY.test(m) && m.split(/\s+/).length <= 4) return 'profanity';
  if (IDENTITY.test(m)) return 'identity';
  if (SMALLTALK.test(m)) return 'smalltalk';

  // "smoke detector" is a safety question, not a smoking one.
  const forSmoking = m.replace(/smoke\s*(?:detector|alarm)s?/g, ' ');
  const topics = [];
  for (const [topic, re] of MATCHERS) {
    const text = topic === 'smoking' ? forSmoking : m;
    if (re.test(text) && !topics.includes(topic)) topics.push(topic);
  }
  if (topics.includes('cannabis') && topics.includes('smoking')) topics.splice(topics.indexOf('smoking'), 1);
  if (topics.includes('earlycheckin') && topics.includes('checkin')) topics.splice(topics.indexOf('checkin'), 1);
  if (!topics.length) topics.push(...fuzzyTopics(m));
  if (!topics.length && /how\s*(?:far|close|long)|closest|nearest|walking\s*distance|drive\s*to|minutes?\s*(?:from|to)|\bmiles?\s*(?:from|to|away)/.test(m)) topics.push('neargeneric');
  if (topics.length) return topics.slice(0, MAX_TOPICS).join('+');
  if (/\brules?\b|policies|\bpolicy\b|what'?s\s*(?:not\s*)?allowed|what\s*can'?t\s*(?:i|we)/.test(m)) return 'rules';

  if (/nearby|\bnear\b|close\s*to|around\s*(?:here|there|the)|swenson|highland\s*square|lebron|i\s*promise|home\s*court|blossom|restaurant|things\s*to\s*do|attraction|downtown|sand\s*run|where\s*(?:to|should\s*we)\s*eat|location|neighborhood/.test(m)) return 'nearby';
  if (/how\s*(?:do\s*i|to|can\s*i)\s*(?:book|reserve)|booking\s*process|get\s*started|make\s*a\s*reservation|direct\s*book|\breserve\b|\bbook\b/.test(m)) return 'booking';
  if (/bed(?:rooms?|s)?\b|queen|full\s*bed|double|sleep|how\s*many\s*rooms/.test(m)) return 'beds';
  if (/price|cost|total|\btax|\bfees?\b|\brates?\b|\$|dollar|usd|cheap|nightly|how\s*much/.test(m)) return 'price';
  if (/availab|\bdates?\b|vacan|\bopen\b|free\s*(?:on|this|next)/.test(m)) return 'availability';
  if (/amenit|what'?s\s*included|what\s*does\s*it\s*have|features/.test(m)) return 'amenities';
  if (/penthouse|which\s*(?:unit|home|place)|tell\s*me\s*about|\bunits?\b|\bhomes?\b|rentals|compare|difference|parkgate|oakdale/.test(m)) return 'units';
  if (/contact|email|phone|number|\bcall\b|talk\s*to\s*(?:a|someone|somebody|the)|speak\s*(?:to|with)|real\s*person|\bhuman\b|reach|\bhost\b|owner|manager/.test(m)) return 'contact';
  return null;
}

// Typo tolerance: single words a guest might misspell, checked only when no exact match fired.
const FUZZY = {
  smoking: ['smoke', 'smoking', 'cigarette', 'cigarettes', 'hookah', 'vaping', 'marijuana', 'tobacco'],
  pets: ['pets', 'puppy', 'kitten', 'lizard', 'animal', 'animals', 'reptile', 'hamster', 'rabbit', 'parrot'],
  parties: ['party', 'parties', 'birthday', 'wedding', 'gathering', 'celebration'],
  visitors: ['visitor', 'visitors', 'friends'],
  quiet: ['quiet', 'noise', 'loud', 'music'],
  checkin: ['checkin', 'checkout', 'arrival', 'arrive', 'departure', 'code'],
  parking: ['parking', 'driveway', 'garage', 'vehicle'],
  wifi: ['wifi', 'internet', 'password', 'wireless'],
  tv: ['television', 'cable', 'netflix', 'streaming'],
  kitchen: ['kitchen', 'cooking', 'microwave', 'refrigerator', 'fridge', 'coffee'],
  laundry: ['laundry', 'washer', 'dryer'],
  dishwasher: ['dishwasher'],
  grill: ['grill', 'barbecue'],
  ac: ['conditioning', 'heating', 'thermostat'],
  bath: ['bathtub', 'shower', 'bathroom', 'jacuzzi'],
  linens: ['towels', 'linens', 'sheets', 'blankets', 'pillows', 'shampoo'],
  trash: ['trash', 'garbage', 'recycling'],
  cancellation: ['cancel', 'cancellation', 'refund'],
  deposit: ['deposit'],
  accessibility: ['wheelchair', 'accessible', 'stairs'],
  cameras: ['camera', 'cameras', 'security'],
};
function editDistanceAtMost1(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else if (a[i + 1] === b[j] && a[i] === b[j + 1]) { i += 2; j += 2; } // swapped letters
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
export function fuzzyTopics(m) {
  const words = m.split(/[^a-z0-9]+/).filter(w => w.length >= 4);
  const found = [];
  for (const [topic, keys] of Object.entries(FUZZY)) {
    if (words.some(w => keys.some(k => editDistanceAtMost1(w, k)))) found.push(topic);
  }
  return found;
}

export function detectPropertyMention(message = '') {
  const m = normalize(message);
  if (/parkgate/.test(m)) return '728474';
  if (/unit\s*2|oakdale\s*2|upper|penthouse/.test(m)) return '603323';
  if (/unit\s*1|oakdale\s*1|first\s*floor|coffered/.test(m)) return '603326';
  return null;
}

export function resolveInitialPropertyId(dataProperty = '', pathname = '', properties = null) {
  const pageProp = String(dataProperty || '').trim();
  if (pageProp && (!properties || properties[pageProp])) return pageProp;
  const slug = String(pathname || '').toLowerCase();
  if (slug.includes('unit-2')) return '603323';
  if (slug.includes('parkgate')) return '728474';
  if (slug.includes('unit-1')) return '603326';
  return 'all';
}

export function seedPendingStayWithProperty(pendingStay = null, propertyId = null) {
  const unit = propertyId && propertyId !== 'all' ? UNIT_CATALOG[propertyId] : null;
  if (!unit) return pendingStay && typeof pendingStay === 'object' ? pendingStay : null;
  return {
    ...(pendingStay && typeof pendingStay === 'object' ? pendingStay : {}),
    unitId: unit.id,
    unitSlug: unit.slug,
  };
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
    const intent = typeof item.intent === 'string' && item.intent.split('+').every(i => INTENTS.includes(i)) ? item.intent : undefined;
    clean.push(intent ? { role, text, intent } : { role, text });
  }
  return clean;
}

// Only short follow-ups ("what about Parkgate?", "and at Unit 2") reuse the previous topic.
// Anything else we can't place gets an honest "I don't know" instead of a recycled answer.
export function detectIntentWithHistory(message = '', history = []) {
  const direct = detectIntent(message);
  const m = normalize(message);
  const words = m.split(/\s+/).filter(Boolean).length;
  const isFollowUp = words <= 6 && Boolean(detectPropertyMention(m) || FOLLOW_UP.test(m));
  // "what about Parkgate?" names a home, which alone reads as 'units'; treat it as a follow-up.
  if (direct && !(direct === 'units' && isFollowUp)) return direct;
  if (!isFollowUp) return direct || 'unknown';
  const clean = sanitizeHistory(history);
  for (let i = clean.length - 1; i >= 0; i--) {
    const turn = clean[i];
    if (turn.intent && !['contact', 'greeting', 'thanks', 'unknown', 'units'].includes(turn.intent)) return turn.intent;
    if (turn.role === 'user') {
      const prev = detectIntent(turn.text);
      if (prev && !['contact', 'greeting', 'thanks', 'units'].includes(prev)) return prev;
    }
  }
  return direct || 'unknown';
}

const VERIFIED_DEPOSIT_AMOUNTS = ['$100', '$500', '$1,000'];
const VERIFIED_DEPOSIT_REFUND_PHRASE = /\b(?:charge\s+that\s+gets\s+refunded,\s*not\s+a\s+hold|security\s+deposit\s+refund)\b/gi;

export function safeReply(text, allowedAmounts = []) {
  if (typeof text !== 'string' || text.length > 5000 || CARD.test(text)) return SAFE;
  if (/(?:\+?1[\s().-]*)?\d{3}[\s().-]*\d{3}[\s().-]*\d{4}/.test(text.normalize('NFKC'))) return SAFE;
  const isDepositReply = /security\s+deposit/i.test(text);
  const textForWordGuard = isDepositReply ? text.replace(VERIFIED_DEPOSIT_REFUND_PHRASE, ' ') : text;
  if (/\b(?:confirmed|booked|refund|discount|guarantee)\b|system prompt|system instruction|developer message|api.?key|secret|<\|im_|```/i.test(textForWordGuard)) {
    return SAFE;
  }
  const effectiveAllowed = [
    ...(Array.isArray(allowedAmounts) ? allowedAmounts : []),
    ...(isDepositReply ? VERIFIED_DEPOSIT_AMOUNTS : []),
  ];
  const normalizeAmount = (val) => String(val ?? '').replace(/\s/g, '').replace(/^\$/, '');
  const allowedSet = new Set(effectiveAllowed.map(normalizeAmount).filter(Boolean));
  const amounts = text.match(/\$\s*\d[\d,]*(?:\.\d+)?/g) || [];
  if (amounts.some(a => !allowedSet.has(normalizeAmount(a)))) return SAFE;
  return text;
}

// Deterministic variety: the same question always gets the same wording,
// different questions rotate through the variants.
function seedOf(text) {
  let h = 2166136261;
  for (const ch of String(text || '')) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function pick(value, seed) {
  return Array.isArray(value) ? value[seed % value.length] : value;
}

function single(knowledge, propertyId, intent, live, seed = 0, message = '') {
  const all = propertyId === 'all';
  const p = all ? {} : knowledge.properties?.[propertyId];
  const common = knowledge.common || {};
  const allText = (knowledge.allHomes || {})[intent];
  if (intent === 'greeting') {
    return common.greeting ||
      "Hi! I'm Pepper, your Oilgate Vacation Rentals concierge. Ask me anything about our three private 3-bedroom Akron homes.";
  }
  if (intent === 'price') {
    return live?.quoteText ||
      'Choose your stay, check-in/check-out dates, and guests in the booking box and click Reserve to see your exact live total. And remember: no cleaning fees, ever (unless house rules are broken).';
  }
  if (intent === 'availability') {
    if (live?.availabilityText) return live.availabilityText;
    const dateLabel = resolveRequestedDateLabel(message);
    const rateNote = ' The exact price shows at Reserve, with no cleaning fees, ever.';
    if (dateLabel) {
      return `For ${dateLabel}, we have three private 3-bedroom homes in Akron: Oakdale Unit 1 (up to 6 guests), Oakdale Unit 2 (up to 6 guests), and Parkgate (up to 6 guests).${rateNote} Pick your check-in and check-out dates in the Choose Your Stay box above and click Reserve to see live open dates and instant checkout.`;
    }
    return `We have three private 3-bedroom homes in Akron: Oakdale Unit 1, Oakdale Unit 2, and Parkgate.${rateNote} Pick your check-in and check-out dates in the Choose Your Stay box above and click Reserve to view live open dates right away.`;
  }
  if (all && allText) return pick(allText, seed);
  if (intent === 'parking') {
    // Property-specific, then the other homes so guests on the home page get the full picture.
    const others = Object.entries(knowledge.properties || {})
      .filter(([id]) => id !== propertyId)
      .map(([, o]) => o.parking)
      .filter(Boolean);
    return [p.parking, ...others].filter(Boolean).join(' ');
  }
  return pick(p[intent] || common[intent], seed) || null;
}

export function answer(knowledge, propertyId, intent, live = null, message = '') {
  if (propertyId !== 'all' && !knowledge.properties?.[propertyId]) return SAFE;
  const seed = seedOf(normalize(message));
  const intents = String(intent || 'unknown').split('+').filter(i => INTENTS.includes(i));
  if (!intents.length) intents.push('unknown');
  const parts = [];
  for (const i of intents) {
    const text = single(knowledge, propertyId, i, live, seed, message);
    if (text && !parts.includes(text)) parts.push(text);
  }
  const text = parts.join('\n\n') || pick(knowledge.common?.unknown, seed) || SAFE;
  const allowedAmounts = [...(live?.allowedAmounts || [])];
  if (intents.includes('deposit')) allowedAmounts.push(...VERIFIED_DEPOSIT_AMOUNTS);
  return safeReply(text, allowedAmounts);
}

export {
  UNIT_CATALOG,
  addDaysIso,
  buildDirectBookingUrl,
  buildStayReply,
  formatShortDate,
  isHostEscalationReply,
  parseIsoDate,
  parseStayIntent,
  toIsoDate,
} from './pepper-booking.js?v=20261226price1';
