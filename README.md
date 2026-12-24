<p align="center"><img src="public/icon.svg" width="140" alt="KissChat icon"></p>
<h1 align="center">KissChat</h1>

Web chat in one container. Open the page, pick a display name, start talking. No accounts, passwords or configuration.

- Shared lobby and direct messages, with who's online and "is typing"
- Blinking tab, icon and conversation when a message arrives, plus a sound you can turn off, even when KissChat isn't the active tab
- Avatars, replies, reactions, emoji, @mentions, edit and delete, "Seen" in direct messages
- File, picture, video and audio sharing (attach, paste or drag in; 100 MB per file)
- Light, dark or follow-the-system appearance
- Works on phones, and everything a user can change is in one Settings window

## Run it

```sh
docker run -d --name kisschat --restart unless-stopped -p 5477:5477 \
  -v ./data:/data -v ./uploads:/uploads ghcr.io/shaunanthonyhathaway/kisschat
```

or, from a copy of this repository, `docker compose up -d`. Add `--build` to build it yourself (needs Docker with BuildKit, the default since version 23).

Then open `http://<server>:5477`.

| Container path | What's in it |
| --- | --- |
| `/data` | SQLite database: profiles, messages, settings |
| `/uploads` | Avatars and shared files |

Back up both; stop the container first so the database is complete on disk.

## Unraid

The template is [`unraid/kisschat.xml`](unraid/kisschat.xml). It asks only for the port and the two storage paths.

In the Unraid terminal:

```sh
wget -O /boot/config/plugins/dockerMan/templates-user/my-KissChat.xml \
  https://raw.githubusercontent.com/ShaunAnthonyHathaway/KissChat/main/unraid/kisschat.xml
```

Then go to **Docker → Add Container**, choose **KissChat** from the template list and press **Apply**. Later versions show up under **Check for Updates** on the Docker page.

Every push to `main` publishes a new `ghcr.io/shaunanthonyhathaway/kisschat:latest` for Intel/AMD and ARM.

## How people are remembered

A long-lived cookie ties a browser to its profile. (A web page can't see a visitor's MAC address, and phones randomise theirs.) To use the same name on a second device, open the link under **Settings → Your other devices** there.

A name stays reserved until its owner changes it or deletes their profile. Someone who clears their cookies without having saved their device link can't get the old name back and needs to pick another.

## Good to know

- Traffic is plain HTTP and there is no moderation or access control: anyone who can reach the port can join and read the lobby. Keep it on a network you trust.
- Browsers keep a page silent until you click or type in it once. After a reload, KissChat shows a reminder until you do.
- Browsers only allow desktop notifications over HTTPS. Behind an HTTPS reverse proxy with WebSocket support, that setting becomes available.

## Development

Node 22.13 or newer; no build step.

```sh
npm install
npm start     # http://localhost:5477, stores in ./data and ./uploads
npm test
```
