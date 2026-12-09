# Adapter layout examples

A Hellgato adapter describes a compatible controller’s key grid, dials, and touch strip. These five examples show how the key grid appears in the Stream Deck editor and in the frame Hellgato renders for the virtual device.

In each table, the left column shows the initial state and the right column shows the result after pressing every key once. Each test key starts as a numbered cyan outline and fills with cyan when pressed. The numbers run from left to right across each row.

## Stream Dog N4 Pro

The bundled adapter places ten keys in two rows of five. In the editor, the touch strip and four dials sit below the keys.

| View | Before input | After pressing all 10 keys |
| --- | --- | --- |
| Stream Deck editor | ![Editor for Stream Dog N4 Pro, with keys 1–10 outlined](images/five-models/coexist-n4-pro-initial-streamdeck.png) | ![Editor for Stream Dog N4 Pro, with keys 1–10 filled with cyan](images/five-models/coexist-n4-pro-all-pressed-streamdeck.png) |
| Composed frame | ![Composed frame for Stream Dog N4 Pro, with keys 1–10 outlined](images/five-models/coexist-n4-pro-initial-composite.jpg) | ![Composed frame for Stream Dog N4 Pro, with keys 1–10 filled with cyan](images/five-models/coexist-n4-pro-all-pressed-composite.jpg) |

## Mirabox N4 CN

The data-only profile registers **Mirabox N4 CN** alongside **Stream Dog N4 Pro**, with its own virtual model ID, ten keys, four dials, and a touch strip. Keys 5 and 10 are the rightmost keys in the top and bottom rows. [N4 CN profile](examples/mirabox-n4-cn-independent.hga)

| View | Before input | After pressing all 10 keys |
| --- | --- | --- |
| Stream Deck editor | ![Editor for Mirabox N4 CN, with keys 1–10 outlined](images/five-models/coexist-n4-cn-initial-streamdeck.png) | ![Editor for Mirabox N4 CN, with keys 1–10 filled with cyan](images/five-models/coexist-n4-cn-all-pressed-streamdeck.png) |
| Composed frame | ![Composed frame for Mirabox N4 CN, with keys 1–10 outlined](images/five-models/coexist-n4-cn-initial-composite.jpg) | ![Composed frame for Mirabox N4 CN, with keys 1–10 filled with cyan](images/five-models/coexist-n4-cn-all-pressed-composite.jpg) |

## 8 columns × 2 rows with three dials

**Sixteen Key Three Dial** places a touch strip and three dials below 16 keys. The first row ends at key 8 and the second starts at key 9. [8 × 2 profile](examples/sixteen-key-three-dial.hga)

| View | Before input | After pressing all 16 keys |
| --- | --- | --- |
| Stream Deck editor | ![Editor for 8 columns × 2 rows with three dials, with keys 1–16 outlined](images/five-models/coexist-three-dial-initial-streamdeck.png) | ![Editor for 8 columns × 2 rows with three dials, with keys 1–16 filled with cyan](images/five-models/coexist-three-dial-all-pressed-streamdeck.png) |
| Composed frame | ![Composed frame for 8 columns × 2 rows with three dials, with keys 1–16 outlined](images/five-models/coexist-three-dial-initial-composite.jpg) | ![Composed frame for 8 columns × 2 rows with three dials, with keys 1–16 filled with cyan](images/five-models/coexist-three-dial-all-pressed-composite.jpg) |

## 4 columns × 4 rows, keys only

**Square Sixteen Key** arranges the same number of keys in four rows and sets `encoderCount`, `touchWidth`, and `touchHeight` to zero. [4 × 4 profile](examples/square-sixteen-key.hga)

| View | Before input | After pressing all 16 keys |
| --- | --- | --- |
| Stream Deck editor | ![Editor for 4 columns × 4 rows, keys only, with keys 1–16 outlined](images/five-models/coexist-square-initial-streamdeck.png) | ![Editor for 4 columns × 4 rows, keys only, with keys 1–16 filled with cyan](images/five-models/coexist-square-all-pressed-streamdeck.png) |
| Composed frame | ![Composed frame for 4 columns × 4 rows, keys only, with keys 1–16 outlined](images/five-models/coexist-square-initial-composite.jpg) | ![Composed frame for 4 columns × 4 rows, keys only, with keys 1–16 filled with cyan](images/five-models/coexist-square-all-pressed-composite.jpg) |

## 3 columns × 2 rows, keys only

**Mini Six Key** shows keys 1–3 across the top and 4–6 across the bottom. The editor and the composed display follow the same order. [3 × 2 profile](examples/mini-six-key.hga)

| View | Before input | After pressing all 6 keys |
| --- | --- | --- |
| Stream Deck editor | ![Editor for 3 columns × 2 rows, keys only, with keys 1–6 outlined](images/five-models/coexist-mini-initial-streamdeck.png) | ![Editor for 3 columns × 2 rows, keys only, with keys 1–6 filled with cyan](images/five-models/coexist-mini-all-pressed-streamdeck.png) |
| Composed frame | ![Composed frame for 3 columns × 2 rows, keys only, with keys 1–6 outlined](images/five-models/coexist-mini-initial-composite.jpg) | ![Composed frame for 3 columns × 2 rows, keys only, with keys 1–6 filled with cyan](images/five-models/coexist-mini-all-pressed-composite.jpg) |

## What the test covered

All five virtual devices stayed connected on a Windows runner with Stream Deck 7.6.1.23033. The test selected each model by name, sent virtual input to all 58 keys, and checked that all numbered backgrounds were filled. The editor captures show dial and strip placement. The run records physical hardware as untested and reconnect as outside its scope.

[Physical hardware results](../guide.md#compatibility-and-limitations) · [Windows validation run](https://github.com/restarea92/hellgato/actions/runs/47388410883) · [Original captures and input records (ZIP)](https://raw.githubusercontent.com/restarea92/hellgato/842ec9510b4afe46f8c7e83983813b090d1a0433/test/windows/evidence/five-model-keys-run-23.zip)
