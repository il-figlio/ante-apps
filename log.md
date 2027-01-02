# Change log

## 2027-01-02 · Studio and Trading demos

- Added a Studio demo that turns a changelog into a product clip on a canvas, with editing, music and video export in the browser. It includes the clip engine and five feature clips.
- Added a Trading demo with movable panes, market search, widgets built on request and a scripted research swarm. Market names are real and every price is simulated.
- Both pages build with the web preview or on their own. [Build and edit them](apps/web/README.md#studio-and-trading-demos)

## 2027-01-01 · Desktop layouts

- Desktop 0.17.11 adds the optional Roam workspace. Preview a layout, compare it with the saved one, and keep, discard or revert it. [Explore layout controls](apps/ante-desktop/docs/roam.md).
- Updated the Desktop changelog shown in Mobile and added screenshots from the local walkthrough and layout preview.
- Replaced eleven provider graphics with original session initials in Mobile. [Artwork inventory](apps/ante-mobile/licenses/artwork.json)
- This entry tracks source changes. Native installers and distribution have separate release checks.

## 2026-12-30 · Developer snapshot

- Integrated Desktop 0.17.10, Mobile 0.1.1, the experimental Box host and two shared TypeScript packages. Desktop and Mobile now use the same generated Desktop release notes.
- Kept the Linux host separate so experiments with delayed replies can be tested independently of Desktop. The host version alone does not identify a tested installer.
- Added a local walkthrough built from the Desktop and Mobile views. Its guided task can request simulated command approval, and the Permissions step follows the current composer.
- Recorded the Mobile provider artwork inventory and linked the source notices. The browser preview adapts to short landscape windows.
- Added checks for version drift, stale notes, notice files and the preview inputs. The Mobile Stop test now waits for the expected success path and checks the selected session.
- Used a development bundle identifier and a reserved contact address for Mobile. Its privacy policy remains a draft. The checkout omits signing and updater configuration, release records, proprietary account data and device-specific test fixtures.

See the [Desktop](apps/ante-desktop/CHANGELOG.md) and [Mobile](apps/ante-mobile/CHANGELOG.md) change logs for product history.
