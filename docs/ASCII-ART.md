# ASCII art: pictures and the avatar drawn with characters

Any picture can be redrawn as **photorealistic ASCII art**: letters, numbers and signs on a dark background that read
as a photograph from a distance and as text up close. The live avatar wears the same look by default, on any face you
give it.

## How it looks like a photograph

A plain ASCII converter picks one character per cell by brightness only (`@` for bright, `.` for dark), which blurs
every edge. Moon-Pie picks each character by its **shape**:

1. The picture is cut into character cells (8 x 14 px in a saved picture) and each cell is sampled in a 2 x 3 grid.
2. Each of the 95 printable ASCII characters (DejaVu Sans Mono) has the same 2 x 3 "shape" measured once: `/` is heavy
   bottom-left and top-right, `_` only at the bottom, `$` everywhere.
3. Inside each cell the shape is sharpened (each part pushed away from the brightest one: **Sharper edges**), and the
   character with the nearest shape is drawn. A jaw line gets `/` and `(`, the rim of an eye `_` and `-`.
4. The character's ink is as bright as the cell, over a faint wash of the cell's colour, so the picture keeps its
   light and shade even when shown small. Levels are stretched first (the darkest 1 % to black, the brightest 1 % to
   full), so flat pictures still read.

The server (the image worker's `ascii` op, `workers/image/ascii_art.py`) and the browser
(`@moonpie/ui/ascii`, used by the avatar and the Studio's preview) follow the same rules with the same character
atlas (`scripts/gen-ascii-glyphs.py` writes both copies).

## Pictures (Image Studio)

- **Web Studio, Images:** the `>_` button on a picture (hover), or **ASCII art** in the lightbox.
- **Desktop app, Images:** the picture's ⋯ menu, **ASCII art…**.
- **API:** `POST /v1/images/{id}/ascii` (scope `images`). See [API](API.md).

The dialog shows a live preview of the result. Pick:

| Setting | Choices |
|---|---|
| Colours | Cyan terminal (default), Green phosphor, Amber, White on black, Ink on paper (dark characters on a light page), Original colours |
| Detail | 40 to 400 characters across (default 160). Each character is 8 x 14 px, so 160 makes a 1280 px wide picture and 400 a 3200 px one. A face reads best from about 120 |
| Sharper edges | 1 to 3 (default 1.6) |

**Save as new image** keeps the result in your library beside the original, named "<name> (ASCII)", with an "ASCII"
tag on its tile. The characters themselves are saved with it as `ascii.txt` (`GET /v1/jobs/{id}/files/ascii.txt`), and
**Copy text** in the dialog puts the preview's characters on the clipboard.

It runs on the server's CPU through the image worker (no model is loaded, no GPU is used): about 0.1 s for 160
characters across and 0.8 s for 400, measured on a 1024 x 1024 picture. A picture with transparency gets a dark
background.

## The avatar's ASCII feel

The live avatar (Studio, Avatar tab, Live) draws its face as ASCII art by default: **Look → Feel → ASCII**. It works on
any face: the built-in ones, and any picture or clip of a person you add under Look. The still portrait, the idle loop
and the talking pictures are all redrawn as they play (up to 30 times a second, in the browser; the server sends the
same pictures as before).

| Setting | What it does |
|---|---|
| ASCII colours | The same six palettes as above |
| ASCII detail | 60 to 220 characters across the face (default 120) |

Zoom, brightness, contrast, dark corners and mirroring still apply. Pick another feel (Natural, Film, Noir…) to see the
picture itself. A page that was left on the old default (Natural) switches to ASCII once; a feel you chose stays.

## Making a flipbook of a face in ASCII

A sheet of one person's expressions (a "flipbook") is a picture like any other: put it in the Image Studio and use
**ASCII art** to redraw the whole sheet at once (a 4 x 4 sheet wants about 320 characters across so each face gets 80).
To talk to that person as an ASCII avatar, add one front-facing picture of them under the avatar's **Look**: the
avatar makes its own expressions from it.

## Licence of the characters

The character atlas is drawn from DejaVu Sans Mono. DejaVu fonts are derived from Bitstream Vera: "Copyright (c) 2003
by Bitstream, Inc. All Rights Reserved. Bitstream Vera is a trademark of Bitstream, Inc."; DejaVu changes are in the
public domain. The Bitstream Vera licence allows copying, changing and redistributing the fonts, including in other
software; the atlas is not sold on its own and is not called "Bitstream" or "Vera".
