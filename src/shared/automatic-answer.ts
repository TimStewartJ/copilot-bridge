/** Why Bridge answered: Autopilot, no answer in time, the user sent a message, or unshowable. */
export type AutomaticAnswerReason = "autopilot" | "unanswered" | "skipped" | "unshowable";

const OPENINGS: Readonly<Record<AutomaticAnswerReason, string>> = {
  autopilot: "Autopilot is on, so this question was not shown to the user, who will review your work later.",
  unanswered: "The user is not available to respond and will review your work later.",
  skipped: "The user skipped this question and sent a new message instead.",
  unshowable: "Bridge could not show this question to the user, so nobody has seen or answered it.",
};

// The CLI's autopilot `ask_user` reply, minus task_complete, plus a refusal to act as approval.
const GUIDANCE =
  "Work autonomously and make good decisions. "
  + "This automatic reply is not an approval: do not perform anything that needs the user's explicit confirmation. "
  + "If the request is genuinely ambiguous or unresolvable, stop and summarize the ambiguity rather than proceeding "
  + "on an unfounded assumption.";

const SKIPPED_GUIDANCE =
  "Their message follows this result: act on it. This reply is neither an answer to the question nor an approval.";

const UNSHOWABLE_GUIDANCE =
  "Fix that and ask again. This reply is neither an answer to the question nor an approval.";

export const AUTOMATIC_ANSWERS: Readonly<Record<AutomaticAnswerReason, string>> = {
  autopilot: `${OPENINGS.autopilot} ${GUIDANCE}`,
  unanswered: `${OPENINGS.unanswered} ${GUIDANCE}`,
  skipped: `${OPENINGS.skipped} ${SKIPPED_GUIDANCE}`,
  unshowable: `${OPENINGS.unshowable} ${UNSHOWABLE_GUIDANCE}`,
};

/** Who sent a message that arrived while the agent waited on a question. */
export type MessageSender =
  | { kind: "user" }
  | { kind: "helm" }
  | { kind: "agent"; name?: string }
  | { kind: "trigger"; name?: string };

const SET_ASIDE = "so this question was set aside unanswered.";

const SET_ASIDE_GUIDANCE =
  "Nobody has answered it, and that message is neither the user's answer nor an approval. "
  + "Act on the message, which follows this result, then ask this question again "
  + "unless the message makes it moot.";

function quoted(name: string | undefined): string {
  const trimmed = name?.replace(/\s+/g, " ").trim().replace(/"/g, "'");
  return trimmed ? ` "${trimmed.slice(0, 80)}"` : "";
}

function senderPhrase(sender: Exclude<MessageSender, { kind: "user" }>): string {
  switch (sender.kind) {
    case "helm":
      return "Helm, the user's assistant, sent a message on the user's behalf";
    case "trigger":
      return `The trigger${quoted(sender.name)} sent a message`;
    case "agent":
      return sender.name ? `Another agent, from the chat${quoted(sender.name)}, sent a message` : "Another agent sent a message";
  }
}

/** The reply to a question set aside by a message; only the user's own skips it. */
export function setAsideQuestionAnswer(sender: MessageSender): string {
  if (sender.kind === "user") return AUTOMATIC_ANSWERS.skipped;
  return `${senderPhrase(sender)}, ${SET_ASIDE} ${SET_ASIDE_GUIDANCE}`;
}

/** The reply to a question Bridge could not show, naming what was wrong with it. */
export function unshowableQuestionAnswer(problem: string): string {
  const detail = problem.trim().replace(/\.+$/, "");
  return detail
    ? `${OPENINGS.unshowable} The problem: ${detail}. ${UNSHOWABLE_GUIDANCE}`
    : AUTOMATIC_ANSWERS.unshowable;
}

/** Why an `ask_user` result was answered without the user, from Bridge's own opening sentence. */
export function readAutomaticAnswerReason(result: string): AutomaticAnswerReason | "set_aside" | undefined {
  if (result.includes(OPENINGS.autopilot)) return "autopilot";
  if (result.includes(OPENINGS.unanswered)) return "unanswered";
  if (result.includes(OPENINGS.skipped)) return "skipped";
  if (result.includes(OPENINGS.unshowable)) return "unshowable";
  if (result.includes(SET_ASIDE)) return "set_aside";
  return undefined;
}