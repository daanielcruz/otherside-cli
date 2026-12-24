import type { AvailableProviderModels } from "@/engine/model/facts/available-models.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

/**
 * The seats of a quorum: who answers, who attacks, who checks, and who writes the
 * synthesis. One table, read by the setup panel, the command, and the workflow
 * script, so the roles a user assigns are exactly the roles that run.
 */
export const QUORUM_SIZES = [2, 3, 4, 5] as const;
export type QuorumSize = (typeof QUORUM_SIZES)[number];

export type QuorumRole =
  | "proponent-a"
  | "proponent-b"
  | "critic"
  | "skeptic"
  | "verifier"
  | "chair";

export interface QuorumRoleInfo {
  readonly label: string;
  /** One line on what the seat does, shown while the user assigns it. */
  readonly duty: string;
}

export const QUORUM_ROLE_INFO: Readonly<Record<QuorumRole, QuorumRoleInfo>> = {
  "proponent-a": { label: "Proponent A", duty: "answers on its own, then defends or revises" },
  "proponent-b": { label: "Proponent B", duty: "answers on its own, then defends or revises" },
  critic: { label: "Critic", duty: "attacks the answer; the proponent must answer every point" },
  skeptic: { label: "Skeptic", duty: "raises the strongest objection to each anonymous answer" },
  verifier: { label: "Verifier", duty: "checks each claim against the code or the web" },
  chair: { label: "Chair", duty: "does not debate; writes the synthesis and its confidence" },
};

export const QUORUM_ROLES: Readonly<Record<QuorumSize, readonly QuorumRole[]>> = {
  2: ["proponent-a", "critic"],
  3: ["proponent-a", "proponent-b", "chair"],
  4: ["proponent-a", "proponent-b", "skeptic", "chair"],
  5: ["proponent-a", "proponent-b", "skeptic", "verifier", "chair"],
};

export const QUORUM_SIZE_SUMMARY: Readonly<Record<QuorumSize, string>> = {
  2: "one answer under attack, revised against every objection",
  3: "two independent answers, cross-reviewed, then a synthesis",
  4: "two answers, a dedicated skeptic, then a synthesis",
  5: "two answers, a skeptic, a fact checker, then a synthesis",
};

export interface QuorumSeat {
  role: QuorumRole;
  provider: ProviderId;
  model: string;
}

/** What /quorum hands the workflow: the question and who holds each seat. */
export interface QuorumRequest {
  prompt: string;
  size: QuorumSize;
  seats: QuorumSeat[];
}

export function isQuorumSize(value: unknown): value is QuorumSize {
  return (QUORUM_SIZES as readonly unknown[]).includes(value);
}

/** Why a request cannot run, or null when every seat of its size is filled. */
export function quorumRequestError(request: QuorumRequest): string | null {
  if (request.prompt.trim().length === 0) return "The quorum needs a question.";
  if (!isQuorumSize(request.size)) return `A quorum has ${QUORUM_SIZES.join(", ")} seats.`;
  const roles = QUORUM_ROLES[request.size];
  if (request.seats.length !== roles.length) {
    return `A quorum of ${request.size} needs ${roles.length} seats.`;
  }
  for (const [index, role] of roles.entries()) {
    const seat = request.seats[index];
    if (seat?.role !== role) return `Seat ${index + 1} must be ${QUORUM_ROLE_INFO[role].label}.`;
    if (seat.model.trim().length === 0) return `${QUORUM_ROLE_INFO[role].label} has no model.`;
  }
  return null;
}

/** A provider's models in listing order, its on-demand ones last. */
function routesOf(group: AvailableProviderModels): { provider: ProviderId; model: string }[] {
  const ordered = [
    ...group.models.filter((model) => model.onDemand !== true),
    ...group.models.filter((model) => model.onDemand === true),
  ];
  return ordered.map((model) => ({ provider: group.provider, model: model.id }));
}

/**
 * The starting assignment: the debating seats take the strongest model of a
 * different provider each, cycling when there are fewer providers than seats, and
 * the chair takes a provider none of them uses when one is left — a judge rates
 * its own model's answers higher, so it should not share one with a debater.
 */
export function defaultQuorumSeats(
  size: QuorumSize,
  listing: readonly AvailableProviderModels[],
): QuorumSeat[] {
  const groups = listing.map(routesOf).filter((routes) => routes.length > 0);
  if (groups.length === 0) return [];
  const roles = QUORUM_ROLES[size];
  const debaters = roles.filter((role) => role !== "chair");
  const seats = new Map<QuorumRole, QuorumSeat>();
  debaters.forEach((role, index) => {
    const group = groups[index % groups.length] ?? [];
    // A provider serving a second seat offers its next model, when it has one.
    const route = group[Math.floor(index / groups.length) % group.length];
    if (route) seats.set(role, { role, ...route });
  });
  if (roles.includes("chair")) {
    const used = new Set([...seats.values()].map((seat) => seat.provider));
    const free = groups.find((routes) => !used.has(routes[0]?.provider as ProviderId));
    const route = (free ?? groups[0])?.[0];
    if (route) seats.set("chair", { role: "chair", ...route });
  }
  return roles.flatMap((role) => {
    const seat = seats.get(role);
    return seat ? [seat] : [];
  });
}

/** Debating seats that share the chair's model: the synthesis may favor them. */
export function seatsSharingChairModel(seats: readonly QuorumSeat[]): QuorumSeat[] {
  const chair = seats.find((seat) => seat.role === "chair");
  if (!chair) return [];
  return seats.filter(
    (seat) =>
      seat.role !== "chair" && seat.provider === chair.provider && seat.model === chair.model,
  );
}
