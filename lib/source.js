/**
 * Producer identity of the turns this plugin queues; the harness has no shared
 * catch-all `plugin` source kind.
 *
 * The `form` distinguishes the review start from the `/end-review` wrap-up and
 * from the gate's in-turn steering; all three share the producer kind so the
 * session log and the gate's source checks stay uniform, while the client's
 * review-progress Definition only claims the two that replace a turn trigger.
 *
 * @module @apcamargo/dsh-review/source
 */

/** The review-start follow-up; the one that becomes the review progress card. */
export const REVIEW_MESSAGE_SOURCE = Object.freeze({ kind: "apcamargo-dsh-review", form: "review" });

/** The `/end-review` summary/fix follow-ups; their own trigger card, no live log. */
export const END_REVIEW_MESSAGE_SOURCE = Object.freeze({ kind: "apcamargo-dsh-review", form: "end-review" });

/** In-turn gate steering; a steering node, never a turn trigger. */
export const GATE_MESSAGE_SOURCE = Object.freeze({ kind: "apcamargo-dsh-review", form: "gate" });
