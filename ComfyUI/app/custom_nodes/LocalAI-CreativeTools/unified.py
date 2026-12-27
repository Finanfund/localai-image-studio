"""Shared image boundaries that expand into the installed native model nodes."""
import math
import re

from inspect import signature
import json

from comfy.utils import common_upscale
from comfy_api.latest import io
from comfy_execution.graph_utils import GraphBuilder
from comfy_extras.nodes_qwen import TextEncodeQwenImage21

PNG_MAX_AXIS = 2**31 - 1
Profile = io.Custom("LOCALAI_IMAGE_PROFILE")
MIN_TURBO_SIGMA = 0.0001


def encode_qwen(clip, prompt, negative_prompt, vae=None, resolution=1024, images=None,
                reference_sizes="{}", skip_negative=False):
    """Adapt optional per-reference sizing to the public Qwen node."""
    encode = TextEncodeQwenImage21.execute
    parameters = signature(encode).parameters
    options = {"skip_negative": skip_negative} if "skip_negative" in parameters else {}
    if "reference_sizes" in parameters:
        options["reference_sizes"] = reference_sizes
    elif images:
        # The public encoder accepts a single area for all references. Give
        # each input its own requested area, then disable the second resize.
        limits = json.loads(reference_sizes)
        prepared = {}
        for name, image in images.items():
            edge = limits.get(name, resolution)
            if type(edge) is not int or not 0 <= edge <= PNG_MAX_AXIS:
                raise ValueError("参考图尺寸无效。")
            height, width = image.shape[1:3]
            ratio = edge / math.sqrt(height * width) if edge else 1
            w, h = (max(32, round(axis * ratio / 32) * 32) for axis in (width, height))
            if (w, h) != (width, height):
                image = common_upscale(image[:1].movedim(-1, 1), w, h, "lanczos", "disabled").movedim(1, -1)
            prepared[name] = image
        images, resolution = prepared, 0
    return encode(clip, prompt, negative_prompt, vae, resolution, images, **options)


def image_conditioning(profile):
    return profile.get("image_conditioning", profile.get("mode") != "底图重绘")


def starting_noise(profile, denoise=0.65):
    return profile.get("noise_level", denoise * 100 if profile.get("mode") == "底图重绘" else 100) / 100


def sampling_schedule(graph, model, profile, steps=0, denoise=1, has_base=True,
                      source_family="", original_sigmas="", original_steps=0, original_scheduler="simple",
                      fixed_turbo_steps=False):
    if fixed_turbo_steps:
        sigmas = profile["sigmas"]
        if has_base and denoise < 1:
            # Euler needs a positive sigma on each model evaluation, even at 0% random noise.
            strength = max(denoise, MIN_TURBO_SIGMA)
            sigmas = ", ".join(str(float(value) * strength) for value in sigmas.split(","))
        return graph.node("ManualSigmas", "schedule", sigmas=sigmas).out(0)
    original = source_family == profile["family"]
    requested_steps = steps
    steps = steps or (original_steps if original and original_steps else profile["steps"])
    sigmas = original_sigmas if original else profile["sigmas"]
    if profile["family"] == "h3-image":
        original, requested_steps, steps, sigmas = False, 0, 6, ""
    if sigmas and requested_steps and len(re.findall(r"[+-]?\d*\.?\d+(?:[eE][+-]?\d+)?", sigmas)) - 1 != steps:
        sigmas = ""
    repaint = has_base and (profile.get("mode") == "底图重绘" or denoise < 1)
    if sigmas:
        output = graph.node("ManualSigmas", "schedule", sigmas=sigmas).out(0)
        if repaint and denoise < 1:
            output = graph.node("SplitSigmasDenoise", "repaint_schedule", sigmas=output, denoise=denoise).out(1)
    else:
        output = graph.node("BasicScheduler", "schedule", model=model,
                            scheduler=original_scheduler if original else profile["scheduler"], steps=steps,
                            denoise=denoise if repaint else 1.0).out(0)
    return output


