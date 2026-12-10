# Third-party media data & open-film credits

`lib/movies/engine/providers/stream/openfilms.js` serves only openly licensed or
public-domain films over direct HTTPS, matched by exact IMDb / TMDB id, after
MovieBox.

## Catalog & pack data

- **Opal** (`com.shiopa.open-cinema` v1.1.0) and the film source packs
  (**Open Film Archive**, **Cobalt / open-films-blender**, **Flint / webtorrent-open-films**,
  **Spruce / blender-animation-shorts**, **Christmas Classics**, **Silent Film Archive**)
  from [mohameodo/shioplug](https://github.com/mohameodo/shioplug) supplied the
  title ↔ IMDb/TMDB id mappings, HTTPS print URLs, pack provenance and measured
  frame dimensions re-implemented in `openfilms.js`.
- Early-cinema prints (*A Trip to the Moon* (1902), *The Great Train Robbery* (1903),
  *The Night Before Christmas* (1905, 1913), *A Trap for Santa Claus* (1909),
  *A Christmas Carol* (1910), *The Adventure of the Wrong Santa Claus* (1914),
  *The Immigrant* (1917), *Nosferatu* (1922), *Cricket on the Hearth* (1923),
  *Steamboat Bill, Jr.* (1928)) are public-domain copies hosted by the
  [Internet Archive](https://archive.org/).

## Blender Foundation open movies — © Blender Foundation, CC BY

The Blender open movies below are **© Blender Foundation** (see individual film
pages at [studio.blender.org/films](https://studio.blender.org/films/)):

| Film | Year | License | Source hosts used |
| --- | --- | --- | --- |
| [Elephants Dream](https://studio.blender.org/films/elephants-dream/) | 2006 | [CC BY 2.5](https://creativecommons.org/licenses/by/2.5/) | download.blender.org (720×405), archive.org (416×240) |
| [Sintel](https://studio.blender.org/films/sintel/) | 2010 | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | archive.org (2048-wide 1080p), webtorrent.io official web seed (1024×436) |
| [Tears of Steel](https://studio.blender.org/films/tears-of-steel/) | 2012 | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | archive.org (1080p), download.blender.org (1280×534 720p) |
| [Cosmos Laundromat: First Cycle](https://studio.blender.org/films/cosmos-laundromat/) | 2015 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | webtorrent.io official web seed (1920×804 1080p) |
| [Glass Half](https://studio.blender.org/films/glass-half/) | 2015 | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | archive.org (1920×1080) |
| [Caminandes: Llamigos](https://studio.blender.org/films/caminandes/) | 2016 | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | archive.org (1920×1080) |
| [Spring](https://studio.blender.org/films/spring/) | 2019 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | archive.org (1146×480) |

No upstream film has been modified by the bot: files are fetched unmodified over
HTTPS from the listed mirrors, and `.movie` appends the creator/license credit
and film page to the delivery caption whenever a candidate carries `credit`.

### Elephants Dream license note

Elephants Dream's `credit` string uses the pack's `© Blender Foundation · CC BY`
label; its original release is under Creative Commons Attribution 2.5
(`https://creativecommons.org/licenses/by/2.5/`), reproduced here for precision.
Cosmos Laundromat was released under CC BY 4.0 (pack label `CC BY`).
