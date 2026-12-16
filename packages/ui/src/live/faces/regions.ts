// Made by scripts/gen-live-faces.py: where the mouth and eyes are in each character's photos (ellipses, 0..1 of a cell).
import type { FaceRegions } from '../photo';

export const FACE_REGIONS: Record<string, FaceRegions> = {
  glitch: {mouth: {x: 0.54, y: 0.787, rx: 0.2, ry: 0.15}, eyes: {x: 0.46, y: 0.491, rx: 0.3, ry: 0.085}},
  pip: {mouth: {x: 0.522, y: 0.779, rx: 0.2, ry: 0.15}, eyes: {x: 0.524, y: 0.462, rx: 0.3, ry: 0.085}},
  rook: {mouth: {x: 0.507, y: 0.779, rx: 0.2, ry: 0.15}, eyes: {x: 0.52, y: 0.436, rx: 0.3, ry: 0.085}},
  ruth: {mouth: {x: 0.541, y: 0.832, rx: 0.2, ry: 0.15}, eyes: {x: 0.499, y: 0.498, rx: 0.3, ry: 0.085}},
  sage: {mouth: {x: 0.48, y: 0.777, rx: 0.2, ry: 0.15}, eyes: {x: 0.474, y: 0.435, rx: 0.3, ry: 0.085}},
  vesper: {mouth: {x: 0.518, y: 0.781, rx: 0.2, ry: 0.15}, eyes: {x: 0.525, y: 0.411, rx: 0.3, ry: 0.085}},
};
