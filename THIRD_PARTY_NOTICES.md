# Third party notices

Direct package metadata at the packaged lockfile versions. Preserve original notices and review transitive dependencies under your corporate OSS process. This list is not a complete legal or vulnerability audit.

| Package | Version | License metadata |
| --- | --- | --- |
| @modelcontextprotocol/sdk | 1.32.2 | MIT |
| @playwright/test | 1.65.2 | Apache-2.0 |
| zod | 4.6.7 | MIT |
| dompurify | 3.5.1 | (MPL-2.0 OR Apache-2.0) |
| lucide-react | 1.61.0 | ISC |
| marked | 18.1.2 | MIT |
| katex | 0.19.1 | MIT |
| mermaid | 12.3.0 | MIT |
| parse5 | 8.0.1 | MIT |
| @jspm/core | 2.1.0 | Apache-2.0 |
| quickjs-emscripten-core | 0.32.0 | MIT |
| @jitl/quickjs-wasmfile-release-sync | 0.32.0 | MIT |
| pg | 8.23.1 | MIT |
| openid-client | 6.8.4 | MIT |
| yaml | 2.9.1 | ISC |
| yauzl | 3.4.0 | MIT |
| yjs | 13.6.33 | MIT |
| csv-parse | 7.0.3 | MIT |
| @types/yauzl | 3.4.0 | MIT |
| @types/pg | 8.23.1 | MIT |
| @types/node | 26.6.6 | MIT |
| react | 19.3.1 | MIT |
| react-dom | 19.3.1 | MIT |
| @types/react | 19.3.0 | MIT |
| @types/react-dom | 19.3.0 | MIT |
| prettier | 3.9.10 | MIT |
| sharp | 0.35.5 | Apache-2.0 |
| typescript | 7.0.2 | Apache-2.0 |
| @types/bun | 1.4.5 | MIT |
| @sinonjs/fake-timers | 15.5.0 | BSD-3-Clause |
| jsdom | 30.1.3 | MIT |
| @types/jsdom | 30.0.0 | MIT |

parse5 8.0.1 was promoted from an existing pinned transitive dependency to a direct runtime dependency for internal-link HTML parsing; its version and transitive entities 8.1.0 remain unchanged. Its original MIT license is retained in third-party-licenses/parse5-LICENSE.

Original available direct-package license texts are included under third-party-licenses/. Transitive packages retain their npm notices. No upstream wiki product or Enterprise Edition source was copied into this repository.

Brand wordmark outlines use a subset of DejaVu Sans glyphs (Bitstream Vera license; DejaVu changes are public domain). The original copyright and license notice is retained in third-party-licenses/dejavu-font-license.txt. No font file is loaded by the app. The original project-specific hexagon-book symbol and workspace icon paths are maintained separately.

The operational server image installs Debian's Git system package for optional local source synchronization. Distribution copyright/license notices remain in `/usr/share/doc/git/copyright`; preserve them when redistributing the image and include the package in the corporate OSS review. Upstream source and license: [git/git](https://github.com/git/git), [COPYING](https://github.com/git/git/blob/master/COPYING).

The local Git adapter uses the existing system Perl executable solely as a fixed file-descriptor `fchdir` launcher before execing Git. Preserve the distribution notices for both system packages; no supplied script, command or external module is evaluated.
The bundled Yjs 13.6.33 MIT copyright and permission notice are preserved verbatim in `third-party-licenses/yjs-LICENSE.txt`.
