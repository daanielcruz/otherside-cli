import type { WorkflowPhaseSpec } from "@/engine/background/workflows/runtime/parser/types.ts";
import type { WorkflowDefinition } from "@/engine/background/workflows/runtime/registry/types.ts";
import { QUORUM_ROLE_INFO, QUORUM_ROLES } from "./quorum-seats.ts";

const WORKFLOW_NAME = "quorum";
const WORKFLOW_DESCRIPTION =
  "Deliberation among models the user assigned: independent answers, anonymous critique and fact checking, one rebuttal, then a synthesis that keeps disagreements visible.";
const WORKFLOW_WHEN_TO_USE =
  "Launched by /quorum with the seats the user assigned. Args: { prompt, size, seats: [{ role, provider, model }] }.";

const WORKFLOW_PHASES: WorkflowPhaseSpec[] = [
  { index: 0, title: "Answer", detail: "Each proponent answers on its own, in parallel" },
  { index: 1, title: "Review", detail: "Critique and fact checks over the anonymous answers" },
  { index: 2, title: "Rebuttal", detail: "Each proponent revises or holds, naming its reasons" },
  {
    index: 3,
    title: "Synthesis",
    detail: "The chair writes consensus, disagreements, and confidence",
  },
];

/**
 * The seat instructions. They follow what deliberation studies measured: answers
 * are written apart before anyone sees another, reviews read anonymous answers in
 * an order that hides the author, a position changes only for a named argument
 * (deliberating models otherwise drift toward agreement even when they were
 * right), there is one round of rebuttal (more rounds add noise), and the
 * synthesis weighs evidence, never head count.
 */
const PROMPTS = {
  seat: [
    "You hold one seat in a quorum: models from different providers deliberate on the same question so the user gets a better answer than any one of them would give alone.",
    "",
    "Ground rules:",
    "- Work on the question itself. When it depends on facts you can check, check them, and cite what you checked as path:line or URL. Read files with Read and search them with read-only Bash (rg, grep, find, git log). WebSearch, WebFetch, and the connected MCP servers' tools load with ToolSearch (query \"select:WebSearch,WebFetch\", or the server's name). Never edit files or run commands that change anything.",
    "- Work alone: the quorum, not you, passes your answer to the other seats, so do not message other agents.",
    "- Say what you are unsure of. A confident wrong claim costs the quorum more than an admitted gap.",
    "- Write in the language the question is written in.",
  ].join("\n"),
  answer: [
    "## Your task",
    "Give your own best answer. You are answering independently: no other seat's work is shown to you, and you should not try to guess what others will say.",
    "",
    "- answer: the answer itself — direct, complete, and usable as it stands.",
    "- claims: the key claims it rests on, each with its basis (what you checked, as path:line or URL, or that it is reasoning).",
    "- assumptions: what you took for granted.",
    "- wouldChangeMind: what evidence would make you answer differently.",
    "- confidence: 0 to 100.",
  ].join("\n"),
  critique: [
    "## Your task",
    "Find what is wrong or missing in the answer below. Do not write your own answer and do not be agreeable: your value is the problem the author missed.",
    "Look for factual errors (check them), unstated assumptions, missed cases, a better alternative the answer ignored, and risks it understates. Rank issues by how much they would change the answer.",
    "Do not invent problems. Where the answer holds up, say so in holdsUp.",
  ].join("\n"),
  skeptic: [
    "## Your task",
    "You are the designated skeptic. The answers below are anonymous, in an order that says nothing about who wrote them.",
    "For each answer, give the single strongest objection against it, its other weaknesses, and what holds up. Then rank the answers from strongest to weakest and say why.",
    "Judge reasoning and evidence, not style or length. Do not invent problems.",
  ].join("\n"),
  verifier: [
    "## Your task",
    "You are the fact checker. The answers below are anonymous.",
    "Extract the checkable claims each answer makes — facts about the code, APIs, versions, numbers, behavior — and check them: read the code or search the web.",
    "Mark each claim verified, refuted, or unverifiable, with the evidence (path:line or URL) or the reason it cannot be checked.",
    "Do not judge which answer is better; judge only whether its claims are true.",
  ].join("\n"),
  rebuttal: [
    "## Your task",
    "Below is your earlier answer and what the review found. Revise your answer under these rules — they exist because deliberating models drift toward agreement even when they were right:",
    "- Change a position only for a specific argument or piece of evidence you can name, and record it in changes. Other answers agreeing, or a reviewer sounding sure, is not evidence.",
    "- Where an objection is wrong, keep your position and say why in maintained.",
    "- Address every major objection one way or the other.",
    "- List what you cannot resolve in unresolved.",
  ].join("\n"),
  chair: [
    "## Your task",
    "You are the chair. You did not debate; you write the synthesis the user will read. The proponents' final answers are anonymous.",
    "",
    "- recommendation: the best answer to the question, standing on its own — what to do or what is true, with the reasoning that carries it.",
    "- confidence: high, medium, or low, and why. High only when the answers converge on checked evidence; agreement alone, or claims nobody verified, is not enough.",
    "- consensus: points the answers agree on.",
    "- disagreements: each point they still differ on, what each side holds with its strongest argument, and which holds up better — or that it cannot be settled with what is known.",
    "- unique: valuable points only one answer raised, with its label.",
    "- refuted: claims shown false during review.",
    "- openQuestions: what remains to check before acting.",
    "",
    "Weigh arguments by evidence and reasoning, never by how many answers hold them: a correct minority beats a wrong majority. Add no claim that no seat made unless you checked it yourself, and keep a minority view visible rather than smoothing it away.",
  ].join("\n"),
};

