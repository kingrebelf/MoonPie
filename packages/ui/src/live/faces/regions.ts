// Made by scripts/gen-live-faces.py: where the mouth and eyes are in each character's photos (ellipses, 0..1 of a cell).
import type { FaceRegions } from '../photo';

export const FACE_REGIONS: Record<string, FaceRegions> = {
  glitch: {mouth: {x: 0.523, y: 0.801, rx: 0.2, ry: 0.15}, eyes: {x: 0.454, y: 0.496, rx: 0.3, ry: 0.085}, lids: [{x: 0.397, rx: 0.058, top: 0.466, lash: 0.521}, {x: 0.682, rx: 0.163, top: 0.466, lash: 0.517}]},
  pip: {mouth: {x: 0.517, y: 0.763, rx: 0.2, ry: 0.15}, eyes: {x: 0.52, y: 0.462, rx: 0.3, ry: 0.085}, lids: [{x: 0.391, rx: 0.071, top: 0.438, lash: 0.49}, {x: 0.684, rx: 0.077, top: 0.435, lash: 0.49}]},
  rook: {mouth: {x: 0.52, y: 0.801, rx: 0.2, ry: 0.15}, eyes: {x: 0.511, y: 0.437, rx: 0.3, ry: 0.085}, lids: [{x: 0.359, rx: 0.07, top: 0.408, lash: 0.462}, {x: 0.673, rx: 0.077, top: 0.408, lash: 0.462}]},
  ruth: {mouth: {x: 0.536, y: 0.79, rx: 0.2, ry: 0.15}, eyes: {x: 0.488, y: 0.499, rx: 0.3, ry: 0.085}, lids: [{x: 0.351, rx: 0.068, top: 0.476, lash: 0.531}, {x: 0.668, rx: 0.058, top: 0.476, lash: 0.538}]},
  sage: {mouth: {x: 0.47, y: 0.803, rx: 0.2, ry: 0.15}, eyes: {x: 0.474, y: 0.435, rx: 0.3, ry: 0.085}, lids: [{x: 0.335, rx: 0.083, top: 0.411, lash: 0.469}, {x: 0.652, rx: 0.067, top: 0.404, lash: 0.455}]},
  vesper: {mouth: {x: 0.517, y: 0.793, rx: 0.2, ry: 0.15}, eyes: {x: 0.525, y: 0.411, rx: 0.3, ry: 0.085}, lids: [{x: 0.366, rx: 0.062, top: 0.39, lash: 0.445}, {x: 0.674, rx: 0.065, top: 0.384, lash: 0.442}]},
};
