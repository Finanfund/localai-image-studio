# Optional local People index

This is a separate, disabled-by-default indexing tool. The main application
can run without it. Use only images you are authorized to process. Face
embeddings, source manifests, group assignments, logs and device exports are
sensitive. Keep them in a private directory outside the checkout. The code
does not download models or enumerate a photo directory.

## Prerequisites

- Use a private Python 3.11+ environment with NumPy, OpenCV, ONNX, PyTorch
  with CUDA support, and psutil. The original-resolution path also needs
  Pillow and pillow-heif. The supervisor and monitor require Windows.
- Obtain the two compatible buffalo_l weights separately under terms that
  permit your use. Place `det_10g.onnx` and `w600k_r50.onnx` under
  `<state>/people/models/`. The worker verifies both model checksums.
- Choose a fresh, dedicated absolute state directory. Set the following
  variables only for the terminal of this job. Replace placeholders with
  your own paths. No credentials belong in these files.

```powershell
$env:LOCALAI_PEOPLE_STATE = '<absolute private state directory>'
$env:LOCALAI_PEOPLE_ENABLE = '1'
```

Use the same absolute state directory as `Web/cloud_drive.py --state` or a
private copy of its `cloud-drive` output. The Web server normally places
this directory under its application state. Point the variable at the parent
of `cloud-drive`, not the catalog file itself.

The scripts read only the selected inputs. They write databases, checkpoints
and the model cache under `<state>/people`. Use separate state directories
for different libraries. To disable the tools, unset the opt-in variables
after stopping your own worker. No guard, monitor or transfer starts on import.

## Preview pack

The preview indexer expects a compatible Local AI export in
`<state>/cloud-drive/`. Supply `index.sqlite` with `album(revision)` and
`photos(id, duplicateOf)`, plus `previews-ssd-v1.sqlite` with
`previews(id, data)` and `aliases(id, target)`. The pack must cover exactly
the non-duplicate catalog entries. A basic Web catalog can omit `duplicateOf`;
all entries are then originals. Use an empty `aliases` table in its preview pack.
These are local inputs, not downloads.
There is no fallback to another checkout or an automatically discovered disk.

Run from the People directory. The supervisor stays attached to its terminal.
To watch its progress, open a separate terminal with the same environment and
run the monitor. Monitor pause/resume controls write a flag in the selected state.

```powershell
python -B guard.py
# In another terminal, if desired
python -B monitor.py
# After indexing finishes
python -B verify.py
```

On Windows, `Start-People.ps1` is an optional foreground wrapper. It accepts
`-Python` for your interpreter, `-Originals` for original resolution and
`-MonitorOnly` for the status display. The guard respects a `pause` or `quit`
file in the chosen job directory. It does not remove a previous quit request
on launch. To also check a local ComfyUI queue, explicitly set
`LOCALAI_PEOPLE_QUEUE_PORTS` to comma-separated port numbers. By default
there is no socket scan or queue request. The guard can still read the local
controller status and job counts under the configured state directory.

## Optional originals

Set `LOCALAI_PEOPLE_MEDIA_ROOT` to a dedicated absolute directory of approved
originals. Files outside it are rejected, including paths that resolve through
links to another directory. The standard Web index contains full digests. For partial digests only, set
`LOCALAI_PEOPLE_INVENTORY` to an absolute
read-only SQLite inventory. The cloud importer uses `files(path,size,sha256,lcn,kind)`
with `kind='photo'`, and a catalog containing
`photos(id,folder,name,size,digest,width,height,duplicateOf)`. The final column is optional. Digests are
SHA-256. The sort hint `lcn` can be zero. Source validation checks the hash
again while reading. Use a new state directory if the inventory changes.

```powershell
python -B original_manifest.py cloud
python -B guard.py --originals
# After completion
python -B verify_originals.py
```

The original worker stores a separate index under `<state>/people/originals`
and writes `people-v1.bin` there. It never contacts a handset. The map can
be regenerated locally using `python -B original_export.py`. A partial index
is marked as such. Keep both the compact map and the database private.

## Optional phone workflow

Skip this section for local-only indexing. Device operations require the
state opt-in above, `LOCALAI_PEOPLE_DEVICE=1`, an absolute
`LOCALAI_PEOPLE_ADB` path and an explicit `--serial` for each run. Use only
a device you already control and have authorized. No transfer runs on index
completion. The public copy has no device presets, provisioning tickets or
archive-specific exporters.

1. `python -B phone_snapshot.py --serial <selector>` reads Camera image metadata
   and writes a new `phone.jsonl` in the originals job directory.
2. `python -B phone_manifest.py --receipts <checked-receipts.jsonl>` maps that
   snapshot to a compatible inventory. Provide independently verified JSON
   lines containing exactly the matching MediaStore fields `id`, `name`,
   `path`, `mime`, `size`, `modified` plus a lowercase 64-digit `sha256`.
   An empty receipts file leaves everything unresolved. See the synthetic
   SQLite schema in `test_phone_manifest.py` for the optional conversion
   verification tables. The output is `phone-mapped.jsonl`.
3. `python -B original_manifest.py phone` imports validated paths. Only if
   you want to copy unresolved Camera images into your private staging area,
   run `python -B phone_delta.py --serial <selector>`. Add `--single` to read
   items individually. This step can copy many photos. Check available space.
4. Run the originals guard and verify the export. To **replace** the local
   app's device map, explicitly run
   `python -B publish_people.py --serial <selector> --hardware <expected-device-id>`.
   This targets only `app.localai.android.community` (version code 81+), on
   the primary Android user. Launch the installed app first to create its
   external files directory. The transfer writes `people-v1.bin` under
   `/sdcard/Android/data/app.localai.android.community/files/`, the folder
   returned by `getExternalFilesDir(null)` on standard primary storage. It uses
   no debugging-only app access and works with a signed non-debuggable release
   only if the authorized ADB shell can write that directory. If the device
   blocks access, keep the export locally. The tool has no fallback package,
   root mode or internal storage path. It checks the map and transfer digest.
   Keep a backup of any prior map yourself. Disconnecting or restarting the
   app is not part of the worker.

## Synthetic checks

With the opt-in variables unset, run
`python -B -m unittest test_people_config test_original_export test_phone_manifest`.
These tests use generated records and temporary databases and do not require
model files, hardware access or a running service.
