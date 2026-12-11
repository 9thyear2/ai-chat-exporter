# AI Chat Exporter

A Tampermonkey script that saves a chat from the site you already have open. **Export** packs a Markdown record and a training set into one 7z. Nothing is uploaded. The browser writes the file to your machine.

This is a fork of [RevivalStack's exporter](https://github.com/revivalstack/ai-chat-exporter) (Mic Mejia). The Greasy Fork listing is still the 3.1.0 release. This repository is the full-thread build, currently **3.3.68**. Upstream tracking lives in [revivalstack/ai-chat-exporter#22](https://github.com/revivalstack/ai-chat-exporter/issues/22).

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) ([Chrome](https://chrome.google.com/webstore/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo), [Firefox](https://addons.mozilla.org/firefox/addon/tampermonkey), [Edge](https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd)).
2. Install the script from this repository:

   [ai-chat-exporter-full-thread.user.js](https://github.com/9thyear2/ai-chat-exporter/raw/refs/heads/main/ai-chat-exporter-full-thread.user.js)

The script does not set an update URL. If Tampermonkey is pointed at the Greasy Fork release, it will replace this build with 3.1.0.

Open a chat. A bar sits at the bottom right: **Export**, **↓ JSON**, **⚙️**, and **Debug**. On Grok the badge at the left of that bar counts replies as you scroll.

![Export bar. The badge reads matched once every reply on screen lines up.](images/exporter-bar.png)

## Sites

| Site | Notes |
|---|---|
| ChatGPT | `chatgpt.com` |
| Claude | Thought steps on the page are kept. A tool call is stored with its arguments, and with the result when Claude sent one. |
| Copilot | `www.copilot.com` |
| Gemini | `Alt+A` still toggles the old auto-scroll. |
| Grok | The script does not move the page. You scroll. See below. |
| Kimi | `kimi.ai` |
| Brave Ask | The share link only lasts about 7 days. |
| Open WebUI | localhost, loopback, `*.local`, `*.home`, `*.lan`, `*.internal`, and private LAN addresses. For any other host, add a `@match` line. |

## Export

**Export** writes one 7z:

| File | What it is |
|---|---|
| `name.md` | The chat, without the thought trace. |
| `name.thoughts.md` | The same chat, with the trace under **Thoughts**. |
| `name.dataset.json` | Neutral messages: `content`, `thinking`, and `toolCalls`. Schema 3. |
| `name.train.jsonl` | Those messages expanded into turns, plus both prompt templates. |
| attached files | Included when the page still has the bytes, unless you unchecked them. |

![A 7z from Export: the dataset, both Markdown files, and the training row.](images/export-archive.png)

The **▾** next to Export:

- **Export MD** downloads the two Markdown files and skips the training files.
- **Export MD (without thoughts)** downloads only `name.md`.

**↓ JSON** is the structured dump, not the training set.

`Alt+M` is the 7z. `Alt+J` is JSON. Neither fires while a text field is focused.

The outline panel lists each question. Uncheck a file there to leave it out of the archive. An older `dataset.json` or training 7z of the same chat can be added back; questions are the match, not the answers. The ⚙️ button still sets the filename. Placeholders are `{platform}`, `{title}`, `{timestamp}`, `{timestampLocal}`, `{tags}`, `{tag1}` through `{tag9}`, and `{exporter}`. A `#tag` in the title becomes a tag. A numeric tag such as `#250731` is left alone.

## Training files

`dataset.json` is not tied to one model. `thinking` is the trace. `toolCalls` is the list of calls the page recorded: name, arguments, and `result` only when that site sent the return value back. A read or a shell command often has arguments and no stdout, because the page never put the stdout in the conversation.

`train.jsonl` carries two templates so the tags can be chosen when you train:

- **qwen** uses `<|im_start|>`, `<think>`, and `<tool_call><function=…><parameter=…>`.
- **inkling** uses `<|message_user|>`, `<|message_model|>`, `<|message_tool|>`, `<|content_thinking|>`, and `<|content_xml|>`.

A call with a result becomes an assistant turn, a tool turn, then the rest of the answer. A call with no result stays on the assistant turn.

## Grok

Long threads are virtualized. A reply that is not on screen is not counted yet. The badge reads **scroll to match**, then **scroll to match 12/64**, then **matched**. Scroll the chat yourself. The page is not jumped.

A reply counts when the bubble text matches the saved message. A status line above the answer, a `<file>` chip the page does not paint, and a `Text` label on a fence with no language are not treated as a mismatch. The script reads both the old `.response-content-markdown` node and the current `[data-response-markdown]` node.

## Debug

**Debug** saves a 7z of the page, the console, storage, and response bodies, capped. Tokens are masked. Streams are left unread. **Raw debug** (the **▾** on that button) keeps cookies and tokens as they are. Use the masked archive unless you mean to share the raw one.

## What 3.1.0 already did

Markdown with a table of contents, YAML front matter, and a link back to the thread. JSON. The outline, including regex search ([regex.md](regex.md)). Code blocks, tables, and list newlines. Filename tags. Those are unchanged. `images/` still has the 3.1.0 shots of each site and of the outline. The two pictures above are the current bar and the current 7z.

## Credits

Original script by [Mic Mejia](https://github.com/micmejia), MIT. This fork is [9thyear2/ai-chat-exporter](https://github.com/9thyear2/ai-chat-exporter).
