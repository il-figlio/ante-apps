// These values are the entire interface between a suggestion and the view.
// Only the application assigns labels, creates CSS and writes preferences.
export const ROAM_OPTIONS = {
  width: { reading: "Reading", wide: "Wide", full: "Full width" },
  spacing: { compact: "Compact", roomy: "Roomy" },
  sidebar: { left: "Left", right: "Right" },
  text: { standard: "Standard", large: "Large" },
  tabs: { standard: "Standard", compact: "Compact" },
  composer: { standard: "Standard", tall: "Tall" },
  pin: { none: "None", files: "Go to file", inbox: "Inbox" },
} as const;

export type RoamKey = keyof typeof ROAM_OPTIONS;
export type RoamAppearance = {
  [Key in RoamKey]: keyof (typeof ROAM_OPTIONS)[Key];
};
export const ROAM_CHOICES = Object.fromEntries(
  Object.entries(ROAM_OPTIONS).map(([key, choices]) => [
    key,
    Object.keys(choices),
  ]),
);
export const MAX_ROAM_REQUEST = 400;
