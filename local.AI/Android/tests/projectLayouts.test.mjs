import test from "node:test";
import assert from "node:assert/strict";
import {projectLayouts, projectLayoutStyle, projectMode, projectFields} from "../workbench/src/projectLayouts.js";

test("mobile settings keep three independent profiles and tolerate old or malformed values", () => {
  const layouts = projectLayouts({row:{height:120, header:10, ratio:150, square:true, fields:{count:"off", status:"more", delete:"??"}},
    columns:{height:600,width:39, ratio:50,header:88},stacked:null});
  assert.deepEqual([0,1,3].map(projectMode),["stacked","row","columns"]);
  assert.equal(layouts.row.header,32);
  assert.equal(layouts.row.fields.delete,"bar");
  assert.equal(layouts.columns.height,320);
  assert.equal(layouts.stacked.fields.count,"bar");
  assert.equal(projectFields.length,7);
  assert.deepEqual(projectLayouts(JSON.parse(JSON.stringify(layouts))), layouts);
  const css = projectLayoutStyle(layouts);
  assert.equal(css["--lg-1-in"],"80px");
  assert.equal(css["--lg-1-out"],"120px");
  assert.equal(css["--lg-3-width"],"39%");
  assert.equal(css["--lg-3-in"],"320px");
  assert.equal(css["--lg-3-out"],"160px");
  assert.equal(css["--lg-1-fit"],"cover");
  assert.equal(css["--lg-3-fit"],"contain");
});
