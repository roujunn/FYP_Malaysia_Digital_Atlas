const aliases = {
  jb: 'Johor Bahru', kl: 'Kuala Lumpur', pj: 'Petaling Jaya',
  kk: 'Kota Kinabalu', kb: 'Kota Bharu', kt: 'Kuala Terengganu'
};

export function prepareQuestion(input) {
  const text = input.trim().replace(/\s+/g, ' ')
    // Polite wrappers must not turn a location question into a broad atlas search.
    // Keep the remainder intact so nearby/category queries retain their filters.
    .replace(/^(?:please\s+)?(?:(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:tell|show)\s+me\s+)(where\b)/i, '$1')
    .replace(/^please\s+(where\b|locate\b)/i, '$1')
    .replace(/^where\s+(.+?)\s+is(?:\s+located)?[?!.]*$/i, 'where is $1?');
  // "KV" (Klang Valley) is a region, not one place, so ask instead of guessing.
  const ambiguous = text.match(/\b(kv)\b/i);
  if (ambiguous) return { clarification: `Please spell out "${ambiguous[0]}" and include its state so I can identify the correct location.` };
  const normalized = text
    .replace(/\b([jkp])\s*\.\s*([bljkt])\b\.?/gi, (match, first, last) => aliases[(first + last).toLowerCase()] || match)
    // "KL Sentral" and "KL Tower" are landmark names, not "Kuala Lumpur Sentral".
    .replace(/\b(jb|kl|pj|kk|kb|kt)\b(?!\s+(?:sentral|tower)\b)/gi, match => aliases[match.toLowerCase()]);
  if (/^(?:hi|hello|map|show|where|place)[?! .]*$/i.test(normalized) || normalized.length < 4) {
    return { clarification: 'Which place and information would you like? For example: show tourist attractions in Johor Bahru.' };
  }
  return { normalized: /^(Johor Bahru|Kuala Lumpur|Petaling Jaya|Kota Kinabalu|Kota Bharu|Kuala Terengganu)[?! .]*$/i.test(normalized) ? `Where is ${normalized.replace(/[?! .]+$/, '')}?` : normalized };
}

export const PLACE_QUESTION = 'Which place should I search around?';

// "hospitals near me" -> the system asks for a place -> the user replies "Mersing".
// Combine the reply with the earlier question so the search keeps its subject
// ("hospitals near Mersing") instead of treating "Mersing" as a new question.
export function completePlaceFollowUp(messages = [], reply = '') {
  const last = messages.at(-1);
  if (last?.role !== 'ai' || !String(last.text || '').startsWith(PLACE_QUESTION)) return null;
  const question = messages.slice(0, -1).reverse().find(message => message.role === 'user')?.text;
  const place = String(reply).trim().replace(/^(?:in|at|near|around)\s+/i, '').replace(/[?!.]+$/, '').trim();
  // A long reply or one with its own search words is a new question, not just a place.
  if (!question || !place || place.split(/\s+/).length > 5 || /\b(near|within|around|nearby)\b/i.test(place)) return null;
  const userLocation = /\b(near|around|close to)\s+(?:me|here|my (?:current )?location|my area)\b/i;
  if (userLocation.test(question)) return question.replace(userLocation, (match, word) => `${word} ${place}`);
  if (/\bnearby\b/i.test(question)) return question.replace(/\bnearby\b/i, `near ${place}`);
  return `${question.replace(/[?!.]+$/, '')} near ${place}`;
}

// Conversation memory: "how do I get there", "restaurants near it",
// "compare the first two", "where is the second one". The words are replaced
// with names from the previous answer, and a note tells the user what was
// assumed, so the rest of the system still receives a complete question.
const ORDINALS = { first: 0, '1st': 0, second: 1, '2nd': 1, third: 2, '3rd': 2, fourth: 3, '4th': 3, fifth: 4, '5th': 4, last: -1 };
const PLACE_WORDS = '(?:one|result|place|option|hotel|restaurant|station|attraction|museum|hospital|school|mosque|beach|park|mall|terminal|jetty|airport)';

