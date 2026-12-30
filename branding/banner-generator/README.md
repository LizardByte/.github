# Project and release banners

Build a 1280 × 640 PNG or JPEG with Pillow. Both modes reuse the same logo, background
and illustration. All text is typeset at render time.

Run these examples from the repository root with [uv](https://docs.astral.sh/uv/).
The `banners` dependency group in [pyproject.toml](../../pyproject.toml) supplies the renderer's
packages. The commands use [uv.lock](../../uv.lock), local artwork and a bundled font.

## Project banners

`--mode project` places a larger mark above the project name on the left. It omits the release
heading, version, dividers and call to action. Use `--name` to override the project label in either mode.

The [shared collection](../banners/) uses one PNG per project. Keep existing filenames and use
the lowercase repository name for new projects. The six organization profiles use
`organizations/<owner>.png` with a lowercase owner. Long names can wrap at a hyphen.
The catalog excludes [mirrored repositories](../../.github/workflows/__update-mirrors.yml).
LizardByte-infrastructure keeps its organization profile, `upptime` and `upptime-dev` banners.

```sh
uv run --locked --only-group banners branding/banner-generator/render.py SunshineStream/Sunshine \
    --mode project --output branding/banners/sunshine.png
uv run --locked --only-group banners branding/banner-generator/render.py libvirtualhid \
    --mode project --output branding/banners/libvirtualhid.png
```

## Social profile covers

The [LizardByte cover set](../banners/social/lizardbyte/) includes eight upload files.
Use `social.py` to render the same layouts for any project or organization in the catalog.
The default LizardByte organization covers use the horizontal [logo and wordmark](../logos/logo-wordmark-horizontal.svg).
For a custom label, pass `--name` to typeset it beside the project mark.

| Platform | Export | Dimensions |
| --- | --- | --- |
| [YouTube](https://support.google.com/youtube/answer/10456525) | `youtube.png` | 2560 × 1440 |
| [X](https://help.x.com/en/managing-your-account/how-to-customize-your-profile) | `x.png` | 1500 × 500 |
| [Facebook Page](https://en-gb.facebook.com/business/learn/lessons/facebook-creator-page) | `facebook-page.jpg` | 851 × 315 |
| Facebook Group | `facebook-group.png` | 1920 × 1005, matching the previous cover |
| [Patreon](https://support.patreon.com/hc/en-us/articles/203913369-How-to-change-your-cover-image) | `patreon.png` | 2500 × 625 |
| [Reddit desktop](https://support.reddithelp.com/hc/en-us/articles/15484339588884-Banner) | `reddit.png` | 1080 × 128 |
| [Reddit mobile](https://support.reddithelp.com/hc/en-us/articles/15484339588884-Banner) | `reddit-mobile.png` | 1080 × 128, with a centered layout |
| [Discord](https://support.discord.com/hc/en-us/articles/360028716472-Server-Banners) | `discord.png` | 1920 × 1080, artwork only |

YouTube keeps the wordmark and illustration inside the centered mobile crop. X leaves room for the
profile photo. Discord uses the artwork with a dark, quiet top edge for the server name.
Select individual covers with repeatable `--platform` flags. Use `--art-only` to export the
background and illustration for custom typography.

```sh
uv run --locked --only-group banners branding/banner-generator/social.py LizardByte/.github \
    --output-dir branding/banners/social/lizardbyte
uv run --locked --only-group banners branding/banner-generator/social.py SunshineStream/Sunshine \
    --platform youtube --platform discord --output-dir build/sunshine-social
```

### Patreon membership tiers

The [tier covers](../banners/social/lizardbyte/patreon-tiers/) use the LizardByte wordmark and
show a chip with 4, 8, 16, 32, or 64 cells for Nibble, Byte, Word, Doubleword, or Quadword.
The PNGs use [Patreon's recommended tier dimensions](https://support.patreon.com/hc/en-us/articles/360038982432-How-do-I-size-images-for-Patreon-posts)
of 460 × 200 pixels. Patreon displays the prices in the membership details.

```sh
uv run --locked --only-group banners branding/banner-generator/patreon_tiers.py \
    --output-dir branding/banners/social/lizardbyte/patreon-tiers
```

### Wide organization header

The wide LizardByte header also uses the horizontal wordmark and the glowing footprint.
It's exported at [1800 × 312](../banners/banner.png) and [840 × 146](../banners/banner-840x146.png)
under the existing filenames so links to either size continue to work.

```sh
uv run --locked --only-group banners branding/banner-generator/profile_banner.py \
    --output-dir branding/banners
```

## Release banners

The default mode is `release`. Use `--headline`, `--version` and `--cta` to change the wording.
The version appears exactly as supplied, including a leading `v` if present. Omit it for a single headline.

```sh
uv run --locked --only-group banners branding/banner-generator/render.py Themerr \
    --version v2026.1225.42629 --output build/themerr.png
```

## Optional highlights

Pass changes in release mode or features in project mode. Use `--highlights` with one
quoted string per item, or repeat `--highlight`. These examples use illustrative copy.

```sh
uv run --locked --only-group banners branding/banner-generator/render.py Sunshine --version v1.2.3 \
    --highlights "Faster connections" "Improved HDR support" "Controller fixes" --output build/changes.png

uv run --locked --only-group banners branding/banner-generator/render.py Themerr --mode project \
    --highlight "Manage theme songs" --highlight "Connect to Plex or Jellyfin" --output build/features.png
```

Only the first six manual items are used. Supply each as plain text that fits on one line in the
left column. The list uses one font size throughout, with a minimum of 24 px. The renderer rejects
blank, multiline or overlong items among those six. The bundled font supports Latin text.

## Release notifier

The [shared release notifier](../../.github/workflows/__call-release-notifier.yml) reads the
published release body and includes a versioned PNG in the blog post PR. The blog uses that file
for both `thumbnail` and `share_image`. The post keeps the full release notes.

To preview the same selection locally, pass `--release-notes FILE` with a file inside the
working directory or one of its subdirectories. For notes stored elsewhere, pipe Markdown
to `--release-notes -`. Use this option on its own, without manual highlights.

```sh
uv run --locked --only-group banners branding/banner-generator/render.py Sunshine \
    --version v1.2.3 --release-notes notes.md --output build/preview.png
```

The renderer takes the first six distinct, usable labels from top-level bullets or numbered items under a
`Highlights` or `Release highlights` heading, in order. Emoji around the heading are fine.
Start each item with a short bold label to control the banner wording.

```md
## ✨ Highlights

- **Faster connections.** Full details and links can follow the label.
- **Improved HDR support.** Explain the change here.
```

The first bullet above produces `Faster connections`. The description after the bold text can
be any length. For plain bullets, the renderer takes the opening sentence or label. It drops
Markdown formatting and link targets. It shortens long labels at word boundaries with an ellipsis
and preserves the order in the notes.
Without a usable Highlights section, the standard release layout appears with no bullets.
Sections such as `What's Changed` and `Contributors` stay in the post only.

## Compose your own banner

`--layers DIRECTORY` writes four aligned, text-free PNGs for the selected mode and highlight
count. Use it alone or with `--output`. Stack the files at (0, 0) in this order and draw your
own text on top.

```sh
uv run --locked --only-group banners branding/banner-generator/render.py libvirtualhid \
    --variant dpad --layers build/controller
```

| File | Contents |
| --- | --- |
| `background.png` | Opaque dark background with a pool of project color |
| `art.png` | Transparent right-hand illustration with the glow applied |
| `logo.png` | Transparent, positioned project mark |
| `accents.png` | Dividers, call-to-action bar or bullet markers as applicable. Transparent for a plain project banner. |

```python
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

folder = Path("build/controller")
banner = Image.open(folder / "background.png").convert("RGBA")
for layer in ("art", "logo", "accents"):
    banner.alpha_composite(Image.open(folder / f"{layer}.png"))

font = ImageFont.truetype("branding/banner-generator/fonts/Manrope.ttf", 90)
font.set_variation_by_axes([800])
ImageDraw.Draw(banner).text((66, 305), "New release", font=font, fill="#f8f3e9", anchor="ls")
banner.convert("RGB").save("build/custom.png")
```

The [illustrations](art/) are standalone transparent SVGs. Each uses a square canvas
for the right half. The renderer adds the glow from the alpha channel.

### libvirtualhid artwork

Project and release banners use the exploded D-pad by default. Pass `--variant` to change
the right-hand artwork while keeping the same project logo.

| Artwork | Variant | SVG |
| --- | --- | --- |
| Exploded D-pad (default) | `dpad` | [controller-dpad.svg](art/controller-dpad.svg) |
| Pixel fade | `pixel-fade` | [controller-pixel-fade.svg](art/controller-pixel-fade.svg) |
| Button trails | `button-trails` | [controller-button-trails.svg](art/controller-button-trails.svg) |
| Arrow keys | `arrow-keys` | [arrow-keys.svg](art/arrow-keys.svg) |
| Click ripple | `click-ripple` | [click-ripple.svg](art/click-ripple.svg) |

## Add or change a project

[projects.json](projects.json) holds organization defaults and per-project overrides.
Use lowercase keys. Either a short project name or `owner/repository` works. A new repository
inherits its organization's artwork when called by full name. An unknown short name uses
LizardByte branding. For `owner/.github` the label defaults to the owner.

Set `art` to an SVG basename in [art](art/), `logo` to a local SVG or PNG path relative to this
directory, `accent` to the bar color and `tint` to the background highlight.
Optional `glow` overrides the light color, which defaults to the accent.
Keep local previews in `build/` or another output directory. The notifier stores its images
in the blog repository under `assets/img/banners/releases/<project>/`. It leaves the static
project banners in this repository untouched.

The repository's Python suite includes the [banner tests](../../tests/test_banner_generator.py)
for project lookup, assets, text fit, layer composition and release highlights.

```sh
uv run --locked --only-group test-python python -m pytest
```

## Asset sources

The Themerr waveform and Sunshine orbit were traced from the supplied release banner concept.
The libvirtualhid treatments use the controller concept and the project mark as references.
The other illustrations use project motifs and marks.

| Mark | Source |
| --- | --- |
| Dockle | [LizardByte/dockle](https://github.com/LizardByte/dockle/blob/master/branding/dockle-logo.svg) |
| Jackal | [LizardByte/jackal](https://github.com/LizardByte/jackal/blob/master/example/assets/example/jackal.svg) |
| Koko | [KokoStreamTV/Koko](https://github.com/KokoStreamTV/Koko/blob/master/assets/Koko.svg) |
| libvirtualhid | [LizardByte/libvirtualhid](https://github.com/LizardByte/libvirtualhid/blob/master/libvirtualhid.svg) |
| LizardByte | [Shared SVG](../logos/logo.svg) and [credit](../logos/attribution.md) |
| Sunshine | [SunshineStream/Sunshine](https://github.com/SunshineStream/Sunshine/blob/master/sunshine.svg) |
| Themerr | [Themerr/Themerr](https://github.com/Themerr/Themerr/blob/master/web/images/icon-default.png) |
| tray | [LizardByte/tray](https://github.com/LizardByte/tray/blob/master/tray.svg) |
| XbFoundry | [XbFoundry/.github](https://github.com/XbFoundry/.github/blob/master/branding/XbFoundry-green.svg) |

[Manrope](fonts/Manrope.ttf) is the variable font from
[Jackal](https://github.com/LizardByte/jackal/tree/master/assets/jackal/fonts),
decompressed from WOFF2 to TrueType for Pillow. Its [SIL Open Font License](fonts/OFL-Manrope.txt)
is included.