const SCRIPT = `export const meta = {
  name: ${JSON.stringify(WORKFLOW_NAME)},
  description: ${JSON.stringify(WORKFLOW_DESCRIPTION)},
  whenToUse: ${JSON.stringify(WORKFLOW_WHEN_TO_USE)},
  phases: ${JSON.stringify(WORKFLOW_PHASES.map((p) => ({ title: p.title, detail: p.detail })))},
}

const ROLES_BY_SIZE = ${JSON.stringify(QUORUM_ROLES)}
const ROLE_INFO = ${JSON.stringify(QUORUM_ROLE_INFO)}
const PROMPTS = ${JSON.stringify(PROMPTS)}
const NL = String.fromCharCode(10)

// The setup arrives as an object; a model that quoted it into a JSON string still
// means the same setup, so the string is read back rather than taken as empty.
const parseSetup = text => { try { return JSON.parse(text) } catch { return null } }
const RAW = typeof args === "string" ? parseSetup(args) : args
const A = RAW !== null && typeof RAW === "object" ? RAW : {}
const QUESTION = typeof A.prompt === "string" ? A.prompt.trim() : ""
const SIZE = A.size
const SEATS = Array.isArray(A.seats) ? A.seats : []
const ROLES = ROLES_BY_SIZE[String(SIZE)]
if (!QUESTION) {
  return { error: "The quorum has no question: args must be the /quorum setup object { prompt, size, seats }, got " + (typeof args === "string" ? "a string that is not that object" : typeof args) + "." }
}
if (!Array.isArray(ROLES)) return { error: "A quorum has 2 to 5 seats; got " + String(SIZE) + "." }
if (SEATS.length !== ROLES.length || ROLES.some((role, i) => !SEATS[i] || SEATS[i].role !== role)) {
  return { error: "The seats do not match a quorum of " + SIZE + ": expected " + ROLES.join(", ") + "." }
}
const seat = role => SEATS.find(s => s.role === role)
const labelOf = role => ROLE_INFO[role].label

const QUESTION_BLOCK = "## Question" + NL + "<question>" + NL + QUESTION + NL + "</question>"
const brief = (role, ...parts) =>
  [PROMPTS.seat, "You are the " + labelOf(role) + ".", QUESTION_BLOCK, ...parts].join(NL + NL)
const run = (role, phaseName, prompt, schema) => {
  const s = seat(role)
  return agent(prompt, {
    label: role, phase: phaseName, schema, provider: s.provider, model: s.model, agentType: "plan",
  })
}

// The order answers are shown in depends only on the question, so it hides the
// author from reviewers and still replays the same way on resume.
let hash = 0
for (let i = 0; i < QUESTION.length; i++) hash = (hash * 31 + QUESTION.charCodeAt(i)) >>> 0
const PROPONENTS = ROLES.filter(role => role.startsWith("proponent-"))
const SHOWN = hash % 2 === 1 ? [...PROPONENTS].reverse() : PROPONENTS
const LETTER = {}
SHOWN.forEach((role, i) => { LETTER[role] = "Answer " + "ABCDE"[i] })

const ANSWER_SCHEMA = {
  type: "object", required: ["answer", "claims", "confidence"],
  properties: {
    answer: { type: "string" },
    claims: { type: "array", items: {
      type: "object", required: ["claim", "basis"],
      properties: { claim: { type: "string" }, basis: { type: "string" } },
    }},
    assumptions: { type: "array", items: { type: "string" } },
    wouldChangeMind: { type: "string" },
    confidence: { type: "number", minimum: 0, maximum: 100 },
  },
}
const CRITIQUE_SCHEMA = {
  type: "object", required: ["verdict", "strongestObjection", "issues"],
  properties: {
    verdict: { enum: ["SOUND", "NEEDS_WORK", "FLAWED"] },
    strongestObjection: { type: "string" },
    issues: { type: "array", items: {
      type: "object", required: ["issue", "severity"],
      properties: { issue: { type: "string" }, severity: { enum: ["major", "minor"] }, evidence: { type: "string" } },
    }},
    holdsUp: { type: "array", items: { type: "string" } },
  },
}
const SKEPTIC_SCHEMA = {
  type: "object", required: ["reviews", "ranking"],
  properties: {
    reviews: { type: "array", items: {
      type: "object", required: ["label", "strongestObjection"],
      properties: {
        label: { type: "string" },
        strongestObjection: { type: "string" },
        weaknesses: { type: "array", items: { type: "string" } },
        holdsUp: { type: "array", items: { type: "string" } },
      },
    }},
    ranking: { type: "array", items: { type: "string" } },
    rankingRationale: { type: "string" },
  },
}
const VERIFY_SCHEMA = {
  type: "object", required: ["checks"],
  properties: {
    checks: { type: "array", items: {
      type: "object", required: ["label", "claim", "status"],
      properties: {
        label: { type: "string" },
        claim: { type: "string" },
        status: { enum: ["verified", "refuted", "unverifiable"] },
        evidence: { type: "string" },
      },
    }},
  },
}
const REVISION_SCHEMA = {
  type: "object", required: ["answer", "changes", "maintained", "confidence"],
  properties: {
    answer: { type: "string" },
    changes: { type: "array", items: {
      type: "object", required: ["what", "because"],
      properties: { what: { type: "string" }, because: { type: "string" } },
    }},
    maintained: { type: "array", items: {
      type: "object", required: ["point", "why"],
      properties: { point: { type: "string" }, why: { type: "string" } },
    }},
    unresolved: { type: "array", items: { type: "string" } },
    confidence: { type: "number", minimum: 0, maximum: 100 },
  },
}
const REPORT_SCHEMA = {
  type: "object", required: ["recommendation", "confidence", "consensus", "disagreements"],
  properties: {
    recommendation: { type: "string" },
    confidence: {
      type: "object", required: ["level", "why"],
      properties: { level: { enum: ["high", "medium", "low"] }, why: { type: "string" } },
    },
    consensus: { type: "array", items: { type: "string" } },
    disagreements: { type: "array", items: {
      type: "object", required: ["point", "positions", "assessment"],
      properties: {
        point: { type: "string" },
        positions: { type: "array", items: {
          type: "object", required: ["label", "position"],
          properties: { label: { type: "string" }, position: { type: "string" }, argument: { type: "string" } },
        }},
        assessment: { type: "string" },
      },
    }},
    unique: { type: "array", items: {
      type: "object", required: ["label", "point"],
      properties: { label: { type: "string" }, point: { type: "string" } },
    }},
    refuted: { type: "array", items: { type: "string" } },
    openQuestions: { type: "array", items: { type: "string" } },
  },
}

const answerText = a =>
  a.answer + NL + NL + "Claims:" + NL +
  (a.claims || []).map(c => "- " + c.claim + " (" + c.basis + ")").join(NL) +
  (a.assumptions && a.assumptions.length ? NL + "Assumptions:" + NL + a.assumptions.map(x => "- " + x).join(NL) : "") +
  NL + "Confidence: " + a.confidence
const critiqueText = c =>
  "Verdict: " + c.verdict + NL + "Strongest objection: " + c.strongestObjection + NL +
  (c.issues || []).map(i => "- [" + i.severity + "] " + i.issue + (i.evidence ? " — " + i.evidence : "")).join(NL) +
  (c.holdsUp && c.holdsUp.length ? NL + "Holds up:" + NL + c.holdsUp.map(x => "- " + x).join(NL) : "")
const revisionText = r =>
  r.answer + NL + NL +
  (r.changes && r.changes.length ? "Changed:" + NL + r.changes.map(c => "- " + c.what + " — because " + c.because).join(NL) + NL : "") +
  (r.maintained && r.maintained.length ? "Held:" + NL + r.maintained.map(m => "- " + m.point + " — " + m.why).join(NL) + NL : "") +
  (r.unresolved && r.unresolved.length ? "Unresolved:" + NL + r.unresolved.map(x => "- " + x).join(NL) + NL : "") +
  "Confidence: " + r.confidence
const anonymous = (byRole, render) =>
  SHOWN.filter(role => byRole[role]).map(role => "### " + LETTER[role] + NL + render(byRole[role])).join(NL + NL)
const seatsOut = () => SEATS.map(s => ({
  role: s.role, label: labelOf(s.role), provider: s.provider, model: s.model,
  ...(LETTER[s.role] ? { answerLabel: LETTER[s.role] } : {}),
}))

// ─── Answer: every proponent on its own, in parallel ───
phase("Answer")
log("Quorum of " + SIZE + ": " + SEATS.map(s => labelOf(s.role) + " = " + s.provider + "/" + s.model).join(" · "))
const firstList = await parallel(PROPONENTS.map(role => () =>
  run(role, "Answer", brief(role, PROMPTS.answer), ANSWER_SCHEMA)
))
const first = {}
PROPONENTS.forEach((role, i) => { if (firstList[i]) first[role] = firstList[i] })
const answered = PROPONENTS.filter(role => first[role])
if (answered.length === 0) return { error: "No proponent produced an answer.", seats: seatsOut() }

// ─── Two seats: one answer under attack, then its revision ───
if (SIZE === 2) {
  phase("Review")
  const critique = await run("critic", "Review", brief("critic", PROMPTS.critique,
    "## The answer" + NL + answerText(first["proponent-a"])), CRITIQUE_SCHEMA)
  if (!critique) return { quorum: { size: SIZE, question: QUESTION }, seats: seatsOut(), firstAnswer: first["proponent-a"], error: "The critic returned nothing." }
  phase("Rebuttal")
  const revision = await run("proponent-a", "Rebuttal", brief("proponent-a", PROMPTS.rebuttal,
    "## Your earlier answer" + NL + answerText(first["proponent-a"]),
    "## The critic's objections" + NL + critiqueText(critique)), REVISION_SCHEMA)
  return {
    quorum: { size: SIZE, question: QUESTION },
    seats: seatsOut(),
    firstAnswer: first["proponent-a"],
    critique,
    final: revision || null,
    ...(revision ? {} : { error: "The proponent did not revise; the first answer and the critique stand." }),
  }
}

// ─── Review: critique (and fact checks) over the anonymous answers ───
phase("Review")
const ANSWERS_BLOCK = "## The answers" + NL + anonymous(first, answerText)
const reviewJobs = []
const critiqueOf = {}
if (SIZE === 3) {
  // Without a skeptic, each proponent reviews the other's answer.
  for (const role of answered) {
    const other = answered.find(r => r !== role)
    if (!other) continue
    reviewJobs.push(() => run(role, "Review", brief(role, PROMPTS.critique,
      "## The answer (" + LETTER[other] + ")" + NL + answerText(first[other])), CRITIQUE_SCHEMA)
      .then(c => { if (c) critiqueOf[other] = critiqueText(c) }))
  }
}
let skeptic = null
let verification = null
if (ROLES.includes("skeptic")) {
  reviewJobs.push(() => run("skeptic", "Review", brief("skeptic", PROMPTS.skeptic, ANSWERS_BLOCK), SKEPTIC_SCHEMA)
    .then(r => { skeptic = r }))
}
if (ROLES.includes("verifier")) {
  reviewJobs.push(() => run("verifier", "Review", brief("verifier", PROMPTS.verifier, ANSWERS_BLOCK), VERIFY_SCHEMA)
    .then(r => { verification = r }))
}
await parallel(reviewJobs)
const objectionsFor = role => {
  const parts = []
  if (critiqueOf[role]) parts.push(critiqueOf[role])
  const review = skeptic && (skeptic.reviews || []).find(r => r.label === LETTER[role])
  if (review) {
    parts.push("Strongest objection: " + review.strongestObjection +
      ((review.weaknesses || []).length ? NL + review.weaknesses.map(w => "- " + w).join(NL) : ""))
  }
  return parts.join(NL + NL) || "(no objections were raised)"
}
const checksFor = role => verification
  ? (verification.checks || []).filter(c => c.label === LETTER[role])
      .map(c => "- [" + c.status + "] " + c.claim + (c.evidence ? " — " + c.evidence : "")).join(NL)
  : ""

// ─── Rebuttal: each proponent revises or holds, against its own review ───
phase("Rebuttal")
const revisedList = await parallel(answered.map(role => () => {
  const others = answered.filter(r => r !== role)
  const checks = checksFor(role)
  return run(role, "Rebuttal", brief(role, PROMPTS.rebuttal,
    "## Your earlier answer (" + LETTER[role] + ")" + NL + answerText(first[role]),
    "## Objections to your answer" + NL + objectionsFor(role),
    ...(checks ? ["## Fact checks of your claims" + NL + checks] : []),
    ...(others.length ? ["## The other answers" + NL + others.map(r => "### " + LETTER[r] + NL + answerText(first[r])).join(NL + NL)] : []),
  ), REVISION_SCHEMA)
}))
const final = {}
answered.forEach((role, i) => { final[role] = revisedList[i] ? revisionText(revisedList[i]) : answerText(first[role]) })

// ─── Synthesis: the chair weighs evidence, not head count ───
phase("Synthesis")
const reviewBlock = [
  skeptic ? "## Skeptic" + NL + (skeptic.reviews || []).map(r => "### " + r.label + NL + "Strongest objection: " + r.strongestObjection).join(NL) +
    ((skeptic.ranking || []).length ? NL + "Ranking: " + skeptic.ranking.join(" > ") + (skeptic.rankingRationale ? " — " + skeptic.rankingRationale : "") : "") : "",
  verification ? "## Fact checks" + NL + (verification.checks || []).map(c => "- " + c.label + " [" + c.status + "] " + c.claim + (c.evidence ? " — " + c.evidence : "")).join(NL) : "",
  Object.keys(critiqueOf).length ? "## Cross-reviews" + NL + Object.keys(critiqueOf).map(r => "### On " + LETTER[r] + NL + critiqueOf[r]).join(NL + NL) : "",
].filter(Boolean).join(NL + NL)
const report = await run("chair", "Synthesis", brief("chair", PROMPTS.chair,
  "## Final answers (after rebuttal)" + NL + anonymous(final, text => text),
  ...(reviewBlock ? [reviewBlock] : []),
), REPORT_SCHEMA)

return {
  quorum: { size: SIZE, question: QUESTION },
  seats: seatsOut(),
  report: report || null,
  answers: SHOWN.filter(role => final[role]).map(role => ({ label: LETTER[role], role, answer: final[role] })),
  ...(skeptic ? { skeptic } : {}),
  ...(verification ? { verification } : {}),
  ...(report ? {} : { error: "The chair returned no synthesis; the final answers stand on their own." }),
}
`;

export const QUORUM_WORKFLOW: WorkflowDefinition = {
  source: "built-in",
  name: WORKFLOW_NAME,
  description: WORKFLOW_DESCRIPTION,
  whenToUse: WORKFLOW_WHEN_TO_USE,
  phases: WORKFLOW_PHASES,
  script: SCRIPT,
  // Only /quorum launches it, with seats the user assigned by hand.
  hidden: true,
  multiProvider: true,
};
