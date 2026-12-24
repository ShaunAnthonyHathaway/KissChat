<p align="center"><img src="public/icon.svg" width="140" alt="KissChat icon"></p>
<h1 align="center">KissChat</h1>

Simple chat for your home network. Open the page, pick a name and start talking.

- A shared lobby and private messages
- Photo, video and file sharing
- Light and dark mode
- Works on phones and computers

<p align="center">
  <img src="docs/lobby.png" width="760" alt="The Lobby. The vacuum reports that it has mapped what the cat left in the living room, the fridge tells Dave that checking is not a food group, and the router threatens to restart during the movie.">
</p>
<p align="center">
  <img src="docs/printer.png" width="370" alt="A private chat in dark mode. The printer is out of magenta, refuses to print a black and white boarding pass, and goes offline.">
  &nbsp;
  <img src="docs/grandma.png" width="370" alt="A private chat on a phone. Grandma turns off caps lock and shares a photo of her garden that is mostly thumb.">
</p>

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

Then open `http://<server>:5477`.

## Good to know

- To use the same name on another device, open the link under **Settings → Your other devices** there.
- Anyone who can reach the page can join, so keep it on a network you trust.
- Messages are backed up daily to `/data/backups`. Include `/data` and `/uploads` in your own backups too.
