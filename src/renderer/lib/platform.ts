// macOS uses an inset title bar (`titleBarStyle: 'hiddenInset'`), so the OS
// traffic-light buttons float over the top-left of our content. Headers that
// sit up there must reserve room for them — see TRAFFIC_LIGHT_INSET.
//
// Detection must be robust: `navigator.platform` is deprecated and returns an
// empty string under some Electron sandbox configs, which would silently drop
// the inset and let our icons render *under* the traffic lights. Fall back to
// the modern `userAgentData.platform` and finally the UA string, which always
// contains "Macintosh" on macOS.
const platformHint =
  (typeof navigator !== 'undefined' &&
    // `userAgentData` is not in the DOM lib's typings yet.
    ((navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform ||
      navigator.platform ||
      navigator.userAgent)) ||
  ''

export const IS_MAC = /mac/i.test(platformHint)

// Left padding (px) that clears the three macOS traffic-light buttons.
export const TRAFFIC_LIGHT_INSET = 76
