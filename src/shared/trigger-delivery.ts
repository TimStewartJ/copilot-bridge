export type ChatRetirementReason = "archived" | "closed";

export type TriggerDeliveryView = {
  id: string;
  triggerId: string;
  createdAt: string;
  updatedAt: string;
} & (
  | { status: "pending" | "running" | "completed" | "failed"; error?: string }
  | { status: "cancelled"; retirementReason: ChatRetirementReason; unconfirmed: boolean }
);

export type TriggerDeliveryStatus = TriggerDeliveryView["status"];
