export const PEER_KINDS = ["request", "update", "result", "question"] as const;
export type CoordinationKind = typeof PEER_KINDS[number];

/** Sender identity is independent of the agent whose transcript contains the event. */
export interface Coordination {
  kind: CoordinationKind;
  sender: {
    kind: "agent" | "helm" | "automation";
    sessionId?: string;
    name?: string;
    agentId?: string;
  };
  deliveryId?: string;
  inReplyTo?: string;
}

export interface PeerDelivery extends Coordination {
  sender: Coordination["sender"] & { kind: "agent" | "helm"; sessionId: string };
  deliveryId: string;
}
