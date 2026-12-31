# Third-party notices

Code from others that Talos ships or once held copies of, with its licences. Copied code keeps a header comment naming its
source file and licence. Talos's scheduler, `apps/chronos`, has its own [`LICENSE`](apps/chronos/LICENSE) (MIT); where it came
from is in [`apps/chronos/PROVENANCE.md`](apps/chronos/PROVENANCE.md).

## Programs bundled inside the prebuilt Mac app

`Talos.app` from a release carries these in `Contents/Helpers` (python in `Contents/Resources/python`), so a Mac with nothing installed can run Talos. The pinned versions
and sha256 checks are in `apps/desktop/scripts/bundle-tools.sh`; each licence text is also inside the app, in
`Contents/Resources/licenses`. They are signed with the app's identity and notarized with it.

| Program  | Version | Upstream                                     | Licence                                                                                           |
| -------- | ------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| bun      | 1.4.4   | github.com/oven-sh/bun                       | MIT                                                                                               |
| tmux     | 3.8     | github.com/tmux/tmux                         | ISC                                                                                               |
| libevent | 2.1.13  | github.com/libevent/libevent                 | BSD 3-clause (linked statically into tmux)                                                        |
| utf8proc | 2.12.0  | github.com/JuliaStrings/utf8proc             | MIT (linked statically into tmux)                                                                 |
| python   | 3.12.16 | github.com/astral-sh/python-build-standalone | PSF-2.0; the libraries linked into it keep their own licences, in the app's `licenses/python.txt` |

## Sources no longer vendored

These upstream files were once copied into `third_party/` for reference and have been removed from the repository. The
attribution rows stay, and each licence text is kept here in full.

| Former path                         | Upstream                                                                          | Licence                                     |
| ----------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------- |
| `openclaw/external-content.ts`      | github.com/openclaw/openclaw `src/security/external-content.ts` @ `c57ad9ae`      | MIT, Copyright (c) 2026 OpenClaw Foundation |
| `openclaw/mcp-events-protocol.ts`   | github.com/openclaw/openclaw `extensions/mcp-events/src/protocol.ts` @ `c57ad9ae` | MIT, Copyright (c) 2026 OpenClaw Foundation |
| `openclaw/mcp-relay-service.ts`     | github.com/openclaw/openclaw `extensions/mcp-relay/src/service.ts` @ `c57ad9ae`   | MIT, Copyright (c) 2026 OpenClaw Foundation |
| `hermes/voice_live.py`              | github.com/NousResearch/hermes-agent `tools/voice_live.py` @ `8e88790c`           | MIT, Copyright (c) 2025 Nous Research       |
| `hermes/webhook.py`                 | github.com/NousResearch/hermes-agent `gateway/platforms/webhook.py` @ `8e88790c`  | MIT, Copyright (c) 2025 Nous Research       |
| `claude-plugins/telegram-server.ts` | Claude Code official Telegram channel plugin 0.0.7, `server.ts`                   | Apache-2.0                                  |
| `claude-plugins/fakechat-server.ts` | Claude Code official `fakechat` example plugin, `server.ts`                       | Apache-2.0                                  |

### OpenClaw licence (MIT)

```text
MIT License

Copyright (c) 2026 OpenClaw Foundation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Hermes licence (MIT)

```text
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### T3 Code licence (MIT)

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Claude Code plugins licence (Apache-2.0)

```text

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright 2026 Anthropic, PBC

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

## Icon set (apps/web)

| Package      | Upstream                       | Version | Licence                                                                                                                                                                                                                                                 |
| ------------ | ------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lucide-react | github.com/lucide-icons/lucide | 1.56.0  | ISC, Copyright (c) 2026 Lucide Icons and Contributors; npm dependency, 60 glyphs used for thread icons; the full licence text (ISC, plus the MIT text for the icons derived from Feather) is under "npm packages bundled into apps/web and apps/mobile" |

## Fonts (apps/web)

| Package                               | Upstream                           | Version | Licence                                                                                                                                                                |
| ------------------------------------- | ---------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| @fontsource-variable/cinzel           | github.com/NDISCOVER/Cinzel        | 5.3.0   | SIL OFL 1.1, Copyright 2020 The Cinzel Project Authors; npm dependency, bundled into the web app                                                                       |
| @fontsource-variable/inter            | github.com/rsms/inter              | 5.3.0   | SIL OFL 1.1, Copyright 2016 The Inter Project Authors; npm dependency, bundled into the web app                                                                        |
| Cinzel and Inter (TrueType, variable) | github.com/google/fonts (ofl/)     | 2020-24 | SIL OFL 1.1, same authors as the two rows above; also bundled in the Mac app for its setup screens (apps/desktop/Resources/onboarding) and in the iPhone app's widgets |
| @fontsource-variable/jetbrains-mono   | github.com/JetBrains/JetBrainsMono | 5.3.0   | SIL OFL 1.1, Copyright 2020 The JetBrains Mono Project Authors; npm dependency, bundled into the web app                                                               |

The three fonts reach users as `.woff2` files in the web build. Each package's own `LICENSE` is the SIL Open Font License,
Version 1.1, with the copyright line shown in the table; the licence text is the same in all three and is kept here in full.

```text
-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

<!-- BEGIN bundled-npm (generated by scripts/third-party-web.ts; do not edit by hand) -->

## npm packages bundled into apps/web and apps/mobile

Generated by `node scripts/third-party-web.ts --write` after a web build: the list is every package the build's source
maps point into, plus Tailwind (its preflight reset is inlined into the CSS) and the production dependencies of
`apps/mobile`. Each licence text is copied verbatim from the package's own licence file. Texts that differ only in the
copyright line are kept once; every package's own copyright line is listed with it.

### Licence text 1 (MIT)

- `@capacitor/core` 8.5.3: Copyright (c) 2017-present Drifty Co.
- `@capacitor/ios` 8.5.3: Copyright (c) 2017-present Drifty Co.
- `@floating-ui/core` 1.8.0: Copyright (c) 2021-present Floating UI contributors
- `@floating-ui/dom` 1.8.0: Copyright (c) 2021-present Floating UI contributors
- `@floating-ui/react-dom` 2.1.9: Copyright (c) 2021-present Floating UI contributors
- `@floating-ui/utils` 0.2.12: Copyright (c) 2021-present Floating UI contributors
- `@radix-ui/primitive` 1.2.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-collection` 1.2.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-compose-refs` 1.1.5: Copyright (c) 2022 WorkOS
- `@radix-ui/react-context` 1.3.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-dialog` 1.3.1: Copyright (c) 2022 WorkOS
- `@radix-ui/react-direction` 1.2.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-dismissable-layer` 1.2.1: Copyright (c) 2022 WorkOS
- `@radix-ui/react-focus-guards` 1.2.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-focus-scope` 1.3.1: Copyright (c) 2022 WorkOS
- `@radix-ui/react-id` 1.1.4: Copyright (c) 2022 WorkOS
- `@radix-ui/react-popover` 1.3.1: Copyright (c) 2022 WorkOS
- `@radix-ui/react-popper` 1.4.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-portal` 1.2.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-presence` 1.1.11: Copyright (c) 2022 WorkOS
- `@radix-ui/react-primitive` 2.2.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-roving-focus` 1.2.1: Copyright (c) 2022 WorkOS
- `@radix-ui/react-slot` 1.5.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-switch` 1.4.1: Copyright (c) 2022 WorkOS
- `@radix-ui/react-tabs` 1.2.1: Copyright (c) 2022 WorkOS
- `@radix-ui/react-toast` 1.3.1: Copyright (c) 2022 WorkOS
- `@radix-ui/react-use-callback-ref` 1.1.5: Copyright (c) 2022 WorkOS
- `@radix-ui/react-use-controllable-state` 1.3.0: Copyright (c) 2022 WorkOS
- `@radix-ui/react-use-effect-event` 0.0.5: Copyright (c) 2022 WorkOS
- `@radix-ui/react-use-is-hydrated` 0.1.3: Copyright (c) 2022 WorkOS
- `@radix-ui/react-use-layout-effect` 1.1.4: Copyright (c) 2022 WorkOS
- `@radix-ui/react-use-size` 1.1.5: Copyright (c) 2022 WorkOS
- `@radix-ui/react-visually-hidden` 1.2.13: Copyright (c) 2022 WorkOS
- `@simplewebauthn/browser` 14.0.0: Copyright (c) 2020 Matthew Miller
- `aria-hidden` 1.2.6: Copyright (c) 2017 Anton Korzunov
- `clsx` 2.1.1: Copyright (c) Luke Edwards <luke.edwards05@gmail.com> (lukeed.com)
- `react` 19.3.1: Copyright (c) Meta Platforms, Inc. and affiliates.
- `react-dom` 19.3.1: Copyright (c) Meta Platforms, Inc. and affiliates.
- `react-remove-scroll` 2.7.2: Copyright (c) 2017 Anton Korzunov
- `react-router` 8.5.1: Copyright (c) React Training LLC 2015-2019; Copyright (c) Remix Software Inc. 2020-2021; Copyright (c) Shopify Inc. 2022-2023
- `scheduler` 0.28.0: Copyright (c) Meta Platforms, Inc. and affiliates.
- `tailwind-merge` 3.7.0: Copyright (c) 2021 Dany Castillo
- `tailwindcss` 4.3.3: Copyright (c) Tailwind Labs, Inc.
- `use-callback-ref` 1.3.3: Copyright (c) 2017 Anton Korzunov
- `use-sidecar` 1.1.3: Copyright (c) 2017 Anton Korzunov
- `zod` 4.6.7: Copyright (c) 2025 Colin McDonnell
- `zustand` 5.0.16: Copyright (c) 2019 Paul Henschel

```text
MIT License

