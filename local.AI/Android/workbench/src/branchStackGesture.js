// Use the camera's accepted clicks for both touch and mouse. A pan, second
// finger or long press consumes pointerdown but never delivers a photo click.
export function stackGesture() {
  let previous = null, candidate = null;
  let timer;
  const delay = 340;
  function reset() {
    clearTimeout(timer);
    previous = candidate = null;
  }
  return {
    begin() {
      // Cancel on contact, before the camera decides if it is a tap, drag
      // or pinch. A second finger must never open a delayed viewer.
      clearTimeout(timer);
      candidate = previous;
      previous = null;
    },
    reset,
    reconcile(node, card) {
      // Progress polling may replace the entire history with equivalent
      // objects. Reset only when the selected slot or its meaning changed.
      if (previous && (previous.group !== node?.id || previous.key !== card?.key ||
          previous.expanded !== node.expanded || previous.pending !== Boolean(card.pending) ||
          previous.url !== card.output?.url)) reset();
    },
    activate(node, card, selected, doubleTap, time, open) {
      const first = candidate;
      reset();
      if (!doubleTap || node.cards.length < 2) {
        if (card.pending) return "snapshot";
        return card === selected ? "preview" : "select";
      }
      if (first && first.group === node.id && first.key === card.key &&
          first.expanded === node.expanded && time >= first.time && time - first.time <= delay)
        return "toggle";
      previous = {group:node.id, key:card.key, expanded:node.expanded, time,
        pending:Boolean(card.pending), url:card.output?.url};
      if (card === selected) {
        timer = setTimeout(() => {
          previous = null;
          open();
        }, delay);
        return "wait";
      }
      return "select";
    },
  };
}
