// FYP2 validation / error-handling checks against the running API (:5000).
// Null input, input-length boundary values, equivalence classes of invalid
// requests, authorisation and malformed payloads. Records the actual HTTP
// status and message so they can be copied into the testing chapter.
//   node validation-check.mjs   -> ../docs/testing/validation-results.{json,md}
import { writeFileSync, mkdirSync } from "node:fs";

const API = process.env.API_URL || "http://localhost:5000";
const OUT = new URL("../docs/testing/", import.meta.url);
const chat = (body) => ({ path: "/api/chat", method: "POST", body: JSON.stringify(body) });

// A 4,000-character question that is still a real query (upper boundary).
const padded = (length) => {
  const base = "Show hospitals in Kuantan ";
  return (base + "please ".repeat(Math.ceil(length / 7))).slice(0, length);
};

const CASES = [
  // Null input validation (NIV)
  { id: "NIV-01", group: "Null input", name: "Message field missing", ...chat({}), expect: 400 },
  { id: "NIV-02", group: "Null input", name: "Message is an empty string", ...chat({ message: "" }), expect: 400 },
  { id: "NIV-03", group: "Null input", name: "Message is null", ...chat({ message: null }), expect: 400 },
  { id: "NIV-04", group: "Null input", name: "Message is whitespace only", ...chat({ message: "    " }), expect: "clarification" },
  { id: "NIV-05", group: "Null input", name: "Empty request body", path: "/api/chat", method: "POST", body: "", expect: 400 },
  { id: "NIV-06", group: "Null input", name: "Feedback report with no fields (must reference a saved answer)", path: "/api/feedback", method: "POST", body: "{}", expect: 404 },
  // Boundary value analysis on message length (valid range 1..4000 characters)
  { id: "BVA-01", group: "Boundary value (length)", name: "1 character", ...chat({ message: "a" }), expect: "clarification" },
  { id: "BVA-02", group: "Boundary value (length)", name: "3 characters (below 4-character minimum)", ...chat({ message: "abc" }), expect: "clarification" },
  { id: "BVA-03", group: "Boundary value (length)", name: "3,999 characters", ...chat({ message: padded(3999) }), expect: 200 },
  { id: "BVA-04", group: "Boundary value (length)", name: "4,000 characters (maximum)", ...chat({ message: padded(4000) }), expect: 200 },
  { id: "BVA-05", group: "Boundary value (length)", name: "4,001 characters (maximum + 1)", ...chat({ message: padded(4001) }), expect: 400 },
  // Equivalence partitioning of the message field
  { id: "EP-01", group: "Equivalence partition", name: "Valid class: geographic question", ...chat({ message: "hospitals in Kuantan" }), expect: 200 },
  { id: "EP-02", group: "Equivalence partition", name: "Invalid class: number instead of text", ...chat({ message: 12345 }), expect: 400 },
  { id: "EP-03", group: "Equivalence partition", name: "Invalid class: array instead of text", ...chat({ message: ["hospitals"] }), expect: 400 },
  { id: "EP-04", group: "Equivalence partition", name: "Invalid class: non-geographic text", ...chat({ message: "write me a poem about cats" }), expect: "clarification" },
  { id: "EP-05", group: "Equivalence partition", name: "Invalid class: ambiguous abbreviation", ...chat({ message: "hotels in KV" }), expect: "clarification" },
  { id: "EP-06", group: "Equivalence partition", name: "Invalid class: place outside Malaysia", ...chat({ message: "hotels in Singapore" }), expect: "clarification" },
  // Conflict / state validation
  { id: "CV-01", group: "Conflict validation", name: "Chat with a session id that does not exist", ...chat({ message: "hospitals in Kuantan", sessionId: "no-such-session" }), expect: 404 },
  { id: "CV-02", group: "Conflict validation", name: "Open a session that does not exist", path: "/api/sessions/no-such-session", method: "GET", expect: 404 },
  // Authorisation
  { id: "AUTH-00", group: "Authorisation", name: "Create a chat session without a browser ID", path: "/api/sessions", method: "POST", expect: 400 },
  { id: "AUTH-01", group: "Authorisation", name: "Admin feedback list without token", path: "/api/admin/feedback", method: "GET", expect: 401 },
  { id: "AUTH-02", group: "Authorisation", name: "Admin feedback list with a wrong token", path: "/api/admin/feedback", method: "GET", headers: { authorization: "Bearer wrong-token" }, expect: 401 },
  // Malformed requests
  { id: "ERR-01", group: "Malformed request", name: "Malformed JSON body", path: "/api/chat", method: "POST", body: "{\"message\": ", expect: 400 },
  { id: "ERR-02", group: "Malformed request", name: "Tool call without a tool name", path: "/api/mcp-ready/call", method: "POST", body: "{}", expect: 400 },
  { id: "ERR-03", group: "Malformed request", name: "Tool call with an unknown tool", path: "/api/mcp-ready/call", method: "POST", body: JSON.stringify({ tool: "drop_tables" }), expect: 500 },
];

const rows = [];
for (const testCase of CASES) {
  const started = performance.now();
  const response = await fetch(`${API}${testCase.path}`, {
    method: testCase.method,
    headers: { "content-type": "application/json", ...(testCase.headers || {}) },
    body: testCase.body,
  });
  const ms = Math.round(performance.now() - started);
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML or empty error body */ }
  const message = json?.error || json?.clarification || json?.reply?.userFriendlyAnswer || text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  let pass;
  if (typeof testCase.expect === "number") pass = response.status === testCase.expect;
  else if (testCase.expect === "clarification") pass = response.status === 200 && Boolean(json?.clarification);
  else pass = response.status === 200 && (Boolean(json?.clarification) || /malaysia|not found|outside/i.test(message));
  const row = { id: testCase.id, group: testCase.group, name: testCase.name, expected: typeof testCase.expect === "number" ? `HTTP ${testCase.expect}` : testCase.expect === "clarification" ? "HTTP 200 + clarification" : "HTTP 200 + outside-Malaysia notice", status: response.status, message: String(message).slice(0, 180), ms, pass };
  rows.push(row);
  console.log(`${row.pass ? "PASS" : "FAIL"} ${row.id} ${row.status} ${row.name} -> ${row.message.slice(0, 110)}`);
}

mkdirSync(OUT, { recursive: true });
writeFileSync(new URL("validation-results.json", OUT), JSON.stringify({ runAt: new Date().toISOString(), rows }, null, 2));
writeFileSync(new URL("validation-results.md", OUT), `# Validation run ${new Date().toISOString()}

${rows.filter((row) => row.pass).length}/${rows.length} passed.

| ID | Group | Input | Expected | Actual status | Actual message | Result |
|---|---|---|---|---|---|---|
${rows.map((r) => `| ${r.id} | ${r.group} | ${r.name} | ${r.expected} | ${r.status} | ${r.message.replace(/\|/g, "/")} | ${r.pass ? "Pass" : "Fail"} |`).join("\n")}
`);