Copyright (c) 2017-present Drifty Co.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Licence text 2 (MIT)

- `@capacitor/haptics` 8.0.2: Copyright 2020-present Ionic
- `@capacitor/keyboard` 8.0.6: Copyright 2020-present Ionic

```text
Copyright 2020-present Ionic
https://ionic.io

MIT License

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### Licence text 3 (MIT)

- `@xterm/addon-fit` 0.10.0: Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
- `@xterm/xterm` 5.5.0: Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js); Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com); Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)
- `error-stack-parser` 2.1.4: Copyright (c) 2017 Eric Wendelin and other contributors
- `linkify-it` 6.1.0: Copyright (c) 2015 Vitaly Puzrin.
- `markdown-it` 15.0.3: Copyright (c) 2014 Vitaly Puzrin, Alex Kocharin.
- `punycode.js` 2.3.1: Copyright Mathias Bynens <https://mathiasbynens.be/>
- `stackframe` 1.3.4: Copyright (c) 2017 Eric Wendelin and other contributors
- `uc.micro` 3.0.0: Copyright Mathias Bynens <https://mathiasbynens.be/>
- `workbox-core` 7.4.1: Copyright 2018 Google LLC
- `workbox-precaching` 7.4.1: Copyright 2018 Google LLC
- `workbox-routing` 7.4.1: Copyright 2018 Google LLC
- `workbox-strategies` 7.4.1: Copyright 2018 Google LLC

```text
Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Licence text 4 (Apache-2.0, (MPL-2.0 OR Apache-2.0))

- `canonicalize` 5.1.0
- `dompurify` 3.5.1

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

### Licence text 5 (Apache-2.0)

- `class-variance-authority` 0.7.1: Copyright 2022 Joe Bell

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   Copyright 2022 Joe Bell

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

### Licence text 6 (BSD-2-Clause)

- `entities` 8.1.0: Copyright (c) Felix Böhm

```text
Copyright (c) Felix Böhm
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

THIS IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS,
EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### Licence text 7 (ISC)

- `idb` 8.0.4: Copyright (c) 2016, Jake Archibald <jaffathecake@gmail.com>

```text
ISC License (ISC)
Copyright (c) 2016, Jake Archibald <jaffathecake@gmail.com>

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### Licence text 8 (ISC)

- `lucide-react` 1.56.0: Copyright (c) 2026 Lucide Icons and Contributors; Copyright (c) 2013-present Cole Bemis

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Licence text 9 (MIT)

- `mdurl` 2.1.0: Copyright (c) 2015 Vitaly Puzrin, Alex Kocharin.; Copyright Joyent, Inc. and other Node contributors. All rights reserved.

```text
Copyright (c) 2015 Vitaly Puzrin, Alex Kocharin.

Permission is hereby granted, free of charge, to any person
obtaining a copy of this software and associated documentation
files (the "Software"), to deal in the Software without
restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

--------------------------------------------------------------------------------

.parse() is based on Joyent's node.js `url` code:

Copyright Joyent, Inc. and other Node contributors. All rights reserved.
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.
```

### Licence text 10 (Apache-2.0)

- `pdfjs-dist` 6.5.438: Copyright 2024 Mozilla Foundation

```text

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS
```

### Licence text 11 (MIT)

- `pele` 1.8.0: Copyright (c) 2026 kepano; Copyright (c) 2026 Lucide Icons and Contributors

```text
MIT License

Copyright (c) 2026 kepano

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

The reset icon of the zoom controls is "rotate-ccw" from Lucide v1.14.0
(https://lucide.dev), under the ISC License:

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### Licence text 12 (MIT)

- `temml` 0.14.0: Copyright (c) 2020 Ron Kok
- `ulid` 3.0.2: Copyright (c) 2017 Alizain Feerasta

```text
The MIT License (MIT)

Copyright (c) 2020 Ron Kok

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Licence text 13 (MIT)

- `three` 0.187.0: Copyright © 2010-2026 three.js authors

```text
The MIT License

Copyright © 2010-2026 three.js authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Licence text 14 (0BSD)

- `tslib` 2.8.1: Copyright (c) Microsoft Corporation.

```text
Copyright (c) Microsoft Corporation.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
```

### PDF.js character maps and fonts

`cmaps/LICENSE`

```text
%%Copyright: -----------------------------------------------------------
%%Copyright: Copyright 1990-2009 Adobe Systems Incorporated.
%%Copyright: All rights reserved.
%%Copyright:
%%Copyright: Redistribution and use in source and binary forms, with or
%%Copyright: without modification, are permitted provided that the
%%Copyright: following conditions are met:
%%Copyright:
%%Copyright: Redistributions of source code must retain the above
%%Copyright: copyright notice, this list of conditions and the following
%%Copyright: disclaimer.
%%Copyright:
%%Copyright: Redistributions in binary form must reproduce the above
%%Copyright: copyright notice, this list of conditions and the following
%%Copyright: disclaimer in the documentation and/or other materials
%%Copyright: provided with the distribution.
%%Copyright:
%%Copyright: Neither the name of Adobe Systems Incorporated nor the names
%%Copyright: of its contributors may be used to endorse or promote
%%Copyright: products derived from this software without specific prior
%%Copyright: written permission.
%%Copyright:
%%Copyright: THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND
%%Copyright: CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
%%Copyright: INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
%%Copyright: MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
%%Copyright: DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR
%%Copyright: CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
%%Copyright: SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT
%%Copyright: NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
%%Copyright: LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
%%Copyright: HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
%%Copyright: CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR
%%Copyright: OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
%%Copyright: SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
%%Copyright: -----------------------------------------------------------
```

`standard_fonts/LICENSE_FOXIT`

```text
// Copyright 2014 PDFium Authors. All rights reserved.
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are
// met:
//
//    * Redistributions of source code must retain the above copyright
// notice, this list of conditions and the following disclaimer.
//    * Redistributions in binary form must reproduce the above
// copyright notice, this list of conditions and the following disclaimer
// in the documentation and/or other materials provided with the
// distribution.
//    * Neither the name of Google Inc. nor the names of its
// contributors may be used to endorse or promote products derived from
// this software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
// "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
// LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
// A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
// OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
// SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
// LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
// DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
// THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
// (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
// OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

`standard_fonts/LICENSE_LIBERATION`

