# Data and storage

Everything lives on one volume, `/data` by default.

```text
/data
├── hub.db                      SQLite (WAL)
├── books/<id>/<sourceHash>/    unpacked sites, immutable
└── backups/                    redocs-hub backup output
```

## [[ds:hub-db]]

| Table | Holds |
|---|---|
| `books` | id, title, team, bound repository, access from `book.json`, admin access lock |
| `versions` | one row per uploaded `sourceHash` with its manifest |
| `aliases` | `latest`, `v*` tags and `pr-<n>` → version |
| `sessions`, `tokens` | sign-in sessions; hashed publish and read tokens |
| `llm_usage` | tokens used per reader (or IP) per UTC day |
| `audit` | publishes, access changes, admin actions |

Migrations are numbered SQL files; before applying one the hub writes a `VACUUM INTO` copy.

## [[ds:book-store]]

A version is written once: unzipped into a staging folder (no `..`, absolute paths or symlinks; size and entry limits from `limits`), then renamed into place. Versions are content-addressed by `sourceHash`, so the same build is stored once.
