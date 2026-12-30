---
name: coding-task
description: Inspect, edit, run, and verify code or project files on the owner's machine using file and shell tools.
---

# Coding task

Use this when the owner asks you to change, debug, build, or inspect a code project.

1. Explore first: `file_list` / `file_read` to understand structure before editing. Keep reads targeted.
2. Prefer `edit` (exact search/replace, `oldText` unique or `replaceAll`) for small changes inside a file;
   use `file_write` only for new files or full rewrites.
3. Run build/tests/commands with `shell` (short commands, explicit `timeoutMs`). Read the exit code and real output.
4. If a command fails, inspect the error, fix, and re-run — don't guess or claim success. Report what actually
   passed or what is still failing, quoting the key output.
5. Stay inside the owner's allowed folders and follow the repo's existing style; don't delete or overwrite
   unrelated files. Destructive commands or protected files (`.env`, `.git`) are blocked by the guard extension.
6. Summarize changed files and what you verified at the end.
