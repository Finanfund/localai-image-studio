export function prepareReferenceEditorDialog(dialog) {
    dialog.classList.add("localai-reference-editor");
    const styles = document.createElement("style");
    styles.textContent = `
        .localai-reference-editor::backdrop { background: #080e16bb; }
        .localai-reference-editor :is(button, select, input[type="number"]) {
            min-height: 30px;
            padding: 4px 9px;
            box-sizing: border-box;
            border: 1px solid #435869;
            border-radius: 6px;
            background: #253543;
            color: #edf5fc;
            font: inherit;
            font-size: 13px;
            line-height: 1.2;
            color-scheme: dark;
        }
        .localai-reference-editor button { cursor: pointer; }
        .localai-reference-editor button:hover:not(:disabled) { background: #344b5d; border-color: #7493aa; }
        .localai-reference-editor button[aria-pressed="true"] {
            background: #244d66;
            border-color: #71c8f2;
        }
        .localai-reference-editor button.localai-reference-save {
            background: #8dd8fa;
            border-color: #8dd8fa;
            color: #102535;
            font-weight: 600;
        }
        .localai-reference-editor button.localai-reference-save:hover:not(:disabled) { background: #b5e8ff; }
        .localai-reference-editor button:disabled { opacity: .42; cursor: default; }
        .localai-reference-editor :is(button, select, input, canvas):focus-visible {
            outline: 2px solid #a8e4ff;
            outline-offset: 2px;
        }
        .localai-reference-editor canvas:focus-visible { outline-offset: -3px; }
    `;
    dialog.append(styles);
    const stop = (event) => event.stopPropagation();
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "mousedown", "mousemove", "mouseup",
        "touchstart", "touchmove", "touchend", "touchcancel", "click", "dblclick", "auxclick", "contextmenu", "wheel"]) {
        dialog.addEventListener(type, stop);
    }
}

export class MaskWorker {
    constructor() {
        this.worker = new Worker(new URL("./mask_worker.js", import.meta.url), {type: "module"});
        this.pending = new Map(); this.next = 0;
        this.worker.onmessage = ({data}) => {
            const pending = this.pending.get(data.id);
            if (!pending) return;
            this.pending.delete(data.id);
            if (data.error) pending.reject(new Error(data.error)); else pending.resolve(data);
        };
        this.worker.onerror = (event) => {
            this.error = new Error(event.message || "遮罩计算线程无法启动。");
            for (const pending of this.pending.values()) pending.reject(this.error);
            this.pending.clear();
        };
    }
    call(data, transfer = []) {
        if (this.error) return Promise.reject(this.error);
        const id = this.next++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, {resolve, reject});
            try { this.worker.postMessage({...data, id}, transfer); }
            catch (error) { this.pending.delete(id); reject(error); }
        });
    }
    close() {
        this.worker.terminate();
        for (const pending of this.pending.values()) pending.reject(new DOMException("遮罩计算已取消。", "AbortError"));
        this.pending.clear();
    }
}

export class MaskViewport {
    constructor(canvas, width, height) {
        this.canvas = canvas; this.imageWidth = width; this.imageHeight = height;
        this.width = 1; this.height = 1; this.zoom = 1; this.x = 0; this.y = 0;
    }
    resize() {
        const bounds = this.canvas.getBoundingClientRect(), ratio = window.devicePixelRatio || 1;
        this.width = bounds.width; this.height = bounds.height; this.ratio = ratio;
        this.canvas.width = Math.max(1, Math.round(this.width * ratio));
        this.canvas.height = Math.max(1, Math.round(this.height * ratio));
    }
    fit(enlarge = false) {
        this.zoom = Math.min((this.width - 24) / this.imageWidth, (this.height - 24) / this.imageHeight, enlarge ? 32 : 1);
        this.x = (this.width - this.imageWidth * this.zoom) / 2;
        this.y = (this.height - this.imageHeight * this.zoom) / 2;
    }
    position(event) {
        const bounds = this.canvas.getBoundingClientRect();
        return {x: (event.clientX - bounds.left - this.x) / this.zoom,
            y: (event.clientY - bounds.top - this.y) / this.zoom};
    }
    setZoom(value, sx = this.width / 2, sy = this.height / 2) {
        const x = (sx - this.x) / this.zoom, y = (sy - this.y) / this.zoom;
        this.zoom = Math.max(0.005, Math.min(32, value));
        this.x = sx - x * this.zoom; this.y = sy - y * this.zoom;
    }
    moveGesture(previous, current) {
        if (previous.distance && current.distance) {
            const bounds = this.canvas.getBoundingClientRect();
            this.setZoom(this.zoom * current.distance / previous.distance, previous.x - bounds.left, previous.y - bounds.top);
        }
        this.x += current.x - previous.x;
        this.y += current.y - previous.y;
    }
    transform(ctx) {
        ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
        ctx.translate(this.x, this.y); ctx.scale(this.zoom, this.zoom);
    }
    visible() {
        return {x: Math.max(0, -this.x / this.zoom), y: Math.max(0, -this.y / this.zoom),
            right: Math.min(this.imageWidth, (this.width - this.x) / this.zoom),
            bottom: Math.min(this.imageHeight, (this.height - this.y) / this.zoom)};
    }
}

export function pointerCenter(points) {
    const [first, second] = points.values();
    if (!second) return {...first, distance: 0};
    return {x:(first.x + second.x) / 2, y:(first.y + second.y) / 2,
        distance:Math.max(1, Math.hypot(second.x - first.x, second.y - first.y))};
}

export function maskLoupeBox(x, y, width, height, fixed, preferred) {
    const gutter = 8, gap = 24;
    const size = Math.floor(Math.min(fixed ? 170 : 116, width / 2 - gutter, height - 2 * gutter));
    if (size < 40) return null;
    if (fixed) {
        const positions = [[gutter,gutter], [width-size-gutter,gutter], [gutter,height-size-gutter], [width-size-gutter,height-size-gutter]];
        const clear = ([left, top]) => x < left-gap || x > left+size+gap || y < top-gap || y > top+size+gap;
        const corner = clear(positions[preferred]) ? preferred : positions.findIndex(clear);
        return corner < 0 ? null : {x:positions[corner][0], y:positions[corner][1], size, corner};
    }
    const clamp = (value, edge) => Math.max(gutter, Math.min(edge - size - gutter, value));
    const centerX = clamp(x - size / 2, width), centerY = clamp(y - size / 2, height);
    if (y >= size + gap + gutter) return {x:centerX, y:y-size-gap, size};
    if (height-y >= size + gap + gutter) return {x:centerX, y:y+gap, size};
    if (x >= size + gap + gutter) return {x:x-size-gap, y:centerY, size};
    if (width-x >= size + gap + gutter) return {x:x+gap, y:centerY, size};
    return null;
}

export function unionBounds(a, b) {
    if (!a) return b; if (!b) return a;
    return {x: Math.min(a.x,b.x), y: Math.min(a.y,b.y), right: Math.max(a.right,b.right), bottom: Math.max(a.bottom,b.bottom)};
}

export function clipBounds(bounds, width, height, padding = 0) {
    if (!bounds) return null;
    const x = Math.max(0, Math.floor(bounds.x - padding)), y = Math.max(0, Math.floor(bounds.y - padding));
    const right = Math.min(width, Math.ceil(bounds.right + padding)), bottom = Math.min(height, Math.ceil(bounds.bottom + padding));
    return right > x && bottom > y ? {x,y,right,bottom,width:right-x,height:bottom-y} : null;
}
