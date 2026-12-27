import {wantsMotion} from "./branchMotion.js";

// Home stays mounted underneath the dialog. Fade the whole map in place.
const entering = new WeakMap();

export async function handoff(modal, opening, enabled) {
  if (!modal?.open) return;
  const frame = modal.querySelector(".branch-frame");
  if (!frame) return;
  const sheet = !opening && modal.querySelector(".branch-choice[open]");
  // cancel() removes fill:both immediately. React may unmount a frame later,
  // so persist the destination before the animation can finish or be cancelled.
  frame.style.opacity = opening ? "1" : "0";
  if (sheet) sheet.style.opacity = "0";
  const running = entering.get(frame);
  if (!enabled || !wantsMotion() || !frame.animate) {
    running?.cancel();
    return;
  }
  if (!opening && running) {
    // Back while entering should retrace the visible motion from this frame.
    running.reverse();
    await Promise.allSettled([running.finished]);
    return;
  }
  const options = {duration:180, easing:"cubic-bezier(.2,0,0,1)",fill:"both"};
  const pair = (a,b) => opening ? [a,b] : [b,a];
  const anims = [];
  try {
    anims.push(frame.animate(pair({opacity:0},{opacity:1}),options));
    if (sheet) anims.push(sheet.animate([{opacity:1},{opacity:0}],options));
    if (opening) entering.set(frame,anims[0]);
    await Promise.all(anims.map(a => a.finished));
  } catch {
    // Cancellation must not prevent closing.
  } finally {
    anims.forEach(a => a.cancel());
    entering.delete(frame);
  }
}
