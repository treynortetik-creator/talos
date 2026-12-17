// The one Chrome for Testing build the bridge installs when the browser panel finds none. Bumping it is a pull request: change
// CHROME_BUILD, then the two sizes and hashes below (the hash of each Mac archive, as `sha256sum` says it). Stable builds are
// listed at https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json
//
// Why a hash and not a signature check: the Mac builds of Chrome for Testing are not signed with the maker's developer
// certificate. The arm64 build is only ad-hoc signed by the linker (no team identifier) and the x64 build carries no signature
// at all, so `codesign` has nothing of the maker's to say. What pins the bytes is the sha256 of the archive. install.ts checks it
// twice: the download library checks it as the bytes arrive, and the installer hashes the archive file on disk itself before
// anything is unpacked (any archive for the build already in the cache is removed before the download, so a planted one is
// never used). Only a file that has matched is unpacked, with the system's own `/usr/bin/ditto`.
export const CHROME_BUILD = '159.0.8154.107'

export type ChromeArchive = {
  /** The platform word `@puppeteer/browsers` uses for this Mac. */
  id: 'mac_arm' | 'mac'
  /** Megabytes (10^6 bytes) to download, rounded up: what the owner is told. */
  mb: number
  /** sha256 of the archive, lower-case hex. */
  sha256: string
}

export const CHROME_ARCHIVES: { arm64: ChromeArchive; x64: ChromeArchive } = {
  // chrome-mac-arm64.zip: 201,569,723 bytes
  arm64: { id: 'mac_arm', mb: 202, sha256: 'fc62ec5f509e67da3e354f9ca1b65621965120fb7aa4dfa7e40521586b18351a' },
  // chrome-mac-x64.zip: 212,852,764 bytes
  x64: { id: 'mac', mb: 213, sha256: '922ce038d97d8280ec79fe32cd64c96177673ec1633350345d68a2cc733a9ebf' },
}
