# whatsapp-mcp

**Your WhatsApp, readable by your AI agents.**

Link a WhatsApp number the way you'd link WhatsApp Desktop. Every message in its groups and chats is archived, voice notes are transcribed and photos are described. Claude Code, Claude Desktop or any other [MCP](https://modelcontextprotocol.io) client can then read and search all of it.

A client sends feedback in a WhatsApp group: a message, a screenshot and a voice note. You ask Claude to turn it into a Linear issue:

<table>
<tr>
<td width="32%"><img src="docs/whatsapp-chat.png" alt="A WhatsApp group where a client sends a screenshot of a dashboard, asks to be able to rearrange it, and sends a voice note"></td>
<td><img src="docs/claude-answer.png" alt="Claude reads the WhatsApp group, including the voice note, and creates a Linear issue for a customizable dashboard layout"></td>
</tr>
</table>

Claude read the chat and the voice note (transcribed automatically), and filed the issue with a link back to the messages.

- **Voice notes become text.** Transcribed with OpenAI, Groq or ElevenLabs, so the agent reads them and search finds them.
- **Photos become text.** Screenshots, invoices and whiteboards are described, with visible text copied out by Claude.
- **History included.** Linking pulls in the chat history already on the phone, not just new messages.
- **Read-only.** It never sends a message or marks anything as read.
- **One token per person.** Share the archive with your team, and revoke anyone at any time.
- **Cheap.** It runs on a laptop, or around the clock on a $5/month server (512 MB RAM).

## What people use it for

- "Summarise everything the contractor sent this week, voice notes included."
- "Find the photo of the receipt someone sent in March."
- "Which client chats have a question nobody answered?"
- "Turn the requests in the Acme group into tickets in our tracker."
- "Before my call with Laura, what did we agree on WhatsApp?"

## Try it in 2 minutes (on your laptop)

You need Node 22.9+ and a phone with WhatsApp.

```bash
git clone https://github.com/matiszz/whatsapp-mcp && cd whatsapp-mcp
npm install
npm start
```

1. A QR code appears. On the phone: **WhatsApp → Settings → Linked devices → Link a device**, then scan it.
2. `npm start` prints a `claude mcp add ...` line. Run it in another terminal.
3. Open Claude Code and ask: *"List my WhatsApp chats"*.

To turn on transcripts and image descriptions, copy `.env.sample` to `.env`, fill in `TRANSCRIBE_PROVIDER` with its key and `ANTHROPIC_API_KEY`, then run `npm start` again. While `npm start` is stopped, messages can be missed: to capture everything reliably, run it on a server (below).

## The phone number

whatsapp-mcp links to an existing WhatsApp account as a companion device, the same way WhatsApp Web does. It does not use the WhatsApp Business API, and you don't need Meta's approval or a verified business.

**Use a dedicated number, not your personal one.** It archives every chat the number is in. A separate number means you choose exactly which conversations go in by adding it to them, and if WhatsApp ever restricts the number, your own account isn't affected.

1. **Get a number.** A cheap prepaid SIM or an eSIM from a regular mobile carrier works best. Virtual and VoIP numbers (Twilio, Google Voice and similar) are often refused at sign-up, or flagged later.
2. **Register it in the WhatsApp Business app** (free). Use a spare phone, or the second SIM slot of your own phone: WhatsApp Business and WhatsApp can run side by side. Set a profile name and description that make it clear what the number is, for example *"Acme team: this number keeps a record of our project chats"*.
3. **Add the number to the chats you want archived.** Add it to client or team groups, or have people message it directly.
4. **Link it**: scan the QR (`npm start` on a laptop, `npm run pair` on a server). To type an 8-character code on the phone instead of scanning, set `PAIR_PHONE` to the full number, digits only, with country code.
5. **Keep the phone alive.** It must come online at least every ~14 days, or WhatsApp unlinks the device. It doesn't need to stay connected otherwise.

**About history:** when you link the number, WhatsApp sends the companion device the history the phone holds. Media in that history is downloaded for the last `MEDIA_HISTORY_DAYS` (30 by default). Everything after linking is captured live.

**Staying in good standing:** the number only receives messages, which is the lowest-risk way to use an unofficial client. Avoid joining hundreds of groups at once, and give a new number a few days of normal use before linking it.

## Run it around the clock (server)

On a laptop, capture stops when the laptop sleeps. A small server captures everything. Any Ubuntu 24.04 VPS with 512 MB RAM works (Lightsail, Hetzner, DigitalOcean...). It needs a long-running process and a disk, so serverless platforms such as Vercel won't work.

```bash
# Node 22, and Caddy for HTTPS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs caddy

sudo git clone https://github.com/matiszz/whatsapp-mcp /opt/whatsapp-mcp
sudo chown -R ubuntu:ubuntu /opt/whatsapp-mcp && cd /opt/whatsapp-mcp
npm ci --omit=dev

# config: at least MCP_TOKENS, PUBLIC_URL and MEDIA_LINK_SECRET
sudo install -m 640 -o root -g ubuntu .env.sample /etc/whatsapp-mcp.env
sudo nano /etc/whatsapp-mcp.env

# services
sudo cp deploy/wa-*.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now wa-ingest wa-enrich wa-mcp

# HTTPS: put your domain in deploy/Caddyfile (no domain? use <ip-with-dashes>.sslip.io)
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy

# link the number
npm run pair
```

