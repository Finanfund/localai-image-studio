// Fade inside the painted boundary, leaving every unpainted pixel at zero.
export function featherAlpha(rgba, width, height, radius) {
    const alpha = new Uint8ClampedArray(width * height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[4 * i + 3];
    return featherSelection(alpha, width, height, radius);
}

export function featherSelection(selection, width, height, radius) {
    const count = width * height, alpha = selection.slice();
    if (radius <= 0) return alpha;
    const distance = new Float32Array(count), diagonal = Math.SQRT2;
    for (let i = 0; i < count; i++) distance[i] = selection[i] ? radius + 1 : 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = y * width + x;
        let d = distance[i];
        if (x) d = Math.min(d, distance[i - 1] + 1);
        if (y) {
            d = Math.min(d, distance[i - width] + 1);
            if (x) d = Math.min(d, distance[i - width - 1] + diagonal);
            if (x + 1 < width) d = Math.min(d, distance[i - width + 1] + diagonal);
        }
        distance[i] = d;
    }
    for (let y = height - 1; y >= 0; y--) for (let x = width - 1; x >= 0; x--) {
        const i = y * width + x;
        let d = distance[i];
        if (x + 1 < width) d = Math.min(d, distance[i + 1] + 1);
        if (y + 1 < height) {
            d = Math.min(d, distance[i + width] + 1);
            if (x) d = Math.min(d, distance[i + width - 1] + diagonal);
            if (x + 1 < width) d = Math.min(d, distance[i + width + 1] + diagonal);
        }
        distance[i] = d;
        const t = Math.max(0, Math.min(1, (d - 0.5) / radius));
        alpha[i] = Math.round(selection[i] * t * t * (3 - 2 * t));
    }
    return alpha;
}

function boxMean(source, width, height, radius) {
    const horizontal = new Float32Array(source.length), result = new Float32Array(source.length);
    for (let y = 0; y < height; y++) {
        const row = y * width;
        let sum = 0;
        for (let x = 0; x < Math.min(width, radius + 1); x++) sum += source[row + x];
        for (let x = 0; x < width; x++) {
            horizontal[row + x] = sum / (Math.min(width - 1, x + radius) - Math.max(0, x - radius) + 1);
            if (x - radius >= 0) sum -= source[row + x - radius];
            if (x + radius + 1 < width) sum += source[row + x + radius + 1];
        }
    }
    for (let x = 0; x < width; x++) {
        let sum = 0;
        for (let y = 0; y < Math.min(height, radius + 1); y++) sum += horizontal[y * width + x];
        for (let y = 0; y < height; y++) {
            result[y * width + x] = sum / (Math.min(height - 1, y + radius) - Math.max(0, y - radius) + 1);
            if (y - radius >= 0) sum -= horizontal[(y - radius) * width + x];
            if (y + radius + 1 < height) sum += horizontal[(y + radius + 1) * width + x];
        }
    }
    return result;
}

function sample(field, width, height, x, y) {
    x = Math.max(0, Math.min(width - 1, x)); y = Math.max(0, Math.min(height - 1, y));
    const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(width - 1, x0 + 1), y1 = Math.min(height - 1, y0 + 1);
    const fx = x - x0, fy = y - y0;
    return (field[y0 * width + x0] * (1 - fx) + field[y0 * width + x1] * fx) * (1 - fy) +
        (field[y1 * width + x0] * (1 - fx) + field[y1 * width + x1] * fx) * fy;
}

// Color guided filtering (He et al.): fit coefficients at reduced resolution,
// then evaluate them against the full-resolution original RGB, not a resized output.
export function guidedFeather(selection, base, rgb, width, height, radius, strength = 0.6) {
    if (!strength || radius <= 0) return base;
    const scale = Math.min(1, 768 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale)), n = w * h;
    const channels = Array.from({length: 3}, () => new Float32Array(n)), p = new Float32Array(n);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const sx = Math.min(width - 1, Math.floor((x + 0.5) * width / w));
        const sy = Math.min(height - 1, Math.floor((y + 0.5) * height / h)), i = y * w + x, j = sy * width + sx;
        for (let c = 0; c < 3; c++) channels[c][i] = rgb[j * 3 + c] / 255;
        p[i] = base[j] / 255;
    }
    const r = Math.max(1, Math.round(radius * scale)), mean = (values) => boxMean(values, w, h, r);
    const mu = channels.map(mean), mp = mean(p), product = new Float32Array(n);
    const correlation = (a, b) => {
        for (let i = 0; i < n; i++) product[i] = a[i] * b[i];
        return mean(product);
    };
    const covariance = [[0,0],[0,1],[0,2],[1,1],[1,2],[2,2]].map(([a,b]) => {
        const value = correlation(channels[a], channels[b]);
        for (let i = 0; i < n; i++) value[i] -= mu[a][i] * mu[b][i];
        return value;
    });
    const ip = channels.map((channel, c) => {
        const value = correlation(channel, p);
        for (let i = 0; i < n; i++) value[i] -= mu[c][i] * mp[i];
        return value;
    });
    const coefficients = Array.from({length: 4}, () => new Float32Array(n)), epsilon = 0.001;
    for (let i = 0; i < n; i++) {
        const rr = covariance[0][i] + epsilon, rg = covariance[1][i], rb = covariance[2][i];
        const gg = covariance[3][i] + epsilon, gb = covariance[4][i], bb = covariance[5][i] + epsilon;
        const crr = gg * bb - gb * gb, crg = rb * gb - rg * bb, crb = rg * gb - rb * gg;
        const cgg = rr * bb - rb * rb, cgb = rb * rg - rr * gb, cbb = rr * gg - rg * rg;
        const determinant = rr * crr + rg * crg + rb * crb;
        const a = (crr * ip[0][i] + crg * ip[1][i] + crb * ip[2][i]) / determinant;
        const b = (crg * ip[0][i] + cgg * ip[1][i] + cgb * ip[2][i]) / determinant;
        const c = (crb * ip[0][i] + cgb * ip[1][i] + cbb * ip[2][i]) / determinant;
        coefficients[0][i] = a; coefficients[1][i] = b; coefficients[2][i] = c;
        coefficients[3][i] = mp[i] - a * mu[0][i] - b * mu[1][i] - c * mu[2][i];
    }
    const averaged = coefficients.map(mean), result = new Uint8ClampedArray(base.length);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (!selection[i]) continue;
        const sx = (x + 0.5) * w / width - 0.5, sy = (y + 0.5) * h / height - 0.5;
        let q = sample(averaged[3], w, h, sx, sy);
        for (let c = 0; c < 3; c++) q += sample(averaged[c], w, h, sx, sy) * rgb[i * 3 + c] / 255;
        const mixed = base[i] * (1 - strength) + Math.max(0, Math.min(1, q)) * 255 * strength;
        result[i] = Math.min(selection[i], Math.round(mixed));
    }
    return result;
}