```text
LICENSE AGREEMENT AND LIMITED PRODUCT WARRANTY
LIBERATION FONT SOFTWARE

This agreement governs the use of the Software and any updates to the Software, regardless of the delivery mechanism. Subject to the following terms, Red Hat, Inc. ("Red Hat") grants to the user ("Client") a license to this work pursuant to the GNU General Public License v.2 with the exceptions set forth below and such other terms as are set forth in this End User License Agreement.

 1. The Software and License Exception. LIBERATION font software  (the "Software") consists of TrueType-OpenType formatted font software for rendering LIBERATION typefaces in sans-serif, serif, and monospaced character styles. You are licensed to use, modify, copy, and distribute the Software pursuant to the GNU General Public License v.2 with the following exceptions:

  (a) As a special exception, if you create a document which uses this font, and embed this font or unaltered portions of this font into the document, this font does not by itself cause the resulting document to be covered by the GNU General Public License. This exception does not however invalidate any other reasons why the document might be covered by the GNU General Public License. If you modify this font, you may extend this exception to your version of the font, but you are not obligated to do so. If you do not wish to do so, delete this exception statement from your version.

  (b) As a further exception, any distribution of the object code of the Software in a physical product must provide you the right to access and modify the source code for the Software and to reinstall that modified version of the Software in object code form on the same physical product on which you received it.

 2. Intellectual Property Rights. The Software and each of its components, including the source code, documentation, appearance, structure and organization are owned by Red Hat and others and are protected under copyright and other laws. Title to the Software and any component, or to any copy, modification, or merged portion shall remain with the aforementioned, subject to the applicable license. The "LIBERATION" trademark is a trademark of Red Hat, Inc. in the U.S. and other countries. This agreement does not permit Client to distribute modified versions of the Software using Red Hat's trademarks. If Client makes a redistribution of a modified version of the Software, then Client must modify the files names to remove any reference to the Red Hat trademarks and must not use the Red Hat trademarks in any way to reference or promote the modified Software.

 3. Limited Warranty. To the maximum extent permitted under applicable law, the Software is provided and licensed "as is" without warranty of any kind, expressed or implied, including the implied warranties of merchantability, non-infringement or fitness for a particular purpose. Red Hat does not warrant that the functions contained in the Software will meet Client's requirements or that the operation of the Software will be entirely error free or appear precisely as described in the accompanying documentation.

 4. Limitation of Remedies and Liability. To the maximum extent permitted by applicable law, Red Hat or any Red Hat authorized dealer will not be liable to Client for any incidental or consequential damages, including lost profits or lost savings arising out of the use or inability to use the Software, even if Red Hat or such dealer has been advised of the possibility of such damages.

 5. General. If any provision of this agreement is held to be unenforceable, that shall not affect the enforceability of the remaining provisions. This agreement shall be governed by the laws of the State of North Carolina and of the United States, without regard to any conflict of laws provisions, except that the United Nations Convention on the International Sale of Goods shall not apply.
Copyright © 2007-2011 Red Hat, Inc. All rights reserved. LIBERATION is a trademark of Red Hat, Inc.

------------------------------------------------------------------------------

The text of the GNU General Public License, version 2, referenced above:

		    GNU GENERAL PUBLIC LICENSE
		       Version 2, June 1991

 Copyright (C) 1989, 1991 Free Software Foundation, Inc.,
 51 Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA
 Everyone is permitted to copy and distribute verbatim copies
 of this license document, but changing it is not allowed.

			    Preamble

  The licenses for most software are designed to take away your
freedom to share and change it.  By contrast, the GNU General Public
License is intended to guarantee your freedom to share and change free
software--to make sure the software is free for all its users.  This
General Public License applies to most of the Free Software
Foundation's software and to any other program whose authors commit to
using it.  (Some other Free Software Foundation software is covered by
the GNU Lesser General Public License instead.)  You can apply it to
your programs, too.

  When we speak of free software, we are referring to freedom, not
price.  Our General Public Licenses are designed to make sure that you
have the freedom to distribute copies of free software (and charge for
this service if you wish), that you receive source code or can get it
if you want it, that you can change the software or use pieces of it
in new free programs; and that you know you can do these things.

  To protect your rights, we need to make restrictions that forbid
anyone to deny you these rights or to ask you to surrender the rights.
These restrictions translate to certain responsibilities for you if you
distribute copies of the software, or if you modify it.

  For example, if you distribute copies of such a program, whether
gratis or for a fee, you must give the recipients all the rights that
you have.  You must make sure that they, too, receive or can get the
source code.  And you must show them these terms so they know their
rights.

  We protect your rights with two steps: (1) copyright the software, and
(2) offer you this license which gives you legal permission to copy,
distribute and/or modify the software.

  Also, for each author's protection and ours, we want to make certain
that everyone understands that there is no warranty for this free
software.  If the software is modified by someone else and passed on, we
want its recipients to know that what they have is not the original, so
that any problems introduced by others will not reflect on the original
authors' reputations.

  Finally, any free program is threatened constantly by software
patents.  We wish to avoid the danger that redistributors of a free
program will individually obtain patent licenses, in effect making the
program proprietary.  To prevent this, we have made it clear that any
patent must be licensed for everyone's free use or not licensed at all.

  The precise terms and conditions for copying, distribution and
modification follow.

		    GNU GENERAL PUBLIC LICENSE
   TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION

  0. This License applies to any program or other work which contains
a notice placed by the copyright holder saying it may be distributed
under the terms of this General Public License.  The "Program", below,
refers to any such program or work, and a "work based on the Program"
means either the Program or any derivative work under copyright law:
that is to say, a work containing the Program or a portion of it,
either verbatim or with modifications and/or translated into another
language.  (Hereinafter, translation is included without limitation in
the term "modification".)  Each licensee is addressed as "you".

Activities other than copying, distribution and modification are not
covered by this License; they are outside its scope.  The act of
running the Program is not restricted, and the output from the Program
is covered only if its contents constitute a work based on the
Program (independent of having been made by running the Program).
Whether that is true depends on what the Program does.

  1. You may copy and distribute verbatim copies of the Program's
source code as you receive it, in any medium, provided that you
conspicuously and appropriately publish on each copy an appropriate
copyright notice and disclaimer of warranty; keep intact all the
notices that refer to this License and to the absence of any warranty;
and give any other recipients of the Program a copy of this License
along with the Program.

You may charge a fee for the physical act of transferring a copy, and
you may at your option offer warranty protection in exchange for a fee.

  2. You may modify your copy or copies of the Program or any portion
of it, thus forming a work based on the Program, and copy and
distribute such modifications or work under the terms of Section 1
above, provided that you also meet all of these conditions:

    a) You must cause the modified files to carry prominent notices
    stating that you changed the files and the date of any change.

    b) You must cause any work that you distribute or publish, that in
    whole or in part contains or is derived from the Program or any
    part thereof, to be licensed as a whole at no charge to all third
    parties under the terms of this License.

    c) If the modified program normally reads commands interactively
    when run, you must cause it, when started running for such
    interactive use in the most ordinary way, to print or display an
    announcement including an appropriate copyright notice and a
    notice that there is no warranty (or else, saying that you provide
    a warranty) and that users may redistribute the program under
    these conditions, and telling the user how to view a copy of this
    License.  (Exception: if the Program itself is interactive but
    does not normally print such an announcement, your work based on
    the Program is not required to print an announcement.)

These requirements apply to the modified work as a whole.  If
identifiable sections of that work are not derived from the Program,
and can be reasonably considered independent and separate works in
themselves, then this License, and its terms, do not apply to those
sections when you distribute them as separate works.  But when you
distribute the same sections as part of a whole which is a work based
on the Program, the distribution of the whole must be on the terms of
this License, whose permissions for other licensees extend to the
entire whole, and thus to each and every part regardless of who wrote it.

Thus, it is not the intent of this section to claim rights or contest
your rights to work written entirely by you; rather, the intent is to
exercise the right to control the distribution of derivative or
collective works based on the Program.

In addition, mere aggregation of another work not based on the Program
with the Program (or with a work based on the Program) on a volume of
a storage or distribution medium does not bring the other work under
the scope of this License.

  3. You may copy and distribute the Program (or a work based on it,
under Section 2) in object code or executable form under the terms of
Sections 1 and 2 above provided that you also do one of the following:

    a) Accompany it with the complete corresponding machine-readable
    source code, which must be distributed under the terms of Sections
    1 and 2 above on a medium customarily used for software interchange; or,

    b) Accompany it with a written offer, valid for at least three
    years, to give any third party, for a charge no more than your
    cost of physically performing source distribution, a complete
    machine-readable copy of the corresponding source code, to be
    distributed under the terms of Sections 1 and 2 above on a medium
    customarily used for software interchange; or,

    c) Accompany it with the information you received as to the offer
    to distribute corresponding source code.  (This alternative is
    allowed only for noncommercial distribution and only if you
    received the program in object code or executable form with such
    an offer, in accord with Subsection b above.)

The source code for a work means the preferred form of the work for
making modifications to it.  For an executable work, complete source
code means all the source code for all modules it contains, plus any
associated interface definition files, plus the scripts used to
control compilation and installation of the executable.  However, as a
special exception, the source code distributed need not include
anything that is normally distributed (in either source or binary
form) with the major components (compiler, kernel, and so on) of the
operating system on which the executable runs, unless that component
itself accompanies the executable.

If distribution of executable or object code is made by offering
access to copy from a designated place, then offering equivalent
access to copy the source code from the same place counts as
distribution of the source code, even though third parties are not
compelled to copy the source along with the object code.

  4. You may not copy, modify, sublicense, or distribute the Program
except as expressly provided under this License.  Any attempt
otherwise to copy, modify, sublicense or distribute the Program is
void, and will automatically terminate your rights under this License.
However, parties who have received copies, or rights, from you under
this License will not have their licenses terminated so long as such
parties remain in full compliance.

  5. You are not required to accept this License, since you have not
signed it.  However, nothing else grants you permission to modify or
distribute the Program or its derivative works.  These actions are
prohibited by law if you do not accept this License.  Therefore, by
modifying or distributing the Program (or any work based on the
Program), you indicate your acceptance of this License to do so, and
all its terms and conditions for copying, distributing or modifying
the Program or works based on it.

  6. Each time you redistribute the Program (or any work based on the
Program), the recipient automatically receives a license from the
original licensor to copy, distribute or modify the Program subject to
these terms and conditions.  You may not impose any further
restrictions on the recipients' exercise of the rights granted herein.
You are not responsible for enforcing compliance by third parties to
this License.

  7. If, as a consequence of a court judgment or allegation of patent
infringement or for any other reason (not limited to patent issues),
conditions are imposed on you (whether by court order, agreement or
otherwise) that contradict the conditions of this License, they do not
excuse you from the conditions of this License.  If you cannot
distribute so as to satisfy simultaneously your obligations under this
License and any other pertinent obligations, then as a consequence you
may not distribute the Program at all.  For example, if a patent
license would not permit royalty-free redistribution of the Program by
all those who receive copies directly or indirectly through you, then
the only way you could satisfy both it and this License would be to
refrain entirely from distribution of the Program.

If any portion of this section is held invalid or unenforceable under
any particular circumstance, the balance of the section is intended to
apply and the section as a whole is intended to apply in other
circumstances.

It is not the purpose of this section to induce you to infringe any
patents or other property right claims or to contest validity of any
such claims; this section has the sole purpose of protecting the
integrity of the free software distribution system, which is
implemented by public license practices.  Many people have made
generous contributions to the wide range of software distributed
through that system in reliance on consistent application of that
system; it is up to the author/donor to decide if he or she is willing
to distribute software through any other system and a licensee cannot
impose that choice.

This section is intended to make thoroughly clear what is believed to
be a consequence of the rest of this License.

  8. If the distribution and/or use of the Program is restricted in
certain countries either by patents or by copyrighted interfaces, the
original copyright holder who places the Program under this License
may add an explicit geographical distribution limitation excluding
those countries, so that distribution is permitted only in or among
countries not thus excluded.  In such case, this License incorporates
the limitation as if written in the body of this License.

  9. The Free Software Foundation may publish revised and/or new versions
of the General Public License from time to time.  Such new versions will
be similar in spirit to the present version, but may differ in detail to
address new problems or concerns.

Each version is given a distinguishing version number.  If the Program
specifies a version number of this License which applies to it and "any
later version", you have the option of following the terms and conditions
either of that version or of any later version published by the Free
Software Foundation.  If the Program does not specify a version number of
this License, you may choose any version ever published by the Free Software
Foundation.

  10. If you wish to incorporate parts of the Program into other free
programs whose distribution conditions are different, write to the author
to ask for permission.  For software which is copyrighted by the Free
Software Foundation, write to the Free Software Foundation; we sometimes
make exceptions for this.  Our decision will be guided by the two goals
of preserving the free status of all derivatives of our free software and
of promoting the sharing and reuse of software generally.

			    NO WARRANTY

  11. BECAUSE THE PROGRAM IS LICENSED FREE OF CHARGE, THERE IS NO WARRANTY
FOR THE PROGRAM, TO THE EXTENT PERMITTED BY APPLICABLE LAW.  EXCEPT WHEN
OTHERWISE STATED IN WRITING THE COPYRIGHT HOLDERS AND/OR OTHER PARTIES
PROVIDE THE PROGRAM "AS IS" WITHOUT WARRANTY OF ANY KIND, EITHER EXPRESSED
OR IMPLIED, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE.  THE ENTIRE RISK AS
TO THE QUALITY AND PERFORMANCE OF THE PROGRAM IS WITH YOU.  SHOULD THE
PROGRAM PROVE DEFECTIVE, YOU ASSUME THE COST OF ALL NECESSARY SERVICING,
REPAIR OR CORRECTION.

  12. IN NO EVENT UNLESS REQUIRED BY APPLICABLE LAW OR AGREED TO IN WRITING
WILL ANY COPYRIGHT HOLDER, OR ANY OTHER PARTY WHO MAY MODIFY AND/OR
REDISTRIBUTE THE PROGRAM AS PERMITTED ABOVE, BE LIABLE TO YOU FOR DAMAGES,
INCLUDING ANY GENERAL, SPECIAL, INCIDENTAL OR CONSEQUENTIAL DAMAGES ARISING
OUT OF THE USE OR INABILITY TO USE THE PROGRAM (INCLUDING BUT NOT LIMITED
TO LOSS OF DATA OR DATA BEING RENDERED INACCURATE OR LOSSES SUSTAINED BY
YOU OR THIRD PARTIES OR A FAILURE OF THE PROGRAM TO OPERATE WITH ANY OTHER
PROGRAMS), EVEN IF SUCH HOLDER OR OTHER PARTY HAS BEEN ADVISED OF THE
POSSIBILITY OF SUCH DAMAGES.

		     END OF TERMS AND CONDITIONS

	    How to Apply These Terms to Your New Programs

  If you develop a new program, and you want it to be of the greatest
possible use to the public, the best way to achieve this is to make it
free software which everyone can redistribute and change under these terms.

  To do so, attach the following notices to the program.  It is safest
to attach them to the start of each source file to most effectively
convey the exclusion of warranty; and each file should have at least
the "copyright" line and a pointer to where the full notice is found.

    <one line to give the program's name and a brief idea of what it does.>
    Copyright (C) <year>  <name of author>

    This program is free software; you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation; either version 2 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License along
    with this program; if not, write to the Free Software Foundation, Inc.,
    51 Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA.

Also add information on how to contact you by electronic and paper mail.

If the program is interactive, make it output a short notice like this
when it starts in an interactive mode:

    Gnomovision version 69, Copyright (C) year name of author
    Gnomovision comes with ABSOLUTELY NO WARRANTY; for details type `show w'.
    This is free software, and you are welcome to redistribute it
    under certain conditions; type `show c' for details.

The hypothetical commands `show w' and `show c' should show the appropriate
parts of the General Public License.  Of course, the commands you use may
be called something other than `show w' and `show c'; they could even be
mouse-clicks or menu items--whatever suits your program.

