import assert from "node:assert/strict";
import test from "node:test";
import {filmstripLayout, filmstripTiles} from "../workbench/src/filmstripLayout.js";

test("old settings use automatic spacing, explicit zero survives normalization", () => {
  const defaults = {size: 38, gap: 12, zoom: 110, stacked: false, bottom: null};
  assert.deepEqual(filmstripLayout(), defaults);
  assert.deepEqual(filmstripLayout({zoom: NaN, size: null, stacked: "false", bottom: null}), defaults);
  assert.deepEqual(filmstripLayout({size: 10, gap: 30, zoom: 164, bottom: 0, stacked: true}),
    {size: 28, gap: 24, zoom: 160, bottom: 0, stacked: true});
  assert.deepEqual(filmstripLayout({size: 75, gap: -1, zoom: 90, bottom: 130}),
    {size: 72, gap: 0, zoom: 100, bottom: 120, stacked: false});
});

test("fractional drag interpolates both neighbors, switches front tile at halfway", () => {
  const layout = filmstripLayout({size: 40, gap: 0, zoom: 150});
  const [a, b, c] = filmstripTiles(layout, .25, 400, 3);
  assert.deepEqual([a.x, b.x, c.x], [-13.25, 39.75, 83]);
  assert.deepEqual([a.diameter, b.diameter, c.diameter], [55, 45, 40]);
  assert.ok(a.z > b.z && b.z > c.z);
  const [left, right] = filmstripTiles(layout, .5, 400, 2);
  assert.equal(left.x, -right.x);
  assert.ok(right.z > left.z);
});

test("stacking compresses distant tiles while keeping an exposed edge and a bounded window", () => {
  const layout = filmstripLayout({stacked: true});
  const center = 500000;
  const tiles = filmstripTiles(layout, center, 400, 1000000);
  assert.ok(tiles.length < 32);
  const [selected, next, farther] = tiles.slice(tiles.findIndex(tile => tile.at === center));
  assert.equal(selected.x, 0);
  assert.equal(next.x, 50);
  assert.equal(farther.x, 50 * (1.25 + .75 / 1.48));
  assert.ok(farther.x > next.x && farther.x - next.x < layout.size);
  assert.ok(selected.z > next.z && next.z > farther.z);
  assert.ok(tiles.every(tile => Math.abs(tile.x) - tile.diameter / 2 < 200));
});
