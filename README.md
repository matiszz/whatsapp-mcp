# whatsapp-mcp

Archive a WhatsApp account's groups and chats, and let AI agents read them over [MCP](https://modelcontextprotocol.io).

- **Ingestor** (`wa-ingest`): links to WhatsApp as a companion device (like WhatsApp Desktop) with [Baileys](https://github.com/WhiskeySockets/Baileys) and stores every message, including history, in SQLite. It never sends messages.
- **Enricher** (`wa-enrich`): transcribes voice notes (OpenAI, Groq or ElevenLabs) and describes images, including any visible text (Claude), so both are searchable.
- **MCP server** (`wa-mcp`): read-only tools for agents over Streamable HTTP, with one token per person. Works with Claude Code, Claude Desktop / claude.ai, and any other MCP client.

It runs comfortably on a $5/month VPS (512 MB RAM).

> **Unofficial API.** Baileys speaks WhatsApp's web protocol and is not endorsed by Meta. Linking a device this way can break the WhatsApp Terms of Service, and the number can be banned. Use a dedicated business number, not your personal one. **You are archiving other people's messages:** tell the people in your chats, and check your obligations under the GDPR or your local privacy law.

## Tools

| Tool | What it does |
|---|---|
| `list_chats` | Groups and DMs, most recent first; filter by name or client tag |
| `read_chat` | A chat's messages in order, for a time window (`since`/`until`: ISO or `24h`, `7d`, `2w`) |
| `search_messages` | Full-text search over text, transcripts and image descriptions (accent-insensitive) |
| `get_media` | One message's media: an inline image plus a signed download link valid for 1 hour |
| `tag_chat_client` | Tag a chat with a client name (the only write) |
| `status` | Connection state, last message, pending downloads and enrichment |

## Setup (Ubuntu 24.04)

```bash
# Node 22+, Caddy for HTTPS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs caddy

sudo git clone https://github.com/matiszz/whatsapp-mcp /opt/whatsapp-mcp
sudo chown -R ubuntu:ubuntu /opt/whatsapp-mcp && cd /opt/whatsapp-mcp
npm ci --omit=dev

# config
sudo install -m 640 -o root -g ubuntu .env.sample /etc/whatsapp-mcp.env
sudo nano /etc/whatsapp-mcp.env   # at least MCP_TOKENS, PUBLIC_URL, MEDIA_LINK_SECRET

# services
sudo cp deploy/wa-*.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now wa-ingest wa-enrich wa-mcp

# HTTPS: edit deploy/Caddyfile with your domain (or <ip-with-dashes>.sslip.io), then
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy

# link the WhatsApp account: scan the QR with the phone (Settings → Linked devices)
npm run pair
```

The units assume the install lives in `/opt/whatsapp-mcp` and runs as `ubuntu`. Change `User=`, `WorkingDirectory=` and `ReadWritePaths=` if yours differs. Open only ports 22, 80 and 443.

Every setting is documented in [`.env.sample`](.env.sample). Restart the services after editing it: `sudo systemctl restart wa-ingest wa-enrich wa-mcp`.

## Connect an agent

Give each person their own token (`name:token` in `MCP_TOKENS`, generated with `openssl rand -hex 24`). To revoke a person, remove their entry and restart `wa-mcp`.

- **Claude Code**: run this in your own terminal, not inside a Claude chat, so the token never enters a conversation:
  ```bash
  printf 'Token: '; read -rs T; echo
  claude mcp add -s user --transport http whatsapp https://your-host/mcp --header "Authorization: Bearer $T"; unset T
  ```
- **Claude Desktop / claude.ai**: Settings → Connectors → Add custom connector → `https://your-host/mcp/<token>`. These clients can't send headers, so the token goes in the path.
- **Anything else** that speaks MCP over HTTP: either form.

## Security model

- **Read-only towards WhatsApp.** The ingestor never sends messages and never marks them as read (it does send delivery receipts, like any linked device). Its account is still logged in on the server, so treat the server as holding that WhatsApp account.
- **Tokens.** The server refuses to start with a malformed or short token, and stores only their SHA-256 hashes in memory. A token in the URL path ends up in browser history and client config, so prefer the header where the client supports it. The bundled Caddyfile discards access logs so paths aren't logged.
- **Media links.** Links are HMAC-signed, expire after 1 hour and need no token, so anyone holding a link can download that one file until it expires. Files are always served as downloads, with `nosniff` and a sandboxing CSP. Any type other than image, audio, video or PDF is served as `application/octet-stream`.
- **Untrusted input.** Message ids, names, mime types and text are chosen by whoever sent the message. Ids are sanitized before they become file names, and every media path is checked to stay inside `DATA_DIR/media`. An edit only applies when it comes from the original sender. A delete only applies when it comes from the original sender, or from a group admin.
- **Deletes are honoured.** "Delete for everyone" wipes the text, transcript, description and media file from the archive.
- **Prompt injection.** Messages, transcripts and image descriptions are written by outside people. The server tells agents to treat them as data, but an agent that can act (send email, run code) while reading chats should still be watched.
- **On disk.** `DATA_DIR` is created `0700` and files `0600`. The systemd units run with a read-only system and can only write to the data folder. Back up `DATA_DIR`: it holds the archive and the WhatsApp session.

## Operations

- **Logs**: `journalctl -u wa-ingest -u wa-enrich -u wa-mcp -f`
- **Logged out** (the ingestor exits with code 3 and sends an alert): `npm run pair` again.
- **Keep the phone online** at least every ~14 days, or WhatsApp unlinks the device.
- **Alerts**: set `ALERT_WEBHOOK_URL` to a Slack-compatible webhook to hear about logouts and disconnections longer than 10 minutes.
- **Tests**: `npm test`.

## License

[MIT](LICENSE)
