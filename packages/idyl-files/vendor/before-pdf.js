// pdf.js wants these for drawing, which is never done here; Node and workers do not all have them.
globalThis.DOMMatrix ??= class DOMMatrix {};
globalThis.Path2D ??= class Path2D {};
globalThis.ImageData ??= class ImageData {};
