import {fileURLToPath} from "node:url";
import {defineConfig} from "vite";

const nativeMaskSource = process.env.LOCALAI_COMFY_MASK_DIR ||
  fileURLToPath(new URL("../../ComfyUI/app/custom_nodes/LocalAI-CreativeTools/web/", import.meta.url));

export default defineConfig({
  esbuild: {jsx: "automatic"},
  worker: {format: "es"},
  resolve: {alias: {"@localai-mask": nativeMaskSource}}
});
