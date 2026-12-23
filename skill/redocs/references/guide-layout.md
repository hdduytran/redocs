# Guide layout

`"layout": "guide"` in `book.json` turns the book into a user guide or a set of tutorials: same
sources, checks and offline output, but the reader sees no design tooling (milestones, page kinds,
entity catalog, comments, copy for AI).

```json
{
  "layout": "guide",
  "language": "vi",
  "milestones": [{ "id": "guide", "label": "Product 2.4", "status": "current" }],
  "audiences": [{ "id": "operator", "label": "Vận hành" }]
}
```

- **Milestones**: use one. Its label is the product version, shown in every page footer; its id is only the folder in the URL.
- **Audiences**: a page lists the roles it is for in `page.json` (`"audiences": ["operator"]`); no list means everyone. The reader picks a role and the contents hide the other pages. An undeclared id is an `RD001` error.
- **Language**: reader labels exist in Vietnamese and English; other languages show English.
- **Ask AI** is off unless `"chat": {"enabled": true}`.

## Markdown

| Write | Get |
|---|---|
| `[[Chiến dịch mới]]` | Text of the product's screen, styled as a label |
| `①` … `⑳` | Red number, matching the numbers drawn on a screenshot |
| `> [!NOTE]`, `> [!TIP]`, `> [!WARNING]` as the first line of a quote | Callout with a translated title |
| `![Caption](asset:x.webp)` alone in a paragraph | Figure with a caption, opening the full-size image |
| `<details><summary>Question</summary>` … `</details>` | Collapsed answer, for self-checks |

`page:` links, `asset:` images and entity references work as in any book.
