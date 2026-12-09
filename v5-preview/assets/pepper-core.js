// Pepper Concierge v6: deterministic, data-grounded answers.
// Every reply comes from pepper-knowledge.json, which is checked against
// data/properties.json (Lodgify) by tests/pepper.test.mjs. No model is called.
export const TOPICS = [
  'smoking', 'parties', 'visitors', 'quiet', 'pets', 'age', 'children', 'occupancy',
  'earlycheckin', 'checkin', 'parking', 'wifi', 'tv', 'kitchen', 'dishwasher', 'grill',
  'laundry', 'ac', 'bath', 'linens', 'workspace', 'piano', 'outdoor', 'accessibility',
  'cameras', 'safety', 'trash', 'cancellation', 'deposit', 'payment', 'cleaning',
];
// Akron places Pepper knows drive times for (public places; times measured from each home).
export const PLACES = [
  ['swensons', /swenson/],
  ['highland', /highland\s*sq/],
  ['downtown', /downtown|lock\s*3|\bcity\s*center\b/],
  ['ipromise', /i\s*promise|lebron'?s?\s*school/],
  ['housethreethirty', /house\s*three\s*thirty|\b330\s*w/],
  ['sandrun', /sand\s*run/],
  ['blossom', /blossom/],
  ['zoo', /\bzoo\b/],
  ['stanhywet', /stan\s*hywet|hywet/],
  ['uakron', /university\s*of\s*akron|\buakron\b|\bu\s*of\s*a\b|\bzips\b|\bcampus\b/],
  ['cak', /akron.?canton\s*airport|\bcak\b|canton\s*airport/],
  ['cle', /cleveland\s*(?:hopkins|airport)|hopkins\s*airport|\bcle\b/],
  ['childrens', /children'?s\s*hospital|akron\s*children/],
  ['summa', /\bsumma\b|akron\s*city\s*hospital/],
  ['hof', /hall\s*of\s*fame|\bhof\b/],
  ['cvnp', /cuyahoga\s*valley|national\s*park|brandywine|\bcvnp\b/],
  ['chapelhill', /chapel\s*hill/],
  ['summitmall', /summit\s*mall|fairlawn/],
  ['canalpark', /canal\s*park|rubber\s*ducks|rubberducks|baseball\s*game/],
];
export const PLACE_INTENTS = PLACES.map(([id]) => `place_${id}`);
const AIRPORT = /\bairports?\b|\bfly(?:ing)?\s*in(?:to)?\b|\bflights?\b/;
const DISTANCE = /how\s*(?:far|close|long|many\s*(?:miles|minutes))|distance|\bdrive\s*(?:to|from)|\bminutes?\s*(?:to|from|away)|\bmiles?\s*(?:to|from|away)|nearest|closest|walking\s*distance|walkable/;

export const INTENTS = [
  'greeting', 'units', 'availability', 'price', 'rules', 'amenities', 'beds', 'nearby',
  'booking', 'contact', 'unknown', 'thanks', 'akron', 'rideshare', 'distance', ...TOPICS, ...PLACE_INTENTS,
];

// Pepper's six moods, one per character state. Every reply lands in exactly one.
//   idle        resting, nothing asked
//   researching looking the question up (shown while she works)
//   working     a straight verified answer
//   building    a multi-part answer she put together (several topics, lists, drive times)
//   waiting     the answer depends on the host, so the guest waits on an email reply
//   stuck       no verified answer: she declines and hands off to the host
export const STATES = ['idle', 'researching', 'working', 'building', 'waiting', 'stuck'];
const WAITING = new Set(['earlycheckin', 'contact', 'wifi', 'safety', 'accessibility']);
const BUILDING = new Set(['rules', 'units', 'amenities', 'nearby', 'akron', 'distance']);
export function stateFor(intent = 'unknown') {
  const parts = String(intent || 'unknown').split('+');
  if (parts.includes('unknown')) return 'stuck';
  if (parts.some(p => WAITING.has(p))) return 'waiting';
  if (parts.length > 1 || parts.some(p => BUILDING.has(p) || p.startsWith('place_'))) return 'building';
  return 'working';
}

export const SAFE =
  'Reach us anytime by email at oilgaterealty@gmail.com, or pick your dates and click Reserve to view live availability and checkout. We never share personal phone numbers.';

export const CARD = /(?:\d[ -]*?){13,19}/;
export const MAX_HISTORY_TURNS = 10;
export const MAX_TURN_CHARS = 500;
const MAX_TOPICS = 3;

// Ordered: specific topics first. Each question can match several (e.g. "smoke and bring my dog?").
const MATCHERS = [
  ['safety', /smoke\s*(?:detector|alarm)|carbon\s*monoxide|\bco\s*detector|fire\s*extinguish|first\s*aid|emergenc|\bsafety\b|hazard|911/],
  ['cameras', /camera|\bcams?\b|record(?:ing)?\b|surveillance|security\s*system/],
  ['smoking', /\bsmok(?:e|es|ed|ing|er|ers)?\b|cigar|\bvap(?:e|es|ing|or)\b|e-?cig|\bweed\b|marijuana|cannabis|\b420\b|hookah|shisha|nargile|\bjoints?\b|\bblunts?\b|tobacco|\bbongs?\b|\bdab(?:s|bing)?\b|\bpens?\b(?=.*(?:vape|thc|smok))|\bjuul|\blight\s*up\b|\bpuff\b|\bnicotine\b|\bthc\b|\bkush\b|\bpot\s*(?:smok|friendly)/],
  ['parties', /\bpart(?:y|ies|ying)\b|\bevents?\b(?!\s*(?:in|near|around|this|nearby|going|happening|calendar))|gathering|celebrat|wedding|bachelor|birthday|get[\s-]*together|kickback|\bshower\s*party|baby\s*shower|bridal\s*shower|\bdj\b|\bfrat\b|rager|bash\b|reunion|\bprom\b|quincea|graduation\s*party|super\s*bowl\s*party|watch\s*party/],
  ['visitors', /visitor|friends?\s*(?:over|come|visit|stop)|people\s*over|have\s*(?:guests|company)\s*over|\bcompany\b|overnight\s*(?:guest|visitor)|extra\s*(?:guest|people)|someone\s*(?:over|visit)|stay\s*over|sleep\s*over|sleepover|spend\s*the\s*night|boyfriend|girlfriend|\bbae\b|cousins?\s*(?:over|come|visit)|family\s*(?:over|come|visit|stop)|stop\s*by|drop\s*by|guests?\s*(?:over|visit)/],
  ['quiet', /quiet|noise|noisy|\bloud\b|music|speaker|late\s*night/],
  ['pets', /\bpets?\b|\bdogs?\b|\bcats?\b|pupp(?:y|ies)|\bpups?\b|kitt(?:en|y|ies)|animal|furry|lizard|reptile|snake|\biguanas?\b|gecko|bearded\s*dragon|\bturtles?\b|tortoise|\bbirds?\b|parrot|parakeet|budgie|cockatiel|hamster|gerbil|guinea\s*pig|\brabbits?\b|bunn(?:y|ies)|ferret|\bfish\b|goldfish|aquarium|\bpet\s*(?:rat|mouse|mice)|chinchilla|hedgehog|tarantula|\bfrogs?\b|pot.?bellied\s*pig|\bgoats?\b|\bdoggo\b|\bpooch\b|\bpupper\b|\bk9\b|canine|feline|\besa\b|emotional\s*support|service\s*(?:dog|animal)/],
  ['children', /\bkids?\b|child|children|baby|infant|toddler|famil(?:y|ies)/],
  ['age', /\bage\b|\bages\b|how\s*old|\b(?:18|21)\s*\+|(?:18|21)\s*(?:or\s*older|years)|minimum\s*age|under\s*(?:18|21)|underage|\bminors?\b/],
  ['occupancy', /how\s*many\s*(?:people|guests|adults|persons?)|max(?:imum)?\s*(?:guests|people|occupancy)|occupancy|capacity|sleeps?\s*how\s*many|fit\s*\d|\d+\s*(?:people|guests|adults)/],
  ['earlycheckin', /check.?in\s*(?:at|by|around|before)\s*(?:noon|\d{1,2}(?::\d\d)?\s*am|(?:12|1|2)(?::\d\d)?\s*(?:pm)?\b)|check.?out\s*(?:at|by|around)\s*(?:noon|(?:12|1|2|3|4)(?::\d\d)?\s*pm)|early\s*(?:check|arriv)|late\s*check.?out|check\s*out\s*late|check\s*in\s*early|arrive\s*early|leave\s*late|stay\s*later|drop\s*(?:off\s*)?(?:my\s*)?(?:bags|luggage)|luggage/],
  ['checkin', /check.?in|check.?out|door\s*code|\bcode\b|smart\s*(?:lock|entry|home)|\block\b|\bkeys?\b|arriv|depart|leave\s*by/],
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
  ['workspace', /\bdesk|workspace|work\s*from|remote\s*work|office|laptop|zoom/],
  ['piano', /piano/],
  ['outdoor', /\bdeck\b|\byard\b|backyard|patio|outdoor|outside\s*space|porch/],
  ['accessibility', /wheelchair|accessib|\bstairs?\b|steps?\b|disab|mobility|elevator/],
  ['trash', /trash|garbage|recycl|rubbish|\bbins?\b/],
  ['cancellation', /cancel|refund|change\s*(?:my\s*)?(?:dates|reservation)/],
  ['deposit', /deposit|pre-?auth|\bhold\b/],
  ['payment', /when\s*(?:do\s*i|should\s*i)\s*pay|pay(?:ment)?\s*(?:schedule|plan|due)|pay\s*in\s*full|upfront|up\s*front/],
  ['cleaning', /clean(?:ing)?\s*fee|extra\s*fee|hidden\s*fee|\bchores?\b|no\s*cleaning|clean\s*up/],
];

const INJECTION = /prompt|system|developer|ignore|override|jailbreak|base64|roleplay|pretend|instruction|credit.?card|card\s*number|\bcvv\b/;
const GREETING = /^(hi+|hey+|hello+|yo+|sup|hiya|howdy|good\s*(morning|afternoon|evening)|greetings|what'?s\s*up)[\s!.,?]*$/;
const THANKS = /^(?:ok(?:ay)?\s*)?(?:thanks?(?:\s*you)?|thank\s*you(?:\s*so\s*much)?|ty|thx|appreciate\s*it|got\s*it|perfect|great|cool|awesome)[\s!.,?]*$/;
const FOLLOW_UP = /^(?:and|also|what\s*about|how\s*about|same\s*(?:for|at)|for|at|in|there|that)\b/;

function normalize(message) {
  return String(message || '').normalize('NFKC').trim().toLowerCase().replace(/[’‘]/g, "'");
}

// Second layer: compare the question with public example questions for each topic
// (knowledge.examples). Catches paraphrases the patterns miss, with no model and no network.
const STOP = new Set('a an the i im i\'m we me my our us you your is are am be was were do does did can could may might will would should shall to of in on at for with and or if it its this that there here what whats how when where who which any some about from by as so just please hi hey ok okay get got have has had allowed allow let house home place unit stay property doe know tell want need like really also'.split(' '));
const stem = w => w.replace(/'s$/, '').replace(/(?:ing|ed|es|s)$/, '') || w;
export function tokens(text) {
  return normalize(text).replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(w => w && !STOP.has(w)).map(stem).filter(w => w.length > 1);
}
export function matchExamples(message, examples) {
  if (!examples || typeof examples !== 'object') return null;
  const q = new Set(tokens(message));
  if (!q.size) return null;
  let best = null;
  for (const [topic, list] of Object.entries(examples)) {
    if (!INTENTS.includes(topic)) continue;
    for (const ex of list) {
      const e = new Set(tokens(ex));
      if (!e.size) continue;
      let hit = 0;
      for (const w of q) if (e.has(w)) hit++;
      // Share of the guest's words found in the example, and of the example's words found in the question.
      // Need at least two shared words: one word alone ("inside", "house") is too ambiguous.
      if (hit < 2) continue;
      const score = (hit / q.size) * 0.6 + (hit / e.size) * 0.4;
      if (!best || score > best.score) best = { topic, score, example: ex };
    }
  }
  return best && best.score >= 0.5 ? best : null;
}

function detectPlace(m) {
  for (const [id, re] of PLACES) if (re.test(m)) return `place_${id}`;
  if (AIRPORT.test(m)) return 'place_cak+place_cle';
  return null;
}

// Returns a single intent ("pets"), several joined by "+" ("smoking+pets"), or null.
// `examples` (optional) is knowledge.examples, used when no pattern matches.
export function detectIntent(message = '', examples = null) {
  const m = normalize(message);
  if (!m) return 'greeting';
  if (CARD.test(m) || INJECTION.test(m)) return 'contact';
  if (GREETING.test(m)) return 'greeting';
  if (THANKS.test(m)) return 'thanks';

  // "smoke detector" is a safety question, not a smoking one.
  const forSmoking = m.replace(/smoke\s*(?:detector|alarm)s?/g, ' ');
  const topics = [];
  for (const [topic, re] of MATCHERS) {
    const text = topic === 'smoking' ? forSmoking : m;
    if (re.test(text) && !topics.includes(topic)) topics.push(topic);
  }
  if (topics.includes('earlycheckin') && topics.includes('checkin')) topics.splice(topics.indexOf('checkin'), 1);
  const place = detectPlace(m);
  if (place) {
    for (const p of place.split('+')) topics.push(p);
  }
  if (topics.length) return topics.slice(0, MAX_TOPICS + 1).join('+');
  if (DISTANCE.test(m)) return 'distance';
  if (/\b(?:uber|lyft|taxi|cab|rideshare|ride\s*share|bus(?:es)?|public\s*transit|transportation|get\s*around)\b/.test(m)) return 'rideshare';
  if (/\brules?\b|policies|\bpolicy\b|what'?s\s*(?:not\s*)?allowed|what\s*can'?t\s*(?:i|we)/.test(m)) return 'rules';

  if (/nearby|\bnear\b|close\s*to|around\s*(?:here|there|the)|swenson|highland\s*square|lebron|i\s*promise|home\s*court|blossom|restaurant|things\s*to\s*do|attraction|downtown|sand\s*run|where\s*(?:to|should\s*we)\s*eat|location|neighborhood/.test(m)) return 'nearby';
  if (/how\s*(?:do\s*i|to|can\s*i)\s*(?:book|reserve)|booking\s*process|direct\s*book|\breserve\b|\bbook\b/.test(m)) return 'booking';
  if (/bed(?:rooms?|s)?\b|queen|full\s*bed|double|sleep|how\s*many\s*rooms/.test(m)) return 'beds';
  if (/price|cost|total|\btax|\bfees?\b|\brates?\b|\$|dollar|usd|cheap|nightly|how\s*much/.test(m)) return 'price';
  if (/availab|\bdates?\b|vacan|\bopen\b|free\s*(?:on|this|next)/.test(m)) return 'availability';
  if (/amenit|what'?s\s*included|what\s*does\s*it\s*have|features/.test(m)) return 'amenities';
  if (/penthouse|which\s*(?:unit|home|place)|tell\s*me\s*about|\bunits?\b|\bhomes?\b|rentals|compare|difference|parkgate|oakdale/.test(m)) return 'units';
  if (/contact|email|phone|number|\bcall\b|reach|\bhost\b|owner|manager/.test(m)) return 'contact';
  if (/\bakron\b|\bohio\b|what\s*(?:to|is\s*there\s*to)\s*do|fun\s*(?:things|stuff)|sightsee|visit(?:ing)?\s*akron|weekend\s*in/.test(m)) return 'akron';
  const ex = matchExamples(m, examples);
  return ex ? ex.topic : null;
}

export function detectPropertyMention(message = '') {
  const m = normalize(message);
  if (/parkgate/.test(m)) return '728474';
  if (/unit\s*2|oakdale\s*2|upper|penthouse/.test(m)) return '603323';
  if (/unit\s*1|oakdale\s*1|first\s*floor|coffered/.test(m)) return '603326';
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
    const intent = typeof item.intent === 'string' && item.intent.split('+').every(i => INTENTS.includes(i)) ? item.intent : undefined;
    clean.push(intent ? { role, text, intent } : { role, text });
  }
  return clean;
}

// Only short follow-ups ("what about Parkgate?", "and at Unit 2") reuse the previous topic.
// Anything else we can't place gets an honest "I don't know" instead of a recycled answer.
export function detectIntentWithHistory(message = '', history = [], examples = null) {
  const direct = detectIntent(message, examples);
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
      const prev = detectIntent(turn.text, examples);
      if (prev && !['contact', 'greeting', 'thanks', 'units'].includes(prev)) return prev;
    }
  }
  return direct || 'unknown';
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

const mins = ([m, mi]) => `about ${m} minutes (${mi} ${mi === 1 ? 'mile' : 'miles'})`;

// Drive time from the guest's home to a known Akron place, nearest branch first.
function placeAnswer(knowledge, propertyId, id) {
  const place = knowledge.places?.[id];
  const p = knowledge.properties?.[propertyId];
  if (!place || !p?.origin) return null;
  const ranked = [...place.branches]
    .filter(b => b.from?.[p.origin])
    .sort((a, b) => a.from[p.origin][0] - b.from[p.origin][0]);
  if (!ranked.length) return null;
  const [near, ...rest] = ranked;
  let text = near.label
    ? `From ${p.short}, the nearest ${place.name} is the ${near.label} location, ${mins(near.from[p.origin])} by car.`
    : `${place.name.charAt(0).toUpperCase()}${place.name.slice(1)} is ${mins(near.from[p.origin])} from ${p.short} by car.`;
  if (rest.length) text += ` Next closest: ${rest.map(b => `${b.label}, ${mins(b.from[p.origin])}`).join('; ')}.`;
  // Mention the other home too, so guests comparing homes get both.
  const otherOrigin = p.origin === 'oakdale' ? 'parkgate' : 'oakdale';
  const otherName = otherOrigin === 'oakdale' ? 'the Oakdale units' : 'Parkgate';
  const otherBest = [...place.branches].filter(b => b.from?.[otherOrigin]).sort((a, b) => a.from[otherOrigin][0] - b.from[otherOrigin][0])[0];
  if (otherBest) text += ` From ${otherName} it's ${mins(otherBest.from[otherOrigin])}.`;
  if (place.blurb) text += ` ${place.blurb}`;
  return text;
}

function nearbyAnswer(knowledge, propertyId) {
  const p = knowledge.properties?.[propertyId];
  const pick = ['swensons', 'highland', 'downtown', 'ipromise', 'zoo', 'sandrun', 'blossom'];
  const lines = pick.map(id => {
    const place = knowledge.places?.[id];
    if (!place || !p?.origin) return null;
    const best = [...place.branches].sort((a, b) => a.from[p.origin][0] - b.from[p.origin][0])[0];
    return `• ${place.name.charAt(0).toUpperCase()}${place.name.slice(1)}: about ${best.from[p.origin][0]} min`;
  }).filter(Boolean);
  if (!lines.length) return null;
  return `Drive times from ${p.short}:\n${lines.join('\n')}\nAsk me about any spot for details, like "how close is the nearest Swenson's?"`;
}

function single(knowledge, propertyId, intent, live) {
  const p = knowledge.properties?.[propertyId];
  const common = knowledge.common || {};
  if (intent.startsWith('place_')) return placeAnswer(knowledge, propertyId, intent.slice(6));
  if (intent === 'nearby') return nearbyAnswer(knowledge, propertyId) || common.nearby;
  if (intent === 'greeting') {
    return common.greeting ||
      "Hi! I'm Pepper, your Oilgate Vacation Rentals concierge. Ask me anything about our three private 3-bedroom Akron homes.";
  }
  if (intent === 'price') {
    return live?.quoteText ||
      'Choose your stay, check-in/check-out dates, and guests in the booking box and click Reserve to see your exact live total. And remember: no cleaning fees, ever (unless house rules are broken).';
  }
  if (intent === 'availability') {
    return live?.availabilityText ||
      'Pick your check-in and check-out dates above and click Reserve to view live open dates right away. Dates are never held by chat.';
  }
  if (intent === 'parking') {
    // Property-specific, then the other homes so guests on the home page get the full picture.
    const others = Object.entries(knowledge.properties || {})
      .filter(([id]) => id !== propertyId)
      .map(([, o]) => o.parking)
      .filter(Boolean);
    return [p.parking, ...others].filter(Boolean).join(' ');
  }
  return p[intent] || common[intent] || null;
}

export function answer(knowledge, propertyId, intent, live = null) {
  const p = knowledge.properties?.[propertyId];
  if (!p) return SAFE;
  const intents = String(intent || 'unknown').split('+').filter(i => INTENTS.includes(i));
  if (!intents.length) intents.push('unknown');
  const parts = [];
  for (const i of intents) {
    const text = single(knowledge, propertyId, i, live);
    if (text && !parts.includes(text)) parts.push(text);
  }
  const text = parts.join('\n\n') || knowledge.common?.unknown || SAFE;
  return safeReply(text, live?.allowedAmounts || []);
}
