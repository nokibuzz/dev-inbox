# Teams and Outlook (Microsoft Graph)

Dev Inbox reads Teams messages that mention you (and 1:1 chats), unread Outlook mail and today's Outlook
meetings. It only reads. It signs in as you with the device code flow, so it works with company SSO and MFA.

**Status:** built and tested against a fake Graph server. Not tested with a real tenant yet.

## Once per company: the app registration (an admin does this)

1. Microsoft Entra admin center → **App registrations** → **New registration**.
   - Name: `Dev Inbox` · Supported account types: **this organizational directory only** · no redirect URI.
2. **Authentication** → **Advanced settings** → **Allow public client flows: Yes**. (Without it sign-in fails
   with `AADSTS7000218`.)
3. **API permissions** → Microsoft Graph → **Delegated** → add:
   `User.Read`, `Chat.Read`, `Mail.Read`, `Calendars.Read`, `offline_access`.
   Optional, for channel mentions: `ChannelMessage.Read.All` (needs admin consent).
4. If your tenant requires it: **Grant admin consent**. (Without consent sign-in fails with `AADSTS65001`.)
5. Share two values with the team, for example in the team's ViperTerm profile (`inbox.microsoft`):
   - **Directory (tenant) id** or the company domain,
   - **Application (client) id**.
   These two values are not secrets. Do **not** create a client secret: Dev Inbox does not use one.

## Per person

```bash
dev-inbox wizard          # step 4: "Do you use Microsoft Teams or Outlook?" → tenant, client id, what to read
dev-inbox login microsoft # shows a code: open microsoft.com/devicelogin, enter it, sign in as usual
dev-inbox doctor          # ✓ microsoft  REST · signed in as … · Teams: 12 active chats … · Outlook: 3 unread
```

The tokens are stored in `~/.dev-inbox/oauth/microsoft.json` (mode 600) and refreshed while polling. Polling
never opens a browser. To sign out: `dev-inbox logout microsoft`.

## What counts

- **Teams:** a message that mentions you, or any message in a 1:1 chat, from the last 48 hours, after your last
  message in that chat. Once you answer, the card goes away. Only chats active in the last 48 hours are read,
  at most 15, and only when something changed since the last poll.
- **Outlook mail:** unread mail in the Inbox (Focused only by default) from the last 48 hours. High importance
  goes to *today*, the rest to *digest*.
- **Outlook calendar:** today's meetings (not cancelled, not all-day) feed the meeting strip and meeting prep.

## Teams alerts (separate, outbound)

Teams alerts do not need the app registration. They use a Teams **Workflows** webhook that posts to your
**private chat with Flow bot**, so personal alerts never land in a group chat. In Teams: **Apps → Workflows →
Create → "Send webhook alerts to a chat"**, set *Post as* to **Flow bot** and *Post in* to **Chat with Flow
bot**, save, and copy the URL. Paste it in `dev-inbox wizard` (Alerts). `dev-inbox alert test` sends a test
card. "Accepted" means Teams Workflows took the request; check the Flow bot chat to confirm delivery.
