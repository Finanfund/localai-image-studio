import { featherSelection, guidedFeather } from "./mask_pixels.js";

let scissors;
// ComfyUI also imports extension JS files on the page; install handlers only in a worker.
if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) self.onmessage = async ({data}) => {
    const {id, operation} = data;
    try {
        if (operation === "refine") {
            let alpha = featherSelection(data.alpha, data.width, data.height, data.radius);
            if (data.rgb) alpha = guidedFeather(data.alpha, alpha, data.rgb, data.width, data.height,
                data.radius, data.strength);
            self.postMessage({id, alpha}, [alpha.buffer]);
        } else if (operation === "magnetic-init") {
            const {LivewireScissors} = await import("./vendor/livewire-scissors.js");
            scissors = new LivewireScissors(data.gray, data.width, data.height);
            scissors.startSearch(data.anchor);
            self.postMessage({id, ready: true});
        } else if (operation === "magnetic-start") {
            scissors.startSearch(data.anchor);
            self.postMessage({id, ready: true});
        } else if (operation === "magnetic-trace") {
            const points = scissors.findPathToPoint(data.point);
            self.postMessage({id, points});
        }
    } catch (error) { self.postMessage({id, error: error.message}); }
};
