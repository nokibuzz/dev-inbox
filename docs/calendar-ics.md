# Calendar by ICS link

The simplest way to get your meetings into Dev Inbox: no admin, no app registration, one secret link.

## Outlook (Microsoft 365)

1. Open Outlook on the web → **Settings** (gear) → **Calendar** → **Shared calendars**.
2. Under **Publish a calendar**, pick your calendar and **Can view all details** (or titles and locations).
3. Click **Publish**, then copy the **ICS** link (not the HTML one).

If **Publish a calendar** is missing, your admin has turned it off. Use Teams/Outlook through Microsoft Graph
([microsoft.md](microsoft.md)) instead.

## Google Calendar

Settings → your calendar → **Integrate calendar** → **Secret address in iCal format**.

## In the wizard

Step 4 (calendar) → **Calendar link (ICS)**. Paste the link (it is read without echo and stored in
`~/.dev-inbox/secrets.env` as `CALENDAR_ICS_URL`). The wizard fetches it once and says how many events it found.
Add your e-mail if you want meetings you declined left out.

## What you get

- Today's meetings in the inbox and in ViperTerm's Inbox panel, with the Teams/Zoom/Meet link.
- "Starts in N min" as a desktop alert, once per meeting (the window is `meetingSoonMinutes` in config.json).
- Cancelled, all-day and declined meetings are left out.

## Safety

Anyone with the link can read the calendar. Treat it as a password: it never goes in a profile or config.json.
To revoke it, reset or stop publishing in Outlook (or reset the secret address in Google).