You should also get your employer (if you work as a programmer) or your
school, if any, to sign a "copyright disclaimer" for the program, if
necessary.  Here is a sample; alter the names:

  Yoyodyne, Inc., hereby disclaims all copyright interest in the program
  `Gnomovision' (which makes passes at compilers) written by James Hacker.

  <signature of Ty Coon>, 1 April 1989
  Ty Coon, President of Vice

This General Public License does not permit incorporating your program into
proprietary programs.  If your program is a subroutine library, you may
consider it more useful to permit linking proprietary applications with the
library.  If this is what you want to do, use the GNU Lesser General
Public License instead of this License.
```

### No licence file in the package

- `react-remove-scroll-bar` 2.3.8: package.json says `MIT`

<!-- END bundled-npm -->

## Math rendering (apps/web)

| Package | Upstream                | Version | Licence                                                                                                                          |
| ------- | ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| temml   | github.com/ronkok/Temml | 0.14.0  | MIT, Copyright (c) 2020 Ron Kok; npm dependency, turns `$...$` TeX in agent text into MathML (no fonts, loaded on first formula) |

## Emoji shortcodes (apps/web)

| Package | Upstream                 | Version | Licence                                                                                                                                                                                                                              |
| ------- | ------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| gemoji  | github.com/wooorm/gemoji | 8.1.0   | MIT, Copyright (c) 2014 Titus Wormer; data from github/gemoji, MIT, Copyright (c) 2019 GitHub, Inc. (full text below); its name-to-emoji list vendored as `apps/web/src/lib/emoji-shortcodes.json`, so `:rocket:` shows as the emoji |