def source_latent(graph, source, images, vae, resolution, width=0, height=0, multiple=32):
    if not (width and height):
        height, width = images[0].shape[1:3]
        scale = resolution / math.sqrt(width * height) if resolution else 1
        width, height = (max(multiple, round(x * scale / multiple) * multiple) for x in (width, height))
    image = graph.node("ImageScale", "source_resize", image=source, upscale_method="lanczos",
                       width=width, height=height, crop="center")
    return graph.node("VAEEncode", "source_latent", pixels=image.out(0), vae=vae).out(0)


class LocalAIImageEncode(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="LocalAIImageEncode", display_name="图片指令与参考图", category="LocalAI/图片", enable_expand=True,
            inputs=[Profile.Input("profile"), io.Clip.Input("clip"), io.Vae.Input("vae"),
                    io.String.Input("prompt", multiline=True, dynamic_prompts=True),
                    io.String.Input("negative_prompt", multiline=True, default=""),
                    io.Int.Input("resolution", default=768, min=0, max=PNG_MAX_AXIS, step=32, display_name="处理分辨率"),
                    io.Autogrow.Input("images", template=io.Autogrow.TemplateNames(
                        io.Image.Input("image"), names=[f"image_{i}" for i in range(1, 17)], min=0)),
                    io.String.Input("reference_sizes", default="{}", optional=True, advanced=True),
                    io.Boolean.Input("skip_negative", default=False, optional=True, advanced=True),
                    io.Int.Input("width", default=0, min=0, max=PNG_MAX_AXIS, optional=True, advanced=True),
                    io.Int.Input("height", default=0, min=0, max=PNG_MAX_AXIS, optional=True, advanced=True),
                    io.Image.Input("source_image", optional=True, advanced=True),
                    io.Boolean.Input("force_source_latent", default=False, optional=True, advanced=True)],
            outputs=[io.Conditioning.Output(display_name="positive"), io.Conditioning.Output(display_name="negative"),
                     io.Latent.Output(display_name="latent"), io.Boolean.Output(display_name="已有底图")],
            hidden=[io.Hidden.dynprompt, io.Hidden.unique_id],
        )

    @classmethod
    def execute(cls, profile, clip, vae, prompt, negative_prompt="", resolution=768, images=None,
                width=0, height=0, reference_sizes="{}", skip_negative=False, source_image=None,
                force_source_latent=False):
        images = {key: value for key, value in sorted((images or {}).items(),
                  key=lambda item: int(item[0].rsplit("_", 1)[-1])) if value is not None}
        repaint = profile.get("mode") == "底图重绘"
        conditioned = image_conditioning(profile)
        base_images = [source_image] if source_image is not None else list(images.values())[:1]
        if force_source_latent and not base_images:
            raise ValueError("区域起始噪声需要主图。")
        initialize = bool(base_images) and (starting_noise(profile) < 1 or repaint or force_source_latent)
        if profile.get("mode") == "图生图" and starting_noise(profile) < 1 and not base_images:
            raise ValueError("起始噪声低于100%需要图1，请先添加起始图片。")
        if profile["family"].startswith("qwen") and images and conditioned:
            result = encode_qwen(clip, prompt, negative_prompt, vae, resolution, images,
                                                   reference_sizes=reference_sizes, skip_negative=skip_negative)
            positive, negative, latent = result.result
            if width and height:
                samples = latent["samples"]
                latent = {**latent, "samples": samples.new_zeros((*samples.shape[:-2],
                    max(1, round(height / 32)) * 2, max(1, round(width / 32)) * 2))}
            if initialize:
                graph = GraphBuilder()
                source = cls.hidden.dynprompt.get_node(cls.hidden.unique_id)["inputs"]
                latent = source_latent(graph, source.get("source_image") or source["images." + next(iter(images))], base_images,
                                       source["vae"], resolution, width, height)
                return io.NodeOutput(positive, negative, latent, True, expand=graph.finalize())
            return io.NodeOutput(positive, negative, latent, True)
        graph = GraphBuilder()
        values, text = (base_images if initialize or not conditioned else list(images.values()) or base_images), prompt
        source = cls.hidden.dynprompt.get_node(cls.hidden.unique_id)["inputs"]
        clip_link, vae_link = source["clip"], source["vae"]
        image_links = [source["images." + key] for key in images]
        condition_links = image_links if conditioned else []
        base_link = source.get("source_image") or (image_links[0] if image_links else None)
        if values and profile.get("mode") == "图生图" and not conditioned and not (width and height):
            h, w = values[0].shape[1:3]
            scale = resolution / math.sqrt(w * h) if resolution else 1
            width, height = (max(32, round(x * scale / 32) * 32) for x in (w, h))
        if profile["family"] == "h3-image":
            text = re.sub(r"<image_?(\d+)>", r"<Picture \1>", prompt, flags=re.IGNORECASE)
            if values and not (width and height):
                h, w = values[0].shape[1:3]
                scale = resolution / math.sqrt(w * h) if resolution else 1
                width, height = (max(32, round(x * scale / 32) * 32) for x in (w, h))
            elif not values:
                width, height = width or resolution or 1024, height or resolution or 1024
            width, height = max(32, round(width / 32) * 32), max(32, round(height / 32) * 32)
            from comfy_extras.nodes_minimax_h3 import MiniMaxH3ImageConditioning
            h3_options = {}
            if "reference_sizes" in signature(MiniMaxH3ImageConditioning.execute).parameters:
                h3_options["reference_sizes"] = reference_sizes
            elif condition_links and any(json.loads(reference_sizes).get(key, resolution) != resolution for key in images):
                raise ValueError("此版本的 H3 节点不支持为每张参考图独立设置分辨率。")
            encoded = graph.node("MiniMaxH3ImageConditioning", "h3_encode", clip=clip_link, vae=vae_link,
                                 prompt=text, width=width, height=height, **h3_options,
                                 **{"images." + key: link for key, link in zip(images, condition_links)})
            negative = graph.node("ConditioningZeroOut", "h3_negative", conditioning=encoded.out(0))
            target = source_latent(graph, base_link, base_images, vae_link, resolution, width, height) if initialize else encoded.out(1)
            return io.NodeOutput(encoded.out(0), negative.out(0), target, bool(base_images),
                                 expand=graph.finalize())
        if profile["family"].startswith("qwen"):
            text_only = encode_qwen(clip, prompt, negative_prompt, resolution=resolution,
                                                      skip_negative=skip_negative)
            positive, negative = text_only.result[:2]
        else:
            positive = graph.node("CLIPTextEncode", "positive", clip=clip_link, text=text).out(0)
            negative = graph.node("CLIPTextEncode", "negative", clip=clip_link, text=negative_prompt).out(0) if negative_prompt else graph.node(
                "ConditioningZeroOut", "negative", conditioning=positive).out(0)
        if values and (initialize or profile.get("mode") != "图生图"):
            image = base_link
            if width and height:
                image = graph.node("ImageScale", "resize", image=image, upscale_method="lanczos",
                                   width=max(32, round(width / 32) * 32), height=max(32, round(height / 32) * 32),
                                   crop="center").out(0)
            elif resolution:
                h, w = values[0].shape[1:3]
                ratio = w / h
                w = max(32, round(resolution * math.sqrt(ratio) / 32) * 32)
                h = max(32, round(resolution / math.sqrt(ratio) / 32) * 32)
                image = graph.node("ImageScale", "resize", image=image, upscale_method="lanczos",
                                   width=w, height=h, crop="disabled").out(0)
            latent = graph.node("VAEEncode", "base_latent", pixels=image, vae=vae_link)
        else:
            latent = graph.node("EmptySD3LatentImage",
                                "canvas", width=width or resolution or 1024, height=height or resolution or 1024, batch_size=1)
        return io.NodeOutput(positive, negative, latent.out(0), bool(values), expand=graph.finalize())


