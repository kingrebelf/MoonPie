# Image editor (crop, turn, resize)

The Image tab of the Studio (web: `/studio/images`, and the desktop app's Studio) has a small editor for pictures in your library. It makes a
**new** image: the original stays exactly as it was. Editing runs on the server's CPU, takes a moment, and does not
need a GPU or a model.

## Opening it

- In the gallery, hover a picture and click the **crop** icon ("Crop, turn or resize").
- In the full-screen viewer (click a picture), click **Crop, turn & resize** in the side panel.
- In the desktop app: **Crop, turn & resize…** in a picture's menu, or the same button in the picture viewer.

You need write access to the Image studio (the `images` scope). You can only edit your own pictures; an admin's
pictures and other people's pictures are not offered to you. A picture made in incognito stays incognito when edited.

## The tools

| Tool | Icon | What it does |
|---|---|---|
| **Crop** | crop marks | Drag the box to move it, drag a corner (or an edge, for a free crop) to resize it. Pick a shape: Free, Original, 1:1, 4:3, 3:4, 3:2, 2:3, 16:9 or 9:16. Exact numbers go in Left / Top / Width / Height. With the box selected, the arrow keys nudge it 1 pixel (Shift: 10). **Whole picture** removes the crop. |
| **Turn & flip** | turning arrow | Rotate left or right by 90°, flip left-right (mirror) or top-bottom. A letter "F" shows which way the result will face. The shapes of the crop presets are the shapes of the *result*, so a 16:9 crop of a picture you then turn sideways comes out 16:9. |
| **Resize** | arrows out of a box | Quick sizes (25 % to 200 %) or exact width and height. The chain button keeps the proportions. Each side must be 16 to 8192 pixels. Making a picture bigger does not add detail. |
| **Format** | picture file | Pick the format of the download: PNG (lossless, keeps transparency), JPEG (smaller, no transparency: see-through parts turn white) or WebP (smallest), and the quality for JPEG and WebP. |

The left side always shows the result: the crop box over the picture while you crop, and a live preview of the
finished picture for the other tools. Under it you see the size before and after (for example `1344 × 768 → 768 × 768`),
and the side panel lists every change as a green chip.

## Saving

- **Save as new image** keeps the result in your library (as PNG), next to the original. Its name defaults to
  "<original name> (edited)"; change it in the *Name of the new image* box.
- **Save & download** does the same and then downloads a copy in the chosen format.
- **Start over** throws away the changes; **Cancel** closes the editor without saving.

Nothing is sent until you save. If the server refuses the edit (for example a crop outside the picture), the editor
says why and keeps your changes.

To redraw a picture with characters instead, use **ASCII art** next to the editor: [ASCII art](ASCII-ART.md).

## For scripts

The editor calls `POST /v1/images/{id}/derive` with only what changes, in this order on the server: crop (in the
original picture's pixels), rotate clockwise, flip left-right, flip top-bottom, resize. See [API](API.md) (per-kind
routes) for the fields. A download in another format is `GET /v1/images/{id}/file?format=jpg&quality=90`.