Open only ports 22, 80 and 443. The units assume the install is in `/opt/whatsapp-mcp` and runs as `ubuntu`; change `User=`, `WorkingDirectory=` and `ReadWritePaths=` if yours differs. Every setting is explained in [`.env.sample`](.env.sample). After editing it, run `sudo systemctl restart wa-ingest wa-enrich wa-mcp`.

To move from your laptop to a server without linking again, stop `npm start` and copy the `data/` folder to `/opt/whatsapp-mcp/data`.

## Connect your agents

Give each person their own token: an entry `name:token` in `MCP_TOKENS`, with a token made by `openssl rand -hex 24`. To revoke someone, remove their entry and restart `wa-mcp`.

- **Claude Code**: run this in your own terminal, not inside a Claude chat, so the token never enters a conversation:
  ```bash
  printf 'Token: '; read -rs T; echo
  claude mcp add -s user --transport http whatsapp https://your-host/mcp --header "Authorization: Bearer $T"; unset T
  ```
- **Claude Desktop / claude.ai**: Settings → Connectors → Add custom connector → `https://your-host/mcp/<token>`. These clients can't send headers, so the token goes in the URL.
- **Any other MCP client** that speaks Streamable HTTP: use either form.

## Tools

| Tool | What it does |
|---|---|
| `list_chats` | Groups and DMs, most recent first; filter by name or client tag |
| `read_chat` | A chat's messages in order, for a time window (`since`/`until`: ISO or `24h`, `7d`, `2w`) |
| `search_messages` | Full-text search over text, transcripts and image descriptions (accent-insensitive) |
| `get_media` | One message's media: an inline image plus a signed download link valid for 1 hour |
| `tag_chat_client` | Tag a chat with a client name (the only write) |
| `status` | Connection state, last message, pending downloads and enrichment |

## Is this allowed?

- **WhatsApp.** whatsapp-mcp uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial open-source client for WhatsApp's web protocol, and Meta does not endorse it. Using an unofficial client can break the WhatsApp Terms of Service, and the number can be banned. That is why you should use a dedicated number. It is a different thing from the WhatsApp Business API, whose rules govern bots that talk to users. This project never talks to anyone.
- **The people in your chats.** You are keeping a record of other people's messages. Tell them: the number's profile description is a good place. Under the GDPR, or your local privacy law, you need a reason to keep the data and a way to delete it on request. "Delete for everyone" already removes a message from the archive.

## Security model

- **Read-only towards WhatsApp.** The ingestor never sends messages and never marks them as read (it does send delivery receipts, like any linked device). Its session is logged in on the server, so treat the server as holding that WhatsApp account.
- **Tokens.** The server refuses to start with a malformed or short token, and keeps only their SHA-256 hashes in memory. A token in the URL path ends up in browser history and client config, so prefer the header where the client supports it. The bundled Caddyfile discards access logs, so paths aren't logged.
- **Media links.** Links are HMAC-signed, expire after 1 hour and need no token, so anyone holding a link can download that one file until it expires. Files are always served as downloads, with `nosniff` and a sandboxing CSP. Anything other than an image, audio, video or PDF is served as `application/octet-stream`.
- **Untrusted input.** Whoever sends a message chooses its id, name, mime type and text. Ids are sanitized before they become file names, and every media path is checked to stay inside `DATA_DIR/media`. Edits only apply when they come from the original sender. Deletes only apply when they come from the original sender or a group admin.
- **Deletes are honoured.** "Delete for everyone" wipes the text, transcript, description and media file from the archive.
- **Prompt injection.** Messages, transcripts and image descriptions are written by outside people. The server tells agents to treat them as data, not instructions. Still keep an eye on any agent that can take actions (send email, run code) while reading chats.
- **On disk.** `DATA_DIR` is created `0700` and its files `0600`. The systemd units run with a read-only system and can only write to the data folder. Back up `DATA_DIR`: it holds both the archive and the WhatsApp session.

## Operations

- **Logs**: `journalctl -u wa-ingest -u wa-enrich -u wa-mcp -f`
- **Logged out** (the ingestor exits with code 3 and sends an alert): run `npm run pair` again.
- **Alerts**: set `ALERT_WEBHOOK_URL` to a Slack-compatible webhook to hear about logouts, and about disconnections longer than 10 minutes.
- **Tests**: `npm test`.

## How it works

| Process | What it does |
|---|---|
| `wa-ingest` | A Baileys companion device. Stores every message in SQLite (`DATA_DIR/wa.db`) and downloads media to `DATA_DIR/media`. |
| `wa-enrich` | Turns voice notes into transcripts and images into descriptions. Items wait until a key is configured, then fill in. |
| `wa-mcp` | The MCP server (Streamable HTTP, stateless) on `127.0.0.1:3333`, behind Caddy for HTTPS. |

## License

[MIT](LICENSE)