class LocalAIImageSample(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="LocalAIImageSample", display_name="按模型配方采样", category="LocalAI/图片", enable_expand=True,
            inputs=[io.Model.Input("model"), Profile.Input("profile"), io.Noise.Input("noise"),
                    io.Conditioning.Input("positive"), io.Conditioning.Input("negative"), io.Latent.Input("latent_image"),
                    io.Float.Input("denoise", default=0.65, min=0, max=1, step=0.01, display_name="底图重绘幅度"),
                    io.Int.Input("steps", default=0, min=0, max=10000, display_name="步数（0随模型）",
                                 tooltip="0采用推荐值。Turbo建议保留8步；自定义更多步数不保证画质更好。"),
                    io.Boolean.Input("has_base", default=True, optional=True),
                    io.Boolean.Input("fixed_turbo_steps", default=False, optional=True, advanced=True),
                    io.Boolean.Input("use_profile_noise", default=True, optional=True, advanced=True),
                    io.Float.Input("cfg", default=1.0, min=0, max=100, advanced=True),
                    io.String.Input("source_family", default="", optional=True, advanced=True),
                    io.String.Input("original_sigmas", default="", optional=True, advanced=True),
                    io.Int.Input("original_steps", default=0, min=0, optional=True, advanced=True),
                    io.String.Input("original_sampler", default="euler", optional=True, advanced=True),
                    io.String.Input("original_scheduler", default="simple", optional=True, advanced=True),
                    io.Vae.Input("vae", optional=True),
                    io.Autogrow.Input("references", template=io.Autogrow.TemplateNames(
                        io.Image.Input("image"), names=["image_1", "image_2"], min=0))],
            outputs=[io.Latent.Output(), io.Latent.Output(display_name="denoised")], hidden=[io.Hidden.unique_id, io.Hidden.dynprompt],
        )

    @classmethod
    def execute(cls, model, profile, noise, positive, negative, latent_image, denoise=0.65, cfg=1.0, steps=0, has_base=True,
                source_family="", original_sigmas="", original_steps=0,
                original_sampler="euler", original_scheduler="simple", vae=None, references=None, fixed_turbo_steps=False,
                use_profile_noise=True):
        if use_profile_noise:
            denoise = starting_noise(profile, denoise)
        fixed_turbo_steps = fixed_turbo_steps and profile["family"] == "qwen-turbo"
        if denoise <= 0 and has_base and not fixed_turbo_steps:
            return io.NodeOutput(latent_image, latent_image)
        graph = GraphBuilder()
        source = cls.hidden.dynprompt.get_node(cls.hidden.unique_id)["inputs"]
        model_link = source["model"]
        original = source_family == profile["family"]
        if profile["family"] == "h3-image":
            original, cfg = False, 1.0
        guider = graph.node("CFGGuider", "guider", model=model_link, positive=source["positive"], negative=source["negative"], cfg=cfg)
        sampler = graph.node("KSamplerSelect", "sampler", sampler_name=original_sampler if original else "euler")
        schedule_output = sampling_schedule(graph, model_link, profile, steps, denoise, has_base,
                                            source_family, original_sigmas, original_steps, original_scheduler,
                                            fixed_turbo_steps=fixed_turbo_steps)
        noise_link = source["noise"]
        if fixed_turbo_steps and has_base and denoise == 0:
            noise_link = graph.node("DisableNoise", "zero_noise").out(0)
        sampled = graph.node("SamplerCustomAdvanced", "sample", noise=noise_link, guider=guider.out(0),
                             sampler=sampler.out(0), sigmas=schedule_output, latent_image=source["latent_image"])
        sampled.set_override_display_id(cls.hidden.unique_id)
        return io.NodeOutput(sampled.out(0), sampled.out(1), expand=graph.finalize())
