# Changelog

The version is the one in `extension/manifest.json`. Each release is tagged `v<version>` on `master`.

## 1.0.0 – 2026-12-25

First full release. It works the same as 0.11.0; saved settings are kept.

## 0.11.0 – 2026-12-25

### Added
- Every setting can be changed during a run and applies once saved: also the lead list, the input driver, the performance
  profile and a break that is going on. Leads added after the last one was done are worked on without a new Start.
- Settings refuses a lead line that is not a web address.

### Removed
- "Start over". Finished leads leave the list, so whatever is in it is still to do; a person added again is visited again.

## 0.10.0 – 2026-12-25

### Changed
- Leads whose request was already pending are removed from the list too, like sent ones. Only failed leads stay.

## 0.9.0 – 2026-12-25

### Changed
- A lead is removed from the list in Settings once its connection request is sent. Already pending and failed leads stay.
- With an empty list after leads were sent, Start checks the inbox if "Keep checking" is on.

## 0.8.0 – 2026-12-25

### Added
- Finished leads (sent or already pending) are remembered, so a new Start goes on with the rest of the list. Failed
  leads are tried again after the new ones.
- "Start over" in the popup forgets the finished leads.

### Changed
- A lead that is in the list twice is visited once.
- With all leads done, Start only checks the inbox if "Keep checking" is on in Settings → Inbox monitor.

## 0.7.0 – 2026-12-25

### Added
- The popup shows how many connections were sent today, how many can still be sent today, and how many leads are left.

### Changed
- The daily connection limit starts over at 6 AM US Eastern Time (it was midnight on the computer's clock).

### Removed
- "Work only from / until". Connections can go out at any hour; only the limits hold them back. The Inbox monitor keeps
  its own hours.

## 0.6.0 – 2026-12-25

### Added
- Inbox monitor: the hours in which the inbox is checked, in US Eastern Time. Default 6 AM to 11 PM (it was any time).
- Inbox monitor: keep checking after the daily limit is reached or all leads are done. On by default, so a finished
  run stays on until you press Stop. Turn it off to end the run with the last lead, as before.

## 0.5.0 – 2026-12-25

### Added
- Connection requests can be sent without a note: turn off "Add a note to connection requests" in Settings → First
  messages. Saved messages are kept. Review mode still pauses so you click Send yourself.

## 0.4.0 – 2026-12-25

### Removed
- Watchers: the extension no longer reacts to the tab title, web notifications or CSS selectors. The Inbox monitor stays.
- The AI mode "None", which only watched.

### Changed
- The Input & performance options moved to Human behaviour → Advanced.

## 0.3.0 – 2026-12-25

### Removed
- Registration and the lead server. Leads come only from your own list in Settings → Leads & job, and results go only
  to Telegram.
- The day schedule. A run starts when you press Start.
- The daily and weekly reports that depended on the schedule.

### Added
- A Telegram report when all leads are done: sent, already pending, failed.

### Changed
- "Most connections per day" moved to Human behaviour. It is now an exact number (it was ±2 at random) and an existing
  value is kept. If the schedule was off, there is still no limit.
- Start asks for at least one lead instead of running on an empty list.
- The extension no longer needs the alarms permission.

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
