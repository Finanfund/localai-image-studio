"""No GPU, network, model data or live workers."""
import asyncio
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, Mock

from PIL import Image

from inference import (Inference, ImageHeadroomError, ImageProgress, RAM_WEIGHTS, SSD_WEIGHTS,
                       WEIGHT_FILES, _saved_attempt)


class ImageHeadroomTest(IsolatedAsyncioTestCase):
    async def test_worker_repromotion_clears_sticky_warning_between_variants(self):
        from server import Studio
        studio = Studio.__new__(Studio)
        studio.store = Mock()
        studio.transition_job = Mock()

        async def run(job, report):
            progress = ImageProgress(report,0,2,{})
            progress.record_weights(dict(weight_source=[RAM_WEIGHTS],weight_fallback=["VAE 0.3 GiB"]))
            report({"message":"sampling"})
            progress.record_weights(dict(weight_source=[RAM_WEIGHTS]))
            report({"message":"saving"})
            return []

        studio.engine = Mock(run=run)
        await studio.generate_job(self.job,0,{})
        snapshots = [call.args[2] for call in studio.store.update_job.call_args_list]
        self.assertEqual(snapshots[1]["weightFallback"],"VAE 0.3 GiB")
        self.assertFalse(snapshots[-1].get("weightFallback"))
        self.assertFalse(studio.transition_job.call_args.args[2].get("weightFallback"))

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.engine = engine = Inference(root / "studio", install_root=root)
        self.addAsyncCleanup(engine._cancel_idle)
        self.job = dict(id="a" * 32, project_id="b" * 32, prompt="fixture", refs=[],
                        settings=dict(ram=True, model="qwen-turbo", precision="int8", count=1, condition=False,
                                      noise=100, ratio="1:1", seed=82, resolution=512))
        recipe = dict(model="example", variant="small", mode="edit", family="qwen-turbo")
        for (folder, key), size in zip(WEIGHT_FILES.values(), (32, 11, 2)):
            recipe[key] = key + ".bin"
            path = root / "models" / "image" / folder / recipe[key]
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(bytes(size))
        engine._recipe = lambda settings: recipe
        engine._memory_policy = {"image_buffer_bytes": lambda src, refs, target: sum(src) + refs + target,
                                 "pressure_reason": lambda budget, ram_weights: ram_weights and "trim"}
        engine._memory_snapshot = lambda: {}
        engine._require_idle_production = AsyncMock()
        engine._check_memory = Mock(return_value={})

        async def start():
            engine._process = Mock()
            engine._process.poll.return_value = None

        async def stop():
            engine._process = engine._loaded = None
            engine._ram_components = ()

        engine._ensure_worker = AsyncMock(side_effect=start)
        engine._stop_worker = AsyncMock(side_effect=stop)
        engine._finalize_output = lambda image, seed, *args: {"seed":seed}
        self.events = []

    def test_partial_explicit_ssd_and_workspace(self):
        settings = self.job["settings"]
        for enabled, parts, source, forced in [(True, ["main","vae"], RAM_WEIGHTS,"encoder"),
                                               (False, ["main"], SSD_WEIGHTS,None), (True, [], SSD_WEIGHTS,None)]:
            settings.update(ram=enabled,ramParts=parts)
            loader = self.engine.build_graph(self.job, 82)["1"]["inputs"]
            self.assertEqual(loader["weight_source"],source)
            self.assertEqual(loader.get("force_ssd"),forced)
            if enabled and parts:
                self.assertEqual(loader["workspace_bytes"],512*512)

    async def test_guard_retries_only_missing_variant_with_same_seed_and_fresh_next_job(self):
        requests = []
        async def generate(graph, progress):
            loader = graph["1"]["inputs"]
            seed = graph["9"]["inputs"]["noise_seed"]
            requests.append((seed,loader["force_ssd"],graph["13"]["inputs"]["filename_prefix"]))
            if len(requests) == 2:
                progress.record_weights(dict(weight_source=[RAM_WEIGHTS], weight_bytes=[43],
                                             weight_components=["main","encoder"]))
                raise ImageHeadroomError("guard")
            return {}

        self.engine._generate_image = generate
        self.job["settings"]["count"] = 3
        self.job["variantSeeds"] = [11,22,33]
        result = await self.engine.run(self.job,self.events.append)
        self.assertEqual([item["seed"] for item in result],[11,22,33])
        self.assertEqual([(seed,forced) for seed,forced,_ in requests],
                         [(11,""),(22,""),(22,"encoder,vae"),(33,"encoder,vae")])
        self.assertNotEqual(requests[1][2],requests[2][2])
        self.assertEqual(len([e for e in self.events if "result" in e]),3)
        self.assertIn("GiB",self.events[-1]["weightFallback"])
        await self.engine.run(self.job,self.events.append)
        self.assertEqual(requests[-1][1],"")
        self.assertNotIn("weightFallback",self.events[-1])
        self.engine._stop_worker.assert_awaited_once()

    async def test_guard_progressively_demotes_until_nothing_can_be_removed(self):
        forced = []
        async def guard(graph, progress):
            forced.append(graph["1"]["inputs"]["force_ssd"])
            raise ImageHeadroomError("guard")
        self.engine._generate_image = guard
        with self.assertRaisesRegex(ImageHeadroomError,"guard"):
            await self.engine.run(self.job,self.events.append)
        self.assertEqual(forced,["","vae","encoder,vae","main,encoder,vae"])

    async def test_completed_png_wins_guard_race_and_bad_png_fails_closed(self):
        async def save(graph, progress):
            prefix = graph["13"]["inputs"]["filename_prefix"]
            path = self.engine.output / (prefix + "_00001_.png")
            path.parent.mkdir(parents=True,exist_ok=True)
            Image.new("RGB",(3,3)).save(path)
            raise ImageHeadroomError("guard")
        self.engine._generate_image = AsyncMock(side_effect=save)
        self.assertEqual(await self.engine.run(self.job,self.events.append),[{"seed":82}])
        self.engine._generate_image.assert_awaited_once()
        prefix = "other/variant"
        path = self.engine.output / (prefix + "_00001_.png")
        path.parent.mkdir(parents=True)
        path.write_bytes(b"partial")
        with self.assertRaises(OSError):
            _saved_attempt(self.engine.output,prefix)

    async def test_only_identified_guard_error_may_retry(self):
        for ram, error in [(True,RuntimeError("network")), (True,asyncio.CancelledError()),
                           (False,ImageHeadroomError("guard"))]:
            self.job["settings"]["ram"] = ram
            self.engine._generate_image = AsyncMock(side_effect=error)
            with self.assertRaises(type(error)):
                await self.engine.run(self.job,self.events.append)
            self.engine._generate_image.assert_awaited_once()

    async def test_recovered_result_reported_before_next_variant_can_fail_preflight(self):
        self.job["settings"]["count"] = 2
        async def save(graph, progress):
            prefix = graph["13"]["inputs"]["filename_prefix"]
            path = self.engine.output / (prefix + "_00001_.png")
            path.parent.mkdir(parents=True,exist_ok=True)
            Image.new("RGB",(3,3)).save(path)
            self.engine._check_memory.side_effect = ImageHeadroomError("still below floor")
            raise ImageHeadroomError("guard")
        self.engine._generate_image = AsyncMock(side_effect=save)
        with self.assertRaisesRegex(ImageHeadroomError,"still below floor"):
            await self.engine.run(self.job,self.events.append)
        self.engine._generate_image.assert_awaited_once()
        self.assertEqual([e["result"] for e in self.events if "result" in e],[{"seed":82}])

    async def test_history_guard_marker_distinguishes_interrupt_and_other_failures(self):
        await self.engine._ensure_worker()
        for event, message, kind in [("execution_error","[LOCALAI_HEADROOM] floor",ImageHeadroomError),
                                     ("execution_error","CUDA out of memory",RuntimeError),
                                     ("execution_interrupted","[LOCALAI_HEADROOM] floor",RuntimeError)]:
            status = dict(status_str="error",messages=[[event,dict(exception_message=message)]])
            self.engine._http = AsyncMock(return_value={"id":{"status":status}})
            with self.assertRaises(RuntimeError) as caught:
                await self.engine._wait_for_image("id",ImageProgress(self.events.append,0,1,{}))
            self.assertIs(type(caught.exception),kind)
