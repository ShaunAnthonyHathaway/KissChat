<p align="center"><img src="public/icon.svg" width="140" alt="KissChat icon"></p>
<h1 align="center">KissChat</h1>

Web chat for your network. Open the page, pick a display name, start talking. No accounts, passwords or configuration.

- Shared lobby and direct messages, with who's online and "is typing"
- Blinking and a sound when a message arrives, even when KissChat isn't the active tab
- Avatars, replies, reactions, emoji and @mentions
- Share pictures, video, audio and files up to 100 MB
- Light and dark mode
- Works on phones

## Install on Unraid

In the Unraid terminal:

```sh
wget -O /boot/config/plugins/dockerMan/templates-user/my-KissChat.xml \
  https://raw.githubusercontent.com/ShaunAnthonyHathaway/KissChat/main/unraid/kisschat.xml
```

Then go to **Docker → Add Container**, choose **KissChat** from the template list and press **Apply**.

## Install with Docker

```sh
docker run -d --name kisschat --restart unless-stopped -p 5477:5477 \
  -v ./data:/data -v ./uploads:/uploads ghcr.io/shaunanthonyhathaway/kisschat
```

Open `http://<server>:5477`. Messages and profiles are stored in `/data`, avatars and shared files in `/uploads`.

## Good to know

- Your browser remembers who you are. To use the same name on another device, open the link under **Settings → Your other devices** there. Save that link: if you clear your cookies without it, you'll need a new name.
- Messages and profiles are backed up daily to `/data/backups` and restored automatically if the database is ever damaged. That won't help if the disk itself dies, so include both folders in your normal backups.
- Anyone who can reach the page can join and read the lobby, so keep it on a network you trust.
- Desktop notifications only work over HTTPS. Blinking and sound work either way.
