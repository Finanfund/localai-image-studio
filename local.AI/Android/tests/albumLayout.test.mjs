import assert from "node:assert/strict";
import test from "node:test";
import {albumColumns, albumLayout, firstTile, headingHeight, resizedAlbumTop} from "../workbench/src/albumLayout.js";

test("album density follows available space until a manual choice", () => {
  assert.deepEqual([390, 550, 753, 1181, 1600].map(width => albumColumns(width)), [2, 2, 4, 6, 8]);
  for (const width of [390, 753, 1181]) {
    for (let n = 2; n <= 8; n++) assert.equal(albumColumns(width, n), n);
  }
});

test("rotation keeps the leading image under the toolbar across row changes", () => {
  const items = Array.from({length: 500}, () => ({}));
  const portrait = albumLayout(items, 4, 740).tiles;
  const landscape = albumLayout(items, 6, 1140).tiles;
  const top = portrait[100].top + portrait[100].height / 3;
  const expected = landscape[100].top + landscape[100].height / 3;
  assert.ok(Math.abs(resizedAlbumTop(portrait, landscape, top) - expected) < .001);
  assert.equal(resizedAlbumTop(portrait, landscape, 0), 0);
  assert.equal(resizedAlbumTop(portrait, landscape, portrait[100].top - 1), landscape[100].top);
});

test("section breaks consume full rows without changing photo indices at any density", () => {
  const items = Array.from({length: 13}, (_, i) => ({width: i + 1, height: 4}));
  const sections = Object.freeze([{start: 0, title: "A", count: 1}, {start: 1, title: "B", count: 9},
    {start: 10, title: "C", count: 3}].map(Object.freeze));
  for (let columns = 2; columns <= 8; columns++) {
    const layout = albumLayout(items, columns, 380, sections);
    assert.equal(layout.tiles.length, items.length);
    assert.equal(layout.headings.length, sections.length);
    for (const [i, {start, count}] of sections.entries()) {
      const heading = layout.headings[i];
      const first = layout.tiles[start];
      const last = layout.tiles[start + count - 1];
      assert.equal(first.left, 0);
      assert.equal(first.top, heading.top + headingHeight);
      assert.equal(firstTile(layout.tiles, heading.top), start);
      assert.equal(firstTile(layout.headings, last.top), i);
      assert.ok(Math.abs(heading.top + heading.height - (layout.headings[i + 1]?.top ?? layout.height)) < .001);
      assert.ok(last.top + last.height <= heading.top + heading.height + .001);
    }
  }
});

test("regrouping keeps the leading visible row below the sticky label", () => {
  const items = Array.from({length: 10000}, () => ({}));
  const days = items.map((_, start) => ({start, count: 1}));
  const before = albumLayout(items, 3, 420, days);
  const after = albumLayout(items, 8, 980, [{start: 0, count: 10000}]);
  const top = before.tiles[9021].top - headingHeight + 15;
  const target = resizedAlbumTop(before.tiles, after.tiles, top, headingHeight);
  const fraction = (target + headingHeight - after.tiles[9021].top) / after.tiles[9021].height;
  assert.ok(Math.abs(fraction - 15 / before.tiles[9021].height) < .001);
  assert.equal(firstTile(before.headings, top), 9021);
  assert.deepEqual(albumLayout(items, 4, 0, days), {tiles: [], headings: [], height: 0});
  assert.deepEqual(albumLayout(items, 4, 420, []), albumLayout(items, 4, 420));
});
