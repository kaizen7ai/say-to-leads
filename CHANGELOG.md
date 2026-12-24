# Changelog

The version is the one in `extension/manifest.json`. Each release is tagged `v<version>` on `master`.

## 0.2.0 – 2026-12-25

### Added
- Settings has a sidebar and shows one section at a time. Options that don't apply to the chosen mode are hidden.
- Settings marks unsaved changes, can discard them, and refuses values that are empty or out of range.
- Saved messages show their length against LinkedIn's 300-character limit.
- The popup shows what is happening now, what comes next, and today's progress.
- The version is shown in the popup (Run details and log) and in Settings.

### Changed
- The popup shows only the buttons that apply. Run numbers and the log fold away.
- Test bridge and the Telegram test use the values in the form and no longer save anything.

### Fixed
- An emptied number box was saved as 0; for "Most actions per hour" that kept every run idle.
- The reason a Start failed disappeared at the next status update.
- The popup could say it was working after Stop or an error.

## 0.1.0 – 2026-12-07

- First version.