## QR codes (apps/bridge)

| Package | Upstream            | Version | Licence                                                                         |
| ------- | ------------------- | ------- | ------------------------------------------------------------------------------- |
| uqr     | github.com/unjs/uqr | 0.1.3   | MIT; npm dependency, draws the QR code `talos-app enroll` prints under the link |

## Browser install (apps/bridge)

| Package             | Upstream                                           | Version | Licence                                                                                                                                              |
| ------------------- | -------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| @puppeteer/browsers | github.com/puppeteer/puppeteer `packages/browsers` | 3.3.1   | Apache-2.0; npm dependency, downloads the Chrome for Testing build the browser panel installs (the bridge unpacks and checks it itself); not bundled |
| yargs               | github.com/yargs/yargs                             | 18.2.1  | MIT; npm dependency of @puppeteer/browsers (its command line, not used by the bridge)                                                                |
| modern-tar          | github.com/ayuhito/modern-tar                      | 0.8.7   | MIT, Copyright (c) 2025 Ayuhito; npm dependency of @puppeteer/browsers (tar archives, not used for the zip the bridge installs)                      |

## Browser tools (apps/bridge)

| Package         | Upstream                            | Version                 | Licence                                                                                                 |
| --------------- | ----------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------- |
| @playwright/mcp | github.com/microsoft/playwright-mcp | 0.0.88                  | Apache-2.0, Copyright (c) Microsoft Corporation; npm dependency, the agent's browser tools; not bundled |
| playwright      | github.com/microsoft/playwright     | 1.67.0-alpha-2026-12-17 | Apache-2.0; npm dependency of @playwright/mcp                                                           |
| playwright-core | github.com/microsoft/playwright     | 1.67.0-alpha-2026-12-17 | Apache-2.0; npm dependency of @playwright/mcp                                                           |

## Swift dependencies (apps/desktop)

| Package   | Upstream                           | Version | Licence                                                                                       |
| --------- | ---------------------------------- | ------- | --------------------------------------------------------------------------------------------- |
| SwiftTerm | github.com/migueldeicaza/SwiftTerm | 1.99.1  | MIT, Copyright (c) Miguel de Icaza and the xterm.js authors; fetched by SwiftPM, not vendored |

## Adapted code

