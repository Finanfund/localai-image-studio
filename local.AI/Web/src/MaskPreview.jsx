import React, {useEffect, useRef, useState} from "react";
import MediaPreview from "./MediaPreview";
import "./mask-preview.css";

const gray = 128;
const previewMaxEdge = 4096;
const previewMaxPixels = 8 * 1024 * 1024;
const ignoreIndex = () => {};

function loadImage(url) {
  const image = new Image();
  image.src = url;
  return image.decode().then(() => image);
}

function paintPreview(canvas, original, mask, mode, scale = 1) {
  canvas.width = Math.max(1, Math.floor(original.naturalWidth * scale));
  canvas.height = Math.max(1, Math.floor(original.naturalHeight * scale));
  const context = canvas.getContext("2d", {willReadFrequently: true});
  const {width, height} = canvas;
  context.drawImage(mask, 0, 0, width, height);
  const overlay = context.getImageData(0, 0, width, height);
  const {data} = overlay;
  for (let pixel = 0; pixel < data.length; pixel += 4) {
    const level = data[pixel];
    data[pixel] = data[pixel + 1] = data[pixel + 2] = gray;
    data[pixel + 3] = mode === "keep" ? 255 - level : level;
  }
  context.putImageData(overlay, 0, 0);
  context.globalCompositeOperation = "destination-over";
  context.drawImage(original, 0, 0, width, height);
  context.fillStyle = "rgb(128 128 128)";
  context.fillRect(0, 0, width, height);
  context.globalCompositeOperation = "source-over";
}

async function encodeCanvas(canvas) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("Mask preview could not be encoded");
  return blob;
}

async function encodePreview(original, stencil, mode) {
  const {naturalWidth: width, naturalHeight: height} = original;
  const scale = Math.min(1, previewMaxEdge / Math.max(width, height), Math.sqrt(previewMaxPixels / (width * height)));
  const canvas = document.createElement("canvas");
  try {
    paintPreview(canvas, original, stencil, mode, scale);
    return await encodeCanvas(canvas);
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function Comparison({asset, mask, mode, onPreview}) {
  const canvas = useRef(null);
  const [status, setStatus] = useState("loading");
  const [preview, setPreview] = useState(null);
  const previewRequested = preview?.status === "loading" || preview?.status === "ready";
  useEffect(() => {
    let active = true;
    Promise.all([loadImage(asset.thumb), loadImage(mask.thumb)]).then(([original, stencil]) => {
      if (!active) return;
      paintPreview(canvas.current, original, stencil, mode);
      setStatus("ready");
    }).catch(() => {if (active) setStatus("failed");});
    return () => {active = false;};
  }, [asset.thumb, mask.thumb, mode]);

  useEffect(() => {
    if (!previewRequested) return;
    let active = true;
    let url;
    async function open() {
      try {
        let blob;
        try {
          const [original, stencil] = await Promise.all([loadImage(asset.url), loadImage(mask.url)]);
          if (!active) return;
          blob = await encodePreview(original, stencil, mode);
        } catch {
          if (!active) return;
          blob = await encodeCanvas(canvas.current);
        }
        if (!active) return;
        url = URL.createObjectURL(blob);
        setPreview({status: "ready", url});
      } catch {
        if (!active) return;
        setPreview({status: "failed"});
      }
    }
    void open();
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [previewRequested, asset.url, mask.url, mode]);

  const loadingPreview = preview?.status === "loading";
  return <div className="reference-comparison">
    <figure>
      <figcaption>原图</figcaption>
      <button type="button" className="reference-image" onClick={onPreview} aria-label={`预览 ${asset.name}`}>
        <img src={asset.thumb} alt={asset.name} loading="lazy"/>
      </button>
    </figure>
    <figure>
      <figcaption>蒙版预览</figcaption>
      <div className="mask-preview-slot">
        <button type="button" className="mask-preview-image" disabled={status !== "ready"}
          aria-label="放大蒙版预览" title="放大蒙版预览" aria-haspopup="dialog" aria-disabled={loadingPreview}
          onClick={() => {
            if (!previewRequested) setPreview({status: "loading"});
          }}>
          <canvas ref={canvas} aria-hidden="true"/>
        </button>
        {status !== "ready" && <span className="mask-preview-status" role="status">
          {status === "loading" ? "正在加载…" : "蒙版预览加载失败"}
        </span>}
        {loadingPreview && <span className="mask-preview-status" role="status">正在生成大图…</span>}
      </div>
      {preview?.status === "failed" && <span className="mask-preview-error" role="status">大图加载失败，请重试</span>}
    </figure>
    {preview?.status === "ready" && <MediaPreview
      items={[{url: preview.url, name: `蒙版预览 · ${asset.name}`, kind: "image"}]}
      index={0} onIndex={ignoreIndex} onClose={() => setPreview(null)}/>}
  </div>;
}

export default function ReferenceImages({asset, mask, mode, onPreview}) {
  if (mask) return <Comparison key={`${asset.id}:${mask.id}:${mode}`} {...{asset, mask, mode, onPreview}}/>;
  return <button type="button" className="reference-image" onClick={onPreview} aria-label={`预览 ${asset.name}`}>
    <img src={asset.thumb} alt={asset.name} loading="lazy"/>
  </button>;
}
