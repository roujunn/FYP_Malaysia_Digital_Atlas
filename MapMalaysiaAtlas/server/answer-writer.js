// Answer writer: after the atlas workflow has found the facts, the LLM rewrites
// the template answer into a short, readable reply and suggests follow-up
// questions that fit what the user asked.
// The LLM adds no facts: every number in the rewrite must already be in the
// template answer (or the question). Otherwise, or on a timeout or error, the
// template answer and the rule-based follow-ups are kept.

import { FEATURE_KINDS } from "./afed.js";
import { unsupportedNumbers } from "./data-agent.js";

const SCHEMA = {
  type: "object",
  properties: {
    headline: { type: "string" },
    bullets: { type: "array", items: { type: "string" } },
    caveat: { type: "string" },
    follow_ups: { type: "array", items: { type: "string" } },
  },
  required: ["headline", "bullets", "caveat", "follow_ups"],
  additionalProperties: false,
};

const FEATURES = [...new Set(FEATURE_KINDS.map((kind) => kind.plural))].join(", ");

const SYSTEM = `You write the replies of a map chatbot for Malaysia. The atlas has already found the facts; you make them easy to read and suggest what to ask next.

Rewrite the atlas answer into three parts:
- headline: one short sentence that answers the question directly. If there are bullets, do not list their items in the headline too (say "five districts", not all five names).
- bullets: the named results, one per item, most relevant first, at most 5, each under about 15 words with its key figure ("Star Sentral: 10 m from KL Sentral"). Whenever the atlas answer names places, list them here; never reduce a list of named results to a count. Use an empty list only when the answer is about one single fact.
- caveat: one short sentence only if it changes how the answer should be read (straight-line distance, partial list, no price data, unmapped facilities); otherwise "".
Rules:
- Copy every name and number exactly as written in the atlas answer. Add no facts, numbers, advice or opinions, and do not calculate.
- Keep only the figures that answer the question; drop secondary measures (for example area density when the question is about counts).
- Plain text, no markdown, no bullet symbols (the app adds them).

Example. Question: "Which hotels in Kuala Lumpur are near LRT stations?" Atlas answer: "494 of 568 hotels and accommodation in Kuala Lumpur are within 500 m (straight-line) of a rail/LRT/MRT/monorail station. Closest to a station: Star Sentral: 10 m from MR1 KL Sentral (Monorail); Hotel Olympic Malaysia: 30 m from KG17 Merdeka."
headline: "494 of 568 hotels in Kuala Lumpur are within 500 m of a train station."
bullets: ["Star Sentral: 10 m from MR1 KL Sentral (Monorail)", "Hotel Olympic Malaysia: 30 m from KG17 Merdeka"]
caveat: "Distances are straight-line."

Then write 3 follow-up questions this user is most likely to ask next, judged from what they asked. They must be questions the atlas can answer, so use these forms with real place names from the answer:
- "Show <feature> near <place>"
- "Show <feature> in <district or state>"
- "How can I travel to <place>?"
- "How do I get from <place A> to <place B>?"
- "Compare <place A> and <place B>"
- "Which districts in <state> have the most <feature>?" (or "the fewest")
- "Tell me about <district or state>"
Features the atlas has: ${FEATURES}.
Each follow-up should be a natural next step for this question (after a nearest-hospital question: clinics or pharmacies nearby, or how to get to that hospital), not a random topic, and must not repeat the question.`;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`answer writer timed out after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const clean = (text) => String(text || "").replace(/\s+•\s+/g, "\n• ").replace(/\*\*/g, "").replace(/^#+\s*/gm, "").replace(/\n{3,}/g, "\n\n").trim();

export function createAnswerWriter({ client, model, timeoutMs = 6000 }) {
  if (!client) return null;
  return async function writeAnswer({ question, answer, places = [], followUps = [] }) {
    const input = [
      `Question: ${String(question).slice(0, 1000)}`,
      `Atlas answer:\n${answer}`,
      places.length ? `Places in the result: ${places.slice(0, 15).join("; ")}` : "",
      followUps.length ? `Follow-ups the atlas suggested by rule (use, improve or replace them): ${followUps.join(" | ")}` : "",
    ].filter(Boolean).join("\n\n");
    const response = await withTimeout(client.messages.create(
      {
        model,
        max_tokens: 2000,
        // A rewrite needs no reasoning step; skipping it keeps the reply fast.
        thinking: { type: "disabled" },
        system: SYSTEM,
        messages: [{ role: "user", content: input }],
        output_config: { format: { type: "json_schema", schema: SCHEMA } },
      },
      { maxRetries: 0, timeout: timeoutMs },
    ), timeoutMs);
    if (response.stop_reason !== "end_turn") throw new Error(`answer writer stopped: ${response.stop_reason}`);
    const text = response.content.find((block) => block.type === "text")?.text;
    const parsed = JSON.parse(text || "{}");
    const bullets = (parsed.bullets || []).map((item) => clean(item).replace(/^[•\-*]\s*/, "")).filter(Boolean).slice(0, 5);
    const headline = clean(parsed.headline);
    // Bullets that only repeat names already in the headline add nothing.
    const repeats = bullets.length && bullets.every((item) => headline.toLowerCase().includes(item.toLowerCase()));
    const rewritten = [headline, ...(repeats ? [] : bullets).map((item) => `• ${item}`), clean(parsed.caveat)].filter(Boolean).join("\n");
    if (!rewritten) throw new Error("answer writer returned no answer");
    const invented = unsupportedNumbers(rewritten, answer, question);
    if (invented.length) throw new Error(`answer writer added numbers not in the atlas answer: ${invented.join(", ")}`);
    const asked = String(question).trim().toLowerCase();
    const suggestions = [...new Set((parsed.follow_ups || []).map((item) => clean(item).replace(/\s+/g, " ")))]
      .filter((item) => item && item.length <= 120 && item.toLowerCase() !== asked)
      .slice(0, 3);
    return { answer: rewritten, followUps: suggestions };
  };
}