| Path                                                                 | Upstream                                                                                                                                                                                                                | Licence                                     |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `packages/protocol/src/untrusted.ts`                                 | OpenClaw `src/security/external-content.ts` (marker folding, special-token list, sanitizing approach); no longer vendored                                                                                               | MIT, Copyright (c) 2026 OpenClaw Foundation |
| `apps/web/src/lib/markdownChunks.ts`                                 | github.com/pingdotgg/t3code `packages/shared/src/markdownChunks.ts` @ `a22a4f9b`                                                                                                                                        | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/lib/announce.ts`                                       | github.com/pingdotgg/t3code `apps/web/src/lib/announce.ts` @ `a22a4f9b`                                                                                                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/ThreadFileDrop.tsx`                   | github.com/pingdotgg/t3code `apps/web/src/components/chat/workspaceFileDrop.ts` (drag handlers; row behaviour after `Sidebar.tsx`, `sidebar/SidebarThreadRow.tsx`) @ `b5f6e1c8`                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/FilePasswordPrompt.tsx`               | github.com/pingdotgg/t3code `apps/web/src/components/files/FilePasswordPrompt.tsx` @ `0404f700`                                                                                                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/composer/mentionTrigger.ts`                   | github.com/pingdotgg/t3code `packages/shared/src/composerTrigger.ts`, `apps/web/src/composer-logic.ts` (the `@` trigger, text replacement) @ `b5f6e1c8`                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `packages/protocol/src/sdk-host.ts`                                  | github.com/pingdotgg/t3code `packages/contracts/src/orchestrationV2.ts` (turn items), `providerPolicy.ts` (approval decision) @ `a22a4f9b`                                                                              | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/readiness-account.ts`                               | github.com/pingdotgg/t3code `apps/server/src/provider/ClaudeProvider.ts` (auth status, subscription label and initialization probe), `Drivers/ClaudeHome.ts` (managed MCP) @ `a22a4f9b`                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/auth-expiry.ts`                          | github.com/pingdotgg/t3code `apps/server/src/provider/Drivers/ClaudeHome.ts` (claudeSignedOutMessage, first sentence) @ `a22a4f9b`                                                                                      | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/thread-namer.ts`                                    | github.com/pingdotgg/t3code `packages/provider-core/src/server/textGenerationPrompts.ts` (thread title rules in the prompt) @ `98572a51`                                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/options.ts`                              | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (query options: tools preset, includePartialMessages, explicit launch permission mode ahead of settings) @ `a22a4f9b`        | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/steer.ts`                                | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (priority user message with uuid, prompt uuid check, echoed uuids, steer echo handling) @ `a22a4f9b`                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/request-watch.ts`                        | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (retry budget: silence since the latest attempt) @ `5dea97de`                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/steer-move.ts`                           | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (scheduleSteerBackgroundMoves: tool grace, move retry window, guards) @ `efc6af69`                                           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/supervisor/main-steer-move.ts`                      | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (scheduleSteerBackgroundMoves: tool grace, move retry window, guards, for Main) @ `efc6af69`                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/cron-hook.ts`                            | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` (Stop hook reading session_crons to record live crons) @ `e783df70`                                                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/mcp-stall.ts`                            | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` (runner.open: reopen once, then keep only its own server) @ `dd711edf`                                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/usage/claude-turn-token-usage.ts`                   | github.com/pingdotgg/t3code `apps/server/src/provider/ClaudeTurnTokenUsage.ts` @ `a22a4f9b`                                                                                                                             | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/usage/usage-limits.ts`                              | github.com/pingdotgg/t3code `packages/provider-core/src/server/usageLimits.ts` @ `a22a4f9b`                                                                                                                             | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/usage/t3-usage-types.ts`                            | github.com/pingdotgg/t3code `packages/contracts/src/providerRuntime.ts, providerUsageLimits.ts (types only)` @ `a22a4f9b`                                                                                               | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/usage/claude-turn-token-usage.test.ts`             | github.com/pingdotgg/t3code `apps/server/src/provider/TurnTokenUsage.test.ts` @ `a22a4f9b`                                                                                                                              | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/usage/usage-limits.test.ts`                        | github.com/pingdotgg/t3code `packages/provider-core/src/server/usageLimits.test.ts` @ `a22a4f9b`                                                                                                                        | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/usage/claude-usage-limits.ts`                       | github.com/pingdotgg/t3code `apps/server/src/provider/claudeUsageLimits.ts` @ `a22a4f9b`                                                                                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/descendants.ts`                          | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (makeClaudeDescendantPoll, process table tracker) @ `a22a4f9b`; `8c9654f3`, `1235b0cb` (marked-job sweep after the CLI ends) | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/spawn.ts`                                | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (spawnClaudeProcessGroup, CLAUDE_GROUP_WATCH_SCRIPT) @ `a22a4f9b`, `0fa3c084` (PATH line); `8c9654f3` (CLI marker)           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/other-agents/wire.ts`                               | github.com/pingdotgg/t3code `packages/effect-codex-app-server/src/protocol.ts` (JSON lines, line bound, stray lines, open requests, answers) @ `e783df70`                                                               | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/chatgpt/driver.ts`                                  | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts` (start settings, turn and item mapping, shape only) @ `e783df70`                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/chatgpt/login.ts`                                   | github.com/pingdotgg/t3code `apps/server/src/provider/CodexCliAuth.ts` @ `e783df70`                                                                                                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/chatgpt/program.ts`                                 | github.com/pingdotgg/t3code `apps/server/src/provider/CodexInstallation.ts` @ `e783df70`                                                                                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/chatgpt/limits.ts`                                  | github.com/pingdotgg/t3code `apps/server/src/provider/codexUsageLimits.ts` @ `e783df70`                                                                                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/gemini/driver.ts`                                   | github.com/pingdotgg/t3code `apps/server/src/provider/acp/AntigravityAcpSupport.ts` (start settings, instructions, eager tools) @ `e783df70`                                                                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/gemini/login.ts`                                    | github.com/pingdotgg/t3code `apps/server/src/provider/antigravityAuthSupport.ts` (checks of the link and the code) @ `e783df70`                                                                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/gemini/limits.ts`                                   | github.com/pingdotgg/t3code `apps/server/src/provider/acp/AntigravityTurnOutcome.ts` (used-up plan, when it goes on) @ `e783df70`                                                                                       | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/chatgpt/fake-app-server.ts`                        | github.com/pingdotgg/t3code `packages/effect-codex-app-server/test/fixtures/codex-app-server-mock-peer.ts` @ `e783df70`                                                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/markdownStreamBlocks.ts`              | github.com/pingdotgg/t3code `apps/web/src/components/chat/markdownStreamBlocks.ts` and `markdownFragments.ts` (githubHeadingSlug) @ `e783df70`                                                                          | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/test/threads/markdown-stream-blocks.test.ts`               | github.com/pingdotgg/t3code `apps/web/src/components/chat/markdownStreamBlocks.test.ts` @ `e783df70` (drawn by this app's renderer)                                                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/marked.ts`                               | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (withMarker, selectMarkedMacOsDescendants, startedSince) @ `8c9654f3`, `1235b0cb`                                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/sdk-thread/marked.test.ts`                         | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.test.ts` (the LaunchServices .app case) @ `1235b0cb`                                                                   | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/supervisor/main-continuation.ts`                    | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/RestartContinuation.ts` (cut turns and the continuation limit) @ `a22a4f9b`                                                                               | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/sdk-thread/descendants.test.ts`                    | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (tracker cases, shape only) @ `a22a4f9b`                                                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/usage/claude-usage-limits.test.ts`                 | github.com/pingdotgg/t3code `apps/server/src/provider/claudeUsageLimits.test.ts` @ `a22a4f9b`                                                                                                                           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/usage/transcript-reader.ts`                         | github.com/pingdotgg/t3code `apps/server/src/usage/usageTranscriptReader.ts, apps/server/src/provider/Drivers/claudeUsage.ts (folded in)` @ `a22a4f9b`                                                                  | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/usage/transcript-reader.test.ts`                   | github.com/pingdotgg/t3code `apps/server/src/usage/usageTranscriptReader.test.ts` @ `a22a4f9b`                                                                                                                          | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/relay/test/bench/transfer-budget.ts`                           | github.com/pingdotgg/t3code `apps/server/benchmarks/TransferBudgetReport.integration.ts` (transferBudgetViolations; the file here is gone) @ `e783df70`                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/permissions.ts`                          | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (`permissionResultFromDecision`, `toSessionPermissionUpdates`) @ `a22a4f9b`                                                  | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/sdk-thread/permissions.test.ts`                    | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts` (session permissions tests) @ `a22a4f9b`                                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/text-coalescer.ts`                       | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ProviderTextDeltaCoalescer.ts` @ `a22a4f9b`                                                                                                      | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `packages/testkit/src/claude-sdk-kit.ts`                             | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts` @ `a22a4f9b` (fake query, frame builders, canUseTool driving; rewritten without Effect)                              | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/stop-reason.ts`                          | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (resultUserFacingError, terminalResultError, terminalStatusFromResult) @ `a22a4f9b`                                          | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/command-policy.ts`                       | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/CommandPolicy.ts`, `packages/shared/src/composerTrigger.ts` (isSlashCommand) @ `a22a4f9b` (message dispatch for slash commands; rewritten without Effect) | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/session/mcpTools.logic.ts`                    | github.com/pingdotgg/t3code `apps/web/src/components/settings/toolsSettings.logic.ts` (`classifyMcpServerGroup`) @ `9abb72871` (idea only: grouping servers by sign-in state; the groups and code are Talos's own)      | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/session/McpTab.tsx`                           | github.com/pingdotgg/t3code `apps/web/src/components/settings/ToolsSettingsPanel.tsx` @ `9abb72871` (idea only: a server list with status, sign-in and an on/off switch; rewritten)                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/session/ModelRow.tsx`                         | github.com/pingdotgg/t3code `apps/web/src/components/chat/ComposerModelEffort.tsx`, `ComposerControlsBar.tsx` @ `e783df70` (a model list with effort, arrow keys between rows; rewritten)                               | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/mcp-added/import.ts`                                | github.com/pingdotgg/t3code `apps/server/src/mcp/AgentMcpServers.ts` (`parseClaudeJson`, `jsonEntry`, `variables`) @ `9abb7287` (secrets blanked, `${VAR}` kept)                                                        | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/mcp-added/sdk-shape.ts`                             | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` (`claudeUserMcpServers`, `claudeHttpMcpServer`) @ `9abb7287`                                                                   | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/supervisor/main-added-mcp.ts`                       | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` (`claudeMcpQueryOverrides`, `setMcpServers` after init) @ `9abb7287`                                                           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/mcp-add/form-logic.ts`                        | github.com/pingdotgg/t3code `apps/web/src/components/settings/mcpServerForm.logic.ts` @ `9abb7287` (the draft and its checks)                                                                                           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/peer/tailscale-serve.ts`                            | github.com/pingdotgg/t3code `packages/tailscale/src/tailscale.ts` @ `a22a4f9b` (status parsing, serve and serve-off arguments, failure table)                                                                           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/can-use-tool.ts`                         | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (`canUseToolEffect`, `withoutClaudeCanUseToolShadowedWarning`) @ `a22a4f9b`                                                  | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/resume-at.ts`                            | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (resume history) @ `a22a4f9b`                                                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/sdk-thread/resume-at.test.ts`                      | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts` (resume history) @ `a22a4f9b`                                                                                           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/query-environment.ts`                    | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (query setup) @ `a22a4f9b`                                                                                                   | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/start-errors.ts`                         | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (startup errors and process exit classification) @ `a22a4f9b`                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/supervisor/main-sdk-control.ts`                     | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` (live permission mode and terminal result classification) @ `a22a4f9b`                                                       | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/settings/ShortcutsSection.tsx`                | github.com/pingdotgg/t3code `apps/web/src/components/settings/KeybindingsSettings.tsx` @ `a154aa71` (shortcut capture, custom badge and reset menu)                                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktopCore/PairingExpiry.swift`          | github.com/pingdotgg/t3code `apps/web/src/timestampFormat.ts` (`formatExpiresInLabel`) @ `b4d7803b`                                                                                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/past-chats/transcript.ts`                           | github.com/pingdotgg/t3code `apps/server/src/project/AgentSessionScanner.ts` (which Claude records are shown, typed text, the first-and-latest window) @ `2edbcb37`                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/past-chats/add.ts`                                  | github.com/pingdotgg/t3code `apps/server/src/project/AgentSessionImporter.ts` (one thread per chat, already imported, the left-out notice) @ `2edbcb37`                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktop/OnboardingPastChats.swift`        | github.com/pingdotgg/t3code `apps/web/src/components/onboarding/WelcomePage.tsx` (the optional import step) @ `2edbcb37`                                                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktopCore/ClaudeReadiness.swift`        | github.com/pingdotgg/t3code `apps/web/src/onboarding/providerReadiness.logic.ts` (getOnboardingProviderState: the checking, install, signIn, ready and attention states) @ `a22a4f9b`                                   | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktop/OnboardingReadinessScreen.swift`  | github.com/pingdotgg/t3code `apps/web/src/onboarding/welcomePage.logic.ts` (groupWelcomeAgents: one list of agents that are ready or need a look) @ `a22a4f9b`                                                          | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktopCore/ReleaseNotes.swift`           | github.com/pingdotgg/t3code `apps/web/src/components/desktopUpdate.logic.ts` (getDesktopUpdateReleaseUrl) @ `6e864a17`                                                                                                  | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktop/ReleaseNotesButton.swift`         | github.com/pingdotgg/t3code `apps/web/src/components/desktopUpdate.toast.tsx` (openDesktopUpdateReleaseNotes) @ `6e864a17`                                                                                              | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/outlineTurns.ts`                      | github.com/pingdotgg/t3code `apps/web/src/components/chat/timelineMinimapItems.ts` @ `a154aa71`                                                                                                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/TurnOutline.tsx`                      | github.com/pingdotgg/t3code `apps/web/src/components/chat/TimelineMinimap.tsx` @ `a154aa71`                                                                                                                             | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/files/OfficePreview.tsx`                      | github.com/pingdotgg/t3code `apps/web/src/components/files/OfficeViewer.tsx`, `OfficeFilePreview.tsx` (sheet and slide bar, notices, large-file prompt) @ `a154aa71`                                                    | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/health/ConnectionDiagnosis.tsx`               | github.com/pingdotgg/t3code `apps/web/src/components/settings/ConnectionDiagnosisDetails.tsx` @ `a154aa71`                                                                                                              | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/command-inventory.ts`                    | github.com/pingdotgg/t3code `apps/server/src/provider/ClaudeProvider.ts` (parseClaudeInitializationCommands, dedupeSlashCommands, nonEmptyProbeString) @ `9abb72871`                                                    | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/mcp-off.ts`                                         | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` (claudeToolSwitchSettings: denied servers in the flag settings) @ `9abb72871`                                                  | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/mcp-signin.ts`                           | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` (mcpSignIn: start, complete, reconnect) and `packages/shared/src/oauthCallback.ts` (the paste rules) @ `9abb72871`             | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/MermaidBlocks.tsx`                    | github.com/pingdotgg/t3code `apps/web/src/components/chat/MarkdownMermaidCodeBlock.tsx`, `MermaidDiagram.tsx` (diagram with code toggle, expand, copy) @ `9abb7287`                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/mermaidImage.ts`                      | github.com/pingdotgg/t3code `apps/web/src/components/chat/MermaidDiagram.tsx` (pele options, DOMPurify SVG sanitising) @ `9abb7287`                                                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/ask-card.ts`                             | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` @ `a22a4f9b`                                                                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/ask-elicitation.ts`                      | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`, `apps/server/src/provider/CodexMcpElicitation.ts` @ `a22a4f9b`                                                              | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/ask-questions.ts`                        | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` @ `a22a4f9b`                                                                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/sdk-thread/ask-card.test.ts`                       | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts` @ `a22a4f9b`                                                                                                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/sdk-thread/ask-elicitation.test.ts`                | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts` @ `a22a4f9b`                                                                                                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/sdk-thread/ask-questions.test.ts`                  | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts` @ `a22a4f9b`                                                                                                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/curtain/logic.ts`                             | github.com/pingdotgg/t3code `apps/web/src/components/chat/MessagesTimeline.logic.ts` (label order only)                                                                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/files/zip-directory.ts`                             | github.com/pingdotgg/t3code `packages/client-runtime/src/zip/zipDirectory.ts`, `zip/boundedZip.ts` (name decoding), `apps/web/src/components/files/binaryPreview.worker.ts` (dates) @ `6e864a17`                        | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/files/ZipView.tsx`                            | github.com/pingdotgg/t3code `apps/web/src/components/files/BinaryViewer.tsx` (archive table), `binaryPreviewProtocol.ts` (row order, dates) @ `6e864a17`                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/composer/ImageAnnotationOverlay.tsx`          | github.com/pingdotgg/t3code `apps/web/src/components/chat/ImageAnnotationOverlay.tsx` (pen, arrow, undo and done over an image; saving the marks into its pixels) @ `a154aa71`                                          | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/composer/ImageAnnotationDialog.tsx`           | github.com/pingdotgg/t3code `apps/web/src/components/chat/ExpandedImageDialog.tsx` (the large picture the drawing tools sit on) @ `a154aa71`                                                                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/composer/annotationStroke.ts`                 | github.com/pingdotgg/t3code `apps/web/src/lib/annotationStroke.ts` @ `a154aa71`                                                                                                                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/quietThreads.ts`                      | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/ThreadSettlementService.ts` (when a thread settles), `packages/client-runtime/src/state/threadList.ts` @ `b5f6e1c8`                                       | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/QuietGroup.tsx`                       | github.com/pingdotgg/t3code `apps/web/src/components/sidebar/SidebarListMarkers.tsx` (SidebarSectionHeader) @ `b5f6e1c8`                                                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/permission/question-files.ts`                       | github.com/pingdotgg/t3code `apps/server/src/provider/userInputAttachments.ts` (one line per file with its saved path, after the words) @ `8d3a6afe`                                                                    | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/cards/QuestionFiles.tsx`                      | github.com/pingdotgg/t3code `apps/web/src/questionAttachments.ts` (files kept per question; set aside when they did not go) @ `8d3a6afe`                                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/inbox/snoozeTimes.ts`                         | github.com/pingdotgg/t3code `packages/client-runtime/src/state/threadSettled.ts` (resolveSnoozePresets, resolveCustomSnooze) @ `a154aa71`                                                                               | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/inbox/SnoozeUntil.tsx`                        | github.com/pingdotgg/t3code `apps/web/src/components/CustomSnoozeDialog.tsx` @ `a154aa71`                                                                                                                               | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/test/inbox/snooze-times.test.ts`                           | github.com/pingdotgg/t3code `packages/client-runtime/src/state/customSnooze.test.ts` @ `a154aa71`                                                                                                                       | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/lib/imageCompression.ts`                               | github.com/pingdotgg/t3code `apps/web/src/lib/imageCompression.ts` (prepareImageForAttachment: HEIC to JPEG, resize, quality steps down to a byte limit) @ `e783df70`                                                   | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/lib/tableClipboard.ts`                                 | github.com/pingdotgg/t3code `apps/web/src/markdown-clipboard.ts` (table to HTML and Markdown) @ `e783df70`                                                                                                              | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/TableCopy.tsx`                        | github.com/pingdotgg/t3code `apps/web/src/components/chat/MarkdownTable.tsx` @ `e783df70`                                                                                                                               | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/lib/sendShortcut.ts`                                   | github.com/pingdotgg/t3code `apps/web/src/composer-logic.ts` (composerRequiresModifier), `packages/contracts/src/settings.ts` (sendShortcut) @ `e783df70`                                                               | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/settings/SendShortcutRow.tsx`                 | github.com/pingdotgg/t3code `apps/web/src/components/settings/SettingsPanels.tsx` (the send shortcut row and its three choices) @ `e783df70`                                                                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/composer/useAsideDrafts.ts`                   | github.com/pingdotgg/t3code `apps/web/src/components/chat/useComposerStash.ts` @ `a154aa71`                                                                                                                             | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/composer/AsideDrafts.tsx`                     | github.com/pingdotgg/t3code `apps/web/src/components/chat/ComposerStashMenu.tsx`, `ComposerStashBadge.tsx` @ `a154aa71`                                                                                                 | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/lib/paletteSearch.ts`                                  | github.com/pingdotgg/t3code `packages/shared/src/paletteSearch.ts` (folding, typo matching, weights, rankSearchGroups, scoreSearchTerms) @ `e783df70`                                                                   | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/palette/frecency.ts`                          | github.com/pingdotgg/t3code `packages/shared/src/paletteSearch.ts` (recordThreadOpen, pickedQuery, scoreThreadSearch) @ `e783df70`                                                                                      | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/sdk-thread/supported-models.ts`                     | github.com/pingdotgg/t3code `apps/server/src/provider/ClaudeModelCatalog.ts` (claudeReportedModels, stripClaudeContextWindowSuffix) @ `a154aa71`                                                                        | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/find/ThreadFind.tsx`                          | github.com/pingdotgg/t3code `apps/web/src/components/chat/ThreadFindBar.tsx` (bar layout, keys), `useThreadFindNavigation.ts` (loading older messages up to a match), `threadFind.ts` (stepping) @ `a154aa71`           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/find/FindBar.tsx`                             | github.com/pingdotgg/t3code `apps/web/src/components/chat/ThreadFindBar.tsx` @ `a154aa71` (the bar layout)                                                                                                              | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/find/findWords.ts`                            | github.com/pingdotgg/t3code `apps/web/src/components/chat/ThreadFindBar.tsx` @ `a154aa71` (the count and status line)                                                                                                   | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/find/matches.ts`                              | github.com/pingdotgg/t3code `apps/web/src/components/chat/threadFindHighlights.ts` (ranges and highlights), `packages/shared/src/threadSearch.ts` (folding), `threadFindBlockTags.ts` @ `a154aa71`                      | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/WaitingMessages.tsx`                  | github.com/pingdotgg/t3code `apps/web/src/components/chat/QueuedRunsControl.tsx` @ `a154aa71` (the queued-message strip: layout and behaviour; rewritten over Talos's own data and controls)                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/web/src/features/threads/QuoteSelection.tsx`                   | github.com/pingdotgg/t3code `apps/web/src/components/chat/AssistantSelectionToolbar.tsx`, `apps/web/src/lib/selectionActions.ts` @ `afc9ff50` (one button at the selection: when it shows, where it stands, its keys)   | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/waiting-messages.ts`                                | github.com/pingdotgg/t3code `apps/web/src/components/chat/QueuedRunsControl.tsx` @ `a154aa71` (behaviour only: edit or remove a message until the agent has it)                                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/scripts/make-dmg.sh`                                   | github.com/pingdotgg/t3code `scripts/build-desktop-artifact.ts` (dmg layout, stageDesktopDmgBackground), `.github/workflows/release-desktop.yml` (read-only check) @ `e783df70`                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Resources/dmg/dmg-background.svg`                      | github.com/pingdotgg/t3code `apps/desktop/resources/dmg/dmg-background-latest.svg` @ `e783df70` (Talos's words, no T3 mark)                                                                                             | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/relay-reachability.ts`                              | github.com/pingdotgg/t3code `apps/server/src/cloud/ConnectReachability.ts` (classifyReachability, probeEndpoint and its facts) @ `e783df70`                                                                             | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/test/relay-reachability.test.ts`                        | github.com/pingdotgg/t3code `apps/server/src/cloud/ConnectReachability.test.ts` (classification table) @ `e783df70`                                                                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/scripts/release-notes.ts`                              | github.com/pingdotgg/t3code `scripts/generate-release-notes.ts` @ `e783df70` (formatReleaseSummary: seven bullets, new abilities first, a count of the rest; no model)                                                  | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktopCore/DownloadProgress.swift`       | github.com/pingdotgg/t3code `apps/desktop/src/updates/DesktopUpdates.ts` (handleDownloadProgress, shouldBroadcastDownloadProgress) @ `6e864a17`                                                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktop/UpdateDownloadBar.swift`          | github.com/pingdotgg/t3code `apps/web/src/components/sidebar/DesktopUpdateStatusIcon.tsx` (DesktopUpdateDownloadingIcon: track, fill and motion) @ `6e864a17`                                                           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosSupervisor/AutoUpdaterRetry.swift`        | github.com/pingdotgg/t3code `apps/desktop/src/updates/DesktopUpdates.ts` (pollForUpdates and the resume poller: one retry, a check after waking) @ `e783df70`                                                           | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktopCore/QuitHold.swift`               | github.com/pingdotgg/t3code `apps/desktop/src/window/QuitHold.ts` @ `e783df70` (the hold mode and the double press; times, grace and repeat cadence)                                                                    | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Sources/TalosDesktop/QuitHoldController.swift`         | github.com/pingdotgg/t3code `apps/web/src/components/QuitHoldOverlay.tsx` @ `e783df70` (the hint, its words, place and linger)                                                                                          | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/desktop/Tests/TalosDesktopCoreTests/QuitHoldTests.swift`       | github.com/pingdotgg/t3code `apps/desktop/src/window/QuitHold.test.ts` @ `e783df70`                                                                                                                                     | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `packages/protocol/src/widgets.ts`                                   | github.com/pingdotgg/t3code `packages/contracts/src/homeWidget.ts` (text and list), `apps/server/src/homeWidgets.ts` (applyPhoneEdits, nextUpdatedAt) @ `e783df70`                                                      | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/bridge/src/widgets/store.ts`                                   | github.com/pingdotgg/t3code `apps/server/src/homeWidgets.ts` (the limit of 50, set, applyEdits) @ `e783df70`                                                                                                            | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/mobile/ios/TalosPushCore/Sources/TalosPushCore/HomeList.swift` | github.com/pingdotgg/t3code `apps/mobile-nitro/ios/ReactNitroWidgets/HomeWidget.swift` (LossyArray, tolerant elements), `HomeWidgetInteractions.swift` (the edits store) @ `e783df70`                                   | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/mobile/ios/TalosHomeWidget/HomeListWidget.swift`               | github.com/pingdotgg/t3code `apps/mobile-nitro/ios/ReactNitroWidgets/HomeWidget.swift` (picker, timeline, TopFittingStack), `HomeWidgetInteractions.swift` (the tap) @ `e783df70`                                       | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `apps/relay/src/core/catchup-snapshot.ts`                            | github.com/pingdotgg/t3code `apps/server/src/orchestration-v2/ThreadStream.ts` (decideThreadResume and its bounds) @ `e783df70`                                                                                         | MIT, Copyright (c) 2026 T3 Tools Inc.       |
| `packages/protocol/src/pasted-key.ts`                                | github.com/pingdotgg/t3code `packages/client-runtime/src/secretRequest.ts` (key formats, looksRandom, the public-name list) @ `62611089`                                                                                | MIT, Copyright (c) 2026 T3 Tools Inc.       |

