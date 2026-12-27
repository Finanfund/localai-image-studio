/**
 * Standalone ESM vendor of dulnan/lazy-brush.
 * Source pin: 9d95eceffb4bf003e548a37e6f4e7b09ad662c20.
 */
import { LazyPoint } from './lazy-point.js';

const RADIUS_DEFAULT = 30;

class LazyBrush {
  constructor(options = {}) {
    const initialPoint = options.initialPoint || { x: 0, y: 0 };
    this.radius = options.radius || RADIUS_DEFAULT;
    this._isEnabled = options.enabled === false ? false : true;
    this.pointer = new LazyPoint(initialPoint.x, initialPoint.y);
    this.brush = new LazyPoint(initialPoint.x, initialPoint.y);
    this.angle = 0;
    this.distance = 0;
    this._hasMoved = false;
  }

  enable() { this._isEnabled = true; }
  disable() { this._isEnabled = false; }
  isEnabled() { return this._isEnabled; }
  setRadius(radius) { this.radius = radius; }
  getRadius() { return this.radius; }
  getBrushCoordinates() { return this.brush.toObject(); }
  getPointerCoordinates() { return this.pointer.toObject(); }
  getBrush() { return this.brush; }
  getPointer() { return this.pointer; }
  getAngle() { return this.angle; }
  getDistance() { return this.distance; }
  brushHasMoved() { return this._hasMoved; }

  update(newPointerPoint, options = {}) {
    this._hasMoved = false;
    if (this.pointer.equalsTo(newPointerPoint) && !options.both && !options.friction) {
      return false;
    }
    this.pointer.update(newPointerPoint);
    if (options.both) {
      this._hasMoved = true;
      this.brush.update(newPointerPoint);
      return true;
    }
    if (this._isEnabled) {
      this.distance = this.pointer.getDistanceTo(this.brush);
      this.angle = this.pointer.getAngleTo(this.brush);
      const isOutside = Math.round((this.distance - this.radius) * 10) / 10 > 0;
      const friction = options.friction && options.friction < 1 && options.friction > 0
        ? options.friction
        : undefined;
      if (isOutside) {
        this.brush.moveByAngle(this.angle, this.distance - this.radius, friction);
        this._hasMoved = true;
      }
    } else {
      this.distance = 0;
      this.angle = 0;
      this.brush.update(newPointerPoint);
      this._hasMoved = true;
    }
    return true;
  }
}

export { LazyBrush };
export default LazyBrush;

