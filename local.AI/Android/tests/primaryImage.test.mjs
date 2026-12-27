import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import test from "node:test";

// Substitute only the Android transport. These tests never open a connection.
const transport = "data:text/javascript," + encodeURIComponent(`
  export const calls = [], replies = [];
  export const withRequestTimeout = (run, ms, message, signal) => run(signal);
  export function api(path) {
    calls.push(path);
    const result = replies.shift();
    if (result instanceof Error) throw result;
    return result;
  }
`);
const hook = registerHooks({resolve(specifier, context, next) {
  return specifier === "./api" && context.parentURL.endsWith("/primaryImage.js")
    ? {url: transport, shortCircuit: true} : next(specifier, context);
}});
const {resolvePrimary, inputTrace} = await import("../workbench/src/primaryImage.js");
const {nativeUrls, previewImage, previewThumb} = await import("../workbench/src/projectPreview.js");
const {calls, replies} = await import(transport);
hook.deregister();

const project = "a".repeat(32), asset = "b".repeat(32);
const base = "/api/projects/" + project;
const url = index => base + "/versions/" + "c".repeat(32) + "/outputs/" + index;
const direct = {primaryAsset: asset, primaryUrl: base + "/assets/" + asset + "/image"};
const path = base + "/assets/" + asset;
const alias = path + "/cloud/" + "d".repeat(32);
const image = {kind: "image", id: asset, url: direct.primaryUrl, thumb: path + "/thumb",
  heicUrl: path + "/heic", previewUrl: alias + "/preview"};

test("project, library and reference views use only the import preview and retain project identity", () => {
  for (const item of [image, {...image, kind: "input", project, assetId: asset}, {...image, referenceId: "r"}]) {
    assert.deepEqual(nativeUrls(item, "original"), [image.previewUrl]);
    assert.deepEqual(nativeUrls(item, "heic"), [image.previewUrl]);
    assert.equal(previewImage(item), image.previewUrl);
    assert.equal(previewThumb(item), alias + "/thumb");
    assert.deepEqual(inputTrace(item), {project, assetId: asset, thumb: alias + "/thumb"});
    assert.equal(item.url, direct.primaryUrl);
    assert.equal(item.thumb, path + "/thumb");
    assert.equal(item.cloudId, undefined);
  }
});

test("stale or unrelated aliases keep the existing image and HEIC routes", () => {
  for (const changes of [{kind: "mask"}, {kind: "output"}, {archived: true}, {id: project},
    {project: asset}, {kind: "input", assetId: project}, {url: url(0)}, {previewUrl: undefined},
    {previewUrl: image.previewUrl.replace(project, asset)}, {previewUrl: image.previewUrl.replace(asset, project)},
    {previewUrl: image.previewUrl + "?edit=1"}, {previewUrl: "//example.org" + image.previewUrl},
    {previewUrl: alias + "/thumb"}, {previewUrl: "/api/cloud/" + "d".repeat(32) + "/preview"}]) {
    const item = {...image, ...changes};
    assert.equal(previewImage(item), item.url);
    assert.equal(previewThumb(item), image.thumb);
    assert.deepEqual(nativeUrls(item, "heic"), item.archived ? [item.url] : [item.heicUrl, item.url]);
  }
});

test("submitted primary uses only a matching live preview, including review fallback", async () => {
  const cache = new Map();
  const item = {url: url(0), ...direct, primaryKnown: true, primaryPreviewUrl: image.previewUrl};
  const primary = await resolvePrimary(item, null, cache);
  assert.equal(primary.url, image.url);
  assert.deepEqual(nativeUrls(primary, "heic"), [image.previewUrl]);
  assert.equal(previewImage(await resolvePrimary({url: url(1)}, null, cache)), image.previewUrl);
  const wrong = await resolvePrimary({...item, primaryPreviewUrl: image.previewUrl.replace(asset, project)});
  assert.equal(previewImage(wrong), image.url);
  const archived = await resolvePrimary({...item, project, archived: true,
    url: "/api/recycle-bin/" + "e".repeat(32) + "/media/0/image", kind: "output"});
  assert.equal(previewImage(archived), image.url);
  replies.push({document: {primary: "r", groups: [{items: [{id: "r", assetId: asset}]}]}, assets: [image]});
  assert.equal(previewImage(await resolvePrimary({url: url(2)})), image.previewUrl);
});

test("explicit absence and validated direct metadata bypass review", async () => {
  const cache = new Map();
  const before = calls.length;
  assert.equal(await resolvePrimary({url: url(0), primaryKnown: true}, null, cache), null);
  assert.equal(await resolvePrimary({url: url(1)}, null, cache), null);
  const input = await resolvePrimary({url: url(0), ...direct, primaryKnown: true}, null, cache);
  assert.equal(input.url, direct.primaryUrl);
  assert.equal((await resolvePrimary({url: url(1)}, null, cache)).url, direct.primaryUrl);
  assert.equal(await resolvePrimary({url: url(2), ...direct, primaryAsset: project, primaryKnown: true}), null);
  assert.equal(calls.length, before);
});

test("legacy null result is cached for sibling slots and the same browser output", async () => {
  const item = {url: url(0)}, cache = new Map();
  const before = calls.length;
  replies.push({document: {primary: null}});
  assert.equal(await resolvePrimary(item, null, cache), null);
  assert.equal(await resolvePrimary({url: url(1)}, null, cache), null);
  assert.equal(await resolvePrimary(item), null);
  assert.equal(calls.length, before + 1);
});

test("network errors, missing records and aborted reads remain retryable", async () => {
  const item = {url: url(0)}, cache = new Map();
  const before = calls.length;
  replies.push(new Error("offline"), {}, {document: {primary: null}},
    {document: {primary: "r", groups: [{items: [{id: "r", assetId: asset}]}]},
      assets: [{kind: "image", id: asset, url: direct.primaryUrl}]});
  await assert.rejects(resolvePrimary(item, null, cache), /offline/);
  await assert.rejects(resolvePrimary(item, null, cache));
  await resolvePrimary(item, AbortSignal.abort(), cache);
  assert.equal(cache.size, 0);
  assert.equal((await resolvePrimary(item, null, cache)).url, direct.primaryUrl);
  assert.equal(calls.length, before + 4);
});