A file taken or ported from T3 Code keeps T3's wording. Its first lines carry a header naming the T3 file and commit (`Ported from t3code <path>, commit <sha8>`; `Adapted from` and `Taken from` count too), and it has a row in this table.

The OpenClaw MIT notice is kept above under "Sources no longer vendored". The T3 licence text is under "T3 Code licence (MIT)".

## Dependencies and generated scaffolding

`apps/mobile/` depends on Capacitor 8.5.3 (`@capacitor/core`, `@capacitor/cli`, `@capacitor/ios`; Swift package
`capacitor-swift-pm`), MIT, Copyright (c) Ionic Team / Drifty Co., and on the Capacitor plugins `@capacitor/haptics` 8.0.2 and
`@capacitor/keyboard` 8.0.6, MIT, Copyright 2020-present Ionic (the licence texts are in the generated section above). The iOS scaffold (`AppDelegate.swift`,
`SceneDelegate.swift`, `LaunchScreen.storyboard`, asset catalogs, `CapApp-SPM`) was generated by `cap add ios` and then
modified; the app icon and splash images are Talos's own (`assets/brand/make-icons.sh`).

## Data

`packages/protocol/src/pgp-words.ts` holds the PGP word list (Patrick Juola, 1995), a public word list with one word per
byte value, used for device fingerprints.

## gemoji (MIT), for `apps/web/src/lib/emoji-shortcodes.json`

Copyright (c) 2014 Titus Wormer. The data is from github/gemoji, Copyright (c) 2019 GitHub, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation
files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy,
modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
