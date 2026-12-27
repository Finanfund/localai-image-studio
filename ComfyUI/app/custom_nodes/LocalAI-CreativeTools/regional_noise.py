"""Spatial starting noise for the Qwen 2.1 Turbo flow sampler."""
import torch

from comfy.utils import common_upscale, repeat_to_batch_size
from comfy_api.latest import io


class _RegionalNoise:
    def __init__(self, model, noise, mask, removed_noise, kept_noise):
        self.noise = noise
        self.seed = noise.seed
        self.mask = mask
        self.removed = removed_noise / 100
        self.kept = kept_noise / 100
        self.normalize_latent = model.get_model_object("process_latent_in")
        sampling = model.get_model_object("model_sampling")
        self.noise_scale = getattr(sampling, "noise_scale", 1.0)
        if self.noise_scale == 0:
            raise ValueError("区域起始噪声需要非零的模型噪声倍数。")

    def generate_noise(self, latent):
        random = self.noise.generate_noise(latent)
        mixed = random
        if self.removed != 1 or self.kept != 1:
            # Match the sampler's float32 latent normalization and starting state.
            random = random.float()
            source = self.normalize_latent(latent["samples"].to(random))
            strength = self.kept
            if self.removed != self.kept:
                height, width = source.shape[-2:]
                mask = self.mask.reshape(-1, 1, *self.mask.shape[-2:]).float()
                mask = common_upscale(mask, width, height, "bilinear", "center")
                mask = repeat_to_batch_size(mask, source.shape[0]).clamp(0, 1)
                strength = (self.kept + mask * (self.removed - self.kept)).to(random)
            mixed = torch.lerp(source, random, strength)
        # At sigma 1, the flow sampler starts from its scaled NOISE input.
        return mixed if self.noise_scale == 1 else mixed.float() / self.noise_scale


class LocalAIRegionalStartNoise(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="LocalAIRegionalStartNoise",
            display_name="区域起始噪声",
            category="LocalAI/内部",
            description="Qwen 2.1 Turbo 使用从 sigma 1 开始的采样表。蒙版越亮，越接近灰色区域的噪声强度。",
            inputs=[
                io.Model.Input("model"),
                io.Noise.Input("noise"),
                io.Mask.Input("mask"),
                io.Int.Input("removed_noise", default=100, min=0, max=100, display_name="灰色区域噪声"),
                io.Int.Input("kept_noise", default=0, min=0, max=100, display_name="保留区域噪声"),
            ],
            outputs=[io.Noise.Output()],
        )

    @classmethod
    def execute(cls, model, noise, mask, removed_noise, kept_noise):
        return io.NodeOutput(_RegionalNoise(model, noise, mask, removed_noise, kept_noise))
