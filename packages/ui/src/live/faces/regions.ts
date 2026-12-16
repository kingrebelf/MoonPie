// Made by scripts/gen-live-faces.py: where the mouth and eyes are in each character's photos (ellipses, 0..1 of a cell).
import type { FaceRegions } from '../photo';

export const FACE_REGIONS: Record<string, FaceRegions> = {
  glitch: {mouth: {x: 0.54, y: 0.787, rx: 0.2, ry: 0.15}, eyes: {x: 0.461, y: 0.491, rx: 0.3, ry: 0.085}, lids: [{x: 0.4, rx: 0.06, top: 0.466, lash: 0.517}, {x: 0.729, rx: 0.058, top: 0.462, lash: 0.517}]},
  pip: {mouth: {x: 0.523, y: 0.779, rx: 0.2, ry: 0.15}, eyes: {x: 0.523, y: 0.462, rx: 0.3, ry: 0.085}, lids: [{x: 0.392, rx: 0.073, top: 0.438, lash: 0.49}, {x: 0.685, rx: 0.077, top: 0.435, lash: 0.493}]},
  rook: {mouth: {x: 0.505, y: 0.781, rx: 0.2, ry: 0.15}, eyes: {x: 0.52, y: 0.436, rx: 0.3, ry: 0.085}, lids: [{x: 0.36, rx: 0.073, top: 0.408, lash: 0.459}, {x: 0.672, rx: 0.08, top: 0.408, lash: 0.462}]},
  ruth: {mouth: {x: 0.543, y: 0.811, rx: 0.2, ry: 0.15}, eyes: {x: 0.476, y: 0.498, rx: 0.3, ry: 0.085}, lids: [{x: 0.347, rx: 0.066, top: 0.476, lash: 0.531}, {x: 0.679, rx: 0.058, top: 0.476, lash: 0.541}]},
  sage: {mouth: {x: 0.479, y: 0.78, rx: 0.2, ry: 0.15}, eyes: {x: 0.475, y: 0.435, rx: 0.3, ry: 0.085}, lids: [{x: 0.335, rx: 0.083, top: 0.411, lash: 0.469}, {x: 0.652, rx: 0.067, top: 0.404, lash: 0.455}]},
  vesper: {mouth: {x: 0.518, y: 0.781, rx: 0.2, ry: 0.15}, eyes: {x: 0.525, y: 0.411, rx: 0.3, ry: 0.085}, lids: [{x: 0.366, rx: 0.062, top: 0.39, lash: 0.445}, {x: 0.674, rx: 0.065, top: 0.384, lash: 0.442}]},
};