function lastAnswer(messages = []) {
  return [...messages].reverse().find((message) => message.role === 'ai' && message.result)?.result || null;
}

export function resolveReferences(messages = [], question = '') {
  const previous = lastAnswer(messages);
  if (!previous) return null;
  const markers = (previous.mapMarkers || []).map((marker) => marker.label).filter(Boolean);
  const focus = String(previous.focus || '');
  const intent = previous.interpretation?.intent || '';
  // The one place the last answer was about.
  let subject = focus && focus !== 'Malaysia' ? focus : '';
  if (focus.includes(' – ')) {
    const [first, second] = focus.split(' – ');
    // After "roads from A to B", "there" is the destination; after a comparison it is unclear.
    subject = intent === 'connect' ? second : '';
  }
  const replaced = [];
  let text = String(question);

  // "compare them", "compare the first two", "compare both"
  const comparePair = /\bcompare\s+(?:them|both|these|those|the\s+(?:first|top)\s+two|the\s+two)\b(?:\s+(?:hotels|places|results|options))?/i;
  if (comparePair.test(text) && markers.length >= 2) {
    text = text.replace(comparePair, `compare ${markers[0]} and ${markers[1]}`);
    replaced.push(`"them" = ${markers[0]} and ${markers[1]}`);
  }
  // "the first one", "the second hotel", "the last result"
  text = text.replace(new RegExp(`\\bthe\\s+(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|last)\\s+${PLACE_WORDS}\\b`, 'gi'), (match, ordinal) => {
    const index = ORDINALS[ordinal.toLowerCase()];
    const name = index < 0 ? markers.at(-1) : markers[index];
    if (!name) return match;
    replaced.push(`"${match}" = ${name}`);
    return name;
  });
  // "there" as a place ("get there", "near there", "hotels there"), never "is there" / "there are".
  const thereWord = /(?<!\b(?:is|are|was|were)\s)\bthere\b(?!\s+(?:is|are|was|were|any)\b)/i;
  const itWord = /\b(get to|go to|travel to|reach|near|around|from|visit|about|to)\s+(it|this place|that place|this area|that area|this hotel|that hotel)\b/i;
  const subjectName = subject || (markers.length === 1 ? markers[0] : '');
  // After comparing two places, "there" could be either one: ask instead of guessing.
  if (!subjectName && focus.includes(' – ') && (thereWord.test(text) || itWord.test(text))) {
    const [first, second] = focus.split(' – ');
    return { clarification: `Do you mean ${first} or ${second}? For example: "How do I get to ${second}?"` };
  }
  if (subjectName && thereWord.test(text)) {
    // "hotels there" needs a preposition: "in" for an area, "near" for a point.
    const isArea = Boolean(previous.mapConfiguration?.highlightArea?.rings?.length) && subjectName === subject;
    text = text.replace(thereWord, (match, offset) => {
      const before = text.slice(0, offset);
      const hasLink = /\b(near|around|from|to|in|at|get|go|travel|reach|drive|walk)\s+$/i.test(before);
      return hasLink ? subjectName : `${isArea ? 'in' : 'near'} ${subjectName}`;
    });
    replaced.push(`"there" = ${subjectName}`);
  }
  if (subjectName && itWord.test(text)) {
    text = text.replace(itWord, (match, verb, word) => {
      replaced.push(`"${word}" = ${subjectName}`);
      return `${verb} ${subjectName}`;
    });
  }
  // "how do I get Kuala Lumpur" after replacing "get there": put the "to" back.
  text = text.replace(/\b(get|go|travel)\s+(?!to\b|from\b|around\b)([A-Z])/g, '$1 to $2');
  if (!replaced.length || text === question) return null;
  return { question: text, note: `(From your previous question I took ${replaced.join(', ')}.)` };
}
