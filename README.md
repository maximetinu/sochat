# sochat

A terminal client for [SoWork](https://www.sowork.com) chat, with full keyboard and mouse navigation.
No runtime dependencies and no build: Node 24 runs the TypeScript directly.

> Unofficial project. It is not a SoWork product, and SoWork does not support it. It uses only the public
> [REST API](https://api.sowork.com/public/documentation) and [MCP server](https://mcp.sowork.com/documentation).

## Install

It needs Node 24 or later.

```sh
git clone https://github.com/maximetinu/sochat.git
cd sochat
npm link    # puts `sochat` in the PATH
sochat      # the first time, it shows the sign-in
```

## Sign in

| | Browser | API key |
|---|---|---|
| How | SoWork opens in the browser and you give access | You paste a key (`sw_…`) |
| Channels, DMs, threads, reactions, search, downloads | yes | yes |
| Send files, start a new group DM | no | yes |

Sign-out and the change of account or workspace are in the menu: `≡` in the lower left corner, then **Account**.
`sochat login`, `sochat login --key`, `sochat logout` and `sochat status` do the same without the chat.

The browser sign-in is OAuth with PKCE against the public MCP server. Its chat tools do not include
file uploads or new group DMs, so those need an API key.
A session belongs to one workspace.

The session is saved in the macOS Keychain (service `sochat`). On other systems it is a file that
only you can read. Sign-out revokes a browser session and deletes the local copy.
`SOWORK_API_KEY` replaces the saved session.

## Move

The screen has three areas: the list, the messages and the message box. The same keys work in all of them and in every menu.

| Key | Action |
|---|---|
| `↑` `↓` | Move. In an empty box, `↑` goes to the messages |
| `Enter` or `→` | Go in: open a conversation, show the actions of a message, choose |
| `Esc` or `←` | Go back: menu, thread, conversation, list |
| `Tab`, `Shift+Tab` | Next or previous area |
| Mouse | Hover shows what reacts. Click to choose. The wheel scrolls what is under the pointer |

- In the box, `→` on an empty box (or `+`) opens the options of the conversation: send a file, search, members, rename, archive…
- Click a link, a file, a reaction or "3 replies" to use it. Click a selected message for its actions.
- To select text with the mouse, hold `Shift` while you drag. Some terminals use `Option`.
- `F1` shows the shortcuts and the `/` commands. Only a name that you complete after `@` becomes a real mention.

## Limits

- **No edit and no delete of messages:** the public API does not have them. Choose **Open in SoWork** on a message to do it there.
- **No "mark as read".** What you read here is remembered here, but it stays unread in the SoWork app.
- New messages come by polling: every 4 s in the open conversation, every 15 s for the rest.
  It slows down after 5 minutes without a key press.
- New replies in a thread do not mark the conversation as unread.

## Code

| File | Contents |
|---|---|
| `src/cli.ts` | Program commands, and the loop of sign-in and chat |
| `src/auth.ts` | Browser sign-in, saved session, token renewal |
| `src/api.ts` | SoWork operations over two transports: MCP (browser session) and REST (API key) |
| `src/store.ts` | Conversations, messages, read state |
| `src/shell.ts` | One screen at a time: mouse zones, hover, cards over the screen |
| `src/welcome.ts`, `src/app.ts` | The two screens: sign-in and chat |
| `src/menu.ts` | Every menu and text prompt |
| `src/terminal.ts` | Raw keys, mouse reports, output |
| `src/editor.ts`, `text.ts`, `markdown.ts`, `commands.ts` | Message box, widths and styles, Markdown, parsing |

`npm test` runs against a fake SoWork server and a fake terminal. `npm run typecheck` needs `npm install` first.
`SOWORK_API_URL` and `SOWORK_MCP_URL` point the app to another environment.

## License

[MIT](LICENSE)
