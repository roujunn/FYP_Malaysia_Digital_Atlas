import test from "node:test";
import assert from "node:assert/strict";
import { createAnswerWriter } from "./answer-writer.js";

// Fake LLM client that returns a fixed structured reply.
const fakeClient = (reply) => ({
  messages: {
    create: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(reply) }] }),
  },
});

const ANSWER = "Sabak Bernam (0 hospitals, population 110,900); Hulu Selangor (1 hospital, population 261,200, nearest hospital 8.0 km from the centre).";

test("answer writer builds a short answer with bullets and follow-ups", async () => {
  const write = createAnswerWriter({ client: fakeClient({
    headline: "Sabak Bernam has the fewest hospitals in Selangor.",
    bullets: ["Sabak Bernam: 0 hospitals", "• Hulu Selangor: 1 hospital, nearest 8.0 km"],
    caveat: "",
    follow_ups: ["Show clinics in Sabak Bernam", "Which districts in Selangor have the fewest hospitals?"],
  }), model: "test" });
  const result = await write({ question: "Which districts in Selangor have the fewest hospitals?", answer: ANSWER });
  assert.equal(result.answer, "Sabak Bernam has the fewest hospitals in Selangor.\n• Sabak Bernam: 0 hospitals\n• Hulu Selangor: 1 hospital, nearest 8.0 km");
  // The question itself is not suggested again.
  assert.deepEqual(result.followUps, ["Show clinics in Sabak Bernam"]);
});

test("answer writer rejects a rewrite with numbers that are not in the atlas answer", async () => {
  const write = createAnswerWriter({ client: fakeClient({
    headline: "Sabak Bernam has 0 hospitals for 120,000 people.",
    bullets: [], caveat: "", follow_ups: [],
  }), model: "test" });
  await assert.rejects(write({ question: "Which districts in Selangor have the fewest hospitals?", answer: ANSWER }), /120000|120,000/);
});

test("answer writer drops bullets that only repeat the headline", async () => {
  const write = createAnswerWriter({ client: fakeClient({
    headline: "Sungai Pahang flows through Bera, Jerantut and Pekan.",
    bullets: ["Bera", "Jerantut", "Pekan"], caveat: "", follow_ups: [],
  }), model: "test" });
  const result = await write({ question: "Which districts does Sungai Pahang flow through?", answer: "Sungai Pahang passes through Bera, Jerantut, Pekan." });
  assert.equal(result.answer, "Sungai Pahang flows through Bera, Jerantut and Pekan.");
});
