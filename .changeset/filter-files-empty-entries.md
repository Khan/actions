---
"filter-files": patch
---

Ignore empty entries in comma-separated `files`, `extensions` and `globs` inputs (e.g. `a,,b` or a trailing `, `), which previously crashed picomatch with "Expected pattern to be a non-empty string"
