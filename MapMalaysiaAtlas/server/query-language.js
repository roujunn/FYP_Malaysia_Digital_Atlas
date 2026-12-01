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
