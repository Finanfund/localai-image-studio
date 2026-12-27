/**
 * Standalone ESM vendor of dulnan/lazy-brush.
 * Source pin: 9d95eceffb4bf003e548a37e6f4e7b09ad662c20.
 */
function ease(x) {
  return 1 - Math.sqrt(1 - Math.pow(x, 2));
}

class LazyPoint {
  constructor(x, y) {
    this.x = x;
    this.y = y;
  }

  update(point) {
    this.x = point.x;
    this.y = point.y;
    return this;
  }

  moveByAngle(angle, distance, friction) {
    const angleRotated = angle + Math.PI / 2;
    if (friction) {
      this.x = this.x + Math.sin(angleRotated) * distance * ease(1 - friction);
      this.y = this.y - Math.cos(angleRotated) * distance * ease(1 - friction);
    } else {
      this.x = this.x + Math.sin(angleRotated) * distance;
      this.y = this.y - Math.cos(angleRotated) * distance;
    }
    return this;
  }

  equalsTo(point) { return this.x === point.x && this.y === point.y; }

  getDifferenceTo(point) {
    return new LazyPoint(this.x - point.x, this.y - point.y);
  }

  getDistanceTo(point) {
    const diff = this.getDifferenceTo(point);
    return Math.sqrt(Math.pow(diff.x, 2) + Math.pow(diff.y, 2));
  }

  getAngleTo(point) {
    const diff = this.getDifferenceTo(point);
    return Math.atan2(diff.y, diff.x);
  }

  toObject() { return { x: this.x, y: this.y }; }
}

export { LazyPoint };
export default LazyPoint;

