import test from "node:test";
import assert from "node:assert/strict";
import { createDataAgent, unsupportedNumbers } from "./data-agent.js";
import { toGoal } from "./llm-interpreter.js";

// A scripted stand-in for the Messages API: returns the given responses in order
// and records every request.
function scriptedClient(responses) {
  const requests = [];
  return {
    requests,
    messages: {
      async create(request) {
        requests.push(structuredClone(request));
        return responses.shift();
      },
    },
  };
}

const areaFigures = [
  { name: "Petaling", count: 137, population: 2298100, perCapita: 6 },
  { name: "Klang", count: 38, population: 1088200, perCapita: 3.5 },
];
const runPlanner = async () => ({ reply: { spatialAnalysis: { areaFigures }, mapMarkers: [] } });

test("numbers in an answer must come from the tool results", () => {
  const evidence = JSON.stringify({ count: 137, other: "1,088,200 people", distance: "4.8 km" });
  assert.deepEqual(unsupportedNumbers("Petaling has 137 hotels, 1,088,200 people, 4.8 km away, top 3.", evidence), []);
  assert.deepEqual(unsupportedNumbers("Petaling has 99 more hotels.", evidence), [99]);
});

test("interpreter accepts open questions", () => {
  const goal = toGoal({ intent: "open_question", targets: ["accommodation"], places: ["Petaling", "Klang"] });
  assert.equal(goal.intent, "open_question");
  assert.deepEqual(goal.places, ["Petaling", "Klang"]);
});

test("data agent runs the chosen tool and answers from its result", async () => {
  const client = scriptedClient([
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "rank_areas", input: { category: "accommodation", level: "district", within: "Selangor" } }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Petaling has more hotels: 137 mapped, compared with 38 in Klang." }] },
  ]);
  const agent = createDataAgent({ client, model: "test-model", runPlanner, findEntity: () => null, profileFor: () => null });
  const reply = await agent("Does Petaling or Klang have more hotels?");
  assert.match(reply.answer, /137/);
  assert.equal(reply.interpretation.intent, "open_question");
  assert.ok(reply.workflow.operations.some((operation) => operation.label.startsWith("Count hotels") && operation.status === "completed"));
  assert.ok(reply.workflow.operations.some((operation) => operation.id === "check-grounding" && operation.status === "completed"));
  // The second request carries the tool result back to the model.
  const toolResult = client.requests[1].messages.at(-1).content[0];
  assert.equal(toolResult.type, "tool_result");
  assert.match(toolResult.content, /"count":137/);
});

test("data agent rejects an answer with invented numbers after one correction", async () => {
  const client = scriptedClient([
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "rank_areas", input: { category: "accommodation", level: "district" } }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Petaling has 99 more hotels than Klang." }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Petaling has 99 more hotels than Klang." }] },
  ]);
  const agent = createDataAgent({ client, model: "test-model", runPlanner, findEntity: () => null, profileFor: () => null });
  assert.equal(await agent("Does Petaling or Klang have more hotels?"), null);
  assert.match(client.requests[2].messages.at(-1).content, /not in the tool results: 99/);
});
