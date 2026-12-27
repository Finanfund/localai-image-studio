"""Image nodes used by the local.AI worker graph."""
from comfy_api.latest import ComfyExtension

from .unified import LocalAIImageEncode, LocalAIImageSample
from .regional_noise import LocalAIRegionalStartNoise


class CreativeTools(ComfyExtension):
    async def get_node_list(self):
        return [LocalAIImageEncode, LocalAIImageSample, LocalAIRegionalStartNoise]


async def comfy_entrypoint():
    return CreativeTools()
