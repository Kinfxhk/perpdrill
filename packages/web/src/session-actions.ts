import type { SessionAction } from "@perpdrill/core";

/**
 * Append an action at `cursor`, dropping prior actions beyond `cursor` and
 * applying same-bar deduplication:
 * - `close`, `limit`, `stop`: append without dropping siblings.
 * - `bracket`: keep only the latest on that bar.
 * - `open`: drop an earlier same-bar open only when no `close` on that bar sits strictly after it.
 */
export function commitBarAction(
  actions: readonly SessionAction[],
  action: SessionAction,
  cursor: number,
): SessionAction[] {
  const prior = actions.filter((item) => item.barIndex <= cursor);
  let kept: SessionAction[];
  switch (action.kind) {
    case "close":
    case "limit":
    case "stop":
      kept = prior;
      break;
    case "bracket":
      kept = prior.filter(
        (item) => !(item.barIndex === action.barIndex && item.kind === "bracket"),
      );
      break;
    case "open":
      kept = prior.filter((item, index) => {
        if (item.barIndex !== action.barIndex || item.kind !== "open") {
          return true;
        }
        return prior
          .slice(index + 1)
          .some((later) => later.barIndex === action.barIndex && later.kind === "close");
      });
      break;
    default: {
      const unexpected: never = action;
      throw new Error(`unexpected action ${String(unexpected)}`);
    }
  }
  return [...kept, action].filter((item) => item.barIndex <= cursor);
}
